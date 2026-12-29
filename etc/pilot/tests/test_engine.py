"""엔진 시나리오 테스트 (가상 시장, 네트워크 불필요).  실행: python -m unittest discover -s tests -v"""
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from engine import Engine  # noqa: E402
from simulator import SimExchange  # noqa: E402


def make(tmp, **cfg):
    ex = SimExchange(noise=0)
    eng = Engine(tmp, exchange_name="demo", live=False, exchange=ex)
    cfg.setdefault("max_positions", 1)
    eng.update_config(cfg)
    return eng, ex


def first(eng):
    return next(iter(eng.state["positions"].values()), None)


def ready(eng):
    eng.last_scan = 0
    eng.cooldown_until = 0


class EngineTests(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.tmp = self._td.name

    def tearDown(self):
        self._td.cleanup()

    def enter(self, eng):
        ready(eng)
        eng._tick()
        pos = first(eng)
        self.assertIsNotNone(pos, f"진입 실패: {eng.status} / {eng.scan.get('note')}")
        return pos

    def test_entry_size_is_10_percent(self):
        eng, _ = make(self.tmp)
        pos = self.enter(eng)
        self.assertAlmostEqual(pos["cost"], 100_000, delta=1)
        self.assertEqual(pos["phase"], "LONG1")
        self.assertLess(pos["stop"], pos["add_trigger"])
        self.assertLess(pos["add_trigger"], pos["avg"])
        self.assertGreater(pos["tp"], pos["avg"])

    def test_stop_and_take_profit_are_wide(self):
        eng, _ = make(self.tmp)
        pos = self.enter(eng)
        stop_gap = (pos["p0"] - pos["stop"]) / pos["p0"] * 100
        tp_gap = (pos["tp"] - pos["p0"]) / pos["p0"] * 100
        self.assertGreaterEqual(stop_gap, 4.99)                        # 손절은 진입가 대비 -5% 이하 구간
        self.assertLessEqual(stop_gap, eng.cfg["max_loss_per_trade_pct"] + 0.01)
        self.assertGreaterEqual(tp_gap, stop_gap * eng.cfg["min_rr"] - 0.01)   # 익절도 손익비에 맞게 넓어요

    def test_scans_at_least_50_markets(self):
        eng, _ = make(self.tmp)
        self.assertEqual(eng.cfg["universe_size"], 50)
        ready(eng)
        eng._tick()
        self.assertGreaterEqual(eng.scan["n"], 40)                     # 신호 없는 종목은 분석에서 빠질 수 있어요
        self.assertGreaterEqual(len(eng.ex.krw_markets()), 50)

    def test_multiple_positions_and_individual_close(self):
        eng, ex = make(self.tmp, max_positions=3)
        for _ in range(3):
            ready(eng)
            eng._tick()
        pos = eng.state["positions"]
        self.assertEqual(len(pos), 3)
        self.assertEqual(len({p["market"] for p in pos.values()}), 3)   # 서로 다른 종목
        snap = eng.snapshot()
        self.assertEqual(len(snap["positions"]), 3)
        ready(eng)
        eng._tick()
        self.assertEqual(len(eng.state["positions"]), 3)                # 최대 보유 종목 수를 넘지 않아요
        m = next(iter(pos))
        self.assertTrue(eng.close_now(m))
        eng._tick()
        self.assertNotIn(m, eng.state["positions"])
        self.assertEqual(len(eng.state["positions"]), 2)
        self.assertEqual(eng.trades[-1]["market"], m)

    def test_chart_candles(self):
        eng, _ = make(self.tmp)
        for tf in ("5m", "15m", "1h", "4h", "1d", "1w"):
            c = eng.chart("KRW-LINK", tf)["candles"]
            self.assertGreaterEqual(len(c), 100)
            self.assertLess(c[0]["t"], c[-1]["t"])

    def test_take_profit_without_add(self):
        eng, ex = make(self.tmp)
        pos = self.enter(eng)
        ex.set_price(pos["market"], pos["tp"] * 1.001)
        eng._tick()
        self.assertEqual(eng.state["positions"], {})
        t = eng.trades[-1]
        self.assertEqual(t["reason"], "tp")
        self.assertFalse(t["added"])
        self.assertGreater(t["pnl"], 0)

    def test_add_on_then_take_profit(self):
        eng, ex = make(self.tmp)
        pos = self.enter(eng)
        m, first_cost = pos["market"], pos["cost"]
        ex.set_price(m, pos["add_trigger"] * 0.9995)
        eng._tick()
        p = first(eng)
        self.assertEqual(p["phase"], "LONG2")
        self.assertAlmostEqual(p["cost"], first_cost * 2, delta=1)          # 같은 금액 물타기 → 합계 20%
        self.assertLessEqual(p["cost"], p["equity0"] * 0.20 + 1)
        self.assertLess(p["stop"], p["avg"])
        self.assertGreaterEqual(p["rr"], 0.49)
        ex.set_price(m, p["tp"] * 1.001)
        eng._tick()
        t = eng.trades[-1]
        self.assertEqual((t["reason"], t["added"]), ("tp", True))
        self.assertGreater(t["pnl"], 0)

    def test_add_on_then_stop_loss_is_capped(self):
        eng, ex = make(self.tmp)
        pos = self.enter(eng)
        m = pos["market"]
        ex.set_price(m, pos["add_trigger"] * 0.9995)
        eng._tick()
        p = first(eng)
        ex.set_price(m, p["stop"] * 0.9995)
        eng._tick()
        t = eng.trades[-1]
        self.assertEqual(t["reason"], "stop")
        self.assertLess(t["pnl"], 0)
        self.assertGreater(t["pnl_pct"], -eng.cfg["max_loss_per_trade_pct"] - 0.5)   # 평단 대비 최대 손실률 이내
        self.assertGreater(eng.cooldown_until, 0)

    def test_emergency_stop_before_add_skips_add(self):
        eng, ex = make(self.tmp)
        pos = self.enter(eng)
        ex.set_price(pos["market"], pos["stop"] * 0.999)               # 갭 하락: 물타기 없이 바로 손절
        eng._tick()
        t = eng.trades[-1]
        self.assertEqual((t["reason"], t["added"]), ("stop", False))

    def test_daily_trade_limit(self):
        eng, ex = make(self.tmp, max_trades_per_day=3)
        for i in range(3):
            pos = self.enter(eng)
            ex.set_price(pos["market"], pos["tp"] * 1.001)
            eng._tick()
            ex.set_price(pos["market"], pos["avg"])                    # 다음 사이클을 위해 가격 복귀
            ex.hist[pos["market"]] = SimExchange(noise=0).hist[pos["market"]]
        self.assertEqual(eng.state["today_count"], 3)
        ready(eng)
        eng._tick()
        self.assertEqual(eng.state["positions"], {})
        self.assertEqual(eng.status[0], "limit")

    def test_time_stop(self):
        eng, _ = make(self.tmp)
        self.enter(eng)
        first(eng)["entered_at"] -= 721 * 60
        eng._tick()
        self.assertEqual(eng.trades[-1]["reason"], "time")

    def test_manual_close(self):
        eng, _ = make(self.tmp)
        self.enter(eng)
        self.assertTrue(eng.close_now())
        eng._tick()
        self.assertEqual(eng.trades[-1]["reason"], "manual")

    def test_daily_loss_halt(self):
        eng, _ = make(self.tmp)
        eng._roll_day()                                                 # 거래일 초기화(진입은 하지 않음)
        eng.state["today_pnl"] = -eng.state["day_start_equity"] * 0.05
        eng._check_halt()
        self.assertIsNotNone(eng.state["halt_reason"])
        ready(eng)
        eng._tick()
        self.assertEqual(eng.state["positions"], {})
        self.assertEqual(eng.status[0], "halted")

    def test_config_validation(self):
        eng, _ = make(self.tmp)
        for bad in (2, 21, "abc"):
            with self.assertRaises(ValueError):
                eng.update_config({"max_trades_per_day": bad})
        self.assertEqual(eng.update_config({"max_trades_per_day": 3})["max_trades_per_day"], 3)
        self.assertEqual(eng.update_config({"max_trades_per_day": 20})["max_trades_per_day"], 20)
        with self.assertRaises(ValueError):
            eng.update_config({"base_weight_pct": 12, "max_weight_pct": 8})
        with self.assertRaises(ValueError):
            eng.update_config({"live": True})                           # 실거래 전환은 설정으로 불가

    def test_position_survives_restart(self):
        eng, _ = make(self.tmp)
        pos = self.enter(eng)
        eng2, _ = make(self.tmp)
        self.assertEqual(first(eng2)["market"], pos["market"])
        self.assertAlmostEqual(eng2.broker.cash, eng.broker.cash, places=2)

    def test_snapshot_is_json_serializable(self):
        import json
        eng, _ = make(self.tmp)
        self.enter(eng)
        eng._tick()
        json.dumps(eng.snapshot())


if __name__ == "__main__":
    unittest.main()
