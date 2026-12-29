"""사용자별 매매 엔진 관리. 계정마다 엔진·기록·설정이 따로 있고, 로그아웃해도 엔진은 계속 돌아요."""
import os
import threading

from auth import AuthError
from engine import Engine
from exchanges import EXCHANGES, ExchangeError
from simulator import SimExchange


class Manager:
    def __init__(self, store, root, demo=False, allow_live=False):
        self.store, self.root = store, root
        self.demo, self.allow_live = demo, allow_live
        self.entries = {}  # uid -> {"engine", "exchange", "mode"}
        self.lock = threading.RLock()

    def _udir(self, uid):
        return os.path.join(self.root, "users", str(uid))

    def _build(self, user, exchange, mode, password=None):
        udir = self._udir(user["id"])
        if self.demo:
            return Engine(os.path.join(udir, "demo"), "demo", False, SimExchange(seed=user["id"]), config_dir=udir)
        cls = EXCHANGES[exchange]
        if mode == "live":
            keys = self.store.vault_get(user["id"], password).get(exchange)
            if not keys:
                raise AuthError("이 거래소의 API 키가 저장돼 있지 않아요.")
            ex = cls(need_auth=True, access=keys["access"], secret=keys["secret"])
        else:
            ex = cls(access="", secret="")  # 모의투자는 키 없이 공개 시세만 써요
        return Engine(os.path.join(udir, f"{exchange}_{mode}"), exchange, mode == "live", ex, config_dir=udir)

    def login_engine(self, user, password):
        """로그인 직후 호출: 엔진이 없거나 멈췄으면 계정 설정대로 시작해요. 안내할 문구가 있으면 돌려줘요."""
        uid = user["id"]
        with self.lock:
            cur = self.entries.get(uid)
            if cur and cur["engine"].alive:
                return ""
            exchange, mode, notice = user["exchange"], user["mode"], ""
            engine = None
            if mode == "live" and not self.demo:
                try:
                    if not self.allow_live:
                        raise AuthError("이 서버는 실거래가 꺼져 있어요")
                    if password is None:
                        raise AuthError("실거래는 로그인해야 다시 시작돼요")
                    engine = self._build(user, exchange, "live", password)
                except (AuthError, ExchangeError) as e:
                    notice = f"실거래를 시작하지 못해 모의투자로 시작했어요. ({e})"
                    mode = "paper"
                    self.store.set_account(uid, exchange, "paper")
            if engine is None:
                engine = self._build(user, exchange, mode if not self.demo else "paper", password)
            engine.start()
            self.entries[uid] = {"engine": engine, "exchange": exchange, "mode": mode}
            return notice

    def engine_for(self, user):
        """살아 있는 엔진을 돌려줘요. 모의투자 엔진은 비밀번호 없이 다시 만들 수 있고, 실거래는 다시 로그인해야 해요."""
        with self.lock:
            cur = self.entries.get(user["id"])
            if cur and cur["engine"].alive:
                return cur["engine"]
            if user["mode"] != "live" or self.demo:
                self.login_engine(user, None)
                return self.entries[user["id"]]["engine"]
        return None

    def switch(self, user, exchange, mode, password=None, confirm=None):
        if self.demo:
            raise AuthError("체험 모드에서는 거래소를 바꿀 수 없어요.")
        if exchange not in EXCHANGES or mode not in ("paper", "live"):
            raise AuthError("지원하지 않는 설정이에요.")
        uid = user["id"]
        with self.lock:
            cur = self.entries.get(uid)
            if cur and cur["engine"].alive and (cur["exchange"], cur["mode"]) == (exchange, mode):
                return
            if cur and cur["engine"].alive and cur["engine"].state["positions"]:
                raise AuthError("보유 중인 포지션을 먼저 청산한 뒤에 바꿀 수 있어요.")
            if mode == "live":
                if not self.allow_live:
                    raise AuthError("이 서버는 실거래가 꺼져 있어요. 운영자가 --allow-live로 켜야 해요.", 403)
                if confirm != "LIVE":
                    raise AuthError("실거래를 시작하려면 LIVE를 입력해야 해요.")
            try:
                new = self._build(user, exchange, mode, password)  # 새 엔진을 먼저 만들어 보고, 성공하면 교체
            except ExchangeError as e:
                raise AuthError(f"거래소에 연결하지 못했어요: {e}", 502) from None
            if cur:
                cur["engine"].stop(wait=15)
            new.start()
            self.entries[uid] = {"engine": new, "exchange": exchange, "mode": mode}
            self.store.set_account(uid, exchange, mode)

    def clear_keys_allowed(self, user, exchange):
        cur = self.entries.get(user["id"])
        if cur and cur["mode"] == "live" and cur["exchange"] == exchange:
            raise AuthError("실거래 중인 거래소의 키는 지울 수 없어요. 먼저 모의투자로 바꾸세요.")

    def account_info(self, user, engine):
        return {
            "username": user["username"], "exchange": user["exchange"], "mode": user["mode"],
            "hints": user["hints"], "prefs": user["prefs"], "allow_live": self.allow_live, "demo": self.demo,
            "has_position": bool(engine.state["positions"]),
        }

    def stop_all(self):
        for e in list(self.entries.values()):
            e["engine"].stop(wait=5)
