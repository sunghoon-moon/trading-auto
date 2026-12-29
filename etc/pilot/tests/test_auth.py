"""계정·서버 테스트 (네트워크 불필요).  실행: python -m unittest discover -s tests -v"""
import http.client
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from http.server import ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import manager as mgr_mod  # noqa: E402
import server  # noqa: E402
from auth import AccountStore, AuthError, seal, unseal  # noqa: E402
from manager import Manager  # noqa: E402
from simulator import SimExchange  # noqa: E402

PW = "pilot-pass-1"


class StoreTests(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.path = os.path.join(self._td.name, "accounts.db")
        self.store = AccountStore(self.path)

    def tearDown(self):
        self._td.cleanup()

    def test_password_mismatch_is_rejected(self):
        with self.assertRaisesRegex(AuthError, "서로 달라요"):
            self.store.create("tester01", PW, PW + "x")
        self.assertEqual(self.store.count(), 0)

    def test_weak_or_invalid_input_is_rejected(self):
        for name, pw in [("ab", PW), ("Tester 01", PW), ("tester01", "short1"), ("tester01", "12345678"),
                         ("tester01", "abcdefgh"), ("tester01", "password1"), ("tester01", "tester01")]:
            with self.assertRaises(AuthError, msg=f"{name}/{pw}"):
                self.store.create(name, pw, pw)

    def test_signup_and_login(self):
        u = self.store.create("Tester01", PW, PW)           # 대소문자 구분 없이 소문자로 저장
        self.assertEqual(u["username"], "tester01")
        self.assertEqual(self.store.login("TESTER01", PW)["id"], u["id"])
        with self.assertRaises(AuthError) as c:
            self.store.login("tester01", "wrong-pass-1")
        self.assertEqual(c.exception.status, 401)
        with self.assertRaises(AuthError) as c:               # 없는 아이디도 같은 메시지
            self.store.login("nobody01", PW)
        self.assertEqual(str(c.exception), "아이디 또는 비밀번호가 맞지 않아요.")

    def test_duplicate_username(self):
        self.store.create("tester01", PW, PW)
        with self.assertRaises(AuthError) as c:
            self.store.create("tester01", "other-pass-2", "other-pass-2")
        self.assertEqual(c.exception.status, 409)

    def test_lockout_after_repeated_failures(self):
        self.store.create("tester01", PW, PW)
        for _ in range(5):
            with self.assertRaises(AuthError):
                self.store.login("tester01", "wrong-pass-1")
        with self.assertRaises(AuthError) as c:
            self.store.login("tester01", PW)                  # 맞는 비밀번호도 잠금 중에는 거부
        self.assertEqual(c.exception.status, 429)

    def test_password_is_not_stored_in_plain_text(self):
        self.store.create("tester01", PW, PW)
        raw = open(self.path, "rb").read()
        self.assertNotIn(PW.encode(), raw)

    def test_vault_roundtrip_and_encryption_at_rest(self):
        u = self.store.create("tester01", PW, PW)
        self.store.vault_set(u["id"], PW, "upbit", "ACCESSKEY1234", "SECRETKEY5678")
        self.assertEqual(self.store.vault_get(u["id"], PW)["upbit"]["secret"], "SECRETKEY5678")
        self.assertEqual(self.store.get(u["id"])["hints"]["upbit"], "…1234")
        raw = open(self.path, "rb").read()
        self.assertNotIn(b"SECRETKEY5678", raw)
        self.assertNotIn(b"ACCESSKEY1234", raw)
        with self.assertRaises(AuthError) as c:
            self.store.vault_get(u["id"], "wrong-pass-1")
        self.assertEqual(c.exception.status, 403)
        with self.assertRaises(AuthError):
            self.store.vault_set(u["id"], PW, "upbit", "bad key", "x")

    def test_change_password_keeps_keys_readable(self):
        u = self.store.create("tester01", PW, PW)
        self.store.vault_set(u["id"], PW, "bithumb", "ACCESSKEY1234", "SECRETKEY5678")
        with self.assertRaises(AuthError):
            self.store.change_password(u["id"], "wrong-pass-1", "new-pass-22", "new-pass-22")
        with self.assertRaisesRegex(AuthError, "서로 달라요"):
            self.store.change_password(u["id"], PW, "new-pass-22", "new-pass-23")
        self.store.change_password(u["id"], PW, "new-pass-22", "new-pass-22")
        self.assertEqual(self.store.vault_get(u["id"], "new-pass-22")["bithumb"]["access"], "ACCESSKEY1234")
        with self.assertRaises(AuthError):
            self.store.login("tester01", PW)
        self.store.login("tester01", "new-pass-22")

    def test_sealed_blob_detects_tampering(self):
        key = os.urandom(32)
        blob = seal(key, b"secret data")
        self.assertEqual(unseal(key, blob), b"secret data")
        bad = bytearray(blob)
        bad[20] ^= 1
        with self.assertRaises(AuthError):
            unseal(key, bytes(bad))
        with self.assertRaises(AuthError):
            unseal(os.urandom(32), blob)


class Client:
    def __init__(self, port):
        self.port, self.cookie = port, None

    def req(self, method, path, body=None, csrf=True):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=20)
        headers = {"Content-Type": "application/json"}
        if csrf:
            headers["X-Requested-With"] = "pilot"
        if self.cookie:
            headers["Cookie"] = self.cookie
        conn.request(method, path, json.dumps(body) if body is not None else None, headers)
        r = conn.getresponse()
        data = json.loads(r.read() or b"{}")
        sc = r.getheader("Set-Cookie")
        if sc:
            self.cookie = None if "Max-Age=0" in sc else sc.split(";")[0]
            self.last_set_cookie = sc
        conn.close()
        return r.status, data

    def get(self, path):
        return self.req("GET", path)

    def post(self, path, body=None, **kw):
        return self.req("POST", path, body or {}, **kw)


class FakeExchange(SimExchange):
    """네트워크 없이 업비트/빗썸 대신 쓰는 가짜 거래소."""

    def __init__(self, need_auth=False, access=None, secret=None):
        super().__init__(noise=0)
        self.name = "upbit"
        self.access, self.secret = access, secret

    def balances(self):
        return {"KRW": (1_000_000.0, 0.0)}

    def candles(self, market, unit, count):
        p = self.price[market]  # 변동 없는 평평한 캔들 → 진입 신호가 없어서 테스트 중 포지션이 생기지 않아요
        return [{"o": p, "h": p, "l": p, "c": p, "v": 1.0} for _ in range(count)]


class ServerTests(unittest.TestCase):
    demo = True
    allow_live = False

    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.root = self._td.name
        self._orig = mgr_mod.EXCHANGES
        mgr_mod.EXCHANGES = {"upbit": FakeExchange, "bithumb": FakeExchange}
        self.httpd = self.start()

    def start(self):
        store = AccountStore(os.path.join(self.root, "accounts.db"))
        self.mgr = Manager(store, self.root, demo=self.demo, allow_live=self.allow_live)
        server.Handler.app = server.App(store, self.mgr)
        httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        self.port = httpd.server_address[1]
        return httpd

    def stop(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.mgr.stop_all()

    def tearDown(self):
        self.stop()
        mgr_mod.EXCHANGES = self._orig
        time.sleep(0.2)
        self._td.cleanup()

    def signup(self, name="tester01", pw=PW, pw2=None):
        c = Client(self.port)
        st, d = c.post("/api/signup", {"username": name, "password": pw, "password2": pw if pw2 is None else pw2})
        return c, st, d


class DemoServerTests(ServerTests):
    def test_csrf_header_required(self):
        c = Client(self.port)
        st, _ = c.post("/api/signup", {"username": "tester01", "password": PW, "password2": PW}, csrf=False)
        self.assertEqual(st, 403)

    def test_state_requires_login(self):
        st, d = Client(self.port).get("/api/state")
        self.assertEqual((st, d.get("code")), (401, "auth"))

    def test_signup_requires_matching_passwords(self):
        c, st, d = self.signup(pw2=PW + "x")
        self.assertEqual(st, 400)
        self.assertIn("서로 달라요", d["error"])
        self.assertEqual(c.get("/api/state")[0], 401)       # 가입이 안 됐으니 로그인 상태도 아니어야 해요

    def test_signup_logs_in_and_cookie_is_hardened(self):
        c, st, _ = self.signup()
        self.assertEqual(st, 200)
        self.assertIn("HttpOnly", c.last_set_cookie)
        self.assertIn("SameSite=Strict", c.last_set_cookie)
        st, d = c.get("/api/state")
        self.assertEqual(st, 200)
        self.assertEqual(d["account"]["username"], "tester01")

    def test_settings_persist_across_logout_login_and_server_restart(self):
        c, *_ = self.signup()
        self.assertEqual(c.post("/api/config", {"max_trades_per_day": 9, "profile": "aggressive"})[0], 200)
        c.post("/api/prefs", {"theme": "dark", "color": "intl"})
        c.post("/api/logout")
        self.assertEqual(c.get("/api/state")[0], 401)

        c2 = Client(self.port)                                   # 같은 서버에서 다시 로그인
        self.assertEqual(c2.post("/api/login", {"username": "tester01", "password": PW})[0], 200)
        d = c2.get("/api/state")[1]
        self.assertEqual((d["config"]["max_trades_per_day"], d["config"]["profile"]), (9, "aggressive"))
        self.assertEqual(d["account"]["prefs"], {"theme": "dark", "color": "intl"})

        self.stop()                                              # 서버 재시작
        self.httpd = self.start()
        c3 = Client(self.port)
        self.assertEqual(c3.get("/api/state")[0], 401)           # 세션은 사라져요
        self.assertEqual(c3.post("/api/login", {"username": "tester01", "password": PW})[0], 200)
        self.assertEqual(c3.get("/api/state")[1]["config"]["max_trades_per_day"], 9)

    def test_users_are_isolated(self):
        a, *_ = self.signup("alice01")
        b, *_ = self.signup("bobby01", "bobby-pass-2")
        a.post("/api/config", {"max_trades_per_day": 15})
        da, db = a.get("/api/state")[1], b.get("/api/state")[1]
        self.assertEqual(da["config"]["max_trades_per_day"], 15)
        self.assertEqual(db["config"]["max_trades_per_day"], 6)
        self.assertEqual((da["account"]["username"], db["account"]["username"]), ("alice01", "bobby01"))
        self.assertNotEqual(self.mgr.entries[1]["engine"].dir, self.mgr.entries[2]["engine"].dir)

    def test_wrong_login_and_rate_limit(self):
        self.signup()
        c = Client(self.port)
        st, d = c.post("/api/login", {"username": "tester01", "password": "wrong-pass-1"})
        self.assertEqual((st, d["error"]), (401, "아이디 또는 비밀번호가 맞지 않아요."))

    def test_change_password_rejects_wrong_old_without_logging_out(self):
        c, *_ = self.signup()
        st, d = c.post("/api/password", {"old": "wrong-pass-1", "new": "new-pass-22", "new2": "new-pass-22"})
        self.assertEqual(st, 403)                                # 401이 아니어야 화면이 로그인 창으로 튕기지 않아요
        self.assertEqual(c.get("/api/state")[0], 200)
        st, _ = c.post("/api/password", {"old": PW, "new": "new-pass-22", "new2": "new-pass-22"})
        self.assertEqual(st, 200)
        self.assertEqual(Client(self.port).post("/api/login", {"username": "tester01", "password": "new-pass-22"})[0], 200)

    def test_static_files_and_traversal(self):
        c = Client(self.port)
        for path, want in [("/", 200), ("/sw.js", 200), ("/../server.py", 404), ("/data_demo/accounts.db", 404)]:
            conn = http.client.HTTPConnection("127.0.0.1", self.port)
            conn.request("GET", path)
            self.assertEqual(conn.getresponse().status, want, path)
            conn.close()
        self.assertEqual(c.get("/api/auth_info")[1]["demo"], True)


class RealModeServerTests(ServerTests):
    demo = False

    def test_live_is_blocked_unless_server_allows_it(self):
        c, *_ = self.signup()
        st, d = c.post("/api/account", {"exchange": "upbit", "mode": "live", "password": PW, "confirm": "LIVE"})
        self.assertEqual(st, 403)
        self.assertEqual(c.get("/api/state")[1]["mode"], "paper")

    def test_signup_defaults_to_paper_and_exchange_switch(self):
        c, *_ = self.signup()
        d = c.get("/api/state")[1]
        self.assertEqual((d["mode"], d["account"]["exchange"]), ("paper", "upbit"))
        self.assertEqual(c.post("/api/account", {"exchange": "bithumb", "mode": "paper"})[0], 200)
        d = c.get("/api/state")[1]
        self.assertEqual(d["account"]["exchange"], "bithumb")
        # 거래소별로 기록이 분리돼요
        self.assertTrue(self.mgr.entries[1]["engine"].dir.endswith("bithumb_paper"))


class LiveAllowedServerTests(ServerTests):
    demo = False
    allow_live = True

    def test_live_requires_keys_confirm_and_password(self):
        c, *_ = self.signup()
        body = {"exchange": "upbit", "mode": "live", "password": PW, "confirm": "LIVE"}
        st, d = c.post("/api/account", body)
        self.assertEqual(st, 400)                                # 키가 없으면 시작 불가
        self.assertIn("API 키", d["error"])
        self.assertEqual(c.post("/api/keys", {"exchange": "upbit", "access": "ACCESSKEY1234",
                                              "secret": "SECRETKEY5678", "password": "wrong-pass-1"})[0], 403)
        self.assertEqual(c.post("/api/keys", {"exchange": "upbit", "access": "ACCESSKEY1234",
                                              "secret": "SECRETKEY5678", "password": PW})[0], 200)
        self.assertEqual(c.post("/api/account", {**body, "confirm": "yes"})[0], 400)   # LIVE 입력 필수
        self.assertEqual(c.post("/api/account", {**body, "password": "wrong-pass-1"})[0], 403)
        self.assertEqual(c.post("/api/account", body)[0], 200)
        d = c.get("/api/state")[1]
        self.assertEqual((d["mode"], d["account"]["hints"]["upbit"]), ("live", "…1234"))
        # 실거래 중인 거래소의 키는 지울 수 없어요
        self.assertEqual(c.post("/api/keys/clear", {"exchange": "upbit", "password": PW})[0], 400)
        # 엔진이 받은 키는 복호화된 값이에요
        self.assertEqual(self.mgr.entries[1]["engine"].ex.secret, "SECRETKEY5678")


if __name__ == "__main__":
    unittest.main()
