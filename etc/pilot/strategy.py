"""지표 계산, 종목 점수화, 익절/손절/물타기 레벨 산출.

모든 기준은 ATR(평균 변동폭)의 배수로 잡아서, 종목마다 변동성에 맞춰 자동으로 달라져요.
(학습된 AI 모델이 아니라 규칙 기반 스코어링이에요.)
"""
from statistics import mean

# tp1: 1차 진입 익절폭 / add: 물타기 트리거 하락폭 / stop: 물타기 가격 아래 손절폭 / tp2: 물타기 후 평단 기준 익절폭
# (모두 ATR 배수). 기본 성향의 물타기 후 손익비(RR)는 약 1.0, 공격적은 약 1.2예요.
PROFILES = {
    "conservative": {"label": "보수적", "tp1": 1.2, "add": 1.2, "stop": 0.5, "tp2": 1.1},
    "balanced": {"label": "기본", "tp1": 1.5, "add": 1.0, "stop": 0.7, "tp2": 1.2},
    "aggressive": {"label": "공격적", "tp1": 2.0, "add": 0.8, "stop": 0.9, "tp2": 1.6},
}


def ema_series(values, n):
    k = 2 / (n + 1)
    out, e = [], None
    for v in values:
        e = v if e is None else v * k + e * (1 - k)
        out.append(e)
    return out


def rsi(closes, n=14):
    if len(closes) < n + 1:
        return None
    gains = losses = 0.0
    for i in range(1, n + 1):
        d = closes[i] - closes[i - 1]
        gains += max(d, 0)
        losses += max(-d, 0)
    ag, al = gains / n, losses / n
    for i in range(n + 1, len(closes)):
        d = closes[i] - closes[i - 1]
        ag = (ag * (n - 1) + max(d, 0)) / n
        al = (al * (n - 1) + max(-d, 0)) / n
    if al == 0:
        return 100.0
    return 100 - 100 / (1 + ag / al)


def atr(candles, n=14):
    trs = []
    for i in range(1, len(candles)):
        h, l, pc = candles[i]["h"], candles[i]["l"], candles[i - 1]["c"]
        trs.append(max(h - l, abs(h - pc), abs(l - pc)))
    if len(trs) < n:
        return None
    a = sum(trs[:n]) / n
    for tr in trs[n:]:
        a = (a * (n - 1) + tr) / n
    return a


def analyze(closed, min_atr_pct, max_atr_pct):
    """마감된 5분봉으로 종목을 0~100점으로 평가해요. 하드 필터를 못 넘으면 ok=False."""
    if len(closed) < 60:
        return None
    closes = [c["c"] for c in closed]
    price = closes[-1]
    e20s, e50s = ema_series(closes, 20), ema_series(closes, 50)
    e20, e50 = e20s[-1], e50s[-1]
    r = rsi(closes, 14)
    a = atr(closed, 14)
    if r is None or not a or price <= 0:
        return None
    atr_pct = a / price * 100
    vols = [c["v"] for c in closed[-21:-1]]
    base = mean(vols) if vols else 0
    vol_ratio = closed[-1]["v"] / base if base > 0 else 0.0

    score, why = 0, []
    if price > e20 > e50:
        score += 30
        why.append("상승 추세 (가격>EMA20>EMA50)")
    elif price > e50:
        score += 10
        why.append("EMA50 위")
    else:
        why.append("추세 약함")
    if e20s[-1] > e20s[-6]:
        score += 10
        why.append("EMA20 우상향")
    if 45 <= r <= 65:
        score += 20
        why.append(f"RSI {r:.0f} 양호")
    elif 65 < r <= 72:
        score += 8
        why.append(f"RSI {r:.0f} 다소 높음")
    elif r > 72:
        score -= 20
        why.append(f"RSI {r:.0f} 과열")
    elif r < 40:
        score -= 10
        why.append(f"RSI {r:.0f} 약세")
    if vol_ratio >= 1.5:
        score += 20
        why.append(f"거래대금 {vol_ratio:.1f}배 급증")
    elif vol_ratio >= 1.0:
        score += 10
    ext = (price - e20) / a
    if 0 <= ext <= 1.2:
        score += 10
        why.append("EMA20 근처 눌림")
    elif ext > 2.5:
        score -= 10
        why.append("단기 과확장")

    ok = True
    if not (min_atr_pct <= atr_pct <= max_atr_pct):
        ok = False
        why.append(f"변동성 {atr_pct:.2f}% (허용 {min_atr_pct:.2f}~{max_atr_pct:.1f}% 밖)")
    else:
        score += 10
    if r > 75:
        ok = False
    return {
        "score": max(0, min(100, score)), "ok": ok, "rsi": round(r, 1),
        "atr_abs": a, "atr_pct": round(atr_pct, 3), "vol_ratio": round(vol_ratio, 2),
        "reasons": why[:5],
    }


MIN_STOP_PCT = 5.0   # 손절 구간은 진입가 대비 최소 -5% 이하부터 잡아요(1차 진입가 기준)


def stop_pct_for(atr_pct, max_loss_pct):
    """변동성에 맞춘 손절폭(%)을 정해요. 최소 5%, 변동성이 크면 더 넓게, 거래당 최대 손실을 넘지 않게."""
    return min(max(atr_pct * 8, MIN_STOP_PCT), max_loss_pct)


def entry_levels(p0, a_abs, prof, stop_pct, min_rr=0.5):
    """1차 진입 직후 레벨. 물타기 구간은 손절폭의 35%(최소 ATR 배수) 아래예요.
    stop은 물타기 전에 급락했을 때 쓰는 비상 손절선이고, 물타기 후 손절선과 같은 가격이에요."""
    add_dist = max(prof["add"] * a_abs, p0 * stop_pct / 100 * 0.35)
    return {
        "tp": p0 + max(prof["tp1"] * a_abs, p0 * stop_pct / 100 * min_rr),   # 손절폭 x 최소 손익비 이상
        "add_trigger": p0 - add_dist,
        "stop": p0 * (1 - stop_pct / 100),
    }


def after_add_levels(avg, p0, a_abs, prof, stop_pct, max_loss_pct, min_rr, fee_rate):
    """물타기 직후 손절/익절. 손절가는 1차 진입가 기준 구간에 두되, 평단 대비 손실이 최대 손실률을 넘으면 당겨요.
    익절은 ATR 기준, 수수료 최소폭, 최소 손익비 중 가장 먼 값이에요."""
    fee_rt = 2 * fee_rate
    stop = p0 * (1 - stop_pct / 100)
    tightened = False
    if (avg - stop) / avg * 100 > max_loss_pct:
        stop = avg * (1 - max_loss_pct / 100)
        tightened = True
    risk = max(avg - stop, 0.0)
    tp = max(avg + prof["tp2"] * a_abs, avg * (1 + fee_rt + 0.002), avg + min_rr * risk)
    rr = (tp - avg) / risk if risk > 0 else None
    return {"stop": stop, "tp": tp, "rr": rr, "tightened": tightened}
