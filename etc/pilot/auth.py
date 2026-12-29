"""계정: 회원가입·로그인·세션, 비밀번호 해시(scrypt), API 키 보관함(암호화).

- 비밀번호는 scrypt로 해시해서 저장하고 원문은 어디에도 남기지 않아요.
- 거래소 API 키는 로그인 비밀번호에서 만든 키로 암호화해서 저장해요(HMAC-SHA256 기반 스트림 암호 + 무결성 태그,
  표준 라이브러리만 사용). 그래서 서버 운영자가 DB 파일만 봐서는 키를 읽을 수 없어요.
- 세션은 메모리에만 두기 때문에 서버를 재시작하면 모두 다시 로그인해야 해요.
"""
import base64
import hashlib
import hmac
import json
import math
import os
import re
import secrets
import sqlite3
import threading
import time

USERNAME_RE = re.compile(r"^[a-z0-9_]{4,20}$")
KEY_RE = re.compile(r"^[A-Za-z0-9_\-+/=.]{8,300}$")
COMMON = {
    "password", "password1", "passw0rd", "12345678", "123456789", "1234567890", "qwerty123", "qwertyuiop",
    "iloveyou", "11111111", "00000000", "abc12345", "asdf1234", "a1234567", "1q2w3e4r", "q1w2e3r4",
    "pilot1234", "admin1234", "letmein123", "welcome1", "zxcvbnm123",
}
SCRYPT = {"n": 2 ** 14, "r": 8, "p": 1, "dklen": 32}
EXCHANGE_NAMES = ("upbit", "bithumb")
GENERIC_LOGIN_ERROR = "아이디 또는 비밀번호가 맞지 않아요."


class AuthError(ValueError):
    """사용자에게 그대로 보여줘도 되는 오류 메시지를 담아요."""

    def __init__(self, msg, status=400):
        super().__init__(msg)
        self.status = status


# ───────── 검증 ─────────
def check_username(raw):
    name = str(raw or "").strip().lower()
    if not USERNAME_RE.match(name):
        raise AuthError("아이디는 4~20자의 영문 소문자, 숫자, 밑줄(_)만 쓸 수 있어요.")
    return name


def check_new_password(username, pw, pw2=None):
    pw = str(pw or "")
    if pw2 is not None and pw != str(pw2 or ""):
        raise AuthError("비밀번호가 서로 달라요. 다시 확인해 주세요.")
    if len(pw) < 8:
        raise AuthError("비밀번호는 8자 이상이어야 해요.")
    if len(pw) > 100:
        raise AuthError("비밀번호는 100자 이하여야 해요.")
    kinds = sum([any(c.isalpha() for c in pw), any(c.isdigit() for c in pw),
                 any(not c.isalnum() for c in pw)])
    if kinds < 2:
        raise AuthError("영문, 숫자, 기호 중 2가지 이상을 섞어 주세요.")
    if pw.lower() == username or pw.lower() in COMMON:
        raise AuthError("너무 흔하거나 아이디와 같은 비밀번호는 쓸 수 없어요.")


# ───────── 해시·암호화 ─────────
def _b64(b):
    return base64.b64encode(b).decode()


def _scrypt(pw, salt):
    return hashlib.scrypt(pw.encode(), salt=salt, **SCRYPT)


def hash_password(pw):
    salt = os.urandom(16)
    return f"scrypt${_b64(salt)}${_b64(_scrypt(pw, salt))}"


def verify_password(pw, stored):
    try:
        _, s, h = stored.split("$")
        salt, want = base64.b64decode(s), base64.b64decode(h)
    except (ValueError, AttributeError):
        return False
    return hmac.compare_digest(_scrypt(str(pw or ""), salt), want)


_DUMMY_HASH = hash_password("timing-equalizer-password")


def _subkeys(key):
    return hmac.new(key, b"enc", "sha256").digest(), hmac.new(key, b"mac", "sha256").digest()


def _stream(enc, nonce, n):
    out, ctr = bytearray(), 0
    while len(out) < n:
        out += hmac.new(enc, nonce + ctr.to_bytes(8, "big"), "sha256").digest()
        ctr += 1
    return bytes(out[:n])


def seal(key, data):
    enc, mac = _subkeys(key)
    nonce = os.urandom(16)
    ct = bytes(a ^ b for a, b in zip(data, _stream(enc, nonce, len(data))))
    tag = hmac.new(mac, b"v1" + nonce + ct, "sha256").digest()
    return b"v1" + nonce + ct + tag


def unseal(key, blob):
    if len(blob) < 50 or blob[:2] != b"v1":
        raise AuthError("저장된 API 키를 읽을 수 없어요. 키를 다시 저장해 주세요.")
    enc, mac = _subkeys(key)
    nonce, ct, tag = blob[2:18], blob[18:-32], blob[-32:]
    if not hmac.compare_digest(hmac.new(mac, b"v1" + nonce + ct, "sha256").digest(), tag):
        raise AuthError("저장된 API 키를 풀지 못했어요. 키를 다시 저장해 주세요.")
    return bytes(a ^ b for a, b in zip(ct, _stream(enc, nonce, len(ct))))


# ───────── 계정 저장소 ─────────
class AccountStore:
    def __init__(self, path):
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        self.lock = threading.RLock()
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        with self.lock:
            self.db.executescript("""
                CREATE TABLE IF NOT EXISTS users(
                  id INTEGER PRIMARY KEY AUTOINCREMENT,
                  username TEXT UNIQUE NOT NULL,
                  pw_hash TEXT NOT NULL,
                  kdf_salt BLOB NOT NULL,
                  vault BLOB,
                  hints TEXT NOT NULL DEFAULT '{}',
                  exchange TEXT NOT NULL DEFAULT 'upbit',
                  mode TEXT NOT NULL DEFAULT 'paper',
                  prefs TEXT NOT NULL DEFAULT '{}',
                  created_at REAL NOT NULL,
                  fails INTEGER NOT NULL DEFAULT 0,
                  locked_until REAL NOT NULL DEFAULT 0,
                  last_login REAL
                )""")
            self.db.commit()
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass

    # 조회
    def _row(self, uid=None, name=None):
        with self.lock:
            if uid is not None:
                return self.db.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()
            return self.db.execute("SELECT * FROM users WHERE username=?", (name,)).fetchone()

    @staticmethod
    def _user(row):
        if row is None:
            return None
        return {"id": row["id"], "username": row["username"], "exchange": row["exchange"], "mode": row["mode"],
                "hints": json.loads(row["hints"]), "prefs": json.loads(row["prefs"])}

    def get(self, uid):
        return self._user(self._row(uid=uid))

    def count(self):
        with self.lock:
            return self.db.execute("SELECT COUNT(*) FROM users").fetchone()[0]

    # 가입·로그인
    def create(self, username, pw, pw2):
        name = check_username(username)
        check_new_password(name, pw, pw2)
        pw_hash, salt = hash_password(pw), os.urandom(16)
        with self.lock:
            try:
                cur = self.db.execute("INSERT INTO users(username,pw_hash,kdf_salt,created_at) VALUES(?,?,?,?)",
                                      (name, pw_hash, salt, time.time()))
                self.db.commit()
            except sqlite3.IntegrityError:
                raise AuthError("이미 사용 중인 아이디예요.", 409) from None
            return self.get(cur.lastrowid)

    def login(self, username, pw):
        name = str(username or "").strip().lower()
        pw = str(pw or "")
        row = self._row(name=name)
        if row is None:
            verify_password(pw, _DUMMY_HASH)  # 아이디 존재 여부를 응답 시간으로 알아내지 못하게
            raise AuthError(GENERIC_LOGIN_ERROR, 401)
        now = time.time()
        if row["locked_until"] > now:
            mins = math.ceil((row["locked_until"] - now) / 60)
            raise AuthError(f"로그인에 여러 번 실패해서 잠시 잠겼어요. {mins}분 뒤에 다시 시도하세요.", 429)
        if not verify_password(pw, row["pw_hash"]):
            fails = row["fails"] + 1
            locked = now + min(300 * 2 ** (fails - 5), 3600) if fails >= 5 else 0
            with self.lock:
                self.db.execute("UPDATE users SET fails=?, locked_until=? WHERE id=?", (fails, locked, row["id"]))
                self.db.commit()
            raise AuthError(GENERIC_LOGIN_ERROR, 401)
        with self.lock:
            self.db.execute("UPDATE users SET fails=0, locked_until=0, last_login=? WHERE id=?", (now, row["id"]))
            self.db.commit()
        return self._user(row)

    def _verified_row(self, uid, pw):
        row = self._row(uid=uid)
        if row is None or not verify_password(pw, row["pw_hash"]):
            raise AuthError("비밀번호가 맞지 않아요.", 403)
        return row

    # API 키 보관함
    @staticmethod
    def _vault_key(row, pw):
        return hashlib.scrypt(str(pw).encode(), salt=row["kdf_salt"], **SCRYPT)

    def _open_vault(self, row, pw):
        if not row["vault"]:
            return {}
        return json.loads(unseal(self._vault_key(row, pw), row["vault"]))

    def vault_get(self, uid, pw):
        row = self._verified_row(uid, pw)
        return self._open_vault(row, pw)

    def vault_set(self, uid, pw, exchange, access, secret):
        if exchange not in EXCHANGE_NAMES:
            raise AuthError("지원하지 않는 거래소예요.")
        access, secret = str(access or "").strip(), str(secret or "").strip()
        if not (KEY_RE.match(access) and KEY_RE.match(secret)):
            raise AuthError("API 키 형식이 올바르지 않아요. 공백이나 빠진 글자가 없는지 확인하세요.")
        row = self._verified_row(uid, pw)
        vault = self._open_vault(row, pw)
        vault[exchange] = {"access": access, "secret": secret}
        hints = json.loads(row["hints"])
        hints[exchange] = "…" + access[-4:]
        self._write_vault(row, pw, vault, hints)

    def vault_clear(self, uid, pw, exchange):
        row = self._verified_row(uid, pw)
        vault = self._open_vault(row, pw)
        vault.pop(exchange, None)
        hints = json.loads(row["hints"])
        hints.pop(exchange, None)
        self._write_vault(row, pw, vault, hints)

    def _write_vault(self, row, pw, vault, hints):
        blob = seal(self._vault_key(row, pw), json.dumps(vault).encode()) if vault else None
        with self.lock:
            self.db.execute("UPDATE users SET vault=?, hints=? WHERE id=?", (blob, json.dumps(hints), row["id"]))
            self.db.commit()

    # 계정 설정
    def change_password(self, uid, old, new, new2):
        row = self._verified_row(uid, old)
        check_new_password(row["username"], new, new2)
        vault = self._open_vault(row, old)  # 새 비밀번호로 다시 암호화해야 하니 먼저 풀어요
        new_hash, new_salt = hash_password(new), os.urandom(16)
        blob = None
        if vault:
            key = hashlib.scrypt(new.encode(), salt=new_salt, **SCRYPT)
            blob = seal(key, json.dumps(vault).encode())
        with self.lock:
            self.db.execute("UPDATE users SET pw_hash=?, kdf_salt=?, vault=? WHERE id=?",
                            (new_hash, new_salt, blob, uid))
            self.db.commit()

    def reset_password_admin(self, username, new):
        """운영자용: 비밀번호를 강제로 바꿔요. 암호화된 API 키는 복구할 수 없어서 지워지고 모의투자로 돌아가요."""
        row = self._row(name=check_username(username))
        if row is None:
            raise AuthError("그런 아이디가 없어요.", 404)
        check_new_password(row["username"], new)
        with self.lock:
            self.db.execute("UPDATE users SET pw_hash=?, kdf_salt=?, vault=NULL, hints='{}', mode='paper', "
                            "fails=0, locked_until=0 WHERE id=?",
                            (hash_password(new), os.urandom(16), row["id"]))
            self.db.commit()

    def set_account(self, uid, exchange, mode):
        with self.lock:
            self.db.execute("UPDATE users SET exchange=?, mode=? WHERE id=?", (exchange, mode, uid))
            self.db.commit()

    def set_prefs(self, uid, prefs):
        with self.lock:
            self.db.execute("UPDATE users SET prefs=? WHERE id=?", (json.dumps(prefs), uid))
            self.db.commit()


# ───────── 세션 · 호출 제한 ─────────
class Sessions:
    TTL = 30 * 86400
    MAX_PER_USER = 5

    def __init__(self):
        self.lock = threading.Lock()
        self.d = {}  # sha256(token) -> [uid, 만료, 생성]

    @staticmethod
    def _h(token):
        return hashlib.sha256(token.encode()).hexdigest()

    def create(self, uid):
        token = secrets.token_urlsafe(32)
        now = time.time()
        with self.lock:
            self.d = {h: v for h, v in self.d.items() if v[1] > now}
            mine = sorted((v[2], h) for h, v in self.d.items() if v[0] == uid)
            for _, h in mine[:max(0, len(mine) - self.MAX_PER_USER + 1)]:
                del self.d[h]
            self.d[self._h(token)] = [uid, now + self.TTL, now]
        return token

    def get(self, token):
        with self.lock:
            v = self.d.get(self._h(token or ""))
            if v and v[1] > time.time():
                return v[0]
        return None

    def destroy(self, token):
        with self.lock:
            self.d.pop(self._h(token or ""), None)

    def destroy_user(self, uid, keep_token=None):
        keep = self._h(keep_token) if keep_token else None
        with self.lock:
            self.d = {h: v for h, v in self.d.items() if v[0] != uid or h == keep}


class Limiter:
    """슬라이딩 윈도우 호출 제한 (예: IP당 실패한 로그인 20회/10분)."""

    def __init__(self, limit, window):
        self.limit, self.window = limit, window
        self.hits = {}
        self.lock = threading.Lock()

    def _prune(self, key, now):
        self.hits[key] = [t for t in self.hits.get(key, []) if now - t < self.window]

    def ok(self, key):
        now = time.time()
        with self.lock:
            self._prune(key, now)
            return len(self.hits[key]) < self.limit

    def add(self, key):
        now = time.time()
        with self.lock:
            self._prune(key, now)
            self.hits[key].append(now)
