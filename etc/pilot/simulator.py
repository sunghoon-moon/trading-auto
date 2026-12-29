"""가상 시장(데모/테스트용). 네트워크·API 키 없이 UI와 전략 흐름을 체험할 수 있어요.
가격과 종목은 전부 가상이며 실제 시세와 무관합니다."""
import math
import random
import time

from exchanges import ExchangeError


class SimExchange:
    name = "demo"
    fee_pct_default = 0.05

    BASE = {
        "KRW-BTC": 140_000_000, "KRW-ETH": 4_500_000, "KRW-XRP": 3_200, "KRW-SOL": 280_000,
        "KRW-DOGE": 420, "KRW-ADA": 1_100, "KRW-AVAX": 52_000, "KRW-LINK": 28_000,
        "KRW-DOT": 6_800, "KRW-TRX": 450, "KRW-ATOM": 9_500, "KRW-SUI": 4_100,
    }
    EXTRA = ("AAVE ALGO APT ARB AXS BCH BLUR CHZ CRV EGLD ENJ ETC FIL FLOW GALA GRT HBAR ICP IMX INJ "
             "JUP LDO LTC MANA MASK NEAR OP ORCA PEPE QTUM SAND SEI SHIB STX TIA UNI VET WLD XLM ZRX "
             "APE BAT ONT KAVA STG MINA").split()
    BULL = {"KRW-BTC", "KRW-SOL", "KRW-XRP", "KRW-AVAX", "KRW-SUI"}  # 데모에서 신호가 잘 나오도록 상승 패턴 부여

    def __init__(self, seed=7, noise=1.0):
        self.rng = random.Random(seed)
        self.noise = noise
        self.price, self.hist, self.vol24 = {}, {}, {}
        self._last_step = 0.0
        self.BASE = dict(self.BASE)
        for j, c in enumerate(self.EXTRA):          # 스캔 종목 수 50개 이상을 체험할 수 있게 가상 종목을 더해요
            self.BASE[f"KRW-{c}"] = round(self.rng.uniform(80, 90_000), 0)
        self._tfc = {}
        for i, (m, p) in enumerate(self.BASE.items()):
            self.price[m] = float(p)
            self.vol24[m] = 9e11 / (i + 1)
            self.hist[m] = self._bull(p, i) if m in self.BULL else self._random(p)

    def _bull(self, p_end, i, n=80):
        out = []
        prev = None
        for k in range(n):
            close = p_end * (1 - 0.0008 * (n - 1 - k)) * (1 + 0.003 * math.sin(k / 3 + i))
            o = prev if prev is not None else close
            h = max(o, close) * 1.0025
            l = min(o, close) * 0.9975
            v = 1e9 * (1 + 0.2 * math.sin(k)) * (2.0 if k == n - 2 else 1.0)
            out.append({"o": o, "h": h, "l": l, "c": close, "v": v})
            prev = close
        self.price[list(self.BASE)[i]] = out[-1]["c"]
        return out

    def _random(self, p_end, n=80):
        sigma = self.rng.uniform(0.002, 0.007)
        closes = [p_end]
        for _ in range(n - 1):
            closes.append(closes[-1] / (1 + self.rng.gauss(0.0001, sigma)))
        closes.reverse()
        out, prev = [], closes[0]
        for c in closes:
            o = prev
            h = max(o, c) * (1 + abs(self.rng.gauss(0, sigma * 0.5)))
            l = min(o, c) * (1 - abs(self.rng.gauss(0, sigma * 0.5)))
            out.append({"o": o, "h": h, "l": l, "c": c, "v": 1e9 * self.rng.uniform(0.6, 1.4)})
            prev = c
        return out

    # ── 거래소 인터페이스 ──
    def _step(self):
        now = time.time()
        if self.noise <= 0 or now - self._last_step < 1.0:
            return
        self._last_step = now
        for m in self.price:
            self.set_price(m, self.price[m] * (1 + self.rng.gauss(0, 0.0012 * self.noise)))

    def set_price(self, market, price):
        self.price[market] = float(price)
        last = self.hist[market][-1]
        last["c"] = float(price)
        last["h"] = max(last["h"], price)
        last["l"] = min(last["l"], price)

    def krw_markets(self):
        return list(self.BASE)

    def tickers(self, markets):
        self._step()
        return {m: {"price": self.price[m], "value24h": self.vol24[m], "change": 0.0}
                for m in markets if m in self.price}

    def candles(self, market, unit, count):
        return [dict(c) for c in self.hist[market][-count:]]

    TF_MIN = {"5m": 5, "15m": 15, "1h": 60, "4h": 240, "1d": 1440, "1w": 10080}

    def candles_tf(self, market, tf, count=200):
        """데모용 가상 차트. 마지막 캔들은 현재 가상 시세를 따라가요."""
        if tf not in self.TF_MIN:
            raise ExchangeError("지원하지 않는 차트 주기예요")
        if market not in self.price:
            raise ExchangeError("알 수 없는 종목이에요")
        key = (market, tf)
        if key not in self._tfc:
            step = self.TF_MIN[tf] * 60
            now = int(time.time()) // step * step
            rng = random.Random(f"{market}{tf}")
            sigma = 0.004 * math.sqrt(self.TF_MIN[tf] / 5)
            closes = [self.price[market]]
            for _ in range(count - 1):
                closes.append(closes[-1] / (1 + rng.gauss(0.0001, sigma)))
            closes.reverse()
            cs, prev = [], closes[0]
            for k, c in enumerate(closes):
                h = max(prev, c) * (1 + abs(rng.gauss(0, sigma * 0.4)))
                l = min(prev, c) * (1 - abs(rng.gauss(0, sigma * 0.4)))
                cs.append({"t": now - (count - 1 - k) * step, "o": prev, "h": h, "l": l, "c": c,
                           "v": 1e9 * rng.uniform(0.5, 1.5)})
                prev = c
            self._tfc[key] = cs
        cs = self._tfc[key]
        last = cs[-1]
        last["c"] = self.price[market]
        last["h"] = max(last["h"], last["c"])
        last["l"] = min(last["l"], last["c"])
        return [dict(c) for c in cs]

    def balances(self):
        raise ExchangeError("데모 모드에는 실제 계좌가 없어요.")

    buy_market = sell_market = lambda self, *a, **k: (_ for _ in ()).throw(ExchangeError("데모 모드"))
