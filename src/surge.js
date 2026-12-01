// 급등 코인 조회 (저장하지 않고, 버튼을 눌렀을 때만 업비트 공개 시세를 조회한다)
//
// 기준
//   - 최근 7일 안의 최저가 대비 현재가가 minRise 이상 오른 원화(KRW) 마켓 코인
//   - 24시간 거래대금이 minTradeValue 이상 (너무 거래가 적은 코인 제외)
//   - 매수가 = 7일 전 종가 (수익률 = 1주일 상승률)

export const SURGE_MIN_RISE = 0.2; // +20%
export const SURGE_MIN_TRADE_VALUE = 1_000_000_000; // 24시간 거래대금 10억 원

const UPBIT_BASES = ['https://api.upbit.com/v1', '/api/upbit'];
const THROTTLE_MS = 150; // 캔들 호출 간격 (업비트 공개 API 요청 제한 대응)
const MAX_RETRY = 6;

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 429(요청 제한)이면 잠시 기다렸다가 다시 시도한다 */
async function getJson(url) {
    for (let attempt = 0; attempt < MAX_RETRY; attempt += 1) {
        const res = await fetch(url);
        if (res.status === 429) {
            await sleep(1500 + attempt * 1500);
            continue;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
    }
    throw new Error('업비트 요청 제한(429)이 계속 발생했습니다.');
}

/** 직접 호출이 막히면(CORS 등) 같은 출처의 프록시로 다시 시도한다 */
async function getFromAnyBase(path) {
    let lastErr = null;
    for (const base of UPBIT_BASES) {
        try {
            return await getJson(`${base}${path}`);
        } catch (err) {
            lastErr = err;
        }
    }
    throw lastErr;
}

/**
 * 급등 코인 목록을 조회한다.
 * @param {{minRise?: number, minTradeValue?: number, onProgress?: (done: number, total: number) => void}} opts
 * @returns {Promise<Array<{market: string, ticker: string, koreanName: string, cur: number, low7: number, start: number, rise: number, tradeValue: number}>>}
 */
export async function scanSurges({
    minRise = SURGE_MIN_RISE,
    minTradeValue = SURGE_MIN_TRADE_VALUE,
    onProgress,
} = {}) {
    const markets = await getFromAnyBase('/market/all?isDetails=false');
    const krw = markets.filter((m) => m.market.startsWith('KRW-'));
    const nameOf = Object.fromEntries(krw.map((m) => [m.market, m.korean_name]));

    // 1) 전체 현재가·24시간 거래대금은 한 번에 받는다 (100개씩)
    const tickers = [];
    for (let i = 0; i < krw.length; i += 100) {
        const chunk = krw
            .slice(i, i + 100)
            .map((m) => m.market)
            .join(',');
        tickers.push(...(await getFromAnyBase(`/ticker?markets=${chunk}`)));
    }

    // 2) 거래대금 하한을 넘는 코인만 일봉을 조회한다
    const candidates = tickers.filter((t) => t.acc_trade_price_24h >= minTradeValue);
    const results = [];

    for (let i = 0; i < candidates.length; i += 1) {
        const t = candidates[i];
        if (onProgress) onProgress(i, candidates.length);
        await sleep(THROTTLE_MS);

        // candles[0] = 오늘, candles[7] = 7일 전
        const candles = await getFromAnyBase(`/candles/days?market=${t.market}&count=8`);
        if (!Array.isArray(candles) || candles.length < 8) continue; // 신규 상장 등 기간 부족

        const low7 = Math.min(...candles.slice(0, 7).map((c) => c.low_price));
        const start = candles[7].trade_price;
        const cur = t.trade_price;
        if (!(low7 > 0) || !(start > 0)) continue;

        const rise = cur / low7 - 1;
        if (rise >= minRise) {
            results.push({
                market: t.market,
                ticker: t.market.replace('KRW-', ''),
                koreanName: nameOf[t.market] || t.market,
                cur,
                low7,
                start,
                rise,
                tradeValue: t.acc_trade_price_24h,
            });
        }
    }

    if (onProgress) onProgress(candidates.length, candidates.length);
    return results.sort((a, b) => b.rise - a.rise);
}

/** 선택한 코인의 최신 현재가 (이미지 만들 때 한 번 더 받는다) */
export async function fetchCurrentPrice(market) {
    const data = await getFromAnyBase(`/ticker?markets=${market}`);
    if (!Array.isArray(data) || data.length === 0) throw new Error('현재가 조회 실패');
    return data[0].trade_price;
}
