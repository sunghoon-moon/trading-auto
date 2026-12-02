// 급등 코인 조회 (저장하지 않고, 버튼을 눌렀을 때만 업비트 공개 시세를 조회한다)
//
// 두 가지 기준을 한 번의 조회로 함께 계산한다.
//   1) 단기 슈팅 (오늘·어제): 최근 2일 중 하루라도 저가 대비 고가가 minRise 이상 튄 코인 (윗꼬리 포함)
//      - 이미지 생성: 매수가 = 해당 날 저가, 현재가 = 해당 날 고가
//   2) 7일 급등: 최근 7일 최저가 대비 현재가가 minRise 이상 오른 코인
//      - 이미지 생성: 매수가 = 7일 최저가, 현재가 = 최신 현재가
//   - 공통: 24시간 거래대금이 minTradeValue 이상 (너무 거래가 적은 코인 제외)

export const SURGE_MIN_RISE = 0.2; // +20%
export const SURGE_MIN_TRADE_VALUE = 1_000_000_000; // 24시간 거래대금 10억 원

// 직접 호출을 먼저 하고, 막히면 같은 사이트의 프록시(/api/upbit)로 넘어간다.
const UPBIT_BASES = ['https://api.upbit.com/v1', '/api/upbit'];
const THROTTLE_MS = 180; // 캔들 호출 간격 (요청 제한 대응)
const ROUNDS_429 = 3; // 직접·프록시 모두 429일 때 전체 재시도 횟수
const MAX_CONSECUTIVE_FAIL = 5; // 연속으로 이만큼 실패하면 중단
const TIME_BUDGET_MS = 240000; // 안전장치: 이 시간을 넘기면 지금까지 결과만 보여 준다

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

class RateLimitError extends Error {}

async function tryOnce(url) {
    const res = await fetch(url);
    if (res.status === 429) throw new RateLimitError('업비트 요청 제한(429)');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
}

/**
 * 직접 → 프록시 순서로 요청한다. 둘 다 429이면 잠시 쉬었다가 다시 시도한다.
 * 429가 아닌 오류는 곧바로 실패로 넘긴다.
 */
async function request(path) {
    let last = null;
    for (let round = 0; round < ROUNDS_429; round += 1) {
        let allRateLimited = true;
        for (const base of UPBIT_BASES) {
            try {
                return await tryOnce(`${base}${path}`);
            } catch (err) {
                last = err;
                if (!(err instanceof RateLimitError)) allRateLimited = false;
            }
        }
        if (!allRateLimited) break;
        await sleep(1500 * (round + 1));
    }
    throw last || new Error('요청 실패');
}

/**
 * 급등 코인 목록을 조회한다. (단기 슈팅 + 7일 급등을 한 번에 계산)
 * @returns {Promise<{spikeItems: Array, weekItems: Array, partial: boolean, failed: number, checked: number, total: number}>}
 *   checked: 일봉 조회에 성공한 종목 수, total: 조회 대상 종목 수 (거래대금 하한 통과)
 *   partial: 연속 실패·시간 제한 때문에 끝까지 못 돌았을 때 true
 */
export async function scanSurges({
    minRise = SURGE_MIN_RISE,
    minTradeValue = SURGE_MIN_TRADE_VALUE,
    onProgress,
} = {}) {
    const startedAt = Date.now();

    const markets = await request('/market/all?isDetails=false');
    const krw = markets.filter((m) => m.market.startsWith('KRW-'));
    const nameOf = Object.fromEntries(krw.map((m) => [m.market, m.korean_name]));

    // 1) 전체 현재가·24시간 거래대금은 한 번에 받는다 (100개씩)
    const tickers = [];
    for (let i = 0; i < krw.length; i += 100) {
        const chunk = krw
            .slice(i, i + 100)
            .map((m) => m.market)
            .join(',');
        tickers.push(...(await request(`/ticker?markets=${chunk}`)));
    }

    // 2) 거래대금 하한을 넘는 코인만, 거래대금이 큰 순서대로 일봉을 조회한다
    const candidates = tickers
        .filter((t) => t.acc_trade_price_24h >= minTradeValue)
        .sort((a, b) => b.acc_trade_price_24h - a.acc_trade_price_24h);

    const spikeItems = [];
    const weekItems = [];
    let failed = 0;
    let checked = 0;
    let consecutiveFail = 0;
    let partial = false;

    for (let i = 0; i < candidates.length; i += 1) {
        if (Date.now() - startedAt > TIME_BUDGET_MS) {
            partial = true;
            break;
        }
        const t = candidates[i];
        if (onProgress) onProgress(i, candidates.length);
        await sleep(THROTTLE_MS);

        try {
            // candles[0] = 오늘, candles[1] = 어제, candles[7] = 7일 전
            const candles = await request(`/candles/days?market=${t.market}&count=8`);
            checked += 1;
            consecutiveFail = 0;
            if (!Array.isArray(candles) || candles.length < 2) continue;

            const base = {
                market: t.market,
                ticker: t.market.replace('KRW-', ''),
                koreanName: nameOf[t.market] || t.market,
                cur: t.trade_price,
                tradeValue: t.acc_trade_price_24h,
            };

            // (1) 단기 슈팅: 오늘·어제 중 저가 대비 고가 상승률이 가장 큰 날
            let bestCandle = null;
            let bestRise = -Infinity;
            for (const c of candles.slice(0, 2)) {
                if (!(c.low_price > 0) || !(c.high_price > 0)) continue;
                const r = c.high_price / c.low_price - 1;
                if (r > bestRise) {
                    bestRise = r;
                    bestCandle = c;
                }
            }
            if (bestCandle && bestRise >= minRise) {
                spikeItems.push({
                    ...base,
                    mode: 'spike',
                    buyPrice: bestCandle.low_price,
                    targetPrice: bestCandle.high_price,
                    spikeDate: (bestCandle.candle_date_time_kst || '').slice(5, 10),
                    rise: bestRise,
                });
            }

            // (2) 7일 급등: 최근 7일 최저가 대비 현재가
            if (candles.length >= 8) {
                const low7 = Math.min(...candles.slice(0, 7).map((c) => c.low_price));
                const cur = t.trade_price;
                if (low7 > 0 && cur > 0) {
                    const rise = cur / low7 - 1;
                    if (rise >= minRise) {
                        weekItems.push({
                            ...base,
                            mode: 'week',
                            buyPrice: low7,
                            targetPrice: cur,
                            low7,
                            rise,
                        });
                    }
                }
            }
        } catch (err) {
            // 한 코인 실패로 전체를 바로 멈추지는 않는다
            failed += 1;
            consecutiveFail += 1;
            if (consecutiveFail >= MAX_CONSECUTIVE_FAIL) {
                partial = true;
                break;
            }
        }
    }

    if (onProgress) onProgress(candidates.length, candidates.length);
    return {
        spikeItems: spikeItems.sort((a, b) => b.rise - a.rise),
        weekItems: weekItems.sort((a, b) => b.rise - a.rise),
        partial,
        failed,
        checked,
        total: candidates.length,
    };
}

/** 선택한 코인의 최신 현재가 (이미지 만들 때 한 번 더 받는다) */
export async function fetchCurrentPrice(market) {
    const data = await request(`/ticker?markets=${market}`);
    if (!Array.isArray(data) || data.length === 0) throw new Error('현재가 조회 실패');
    return data[0].trade_price;
}
