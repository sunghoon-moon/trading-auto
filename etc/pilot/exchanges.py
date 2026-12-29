"""거래소 어댑터: 업비트 / 빗썸(Open API 2.0).

공개 시세(종목·현재가·캔들)는 API 키 없이 조회하고,
잔고 조회·주문은 환경변수의 API 키가 있어야 합니다.
"""
import hashlib
import logging
import os
import threading
import time
import uuid
from urllib.parse import urlencode

import jwt
import requests

log = logging.getLogger("pilot.exchange")
MIN_ORDER_KRW = 5000  # 원화 마켓 최소 주문 금액


class ExchangeError(RuntimeError):
    pass


_GATES = {}
_GATES_LOCK = threading.Lock()


def _gate(name):
    with _GATES_LOCK:
        return _GATES.setdefault(name, [threading.Lock(), 0.0])


class UpbitStyle:
    """업비트와 빗썸(2.0)은 JWT 인증과 /v1 시세·잔고 엔드포인트가 거의 같습니다."""

    name = ""
    base_url = ""
    key_env = ("", "")
    add_timestamp = False
    order_path = ""
    order_type_key = ""
    fee_pct_default = 0.05  # 편도 수수료(%) 기본값. 설정에서 바꿀 수 있어요.
    min_interval = 0.12     # 요청 간 최소 간격(초) — 호출 제한 보호

    def __init__(self, need_auth=False, access=None, secret=None):
        # access/secret 을 넘기면(빈 문자열 포함) 환경변수를 쓰지 않아요. 계정별 키가 섞이지 않게 하기 위해서예요.
        self.access = os.getenv(self.key_env[0], "") if access is None else access
        self.secret = os.getenv(self.key_env[1], "") if secret is None else secret
        self.has_keys = bool(self.access and self.secret)
        if need_auth and not self.has_keys:
            raise ExchangeError("실거래에는 API 키가 필요해요.")
        self.s = requests.Session()

    # ── 내부 ──
    def _auth(self, params=None):
        if not self.has_keys:
            raise ExchangeError("API 키가 설정되지 않았어요.")
        payload = {"access_key": self.access, "nonce": str(uuid.uuid4())}
        if self.add_timestamp:
            payload["timestamp"] = int(time.time() * 1000)
        if params:
            payload["query_hash"] = hashlib.sha512(urlencode(params).encode()).hexdigest()
            payload["query_hash_alg"] = "SHA512"
        token = jwt.encode(payload, self.secret, algorithm="HS256")
        return {"Authorization": f"Bearer {token}"}

    def _throttle(self):
        # 같은 거래소를 쓰는 모든 계정이 호출 간격을 함께 지켜요 (IP당 호출 제한 보호)
        gate = _gate(self.name)
        with gate[0]:
            wait = self.min_interval - (time.time() - gate[1])
            if wait > 0:
                time.sleep(wait)
            gate[1] = time.time()

    def _request(self, method, path, params=None, auth=False, retry=True):
        self._throttle()
        headers = self._auth(params) if auth else {}
        url = self.base_url + path
        try:
            if method == "GET":
                r = self.s.get(url, params=params, headers=headers, timeout=10)
            else:
                r = self.s.post(url, json=params, headers=headers, timeout=10)
        except requests.RequestException as e:
            raise ExchangeError(f"네트워크 오류: {e}") from e
        if r.status_code == 429 and retry:
            time.sleep(1.0)
            return self._request(method, path, params, auth, retry=False)
        if not r.ok:
            raise ExchangeError(f"{method} {path} → {r.status_code}: {r.text[:300]}")
        try:
            return r.json()
        except ValueError as e:
            raise ExchangeError(f"응답 해석 실패: {r.text[:200]}") from e

    # ── 공개 시세 ──
    def krw_markets(self):
        data = self._request("GET", "/v1/market/all")
        return [m["market"] for m in data if str(m.get("market", "")).startswith("KRW-")]

    def tickers(self, markets):
        out = {}
        for i in range(0, len(markets), 50):
            chunk = markets[i:i + 50]
            data = self._request("GET", "/v1/ticker", {"markets": ",".join(chunk)})
            for t in data:
                out[t["market"]] = {
                    "price": float(t["trade_price"]),
                    "value24h": float(t.get("acc_trade_price_24h") or t.get("acc_trade_price") or 0),
                    "change": float(t.get("signed_change_rate") or 0),
                }
        return out

    def candles(self, market, unit, count):
        """오래된 → 최신 순. 마지막 캔들은 진행 중인 캔들입니다."""
        data = self._request("GET", f"/v1/candles/minutes/{unit}", {"market": market, "count": count})
        if data and "candle_date_time_utc" in data[0]:
            data.sort(key=lambda c: c["candle_date_time_utc"])
        else:
            data.reverse()
        return [{
            "o": float(c["opening_price"]), "h": float(c["high_price"]),
            "l": float(c["low_price"]), "c": float(c["trade_price"]),
            "v": float(c.get("candle_acc_trade_price") or 0),
        } for c in data]

    TF = {"5m": "minutes/5", "15m": "minutes/15", "1h": "minutes/60", "4h": "minutes/240",
          "1d": "days", "1w": "weeks"}

    def candles_tf(self, market, tf, count=200):
        """차트용 캔들(오래된 → 최신). tf: 5m, 15m, 1h, 4h, 1d, 1w. t는 UTC 초 단위 시각이에요."""
        if tf not in self.TF:
            raise ExchangeError("지원하지 않는 차트 주기예요")
        data = self._request("GET", f"/v1/candles/{self.TF[tf]}", {"market": market, "count": count})
        out = []
        for c in data:
            t = c.get("candle_date_time_utc")
            ts = 0
            if t:
                import calendar
                import time as _t
                ts = calendar.timegm(_t.strptime(t[:19], "%Y-%m-%dT%H:%M:%S"))
            elif c.get("timestamp"):
                ts = int(c["timestamp"]) // 1000
            out.append({"t": ts, "o": float(c["opening_price"]), "h": float(c["high_price"]),
                        "l": float(c["low_price"]), "c": float(c["trade_price"]),
                        "v": float(c.get("candle_acc_trade_price") or 0)})
        out.sort(key=lambda c: c["t"])
        return out

    # ── 계정 ──
    def balances(self):
        """{통화: (보유수량, 평균매수가)} — 보유수량은 주문 가능 + 주문 중 수량."""
        out = {}
        for a in self._request("GET", "/v1/accounts", auth=True):
            qty = float(a.get("balance", 0) or 0) + float(a.get("locked", 0) or 0)
            out[a.get("currency")] = (qty, float(a.get("avg_buy_price", 0) or 0))
        return out

    # ── 주문 ──
    def _post_order(self, params):
        return self._request("POST", self.order_path, params, auth=True)

    def buy_market(self, market, krw):
        # 시장가 매수: 주문유형=price, price=사용할 원화 총액
        return self._post_order({
            "market": market, "side": "bid", self.order_type_key: "price", "price": str(int(krw))})

    def sell_market(self, market, volume):
        # 시장가 매도: 주문유형=market, volume=수량
        return self._post_order({
            "market": market, "side": "ask", self.order_type_key: "market", "volume": f"{volume:.8f}"})


class Upbit(UpbitStyle):
    name = "upbit"
    base_url = "https://api.upbit.com"
    key_env = ("UPBIT_ACCESS_KEY", "UPBIT_SECRET_KEY")
    order_path = "/v1/orders"
    order_type_key = "ord_type"
    fee_pct_default = 0.05


class Bithumb(UpbitStyle):
    name = "bithumb"
    base_url = "https://api.bithumb.com"
    key_env = ("BITHUMB_ACCESS_KEY", "BITHUMB_SECRET_KEY")
    add_timestamp = True           # 빗썸 JWT는 timestamp(ms) 필수
    order_path = "/v2/orders"      # 빗썸 주문은 v2
    order_type_key = "order_type"  # 빗썸 v2는 ord_type → order_type
    fee_pct_default = 0.25         # 보수적 기본값(쿠폰 적용 시 더 낮음). 설정에서 수정하세요.


EXCHANGES = {"upbit": Upbit, "bithumb": Bithumb}
