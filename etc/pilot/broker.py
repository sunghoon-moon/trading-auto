"""브로커: 모의(PaperBroker) / 실거래(LiveBroker). 엔진은 이 인터페이스만 사용합니다."""
import math
import time

from exchanges import ExchangeError


def floor8(x):
    return math.floor(x * 1e8) / 1e8


class PaperBroker:
    """실시세로 가상 체결. 수수료와 슬리피지(0.05%)를 반영해 실제에 가깝게 계산해요."""

    live = False

    def __init__(self, fee_rate, cash=1_000_000.0, slip=0.0005):
        self.fee = fee_rate
        self.slip = slip
        self.cash = float(cash)
        self.book = {}  # market -> (qty, avg)

    def free_krw(self):
        return self.cash

    def held_qty(self):
        return {}

    def buy(self, market, krw, price):
        krw = min(float(krw), self.cash)
        ep = price * (1 + self.slip)
        q = krw * (1 - self.fee) / ep
        pq, pa = self.book.get(market, (0.0, 0.0))
        tq = pq + q
        avg = (pa * pq + ep * q) / tq
        self.book[market] = (tq, avg)
        self.cash -= krw
        return tq, avg

    def sell_all(self, market, price):
        q, _ = self.book.pop(market, (0.0, 0.0))
        ep = price * (1 - self.slip)
        self.cash += q * ep * (1 - self.fee)
        return ep

    def dump(self):
        return {"cash": self.cash, "book": {m: list(v) for m, v in self.book.items()}}

    def load(self, d):
        if d:
            self.cash = float(d.get("cash", self.cash))
            self.book = {m: tuple(v) for m, v in d.get("book", {}).items()}

    def reset(self, cash):
        self.cash = float(cash)
        self.book = {}


class LiveBroker:
    """실제 주문. 체결 수량·평단은 거래소 잔고를 다시 읽어 확인해요."""

    live = True

    def __init__(self, ex):
        self.ex = ex

    @staticmethod
    def _coin(market):
        return market.split("-", 1)[1]

    def free_krw(self):
        return self.ex.balances().get("KRW", (0.0, 0.0))[0]

    def held_qty(self):
        return {c: q for c, (q, _) in self.ex.balances().items() if c != "KRW" and q > 0}

    def buy(self, market, krw, price):
        coin = self._coin(market)
        before = self.ex.balances().get(coin, (0.0, 0.0))[0]
        self.ex.buy_market(market, krw)
        for _ in range(10):
            time.sleep(0.6)
            q, avg = self.ex.balances().get(coin, (0.0, 0.0))
            if q > before * (1 + 1e-7) + 1e-12:
                return q, (avg if avg > 0 else price)
        raise ExchangeError("매수 주문은 접수됐지만 체결을 확인하지 못했어요. 거래소 앱에서 직접 확인하세요.")

    def sell_all(self, market, price):
        coin = self._coin(market)
        q = self.ex.balances().get(coin, (0.0, 0.0))[0]
        if q <= 0:
            return price
        self.ex.sell_market(market, floor8(q))
        for _ in range(10):
            time.sleep(0.6)
            rest = self.ex.balances().get(coin, (0.0, 0.0))[0]
            if rest < q * 0.01:
                return price  # 체결가 대용(직전 시세). 실제 체결가는 거래소 내역을 확인하세요.
        raise ExchangeError("매도 주문은 접수됐지만 체결을 확인하지 못했어요. 거래소 앱에서 직접 확인하세요.")
