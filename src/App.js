import './App.css';
import { useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import BuyShots from './BuyShots';
import FitScale from './FitScale';
import { captureElement } from './capture';
import ScreenshotImport from './ScreenshotImport';
import useSyncedRecords, { describeSync } from './useSyncedRecords';
import { MAX_RECORDS, isValidRecord, normalizeRecords } from './recordsStore';

const NAV = [
  { key: 'create', label: '신규 생성', path: '/create' },
  { key: 'records', label: '생성 기록·최신화', path: '/records' },
  { key: 'buy', label: '매수 자료 생성', path: '/buy' },
];

/** 현재 주소에 맞는 탭 (알 수 없는 주소는 신규 생성) */
function tabFromPath(pathname) {
  const found = NAV.find((n) => pathname === n.path || pathname === `${n.path}/`);
  return found ? found.key : 'create';
}

const SYNC_SHORT = {
  off: '동기화 꺼짐',
  syncing: '동기화 중',
  ok: '동기화됨',
  offline: '오프라인',
  auth: '인증 필요',
  nopass: '서버 설정 필요',
};

const HOLDINGS_FONT_DEFAULT = 32;
const HOLDINGS_FONT_MIN = 18;
const LEFT_PAD_RATIO = 0.03;
function formatDateTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleString('ko-KR', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function calcRate(buy, price) {
  return ((price - buy) / buy) * 100;
}

function formatWithCommas(value) {
  if (value === '' || value === null || value === undefined) return '';
  const [int, decimal] = String(value).split('.');
  const formattedInt = int ? Number(int).toLocaleString('ko-KR') : '0';
  return decimal !== undefined ? `${formattedInt}.${decimal}` : formattedInt;
}

/** 업비트 매수평균가 구간별 소수점 최대 자릿수 */
function getAvgPriceDecimals(price) {
  if (price >= 10000) return 0;
  if (price >= 100) return 1;
  if (price >= 10) return 2;
  if (price >= 1) return 3;
  if (price >= 0.1) return 4;
  if (price >= 0.01) return 5;
  if (price >= 0.001) return 6;
  if (price >= 0.0001) return 7;
  return 8;
}

function formatAvgPrice(price) {
  if (!Number.isFinite(price)) return '';
  const decimals = getAvgPriceDecimals(price);
  return formatWithCommas(price.toFixed(decimals));
}

function formatIntegerKrw(value) {
  if (!Number.isFinite(value)) return '';
  const rounded = Math.round(value);
  if (rounded === 0) return '0';
  return rounded.toLocaleString('ko-KR');
}

/** 3000만 이상 ~ 6000만 미만, 끝자리 0이 과도하지 않은 금액 */
function randomBuyAmount() {
  const min = 30000000;
  const max = 59999999;
  let amount = Math.floor(Math.random() * (max - min + 1)) + min;

  // 0000 이상으로 끝나면 끝자리 흔들기
  if (amount % 10000 === 0) {
    amount += Math.floor(Math.random() * 8999) + 1001;
    if (amount > max) amount -= 10000;
    if (amount < min) amount += 10000;
  }

  return amount;
}

function onlyNumber(setter) {
  return (e) => {
    const v = e.target.value;
    if (!/^\d*\.?\d*$/.test(v)) return;
    setter(v);
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function App() {
  const [coinName, setCoinName] = useState('');
  const [ticker, setTicker] = useState('');
  const [buyPrice, setBuyPrice] = useState('');
  const [takeProfit, setTakeProfit] = useState('');
  const [target1, setTarget1] = useState('');
  const [target2, setTarget2] = useState('');
  const [target3, setTarget3] = useState('');

  const [markets, setMarkets] = useState([]);
  const [showSuggest, setShowSuggest] = useState(false);
  const [status, setStatus] = useState('');
  const [generating, setGenerating] = useState(false);

  // 기록 / 최신화
  // 탭은 주소(/create, /records, /buy)와 함께 바뀐다. 새로고침해도 같은 탭이 유지된다.
  const [tab, setTabState] = useState(() => tabFromPath(window.location.pathname));
  const { records, sync, addRecords, updateRecord, removeRecord, importRecords, syncNow } =
    useSyncedRecords();
  const [selectedId, setSelectedId] = useState('');
  const [currentPrice, setCurrentPrice] = useState('');
  const importRef = useRef(null);
  const refreshRef = useRef(null);
  const [menuOpen, setMenuOpen] = useState(false);

  // 캡처용 표시 값
  const [option01, setOption01] = useState('');
  const [option02, setOption02] = useState('');
  const [option03, setOption03] = useState(''); // 평가손익
  const [option04, setOption04] = useState(''); // 수익률
  const [option05, setOption05] = useState(''); // 보유수량
  const [option06, setOption06] = useState(''); // 매수평균가
  const [option07, setOption07] = useState(''); // 평가금액
  const [option08, setOption08] = useState(''); // 매수금액
  const [option09, setOption09] = useState(HOLDINGS_FONT_DEFAULT);

  const suggestRef = useRef(null);

  // 모바일 사이드 메뉴: 열려 있으면 본문 스크롤 잠금, Esc 로 닫기
  useEffect(() => {
    document.body.classList.toggle('adm-menu-open', menuOpen);
    return () => document.body.classList.remove('adm-menu-open');
  }, [menuOpen]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  // 화면이 좁아 세로로 쌓인 경우, 종목을 선택하면 현재가 입력 영역으로 이동
  useEffect(() => {
    if (!selectedId || !refreshRef.current) return;
    if (window.matchMedia('(max-width: 1100px)').matches) {
      refreshRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [selectedId]);

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        const endpoints = [
          'https://api.upbit.com/v1/market/all?isDetails=true',
          '/api/upbit/market/all?isDetails=true',
        ];

        let data = null;
        for (const url of endpoints) {
          try {
            const res = await fetch(url);
            if (!res.ok) continue;
            data = await res.json();
            break;
          } catch (_) {
            // 다음 엔드포인트 시도
          }
        }
        if (!data) throw new Error('업비트 종목 조회 실패');
        if (cancelled) return;

        const krw = data
          .filter((m) => m.market.startsWith('KRW-'))
          .map((m) => ({
            market: m.market,
            koreanName: m.korean_name,
            englishName: m.english_name,
            ticker: m.market.replace('KRW-', ''),
            // 유의종목 / 주의 항목 하나라도 켜진 종목 (매수 자료의 '위' 배지 자동 판별용)
            warning: Boolean(m.market_event && m.market_event.warning),
            caution: Boolean(
              m.market_event &&
                m.market_event.caution &&
                Object.values(m.market_event.caution).some(Boolean)
            ),
          }));
        setMarkets(krw);
      } catch (err) {
        console.error(err);
        if (!cancelled) setStatus('업비트 종목 목록을 불러오지 못했습니다. 티커는 수동 입력하세요.');
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const onDocClick = (e) => {
      if (suggestRef.current && !suggestRef.current.contains(e.target)) {
        setShowSuggest(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  const filtered = useMemo(() => {
    const q = coinName.trim().toLowerCase();
    if (!q || markets.length === 0) return [];
    return markets
      .filter(
        (m) =>
          m.koreanName.toLowerCase().includes(q) ||
          m.ticker.toLowerCase().includes(q) ||
          m.englishName.toLowerCase().includes(q)
      )
      .slice(0, 12);
  }, [coinName, markets]);

  const handleCoinChange = (e) => {
    const v = e.target.value;
    setCoinName(v);
    setShowSuggest(true);

    const exact = markets.find(
      (m) =>
        m.koreanName === v ||
        m.ticker.toLowerCase() === v.trim().toLowerCase()
    );
    if (exact) {
      setTicker(exact.ticker);
      setCoinName(exact.koreanName);
    }
  };

  const pickCoin = (m) => {
    setCoinName(m.koreanName);
    setTicker(m.ticker);
    setShowSuggest(false);
  };

  const fitHoldingsFont = async () => {
    const captureEl = document.getElementById('capture');
    const holdingsEl = document.querySelector('.option05');
    if (!captureEl || !holdingsEl) return HOLDINGS_FONT_DEFAULT;

    let size = HOLDINGS_FONT_DEFAULT;
    flushSync(() => setOption09(size));
    await sleep(16);

    // 화면에서 축소(FitScale)돼 있어도 원래 크기 기준으로 비교한다.
    const scaleOf = () => {
      const w = captureEl.offsetWidth;
      return w > 0 ? captureEl.getBoundingClientRect().width / w : 1;
    };

    while (size > HOLDINGS_FONT_MIN) {
      const scale = scaleOf();
      const captureRect = captureEl.getBoundingClientRect();
      const leftLimit = captureRect.left + captureRect.width * LEFT_PAD_RATIO;
      const left = holdingsEl.getBoundingClientRect().left;
      if (left >= leftLimit - 0.5 * scale) break;
      const next = size - 1;
      size = next;
      flushSync(() => setOption09(next));
      await sleep(16);
    }

    return size;
  };

  const captureOnce = (filename) => captureElement(document.getElementById('capture'), filename);

  const applySnapshot = ({
    name,
    symbol,
    avgPriceText,
    buyAmountText,
    holdingsText,
    rateText,
    evalAmountText,
    pnlText,
  }) => {
    flushSync(() => {
      setOption01(name);
      setOption02(symbol);
      setOption06(avgPriceText);
      setOption08(buyAmountText);
      setOption05(holdingsText);
      setOption04(rateText);
      setOption07(evalAmountText);
      setOption03(pnlText);
      setOption09(HOLDINGS_FONT_DEFAULT);
    });
  };

  // 보유수량은 매수 시점에 고정된 값을 받아 계산 (현재가 최신화에도 동일 사용)
  const buildCalc = (buy, target, amount, holdings = amount / buy) => {
    const holdingsText = holdings.toFixed(8);
    const rate = calcRate(buy, target);
    const evalAmount = holdings * target;
    const pnl = evalAmount - amount;

    return {
      holdingsText,
      rateText: rate.toFixed(2),
      evalAmountText: formatIntegerKrw(evalAmount),
      pnlText: formatIntegerKrw(pnl),
      buyAmountText: formatIntegerKrw(amount),
      avgPriceText: formatAvgPrice(buy),
    };
  };

  const handleGenerate = async () => {
    const buy = Number(buyPrice);
    const tp = Number(takeProfit);
    const t1 = Number(target1);
    const t2 = target2.trim() === '' ? null : Number(target2);
    const t3 = target3.trim() === '' ? null : Number(target3);
    const name = coinName.trim();
    const symbol = ticker.trim().toUpperCase();

    if (!name || !symbol) {
      setStatus('코인명과 티커를 확인해 주세요.');
      return;
    }
    if (!Number.isFinite(buy) || buy <= 0) {
      setStatus('매수가를 올바르게 입력해 주세요.');
      return;
    }
    if (!Number.isFinite(tp) || tp <= 0) {
      setStatus('자율 익절가를 올바르게 입력해 주세요.');
      return;
    }
    if (!Number.isFinite(t1) || t1 <= 0) {
      setStatus('1차 목표가를 올바르게 입력해 주세요.');
      return;
    }
    if (t2 !== null && (!Number.isFinite(t2) || t2 <= 0)) {
      setStatus('2차 목표가를 올바르게 입력해 주세요.');
      return;
    }
    if (t3 !== null && (!Number.isFinite(t3) || t3 <= 0)) {
      setStatus('3차 목표가를 올바르게 입력해 주세요.');
      return;
    }

    const jobs = [
      { label: '자율익절', price: tp },
      { label: '1차목표', price: t1 },
    ];
    if (t2 !== null) jobs.push({ label: '2차목표', price: t2 });
    if (t3 !== null) jobs.push({ label: '3차목표', price: t3 });

    setGenerating(true);
    setStatus('이미지 생성 중…');

    try {
      const amount = randomBuyAmount();
      const holdings = amount / buy;
      const safeName = name.replace(/[\\/:*?"<>|]/g, '_');

      // 기록 저장 (매수금액·보유수량 고정)
      addRecords([
        {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          createdAt: new Date().toISOString(),
          coinName: name,
          ticker: symbol,
          buyPrice: buy,
          takeProfit: tp,
          target1: t1,
          target2: t2,
          target3: t3,
          buyAmount: amount,
          holdings,
          lastCurrentPrice: null,
          updatedAt: null,
        },
      ]);

      for (let i = 0; i < jobs.length; i += 1) {
        const job = jobs[i];
        const calc = buildCalc(buy, job.price, amount, holdings);
        applySnapshot({
          name,
          symbol,
          ...calc,
        });
        await fitHoldingsFont();
        await captureOnce(`${safeName}_${job.label}.png`);
        if (i < jobs.length - 1) await sleep(300);
      }

      setStatus(
        `완료 — 매수금액 ${formatIntegerKrw(amount)}원 기준, 이미지 ${jobs.length}장 저장됨`
      );
    } catch (err) {
      console.error(err);
      setStatus('이미지 생성 중 오류가 발생했습니다.');
    } finally {
      setGenerating(false);
    }
  };

  const selectedRecord = records.find((r) => r.id === selectedId) || null;

  const handleSelectRecord = (record) => {
    setSelectedId(record.id);
    setCurrentPrice(
      record.lastCurrentPrice !== null && record.lastCurrentPrice !== undefined
        ? String(record.lastCurrentPrice)
        : ''
    );
    setStatus(`${record.coinName} 선택됨 — 현재가를 입력하세요.`);
  };

  const handleDeleteRecord = (record) => {
    if (!window.confirm(`${record.coinName} 기록을 삭제할까요?`)) return;
    removeRecord(record.id);
    if (selectedId === record.id) {
      setSelectedId('');
      setCurrentPrice('');
    }
  };

  const handleAddRecord = (record) => {
    addRecords([record]);
  };

  const runRefresh = async (saveImage) => {
    if (!selectedRecord) {
      setStatus('목록에서 종목을 먼저 선택해 주세요.');
      return;
    }
    const price = Number(currentPrice);
    if (!Number.isFinite(price) || price <= 0) {
      setStatus('현재가를 올바르게 입력해 주세요.');
      return;
    }

    setGenerating(true);
    try {
      const calc = buildCalc(
        selectedRecord.buyPrice,
        price,
        selectedRecord.buyAmount,
        selectedRecord.holdings
      );
      applySnapshot({
        name: selectedRecord.coinName,
        symbol: selectedRecord.ticker,
        ...calc,
      });
      await fitHoldingsFont();

      if (!saveImage) {
        setStatus('미리보기 갱신됨 (저장·기록 반영 안 됨)');
        return;
      }

      const safeName = selectedRecord.coinName.replace(/[\\/:*?"<>|]/g, '_');
      await captureOnce(`${safeName}_현재가.png`);

      updateRecord(selectedRecord.id, {
        lastCurrentPrice: price,
        updatedAt: new Date().toISOString(),
      });
      setStatus(`${selectedRecord.coinName} 현재가 반영 후 이미지 저장 완료`);
    } catch (err) {
      console.error(err);
      setStatus('최신화 중 오류가 발생했습니다.');
    } finally {
      setGenerating(false);
    }
  };

  const handleExport = () => {
    const blob = new Blob([JSON.stringify(records, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    link.href = url;
    link.download = `trading-records_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.json`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const handleImport = async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;

    try {
      const parsed = JSON.parse(await file.text());
      if (!Array.isArray(parsed)) throw new Error('형식 오류');
      const valid = normalizeRecords(parsed.filter(isValidRecord));
      if (valid.length === 0) throw new Error('유효한 기록 없음');

      importRecords(valid); // 같은 id는 가져온 값으로 덮어씀
      setStatus(`기록 ${valid.length}건을 가져왔습니다.`);
    } catch (err) {
      console.error(err);
      setStatus('가져오기 실패: 올바른 기록 JSON 파일이 아닙니다.');
    }
  };

  const isDown = String(option04).startsWith('-');

  const setTab = (key) => {
    const item = NAV.find((n) => n.key === key);
    if (item && window.location.pathname !== item.path) {
      window.history.pushState(null, '', item.path);
    }
    setTabState(key);
  };

  // 뒤로/앞으로 가기 버튼으로 탭이 함께 바뀌도록
  useEffect(() => {
    const onPop = () => setTabState(tabFromPath(window.location.pathname));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // 처음 주소가 "/" 이거나 알 수 없는 주소면 /create 로 맞춘다
  useEffect(() => {
    const expected = NAV.find((n) => n.key === tab).path;
    if (window.location.pathname !== expected) {
      window.history.replaceState(null, '', expected);
    }
    // 최초 1회만 맞춘다
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectTab = (key) => {
    setTab(key);
    setStatus('');
    setMenuOpen(false);
    window.scrollTo(0, 0);
  };

  const preview = (
    <section className="adm-panel previewPanel">
      <div className="adm-panel-title">
        미리보기
        <small>저장되는 이미지와 같은 모양입니다</small>
      </div>
      <FitScale width={800}>
        <div className="imgWrap d-flex">
          <div className="img" id="capture">
            <img src="/images/bg.jpg" alt="" />

            <div className="option option01">
              {option01} <img src="/images/ico_share.png" alt="" />
            </div>

            <div className="option option02">({option02})</div>

            <div className={`option option03${isDown ? ' down' : ''}`}>
              {option03}
            </div>

            <div className={`option option04${isDown ? ' down' : ''}`}>
              {option04}%
            </div>

            <div
              className="option option05"
              style={{ fontSize: `${option09}px` }}
            >
              {formatWithCommas(option05)}
              <span className="unit"> {option02}</span>
            </div>

            <div className="option option06">
              {option06}
              <span className="unit"> KRW</span>
            </div>

            <div className="option option07">
              {option07}
              <span className="unit"> KRW</span>
            </div>

            <div className="option option08">
              {option08}
              <span className="unit"> KRW</span>
            </div>
          </div>
        </div>
      </FitScale>
    </section>
  );

  return (
    <div className="adm-app">
      <header className="adm-top">
        <button
          type="button"
          className="adm-menu-btn"
          aria-label="메뉴 열기"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((v) => !v)}
        >
          <span />
        </button>
        <div className="adm-top-brand">
          <b>TRADING AUTO</b>
          <span className="divider" />
          <span>수익률 자동화</span>
        </div>
        <button
          type="button"
          className={`syncChip ${sync.state}`}
          title={describeSync(sync)}
          onClick={syncNow}
          disabled={sync.state === 'syncing'}
        >
          <i className="dot" />
          <em>{SYNC_SHORT[sync.state] || SYNC_SHORT.off}</em>
        </button>
      </header>

      <div className="adm-layout">
        <div className="adm-side-dim" onClick={() => setMenuOpen(false)} />
        <nav className="adm-side">
          <ul>
            {NAV.map((item) => (
              <li key={item.key} className={tab === item.key ? 'is-on' : ''}>
                <a
                  href={item.path}
                  onClick={(e) => {
                    e.preventDefault();
                    selectTab(item.key);
                  }}
                >
                  {item.label}
                  {item.key === 'records' && (
                    <span className="adm-badge blue">{records.length}</span>
                  )}
                </a>
              </li>
            ))}
          </ul>
        </nav>

        <main className="adm-content">
          <div className="adm-head">
            <h2>
              {(NAV.find((n) => n.key === tab) || NAV[0]).label}
              {tab === 'records' && (
                <span className="adm-count"> {records.length}건</span>
              )}
            </h2>
          </div>

          {tab !== 'buy' && status && <div className="adm-notice">{status}</div>}

          {/* 입력값을 유지하려고 언마운트하지 않고 숨김 처리 */}
          <div style={{ display: tab === 'buy' ? 'block' : 'none' }}>
            <BuyShots markets={markets} />
          </div>

          {tab === 'create' && (
            <div className="adm-work">
              <section className="adm-panel">
                <div className="adm-panel-title">
                  입력
                  <small>자율익절 · 목표가별로 이미지가 저장됩니다</small>
                </div>

                <div className="adm-fields cols2">
                  <div className="inputWrap suggestWrap full" ref={suggestRef}>
                    <div className="label">코인명</div>
                    <div className="suggestField">
                      <input
                        type="text"
                        value={coinName}
                        onChange={handleCoinChange}
                        onFocus={() => setShowSuggest(true)}
                        placeholder="예: 아이오에스티 / IOST"
                        autoComplete="off"
                      />
                      {showSuggest && filtered.length > 0 && (
                        <ul className="suggestList">
                          {filtered.map((m) => (
                            <li key={m.market} onClick={() => pickCoin(m)}>
                              <strong>{m.koreanName}</strong>
                              <span>{m.ticker}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </div>

                  <div className="inputWrap full">
                    <div className="label">티커(영문)</div>
                    <input
                      type="text"
                      value={ticker}
                      onChange={(e) => setTicker(e.target.value.toUpperCase())}
                      placeholder="자동 입력 / 수동 수정 가능"
                    />
                  </div>

                  <div className="inputWrap">
                    <div className="label">매수가</div>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={buyPrice}
                      onChange={onlyNumber(setBuyPrice)}
                    />
                  </div>

                  <div className="inputWrap">
                    <div className="label">자율 익절가</div>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={takeProfit}
                      onChange={onlyNumber(setTakeProfit)}
                    />
                  </div>

                  <div className="inputWrap">
                    <div className="label">1차 목표가</div>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={target1}
                      onChange={onlyNumber(setTarget1)}
                    />
                  </div>

                  <div className="inputWrap">
                    <div className="label">2차 목표가 (선택)</div>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={target2}
                      onChange={onlyNumber(setTarget2)}
                    />
                  </div>

                  <div className="inputWrap">
                    <div className="label">3차 목표가 (선택)</div>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={target3}
                      onChange={onlyNumber(setTarget3)}
                    />
                  </div>
                </div>

                <div className="btnRow">
                  <button
                    type="button"
                    className="adm-btn primary block"
                    onClick={handleGenerate}
                    disabled={generating}
                  >
                    {generating ? '생성 중…' : '이미지 생성'}
                  </button>
                </div>
              </section>

              {preview}
            </div>
          )}

          {tab === 'records' && (
            <div className="adm-stack">
              <section className="adm-panel">
                <div className="adm-toolbar">
                  <span className={`syncState ${sync.state}`}>{describeSync(sync)}</span>
                  <div className="btns">
                    <button
                      type="button"
                      className="adm-btn sm"
                      onClick={syncNow}
                      disabled={sync.state === 'syncing'}
                    >
                      지금 동기화
                    </button>
                    <button
                      type="button"
                      className="adm-btn sm"
                      onClick={handleExport}
                      disabled={records.length === 0}
                    >
                      JSON 내보내기
                    </button>
                    <button
                      type="button"
                      className="adm-btn sm"
                      onClick={() => importRef.current && importRef.current.click()}
                    >
                      JSON 가져오기
                    </button>
                    <input
                      ref={importRef}
                      type="file"
                      accept="application/json,.json"
                      style={{ display: 'none' }}
                      onChange={handleImport}
                    />
                  </div>
                </div>
              </section>

              <ScreenshotImport markets={markets} records={records} onAdd={handleAddRecord} />

              <section className="adm-panel">
                <div className="adm-panel-title">
                  기록 목록
                  <small>행을 누르면 선택됩니다 · 최대 {MAX_RECORDS}건</small>
                </div>

                {records.length === 0 ? (
                  <div className="emptyMsg">
                    저장된 기록이 없습니다. 신규 생성 또는 스크린샷으로 추가하면 자동으로 저장됩니다.
                    <br />
                    (최대 {MAX_RECORDS}건, 넘으면 마지막 활동이 오래된 기록부터 자동 삭제)
                  </div>
                ) : (
                  <div className="adm-table-wrap">
                    <table className="recordTable">
                      <thead>
                        <tr>
                          <th>종목</th>
                          <th>매수가</th>
                          <th>매수금액</th>
                          <th>최근 현재가</th>
                          <th>수익률</th>
                          <th>수정일</th>
                          <th></th>
                        </tr>
                      </thead>
                      <tbody>
                        {records.map((r) => {
                          const hasLast =
                            r.lastCurrentPrice !== null && r.lastCurrentPrice !== undefined;
                          const rate = hasLast ? calcRate(r.buyPrice, r.lastCurrentPrice) : null;
                          return (
                            <tr
                              key={r.id}
                              className={r.id === selectedId ? 'selected' : ''}
                              onClick={() => handleSelectRecord(r)}
                            >
                              <td className="name" data-label="종목">
                                {r.coinName}
                                <span className="sub">{r.ticker}</span>
                              </td>
                              <td data-label="매수가">{formatAvgPrice(r.buyPrice)}</td>
                              <td data-label="매수금액">{formatIntegerKrw(r.buyAmount)}</td>
                              <td data-label="최근 현재가">
                                {hasLast ? formatAvgPrice(r.lastCurrentPrice) : '-'}
                              </td>
                              <td
                                data-label="수익률"
                                className={rate === null ? 'none' : rate < 0 ? 'down' : 'up'}
                              >
                                {rate !== null ? `${rate.toFixed(2)}%` : '-'}
                              </td>
                              <td data-label="수정일">{formatDateTime(r.updatedAt || r.createdAt)}</td>
                              <td className="del">
                                <button
                                  type="button"
                                  className="adm-btn sm danger"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleDeleteRecord(r);
                                  }}
                                >
                                  삭제
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              <div className="adm-work">
                <section className="adm-panel" ref={refreshRef}>
                  <div className="adm-panel-title">현재가 최신화</div>
                  {selectedRecord ? (
                    <>
                      <div className="adm-kv">
                        <span>종목</span>
                        <b>
                          {selectedRecord.coinName} ({selectedRecord.ticker})
                        </b>
                      </div>
                      <div className="adm-kv">
                        <span>매수가</span>
                        <b>{formatAvgPrice(selectedRecord.buyPrice)}</b>
                      </div>
                      <div className="adm-kv">
                        <span>보유수량</span>
                        <b>{selectedRecord.holdings.toFixed(8)}</b>
                      </div>

                      <div className="inputWrap" style={{ marginTop: 14 }}>
                        <div className="label">현재가</div>
                        <input
                          type="text"
                          inputMode="decimal"
                          value={currentPrice}
                          onChange={onlyNumber(setCurrentPrice)}
                          placeholder="현재가 입력"
                        />
                      </div>
                      <div className="btnRow" style={{ marginTop: 12 }}>
                        <button
                          type="button"
                          className="adm-btn grow"
                          onClick={() => runRefresh(false)}
                          disabled={generating}
                        >
                          미리보기
                        </button>
                        <button
                          type="button"
                          className="adm-btn primary grow"
                          onClick={() => runRefresh(true)}
                          disabled={generating}
                        >
                          {generating ? '처리 중…' : '최신화 + 이미지 저장'}
                        </button>
                      </div>
                    </>
                  ) : (
                    <div className="refreshHint">
                      위 목록에서 종목을 선택하면
                      <br />
                      현재가를 입력해 이미지를 만들 수 있습니다.
                    </div>
                  )}
                </section>

                {preview}
              </div>
            </div>
          )}
        </main>
      </div>

      <footer className="adm-footer">&copy; TRADING AUTO · 수익률 자동화</footer>
    </div>
  );
}

export default App;
