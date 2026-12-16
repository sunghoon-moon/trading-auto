import './BuyShots.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { captureElement, sleep } from './capture';
import FitScale from './FitScale';
import { buildQuote } from './priceFormat';

const EMPTY_QUOTE = {
  dir: 'even',
  priceText: '-',
  rateText: '0.00%',
  rateTextPlain: '0.00%',
  diffText: '0',
};

/** 업비트: warning(투자경고) → 경, caution(투자주의) → 위. 경고가 우선. */
function badgeFromMarket(m) {
  if (!m) return '';
  if (m.warning) return 'warning';
  if (m.caution) return 'caution';
  return '';
}

function badgeChar(badge) {
  if (badge === 'warning') return '경';
  if (badge === 'caution') return '위';
  return '';
}

async function fetchJson(urls) {
  for (const url of urls) {
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      return await res.json();
    } catch (_) {
      // 다음 엔드포인트 시도
    }
  }
  return null;
}

/** 기준가 = 업비트 전일 종가(한국시간 오전 9시 기준) */
async function fetchPrevClose(ticker) {
  const data = await fetchJson([
    `https://api.upbit.com/v1/ticker?markets=KRW-${ticker}`,
    `/api/upbit/ticker?markets=KRW-${ticker}`,
  ]);
  const value = data && data[0] && data[0].prev_closing_price;
  return Number.isFinite(value) ? value : null;
}

/** 실시간 현재가 단건 조회 (WebSocket 초기값 및 폴링 fallback용) */
async function fetchTradePrice(ticker) {
  const data = await fetchJson([
    `https://api.upbit.com/v1/ticker?markets=KRW-${ticker}`,
    `/api/upbit/ticker?markets=KRW-${ticker}`,
  ]);
  const value = data && data[0] && data[0].trade_price;
  return Number.isFinite(value) ? value : null;
}

function formatLivePrice(value) {
  if (!Number.isFinite(value)) return '-';
  const [intPart, decPart] = String(value).split('.');
  const formattedInt = Number(intPart).toLocaleString('ko-KR');
  return decPart !== undefined ? `${formattedInt}.${decPart}` : formattedInt;
}

/** 로고는 CORS 헤더가 없어 동일 출처 프록시로 받아 dataURL로 변환 */
async function loadLogo(ticker) {
  try {
    const res = await fetch(`/api/upbit-logo/${encodeURIComponent(ticker)}.png`);
    const type = res.headers.get('content-type') || '';
    if (!res.ok || !type.startsWith('image/')) return '';
    const blob = await res.blob();
    return await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => resolve('');
      reader.readAsDataURL(blob);
    });
  } catch (_) {
    return '';
  }
}

/**
 * CSS 테두리로 그린 삼각형 (색은 currentColor).
 * 위치 지정된 인라인 SVG는 html2canvas 캡처에서 누락/잘림이 생겨 CSS 도형을 쓴다.
 */
function Triangle({ dir, className, width, height }) {
  const side = `${width / 2}px solid transparent`;
  const tip = `${height}px solid currentColor`;
  const style = {
    display: 'block',
    width: 0,
    height: 0,
    borderLeft: side,
    borderRight: side,
    ...(dir === 'up' ? { borderBottom: tip } : { borderTop: tip }),
  };
  return <span className={className} style={style} />;
}

/** 업비트 PC 시세 상단 (구조: titB > select/Arrow, marketB > ty01) */
function PcStage({ id, theme, data }) {
  const { name, ticker, badge, logo, quote } = data;
  const badgeText = badgeChar(badge);
  return (
    <div id={id} className={`ubPc ubPc--${theme}`}>
      <div className="ubPc__tit">
        <div className="ubPc__select">
          <em className="ubPc__logo">
            {logo ? (
              <img src={logo} alt="" />
            ) : (
              <span className="ubPc__logoFallback">{ticker.slice(0, 1)}</span>
            )}
          </em>
          <strong className="ubPc__name">{name}</strong>
          <p className="ubPc__code">{ticker}/KRW</p>
        </div>
        {badgeText && (
          <div className="ubPc__caution">
            <span className={`ubBadge ubBadge--${badge}`}>
              <span>{badgeText}</span>
            </span>
          </div>
        )}
        <span className="ubPc__arrow">
          <Triangle dir="down" className="ubPc__arrowIco" width={13} height={7} />
        </span>
      </div>

      <div className={`ubPc__market ${quote.dir}`}>
        <span className="ubPc__first">
          <strong>{quote.priceText}</strong>
          <em>KRW</em>
        </span>
        <span className="ubPc__sub">
          <strong>{quote.rateText}</strong>
          <strong className="ubPc__upDown">
            {quote.dir !== 'even' && (
              <Triangle dir={quote.dir} className="ubPc__tri" width={10} height={9} />
            )}
            {quote.diffText}
          </strong>
        </span>
      </div>
    </div>
  );
}

/** 업비트 모바일 앱(다크) 시세 상단 — 참고 사진 831 x 305 기준 */
function MobileStage({ id, data }) {
  const { name, ticker, badge, quote } = data;
  const badgeText = badgeChar(badge);
  return (
    <div id={id} className="ubM">
      <div className="ubM__back">
        <svg width="32" height="58" viewBox="0 0 32 58">
          <polyline
            points="28.5,2.5 2.5,29 28.5,55.5"
            fill="none"
            stroke="#d6dae2"
            strokeWidth="3.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </div>

      <div className="ubM__head">
        {badgeText && (
          <span className={`ubM__badge ubM__badge--${badge}`}>
            <span>{badgeText}</span>
          </span>
        )}
        <div className="ubM__titles">
          <strong className="ubM__name">{name}</strong>
          <span className="ubM__ticker">{ticker}/KRW</span>
        </div>
        <Triangle dir="down" className="ubM__drop" width={24} height={15} />
      </div>

      <div className="ubM__peek">
        <svg width="22" height="40" viewBox="0 0 22 40">
          <polyline
            points="19.5,1.5 2,20 19.5,38.5"
            fill="none"
            stroke="#586070"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </div>

      <div className={`ubM__price ${quote.dir}`}>{quote.priceText}</div>
      <div className={`ubM__chg ${quote.dir}`}>
        <span>{quote.rateTextPlain}</span>
        {quote.dir !== 'even' && (
          <Triangle dir={quote.dir} className="ubM__tri" width={30} height={21} />
        )}
        <span className="ubM__diff">{quote.diffText}</span>
      </div>
    </div>
  );
}

function BuyShots({ markets, active = true }) {
  const [coinName, setCoinName] = useState('');
  const [ticker, setTicker] = useState('');
  const [price, setPrice] = useState('');
  const [basePrice, setBasePrice] = useState('');
  const [livePrice, setLivePrice] = useState(null);
  const [badge, setBadge] = useState(''); // '' | 'caution' | 'warning'
  const [logo, setLogo] = useState('');
  const [showSuggest, setShowSuggest] = useState(false);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);

  const suggestRef = useRef(null);
  const symbol = ticker.trim().toUpperCase();
  const knownMarket = useMemo(
    () => markets.find((m) => m.ticker === symbol) || null,
    [markets, symbol]
  );

  useEffect(() => {
    const onDocClick = (e) => {
      if (suggestRef.current && !suggestRef.current.contains(e.target)) {
        setShowSuggest(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  // 티커가 바뀌면 로고 로드
  useEffect(() => {
    setLogo('');
    if (!symbol) return undefined;

    let cancelled = false;
    const timer = setTimeout(async () => {
      const dataUrl = await loadLogo(symbol);
      if (!cancelled) setLogo(dataUrl);
    }, 300);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [symbol]);

  const loadBase = useCallback(async (sym) => {
    setStatus('기준가(전일 종가) 조회 중…');
    const value = await fetchPrevClose(sym);
    if (value === null) {
      setStatus('기준가를 불러오지 못했습니다. 직접 입력해 주세요.');
      return;
    }
    setBasePrice(String(value));
    setStatus('');
  }, []);

  // 업비트에 있는 종목이면 기준가 자동 조회
  useEffect(() => {
    if (!knownMarket) return undefined;

    let cancelled = false;
    const timer = setTimeout(() => {
      if (!cancelled) loadBase(knownMarket.ticker);
    }, 300);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [knownMarket, loadBase]);

  // 매수 자료 탭이 열려 있고 업비트 종목이 선택되면 실시간 현재가 구독 (WebSocket 우선, 실패 시 1초 폴링)
  useEffect(() => {
    if (!knownMarket) {
      setLivePrice(null);
      return undefined;
    }
    if (!active) return undefined;

    const sym = knownMarket.ticker;
    let cancelled = false;
    let ws = null;
    let pollTimer = null;
    let lastUpdate = 0;

    setLivePrice(null);

    const startPolling = () => {
      if (cancelled || pollTimer) return;
      pollTimer = setInterval(async () => {
        const val = await fetchTradePrice(sym);
        if (!cancelled && val !== null) setLivePrice(val);
      }, 1000);
    };

    (async () => {
      const initial = await fetchTradePrice(sym);
      if (!cancelled && initial !== null) setLivePrice(initial);
    })();

    try {
      ws = new WebSocket('wss://api.upbit.com/websocket/v1');
      ws.onopen = () => {
        if (cancelled) {
          ws.close();
          return;
        }
        ws.send(
          JSON.stringify([
            { ticket: `buy-live-${Date.now()}` },
            { type: 'ticker', codes: [`KRW-${sym}`] },
          ])
        );
      };
      ws.onmessage = async (event) => {
        if (cancelled) return;
        const now = Date.now();
        if (now - lastUpdate < 900) return;
        try {
          const text =
            typeof event.data === 'string'
              ? event.data
              : event.data instanceof Blob
                ? await event.data.text()
                : new TextDecoder('utf-8').decode(event.data);
          const msg = JSON.parse(text);
          if (Number.isFinite(msg.trade_price)) {
            lastUpdate = now;
            setLivePrice(msg.trade_price);
          }
        } catch (_) {
          // 파싱 실패 무시
        }
      };
      ws.onerror = () => startPolling();
      ws.onclose = () => {
        if (!cancelled) startPolling();
      };
    } catch (_) {
      startPolling();
    }

    return () => {
      cancelled = true;
      if (pollTimer) clearInterval(pollTimer);
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        ws.close();
      }
    };
  }, [active, knownMarket]);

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

  const pickCoin = (m) => {
    setCoinName(m.koreanName);
    setTicker(m.ticker);
    setBadge(badgeFromMarket(m));
    setShowSuggest(false);
  };

  const handleCoinChange = (e) => {
    const v = e.target.value;
    setCoinName(v);
    setShowSuggest(true);

    const exact = markets.find(
      (m) => m.koreanName === v || m.ticker.toLowerCase() === v.trim().toLowerCase()
    );
    if (exact) pickCoin(exact);
  };

  const onlyNumber = (setter) => (e) => {
    const v = e.target.value;
    if (!/^\d*\.?\d*$/.test(v)) return;
    setter(v);
  };

  const quote = useMemo(() => buildQuote(price, basePrice), [price, basePrice]);

  const stageData = {
    name: coinName.trim() || '코인명',
    ticker: symbol || 'TICKER',
    badge,
    logo,
    quote: quote || EMPTY_QUOTE,
  };

  const handleGenerate = async () => {
    if (!coinName.trim() || !symbol) {
      setStatus('코인명과 티커를 확인해 주세요.');
      return;
    }
    if (!quote) {
      setStatus('현재가와 기준가를 올바르게 입력해 주세요.');
      return;
    }

    setBusy(true);
    setStatus('이미지 생성 중…');

    try {
      const safeName = coinName.trim().replace(/[\\/:*?"<>|]/g, '_');
      const shots = [
        ['ubShotPcLight', `${safeName}_매수_PC_일반.png`],
        ['ubShotPcDark', `${safeName}_매수_PC_다크.png`],
        ['ubShotMobileDark', `${safeName}_매수_모바일_다크.png`],
      ];

      for (let i = 0; i < shots.length; i += 1) {
        const [id, filename] = shots[i];
        await captureElement(document.getElementById(id), filename);
        if (i < shots.length - 1) await sleep(300);
      }

      setCoinName('');
      setTicker('');
      setPrice('');
      setBasePrice('');
      setLivePrice(null);
      setBadge('');
      setLogo('');
      setShowSuggest(false);
      setStatus(`완료 — 이미지 ${shots.length}장 저장됨`);
    } catch (err) {
      console.error(err);
      setStatus('이미지 생성 중 오류가 발생했습니다.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ubWrap adm-work">
      <section className="adm-panel">
        <div className="adm-panel-title">
          입력
          <small>PC 2장 + 모바일 1장이 저장됩니다</small>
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
                placeholder="예: 라그랑주 / LA"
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

          <div className="inputWrap full">
            <div className="label">실시간 현재가</div>
            <div className="ubLiveRow">
              <div className="ubLivePrice">
                {knownMarket
                  ? livePrice !== null
                    ? `${formatLivePrice(livePrice)} KRW`
                    : '조회 중…'
                  : '-'}
              </div>
              <button
                type="button"
                className="adm-btn sm"
                disabled={livePrice === null}
                onClick={() => livePrice !== null && setPrice(String(livePrice))}
              >
                현재가에 적용
              </button>
            </div>
          </div>

          <div className="inputWrap">
            <div className="label">현재가</div>
            <input
              type="text"
              inputMode="decimal"
              value={price}
              onChange={onlyNumber(setPrice)}
            />
          </div>

          <div className="inputWrap">
            <div className="label">기준가(전일 종가)</div>
            <input
              type="text"
              inputMode="decimal"
              value={basePrice}
              onChange={onlyNumber(setBasePrice)}
            />
          </div>

          <div className="full">
            <button
              type="button"
              className="adm-btn sm"
              disabled={!knownMarket}
              onClick={() => knownMarket && loadBase(knownMarket.ticker)}
            >
              기준가 다시 불러오기
            </button>
          </div>

          <div className="ubBadgePick full">
            <div className="label">배지</div>
            <div className="ubBadgePick__opts">
              <label className="ubCheck">
                <input
                  type="radio"
                  name="buyBadge"
                  checked={badge === ''}
                  onChange={() => setBadge('')}
                />
                <span>없음</span>
              </label>
              <label className="ubCheck">
                <input
                  type="radio"
                  name="buyBadge"
                  checked={badge === 'caution'}
                  onChange={() => setBadge('caution')}
                />
                <span>위 (주의)</span>
              </label>
              <label className="ubCheck">
                <input
                  type="radio"
                  name="buyBadge"
                  checked={badge === 'warning'}
                  onChange={() => setBadge('warning')}
                />
                <span>경 (경고)</span>
              </label>
            </div>
            <p className="ubBadgePick__hint">
              종목 선택 시 자동: 투자경고 → 경, 투자주의 → 위
            </p>
          </div>
        </div>

        <div className="btnRow">
          <button
            type="button"
            className="adm-btn primary block"
            onClick={handleGenerate}
            disabled={busy}
          >
            {busy ? '생성 중…' : '이미지 3장 생성'}
          </button>
        </div>

        {status && <div className="adm-notice ubStatus">{status}</div>}
      </section>

      <section className="adm-panel previewPanel">
        <div className="adm-panel-title">
          미리보기
          <small>저장되는 이미지와 같은 모양입니다</small>
        </div>
        <div className="ubPreview">
          <div className="ubPreviewItem ubPreviewPc">
            <div className="ubPreviewLabel">PC · 일반</div>
            <FitScale width={360}>
              <PcStage id="ubShotPcLight" theme="light" data={stageData} />
            </FitScale>
          </div>
          <div className="ubPreviewItem ubPreviewPc">
            <div className="ubPreviewLabel">PC · 다크</div>
            <FitScale width={360}>
              <PcStage id="ubShotPcDark" theme="dark" data={stageData} />
            </FitScale>
          </div>
          <div className="ubPreviewItem ubPreviewMobile">
            <div className="ubPreviewLabel">모바일 · 다크</div>
            <FitScale width={831}>
              <MobileStage id="ubShotMobileDark" data={stageData} />
            </FitScale>
          </div>
        </div>
      </section>
    </div>
  );
}

export default BuyShots;
