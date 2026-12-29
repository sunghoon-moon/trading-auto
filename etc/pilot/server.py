"""흙수저 트레이더 자동매매 서버: 계정(회원가입·로그인) + 사용자별 매매 엔진 + 웹 대시보드(PC·모바일 겸용).

  python server.py --demo                     가상 시장 체험 (키·네트워크 불필요)
  python server.py                            모의투자(실시세) 서버. 회원가입 후 사용
  python server.py --allow-live               계정별로 실거래를 켤 수 있게 허용
  python server.py --host 0.0.0.0             같은 Wi-Fi의 폰에서 접속
  python server.py --signup-code 내코드       가입 코드를 아는 사람만 가입
  python server.py --reset-password 아이디    비밀번호 분실 시 운영자 초기화

표준 라이브러리 + requests + pyjwt 만 사용해요.
"""
import argparse
import getpass
import hmac
import json
import os
import re
import socket
import sys
import webbrowser
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from auth import AccountStore, AuthError, Limiter, Sessions  # noqa: E402
from exchanges import ExchangeError  # noqa: E402
from manager import Manager  # noqa: E402

WEB = os.path.join(HERE, "web")
COOKIE = "pilot_session"
STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/manifest.webmanifest": ("manifest.webmanifest", "application/manifest+json"),
    "/sw.js": ("sw.js", "application/javascript; charset=utf-8"),
    "/icon.svg": ("icon.svg", "image/svg+xml"),
    "/apple-touch-icon.png": ("apple-touch-icon.png", "image/png"),
    "/icon-192.png": ("icon-192.png", "image/png"),
    "/icon-512.png": ("icon-512.png", "image/png"),
}
CSP = ("default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; "
       "img-src 'self' data:; connect-src 'self'; frame-src https://s.tradingview.com https://*.tradingview.com; frame-ancestors 'none'; form-action 'self'")


class App:
    def __init__(self, store, manager, signup_code=None, signup_open=True):
        self.store, self.manager = store, manager
        self.sessions = Sessions()
        self.signup_code, self.signup_open = signup_code, signup_open
        self.login_fail = Limiter(20, 600)   # IP당 실패한 로그인 20회/10분
        self.signup_hits = Limiter(5, 3600)  # IP당 가입 시도 5회/시간


class Handler(BaseHTTPRequestHandler):
    app = None
    server_version = "Pilot"

    def log_message(self, *args):
        pass

    # ── 공통 ──
    def _send(self, code, body, ctype="application/json; charset=utf-8", cache="no-store", cookies=()):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False).encode()
        elif isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", CSP)
        for c in cookies:
            self.send_header("Set-Cookie", c)
        self.end_headers()
        self.wfile.write(body)

    def _err(self, status, msg, **extra):
        self._send(status, {"error": msg, **extra})

    def _cookie(self):
        m = SimpleCookie(self.headers.get("Cookie", "")).get(COOKIE)
        return m.value if m else ""

    def _set_cookie(self, token, max_age):
        secure = "; Secure" if self.headers.get("X-Forwarded-Proto") == "https" else ""
        return f"{COOKIE}={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age={max_age}{secure}"

    def _user(self):
        uid = self.app.sessions.get(self._cookie())
        return self.app.store.get(uid) if uid else None

    def _ip(self):
        return self.client_address[0]

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > 10_000:
            raise AuthError("요청이 너무 커요.", 413)
        raw = self.rfile.read(n) if n else b"{}"
        try:
            data = json.loads(raw or b"{}")
        except ValueError:
            raise AuthError("요청 형식이 올바르지 않아요.") from None
        if not isinstance(data, dict):
            raise AuthError("요청 형식이 올바르지 않아요.")
        return data

    def _csrf_ok(self):
        if self.headers.get("X-Requested-With") != "pilot":
            return False
        origin = self.headers.get("Origin")
        return not origin or urlparse(origin).netloc == self.headers.get("Host")

    # ── GET ──
    def do_GET(self):
        path = urlparse(self.path).path
        a = self.app
        if path == "/api/health":
            return self._send(200, {"ok": True})
        if path == "/api/auth_info":
            return self._send(200, {"signup_open": a.signup_open, "code_required": bool(a.signup_code),
                                    "demo": a.manager.demo})
        if path == "/api/state":
            user = self._user()
            if not user:
                return self._err(401, "로그인이 필요해요.", code="auth")
            engine = a.manager.engine_for(user)
            if engine is None:
                return self._err(401, "서버가 다시 시작됐어요. 다시 로그인해 주세요.", code="auth")
            snap = engine.snapshot()
            snap["account"] = a.manager.account_info(user, engine)
            return self._send(200, snap)
        if path == "/api/chart":
            user = self._user()
            if not user:
                return self._err(401, "로그인이 필요해요.", code="auth")
            engine = a.manager.engine_for(user)
            if engine is None:
                return self._err(401, "서버가 다시 시작됐어요. 다시 로그인해 주세요.", code="auth")
            q = parse_qs(urlparse(self.path).query)
            market, tf = (q.get("market") or [""])[0], (q.get("tf") or ["5m"])[0]
            if not re.fullmatch(r"KRW-[A-Z0-9]{2,10}", market):
                return self._err(400, "종목 형식이 올바르지 않아요.")
            try:
                return self._send(200, engine.chart(market, tf))
            except ExchangeError as e:
                return self._err(502, f"차트를 불러오지 못했어요: {e}")
        if path in STATIC:
            name, ctype = STATIC[path]
            try:
                with open(os.path.join(WEB, name), "rb") as f:
                    return self._send(200, f.read(), ctype, cache="no-cache")
            except OSError:
                pass
        return self._err(404, "not found")

    # ── POST ──
    def do_POST(self):
        path = urlparse(self.path).path
        if not path.startswith("/api/"):
            return self._err(404, "not found")
        if not self._csrf_ok():
            return self._err(403, "허용되지 않은 요청이에요.")
        try:
            body = self._body()
            if path == "/api/signup":
                return self._signup(body)
            if path == "/api/login":
                return self._login(body)
            user = self._user()
            if not user:
                return self._err(401, "로그인이 필요해요.", code="auth")
            if path == "/api/logout":
                self.app.sessions.destroy(self._cookie())
                return self._send(200, {"ok": True}, cookies=[self._set_cookie("", 0)])
            return self._authed(path, body, user)
        except AuthError as e:
            return self._err(e.status, str(e))
        except ValueError as e:
            return self._err(400, str(e))
        except ExchangeError as e:
            return self._err(502, f"거래소 오류: {e}")

    def _signup(self, b):
        a = self.app
        if not a.signup_open:
            raise AuthError("지금은 새 계정을 만들 수 없어요.", 403)
        if not a.signup_hits.ok(self._ip()):
            raise AuthError("가입 시도가 너무 많아요. 잠시 뒤에 다시 시도하세요.", 429)
        a.signup_hits.add(self._ip())
        if a.signup_code and not hmac.compare_digest(str(b.get("code", "")), a.signup_code):
            raise AuthError("가입 코드가 맞지 않아요.", 403)
        user = a.store.create(b.get("username"), b.get("password"), b.get("password2"))
        notice = a.manager.login_engine(user, b.get("password"))
        token = a.sessions.create(user["id"])
        self._send(200, {"ok": True, "notice": notice}, cookies=[self._set_cookie(token, a.sessions.TTL)])

    def _login(self, b):
        a = self.app
        if not a.login_fail.ok(self._ip()):
            raise AuthError("로그인 시도가 너무 많아요. 잠시 뒤에 다시 시도하세요.", 429)
        try:
            user = a.store.login(b.get("username"), b.get("password"))
        except AuthError as e:
            if e.status == 401:
                a.login_fail.add(self._ip())
            raise
        notice = a.manager.login_engine(user, str(b.get("password")))
        token = a.sessions.create(user["id"])
        self._send(200, {"ok": True, "notice": notice}, cookies=[self._set_cookie(token, a.sessions.TTL)])

    def _authed(self, path, b, user):
        a = self.app
        engine = a.manager.engine_for(user)
        if engine is None:
            return self._err(401, "서버가 다시 시작됐어요. 다시 로그인해 주세요.", code="auth")
        if path == "/api/config":
            return self._send(200, {"ok": True, "config": engine.update_config(b)})
        if path == "/api/close":
            mk = b.get("market") or None
            ok = engine.close_now(mk)
            return self._send(200, {"ok": ok, "msg": "청산 요청을 보냈어요." if ok else "보유 중인 종목이 없어요."})
        if path == "/api/reset_paper":
            engine.reset_paper(b.get("krw", 1_000_000))
            return self._send(200, {"ok": True})
        if path == "/api/prefs":
            theme, color = b.get("theme", "auto"), b.get("color", "kr")
            if theme not in ("auto", "light", "dark") or color not in ("kr", "intl"):
                raise AuthError("지원하지 않는 화면 설정이에요.")
            a.store.set_prefs(user["id"], {"theme": theme, "color": color})
            return self._send(200, {"ok": True})
        if path == "/api/password":
            a.store.change_password(user["id"], b.get("old"), b.get("new"), b.get("new2"))
            a.sessions.destroy_user(user["id"], keep_token=self._cookie())  # 다른 기기는 로그아웃
            return self._send(200, {"ok": True})
        if path == "/api/keys":
            a.store.vault_set(user["id"], b.get("password"), b.get("exchange"), b.get("access"), b.get("secret"))
            return self._send(200, {"ok": True})
        if path == "/api/keys/clear":
            a.manager.clear_keys_allowed(user, b.get("exchange"))
            a.store.vault_clear(user["id"], b.get("password"), b.get("exchange"))
            return self._send(200, {"ok": True})
        if path == "/api/account":
            a.manager.switch(user, b.get("exchange"), b.get("mode"), b.get("password"), b.get("confirm"))
            return self._send(200, {"ok": True})
        return self._err(404, "not found")


def lan_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except OSError:
        return "내-PC-IP"


def main(argv=None):
    ap = argparse.ArgumentParser(description="흙수저 트레이더 자동매매 서버")
    ap.add_argument("--demo", action="store_true", help="가상 시장으로 체험")
    ap.add_argument("--allow-live", action="store_true", help="계정별 실거래를 허용 (기본은 모의투자만)")
    ap.add_argument("--signup-code", default=os.getenv("PILOT_SIGNUP_CODE"), help="이 코드를 아는 사람만 가입")
    ap.add_argument("--no-signup", action="store_true", help="새 가입 막기")
    ap.add_argument("--host", default="127.0.0.1", help="폰 접속은 0.0.0.0")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--data", default=None, help="데이터 폴더")
    ap.add_argument("--open", action="store_true", help="브라우저 자동 열기")
    ap.add_argument("--reset-password", metavar="아이디", help="비밀번호 분실 시 운영자가 초기화")
    ap.add_argument("--web", default=None, help="웹 파일 폴더(안드로이드 앱용)")
    a = ap.parse_args(argv)
    if a.web:
        global WEB
        WEB = a.web

    data_dir = a.data or os.path.join(HERE, "data_demo" if a.demo else "data")
    store = AccountStore(os.path.join(data_dir, "accounts.db"))

    if a.reset_password:
        print("새 비밀번호를 입력하세요. 저장돼 있던 API 키는 복구할 수 없어서 삭제되고 모의투자로 돌아가요.")
        pw = getpass.getpass("새 비밀번호: ")
        if pw != getpass.getpass("새 비밀번호 확인: "):
            sys.exit("비밀번호가 서로 달라요.")
        try:
            store.reset_password_admin(a.reset_password, pw)
        except AuthError as e:
            sys.exit(str(e))
        sys.exit("초기화했어요.")

    manager = Manager(store, data_dir, demo=a.demo, allow_live=a.allow_live)
    Handler.app = App(store, manager, a.signup_code, signup_open=not a.no_signup)
    try:
        httpd = ThreadingHTTPServer((a.host, a.port), Handler)
    except OSError as e:
        sys.exit(f"포트 {a.port} 를 열 수 없어요: {e}")

    url = f"http://127.0.0.1:{a.port}/"
    print(f"\n  흙수저 트레이더 자동매매 시작 · {'데모(가상 시장)' if a.demo else '모의투자 서버'}"
          f"{' · 실거래 허용' if a.allow_live and not a.demo else ''}")
    print(f"  PC   : {url}")
    if a.host in ("0.0.0.0", "::"):
        print(f"  모바일: http://{lan_ip()}:{a.port}/   (같은 Wi-Fi)")
        print("  ※ 암호화되지 않은 HTTP예요. 공용 Wi-Fi나 인터넷에 직접 열지 마세요.")
        if not a.signup_code and not a.no_signup:
            print("  ※ 같은 네트워크의 누구나 가입할 수 있어요. 막으려면 --signup-code 또는 --no-signup 을 쓰세요.")
    print(f"  가입  : {'닫힘' if a.no_signup else ('가입 코드 필요' if a.signup_code else '열림')}"
          f" · 현재 계정 {store.count()}개")
    if a.allow_live and not a.demo:
        print("  ⚠  실거래가 허용돼 있어요. 계정별로 본인 API 키를 넣고 직접 켤 수 있어요.")
    print("  종료  : Ctrl+C\n")
    if a.open:
        webbrowser.open(url)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        manager.stop_all()
        httpd.server_close()


if __name__ == "__main__":
    main()
