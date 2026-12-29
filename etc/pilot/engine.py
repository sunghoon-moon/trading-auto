"""자동매매 엔진.

흐름(한 사이클 = 1회 매매):
  종목 스캔 → 1차 진입(자산의 base%) → 익절  또는
  1차 진입 → 하락 시 물타기(같은 금액, 합계 max% 이내) → 손절선·익절선 재설정 → 익절/손절
하루 사이클 수는 설정(3~20회)으로 제한하고, 거래당·일일 손실 한도를 넘지 않게 막아요.
"""
import copy
import hashlib
import json
import logging
import os
import threading
import time
from collections import deque
from datetime import date
from logging.handlers import RotatingFileHandler

from broker import LiveBroker, PaperBroker
from exchanges import EXCHANGES, ExchangeError, MIN_ORDER_KRW
from strategy import PROFILES, after_add_levels, analyze, entry_levels, stop_pct_for

DEFAULT_CFG = {
    "max_trades_per_day": 6,
    "base_weight_pct": 10.0,
    "max_weight_pct": 20.0,
    "max_positions": 3,
    "max_loss_per_trade_pct": 8.0,
    "min_rr": 0.5,
    "daily_loss_limit_pct": 5.0,
    "max_hold_minutes": 720,
    "min_score": 65,
    "universe_size": 50,
    "profile": "balanced",
    "fee_pct": None,
    "paper_krw": 1_000_000,
    "paused": False,
    "cfg_ver": 2,
}
LIMITS = {
    "max_trades_per_day": (3, 20, int),
    "base_weight_pct": (2.0, 15.0, float),
    "max_weight_pct": (4.0, 30.0, float),
    "max_positions": (1, 10, int),
    "max_loss_per_trade_pct": (2.0, 30.0, float),
    "min_rr": (0.2, 2.0, float),
    "daily_loss_limit_pct": (1.0, 30.0, float),
    "max_hold_minutes": (30, 1440, int),
    "min_score": (40, 90, int),
    "universe_size": (5, 100, int),
    "fee_pct": (0.0, 1.0, float),
}
LABELS = {
    "max_trades_per_day": "하루 매매 횟수", "base_weight_pct": "첫 진입 비중",
    "max_weight_pct": "최대 비중", "max_loss_per_trade_pct": "거래당 최대 손실", "max_positions": "동시 보유 종목 수", "min_rr": "최소 손익비",
    "daily_loss_limit_pct": "일일 손실 한도", "max_hold_minutes": "최대 보유 시간",
    "min_score": "최소 진입 점수", "universe_size": "스캔 종목 수", "fee_pct": "수수료",
}
DEFAULT_STATE = {"day": "", "today_count": 0, "today_pnl": 0.0, "day_start_equity": None,
                 "halt_reason": None, "positions": {}, "paper": None}

REASON_TEXT = {"tp": "익절", "stop": "손절", "time": "시간 종료", "manual": "수동 청산"}


class Engine:
    def __init__(self, data_dir, exchange_name="upbit", live=False, exchange=None, config_dir=None):
        self.dir = data_dir                      # 상태·기록·로그 (거래소/모드별)
        self.cfg_dir = config_dir or data_dir    # 설정 (계정 전체에서 공유)
        os.makedirs(self.dir, exist_ok=True)
        os.makedirs(self.cfg_dir, exist_ok=True)
        self.lock = threading.RLock()
        self.logs = deque(maxlen=300)
        self._setup_file_log()
        self.live = live
        self.ex = exchange or EXCHANGES[exchange_name](need_auth=live)
        self.demo = self.ex.name == "demo"
        self.cfg = {**DEFAULT_CFG, **self._load("config.json", {}, self.cfg_dir)}
        loaded_cfg = self._load("config.json", {}, self.cfg_dir)
        if loaded_cfg and loaded_cfg.get("cfg_ver", 1) < 2:   # 예전 기본값(손실 1.2%, 스캔 15종목)을 새 기준으로 올려요
            for k in ("max_loss_per_trade_pct", "daily_loss_limit_pct", "universe_size", "max_hold_minutes"):
                self.cfg[k] = DEFAULT_CFG[k]
            self.cfg["cfg_ver"] = 2
            self._save_cfg()
        self.state = {**copy.deepcopy(DEFAULT_STATE), **self._load("state.json", {})}
        old = self.state.pop("pos", None)
        if old and not self.state.get("positions"):
            self.state["positions"] = {old["market"]: old}
        if not isinstance(self.state.get("positions"), dict):
            self.state["positions"] = {}
        self.chart_cache = {}
        self.trades = self._load("trades.json", [])
        self.tick_sec, self.scan_sec = (2, 15) if self.demo else (5, 60)
        self.cool_win, self.cool_loss = (20, 60) if self.demo else (120, 600)

        self.broker = LiveBroker(self.ex) if live else PaperBroker(self.fee_rate(), self.cfg["paper_krw"])
        if not live:
            self.broker.load(self.state.get("paper"))
        self.status = ("starting", "시작하는 중")
        self.last_scan = 0.0
        self.cooldown_until = 0.0
        self.scan = {"ts": 0, "rows": [], "note": ""}
        self.equity = 0.0
        self.free = 0.0
        self.err_count = 0
        self.last_error = ""
        self._last_err_log = ("", 0.0)
        self.close_req = set()
        self._markets = ([], 0.0)
        self._stop = threading.Event()
        self._thread = None
        self._reconcile()

    # ───────── 유틸 ─────────
    def _setup_file_log(self):
        # 엔진(=사용자·거래소·모드)마다 로그 파일을 따로 써요
        key = hashlib.md5(os.path.abspath(self.dir).encode()).hexdigest()[:10]
        self.logger = logging.getLogger("pilot." + key)
        if not self.logger.handlers:
            self.logger.setLevel(logging.INFO)
            self.logger.propagate = False
            h = RotatingFileHandler(os.path.join(self.dir, "pilot.log"), maxBytes=1_000_000,
                                    backupCount=2, encoding="utf-8")
            h.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
            self.logger.addHandler(h)

    def _load(self, name, default, base=None):
        try:
            with open(os.path.join(base or self.dir, name), encoding="utf-8") as f:
                return json.load(f)
        except (OSError, ValueError):
            return default

    def _save_cfg(self):
        self._save_json("config.json", self.cfg, self.cfg_dir)

    def _save_json(self, name, obj, base=None):
        path = os.path.join(base or self.dir, name)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False)
        os.replace(tmp, path)

    def _save(self):
        if not self.live:
            self.state["paper"] = self.broker.dump()
        self._save_json("state.json", self.state)

    def _log(self, level, msg):
        self.logs.append({"t": time.time(), "lv": level, "msg": msg})
        getattr(self.logger, "warning" if level == "warn" else
                "error" if level == "error" else "info")(msg)

    def _log_err(self, msg):
        last_msg, last_t = self._last_err_log
        if msg != last_msg or time.time() - last_t > 60:
            self._log("warn", msg)
            self._last_err_log = (msg, time.time())

    def _set_status(self, code, text):
        self.status = (code, text)

    def fee_rate(self):
        pct = self.cfg.get("fee_pct")
        return (self.ex.fee_pct_default if pct is None else pct) / 100

    def _price(self, market):
        t = self.ex.tickers([market])
        if market not in t:
            raise ExchangeError(f"{market} 시세를 가져오지 못했어요")
        return t[market]["price"]

    def _krw_markets(self):
        mk, ts = self._markets
        if not mk or time.time() - ts > 3600:
            mk = self.ex.krw_markets()
            self._markets = (mk, time.time())
        return mk

    # ───────── 설정 ─────────
    def update_config(self, patch):
        if not isinstance(patch, dict):
            raise ValueError("잘못된 요청이에요")
        new = dict(self.cfg)
        for k, v in patch.items():
            if k == "paused":
                new[k] = bool(v)
            elif k == "profile":
                if v not in PROFILES:
                    raise ValueError("알 수 없는 전략 성향이에요")
                new[k] = v
            elif k == "fee_pct" and v in (None, ""):
                new[k] = None
            elif k in LIMITS:
                lo, hi, typ = LIMITS[k]
                try:
                    val = typ(v)
                except (TypeError, ValueError):
                    raise ValueError(f"{LABELS[k]}: 숫자를 입력하세요") from None
                if not (lo <= val <= hi):
                    raise ValueError(f"{LABELS[k]}: {lo}~{hi} 사이여야 해요")
                new[k] = val
            else:
                raise ValueError(f"변경할 수 없는 항목이에요: {k}")
        if new["max_weight_pct"] < new["base_weight_pct"]:
            raise ValueError("최대 비중은 첫 진입 비중 이상이어야 해요")
        with self.lock:
            changed = [LABELS.get(k, k) for k in new if new[k] != self.cfg.get(k) and k != "paused"]
            if new["paused"] != self.cfg["paused"]:
                self._log("info", "자동매매를 일시정지했어요" if new["paused"] else "자동매매를 재개했어요")
            self.cfg = new
            self._save_cfg()
            if not self.live:
                self.broker.fee = self.fee_rate()
            if changed:
                self._log("info", "설정 변경: " + ", ".join(changed))
        return dict(new)

    def reset_paper(self, krw):
        if self.live:
            raise ValueError("실거래 모드에서는 사용할 수 없어요")
        krw = float(krw)
        if not (100_000 <= krw <= 1_000_000_000):
            raise ValueError("모의 자산은 10만원~10억원 사이여야 해요")
        with self.lock:
            if self.state["positions"]:
                self._log("warn", f"모의 계좌 초기화로 보유 {len(self.state['positions'])}종목을 정리했어요(가상 자산)")
                self.state["positions"] = {}
                self.close_req.clear()
            self.broker.reset(krw)
            self.cfg["paper_krw"] = krw
            self._save_cfg()
            self.state.update(today_count=0, today_pnl=0.0, day_start_equity=krw, halt_reason=None)
            self.trades = []
            self._save_json("trades.json", self.trades)
            self._save()
            self.equity = self.free = krw
            self._log("info", f"모의 계좌를 {krw:,.0f}원으로 초기화했어요")

    def close_now(self, market=None):
        """market이 없으면 보유 종목 전부, 있으면 그 종목만 다음 틱에 시장가로 정리해요."""
        with self.lock:
            pos = self.state["positions"]
            if market:
                if market not in pos:
                    return False
                self.close_req.add(market)
                return True
            if not pos:
                return False
            self.close_req.update(pos)
            return True

    # ───────── 시작/정지 ─────────
    def start(self):
        if self._thread and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name="pilot-engine", daemon=True)
        self._thread.start()
        self._log("info", f"엔진 시작 · {self.ex.name} · {'실거래' if self.live else '모의'}")

    def stop(self, wait=0):
        self._stop.set()
        if wait and self._thread and self._thread is not threading.current_thread():
            self._thread.join(timeout=wait)

    @property
    def alive(self):
        return bool(self._thread and self._thread.is_alive())

    def _reconcile(self):
        """실거래 재시작 시 저장된 포지션이 거래소 잔고와 맞는지 확인해요."""
        if not (self.live and self.state["positions"]):
            return
        try:
            bal = self.ex.balances()
        except ExchangeError as e:
            self._log("warn", f"포지션 확인 실패: {e}")
            return
        for m, pos in list(self.state["positions"].items()):
            if bal.get(pos["coin"], (0.0, 0.0))[0] < pos["qty"] * 0.5:
                self._log("error", f"저장된 {m} 포지션이 거래소 잔고와 달라 초기화하고 일시정지해요. 직접 확인하세요.")
                del self.state["positions"][m]
                self.cfg["paused"] = True
                self._save_cfg()
                self._save()

    def _loop(self):
        while not self._stop.is_set():
            t0 = time.time()
            try:
                self._tick()
                self.err_count = 0
            except ExchangeError as e:
                self.err_count += 1
                self.last_error = str(e)
                self._log_err(f"거래소 오류: {e}")
                if self.err_count >= 5:
                    self._set_status("error", "거래소 연결 오류 · 재시도 중")
            except Exception as e:  # noqa: BLE001 — 엔진은 죽지 않고 계속 돌아야 해요
                self.err_count += 1
                self.last_error = repr(e)
                self.logger.exception("tick error")
                self._log_err(f"내부 오류: {e!r}")
            self._stop.wait(max(0.5, self.tick_sec - (time.time() - t0)))

    # ───────── 한 틱 ─────────
    def _tick(self):
        with self.lock:
            self._roll_day()
        if self.state["positions"]:
            self._manage_positions()
        self._maybe_enter()
        self._refresh_equity()

    def _roll_day(self):
        today = date.today().isoformat()
        st = self.state
        if st["day"] != today:
            st.update(day=today, today_count=0, today_pnl=0.0, halt_reason=None)
            st["day_start_equity"] = self._equity_now()
            self._save()
            self._log("info", f"새 거래일 {today} · 시작 자산 {st['day_start_equity']:,.0f}원")
        elif st["day_start_equity"] is None:
            st["day_start_equity"] = self._equity_now()

    def _equity_now(self):
        free = self.broker.free_krw()
        val = sum(p["qty"] * (p.get("last_price") or p["avg"]) for p in self.state["positions"].values())
        return free + val

    def _refresh_equity(self):
        try:
            self.free = self.broker.free_krw()
            self.equity = self._equity_now()
        except ExchangeError:
            pass

    # ───────── 진입 ─────────
    def _maybe_enter(self):
        cfg, st = self.cfg, self.state
        holding = len(st["positions"])
        quiet = holding > 0          # 보유 중에는 상태 문구를 '보유 중'으로 유지해요
        if holding >= cfg["max_positions"]:
            return
        def block(code, text):
            if not quiet:
                self._set_status(code, text)
        if cfg["paused"]:
            return block("paused", "일시정지 중")
        if st["halt_reason"]:
            return block("halted", st["halt_reason"])
        if st["today_count"] >= cfg["max_trades_per_day"]:
            return block("limit", f"오늘 매매 한도({cfg['max_trades_per_day']}회) 도달 · 내일 재개")
        now = time.time()
        if now < self.cooldown_until:
            return block("cooldown", f"재진입 대기 {int(self.cooldown_until - now)}초")
        if now - self.last_scan < self.scan_sec:
            return
        self.last_scan = now
        if not quiet:
            self._set_status("scanning", "종목 스캔 중…")
        best, rows, note, n = self._scan()
        with self.lock:
            self.scan = {"ts": time.time(), "rows": rows, "note": note or "", "n": n}
        if not best:
            return block("scanning", note or "진입 조건을 기다리는 중")
        self._enter(best)

    def _scan(self):
        cfg = self.cfg
        prof = PROFILES[cfg["profile"]]
        fee_rt_pct = self.fee_rate() * 2 * 100
        min_atr = max(0.35, fee_rt_pct * 2.5 / prof["tp1"])  # 익절폭이 왕복 수수료의 2.5배는 되어야 진입
        tick = self.ex.tickers(self._krw_markets())
        ranked = sorted(tick.items(), key=lambda kv: kv[1]["value24h"], reverse=True)
        held = self.broker.held_qty()
        pool = []
        for m, t in ranked:
            if m in self.state["positions"]:
                continue
            if held.get(m.split("-", 1)[1], 0) * t["price"] >= MIN_ORDER_KRW:
                continue  # 이미 직접 보유 중인 코인은 평단이 섞이므로 제외
            pool.append(m)
            if len(pool) >= cfg["universe_size"]:
                break
        try:  # 시장 급락 가드
            btc = self.ex.candles("KRW-BTC", 5, 30)[:-1]
            if len(btc) >= 14:
                chg = (btc[-1]["c"] / btc[-13]["c"] - 1) * 100
                if chg <= -1.5:
                    return None, [], f"BTC 1시간 {chg:.1f}% 급락 · 진입 보류", 0
        except ExchangeError:
            pass
        rows = []
        for m in pool:
            if self._stop.is_set():
                break
            try:
                cs = self.ex.candles(m, 5, 80)
            except ExchangeError:
                continue
            a = analyze(cs[:-1], min_atr, 3.0)
            if a:
                a.update(market=m, price=tick[m]["price"])
                rows.append(a)
        rows.sort(key=lambda r: r["score"], reverse=True)
        best = next((r for r in rows if r["ok"] and r["score"] >= cfg["min_score"]), None)
        for r in rows:
            r["chosen"] = r is best
        if best:
            note = None
        elif rows:
            note = f"기준 {cfg['min_score']}점 이상 종목이 없어요 · 최고 {rows[0]['market']} {rows[0]['score']}점"
        else:
            note = "분석할 수 있는 종목이 없어요"
        return best, rows[:12], note, len(rows)

    def _enter(self, best):
        cfg, st = self.cfg, self.state
        market = best["market"]
        price = self._price(market)
        equity = self._equity_now()
        first_krw = int(equity * cfg["base_weight_pct"] / 100)
        if first_krw < MIN_ORDER_KRW:
            return self._set_status("scanning", f"첫 진입 금액이 최소 주문({MIN_ORDER_KRW:,}원)보다 작아요")
        # 이미 보유한 종목들이 물타기를 해도 현금이 모자라지 않게 남겨 둬요
        reserve = sum(max(min(p["first_krw"], p["equity0"] * cfg["max_weight_pct"] / 100 - p["cost"]), 0)
                      for p in st["positions"].values() if not p["added"] and not p["add_blocked"])
        if self.broker.free_krw() < first_krw + reserve:
            return self._set_status("scanning", "원화 잔고가 부족해요")
        try:
            qty, avg = self.broker.buy(market, first_krw, price)
        except ExchangeError as e:
            return self._fail(f"매수 실패 · 자동매매를 일시정지했어요: {e}")
        prof = PROFILES[cfg["profile"]]
        spct = stop_pct_for(best["atr_pct"], cfg["max_loss_per_trade_pct"])
        lv = entry_levels(avg, best["atr_abs"], prof, spct, cfg["min_rr"])
        pos = {
            "market": market, "coin": market.split("-", 1)[1], "phase": "LONG1",
            "qty": qty, "avg": avg, "p0": avg, "cost": float(first_krw), "first_krw": float(first_krw),
            "equity0": equity, "a_abs": best["atr_abs"], "atr_pct": best["atr_pct"], "score": best["score"],
            "stop_pct": spct,
            "tp": lv["tp"], "stop": lv["stop"], "add_trigger": lv["add_trigger"],
            "add_price": None, "added": False, "add_blocked": False, "rr": None,
            "entered_at": time.time(), "last_price": price, "reasons": best["reasons"],
        }
        with self.lock:
            st["positions"][market] = pos
            st["today_count"] += 1
            self._save()
        self._set_status("holding", f"{len(st['positions'])}종목 보유 중")
        self._log("info", f"진입 {market} {first_krw:,}원 @ {avg:,.4g} · 점수 {best['score']} · "
                          f"익절 {lv['tp']:,.4g} / 물타기 {lv['add_trigger']:,.4g} / 손절 {lv['stop']:,.4g} (-{spct:.1f}%)")

    def _fail(self, msg):
        self.last_error = msg
        self._log("error", msg)
        with self.lock:
            self.cfg["paused"] = True
            self._save_cfg()
        self._set_status("error", msg)

    # ───────── 보유 관리 ─────────
    def _manage_positions(self):
        pos = dict(self.state["positions"])
        tick = self.ex.tickers(list(pos))
        n = len(pos)
        self._set_status("holding", f"{n}종목 보유 중" if n > 1 else f"{next(iter(pos))} 보유 중")
        for m, p in pos.items():
            if m not in tick:
                continue
            self._manage_one(p, tick[m]["price"])

    def _manage_one(self, p, price):
        p["last_price"] = price
        m = p["market"]
        reason = None
        if m in self.close_req or "*" in self.close_req:
            reason = "manual"
        elif price >= p["tp"]:
            reason = "tp"
        elif price <= p["stop"]:
            reason = "stop"
        elif p["phase"] == "LONG1" and p["add_trigger"] and not p["add_blocked"] and price <= p["add_trigger"]:
            return self._add_on(p, price)
        if not reason and time.time() - p["entered_at"] > self.cfg["max_hold_minutes"] * 60:
            reason = "time"
        if reason:
            self._exit(p, reason, price)

    def _add_on(self, p, price):
        cfg = self.cfg
        cap = p["equity0"] * cfg["max_weight_pct"] / 100
        add_krw = int(min(p["first_krw"], cap - p["cost"]))
        if add_krw < MIN_ORDER_KRW or self.broker.free_krw() < add_krw:
            p["add_blocked"] = True
            self._log("warn", f"{p['market']} 물타기 불가(한도/잔고) · 손절선 {p['stop']:,.4g} 유지")
            return
        try:
            qty, avg = self.broker.buy(p["market"], add_krw, price)
        except ExchangeError as e:
            p["add_blocked"] = True
            return self._fail(f"물타기 실패 · 자동매매를 일시정지했어요: {e}")
        prof = PROFILES[cfg["profile"]]
        lv = after_add_levels(avg, p.get("p0", p["avg"]), p["a_abs"], prof, p.get("stop_pct", 5.0),
                              cfg["max_loss_per_trade_pct"], cfg["min_rr"], self.fee_rate())
        with self.lock:
            p.update(phase="LONG2", qty=qty, avg=avg, cost=p["cost"] + add_krw, add_price=price,
                     added=True, stop=lv["stop"], tp=lv["tp"], rr=lv["rr"], add_trigger=None)
            self._save()
        rr_txt = f"{lv['rr']:.2f}" if lv["rr"] else "-"
        self._log("info", f"물타기 {p['market']} {add_krw:,}원 @ {price:,.4g} · 평단 {avg:,.4g} · "
                          f"익절 {lv['tp']:,.4g} / 손절 {lv['stop']:,.4g} · 손익비 {rr_txt}"
                          f"{' (최대 손실률로 손절선 상향)' if lv['tightened'] else ''}")

    def _exit(self, p, reason, price):
        try:
            exit_price = self.broker.sell_all(p["market"], price)
        except ExchangeError as e:
            self._log_err(f"매도 실패(다음 틱에 재시도): {e}")
            return
        proceeds = p["qty"] * exit_price * (1 - self.fee_rate())
        pnl = proceeds - p["cost"]
        rec = {
            "market": p["market"], "opened": p["entered_at"], "closed": time.time(),
            "avg": p["avg"], "exit": exit_price, "qty": p["qty"], "cost": p["cost"],
            "pnl": pnl, "pnl_pct": pnl / p["cost"] * 100, "reason": reason,
            "added": p["added"], "rr": p["rr"],
        }
        with self.lock:
            self.trades.append(rec)
            self.trades = self.trades[-500:]
            self._save_json("trades.json", self.trades)
            self.state["today_pnl"] += pnl
            self.state["positions"].pop(p["market"], None)
            self.close_req.discard(p["market"])
            if not self.state["positions"]:
                self.close_req.clear()
            self._save()
        self.cooldown_until = time.time() + (self.cool_loss if pnl < 0 else self.cool_win)
        self.last_scan = 0.0
        self._log("info", f"청산 {p['market']} · {REASON_TEXT.get(reason, reason)} · "
                          f"{pnl:+,.0f}원 ({rec['pnl_pct']:+.2f}%)")
        self._check_halt()

    def _check_halt(self):
        st, cfg = self.state, self.cfg
        base = st["day_start_equity"] or 0
        if base and st["today_pnl"] <= -base * cfg["daily_loss_limit_pct"] / 100:
            st["halt_reason"] = f"일일 손실 한도(-{cfg['daily_loss_limit_pct']:g}%) 도달 · 내일 자동 재개"
            self._log("warn", st["halt_reason"])
            self._save()

    # ───────── UI용 스냅샷 ─────────
    def chart(self, market, tf):
        """보유 종목 차트용 캔들. 2초 캐시로 거래소 호출을 아껴요."""
        with self.lock:
            p = self.state["positions"].get(market)
            levels = None
            if p:
                levels = {k: p.get(k) for k in ("avg", "tp", "stop", "add_trigger", "add_price", "p0")}
        key = (market, tf)
        hit = self.chart_cache.get(key)
        if not hit or time.time() - hit[0] > 2:
            data = self.ex.candles_tf(market, tf, 200)
            hit = (time.time(), data)
            self.chart_cache[key] = hit
            if len(self.chart_cache) > 60:
                self.chart_cache = {key: hit}
        return {"market": market, "tf": tf, "candles": hit[1], "levels": levels}

    def snapshot(self):
        with self.lock:
            st, cfg = self.state, self.cfg
            fee = self.fee_rate()
            plist = []
            for p in st["positions"].values():
                price = p.get("last_price") or p["avg"]
                value = p["qty"] * price * (1 - fee)
                plist.append({**p, "price": price, "pnl_krw": value - p["cost"],
                              "pnl_pct": (value / p["cost"] - 1) * 100,
                              "held_sec": time.time() - p["entered_at"],
                              "weight_pct": p["cost"] / p["equity0"] * 100})
            plist.sort(key=lambda x: x["entered_at"])
            pos = plist[0] if plist else None
            n = len(self.trades)
            wins = sum(1 for t in self.trades if t["pnl"] > 0)
            base = st["day_start_equity"] or self.equity or 1
            return {
                "server_time": time.time(),
                "mode": "demo" if self.demo else ("live" if self.live else "paper"),
                "exchange": self.ex.name,
                "fee_pct": self.fee_rate() * 100,
                "status": {"code": self.status[0], "text": self.status[1]},
                "paused": cfg["paused"], "halt_reason": st["halt_reason"], "last_error": self.last_error,
                "equity": self.equity, "free_krw": self.free,
                "day": {"count": st["today_count"], "max": cfg["max_trades_per_day"],
                        "pnl": st["today_pnl"], "pnl_pct": st["today_pnl"] / base * 100,
                        "start_equity": st["day_start_equity"]},
                "stats": {"n": n, "wins": wins, "win_rate": (wins / n * 100) if n else 0,
                          "total_pnl": sum(t["pnl"] for t in self.trades),
                          "avg_pnl": (sum(t["pnl"] for t in self.trades) / n) if n else 0},
                "position": pos, "positions": plist,
                "scan": self.scan,
                "trades": self.trades[-60:][::-1],
                "logs": list(self.logs)[-80:][::-1],
                "config": dict(cfg),
                "limits": {k: [v[0], v[1]] for k, v in LIMITS.items()},
                "profiles": {k: dict(v) for k, v in PROFILES.items()},
            }
