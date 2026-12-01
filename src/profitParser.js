/**
 * 업비트 보유 현황 화면(수익률 자료)의 OCR 텍스트를 파싱하고 검증한다.
 *
 * 화면의 숫자들은 서로 수식으로 연결돼 있어 검증에 쓸 수 있다.
 *   매수금액   = 보유수량 × 매수평균가
 *   평가손익   = 평가금액 − 매수금액
 *   수익률(%)  = 평가손익 ÷ 매수금액 × 100
 * OCR이 한 자리라도 잘못 읽으면 위 식이 깨지므로, 식이 맞는 조합만 자동 채움으로 인정한다.
 */

const NUM_RE = /\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g;
const RATE_RE = /(-?\d+\.\d{2})\s*%/g;
const RATE_TOLERANCE = 0.006; // 수익률은 소수 둘째 자리까지 표시됨
const PNL_TOLERANCE = 1; // 원 단위 정수
const MIN_AMOUNT = 1000; // 매수금액·평가금액은 최소 천 원 이상이라고 가정

function cleanNumber(value) {
    return String(value ?? '').replace(/,/g, '').trim();
}

/** 쉼표를 제거한 숫자 문자열을 Number로 변환 (빈 값·잘못된 값은 NaN) */
export function toNum(value) {
    const s = cleanNumber(value);
    if (s === '' || s === '-') return NaN;
    return Number(s);
}

function decimalsOf(value) {
    const s = cleanNumber(value);
    const idx = s.indexOf('.');
    return idx === -1 ? 0 : s.length - idx - 1;
}

/**
 * 입력된 값들이 서로 맞는지 검사한다. 값이 비어 있는 항목은 검사하지 않는다.
 * @param {{buyPrice?: string, holdings?: string, buyAmount?: string, evalAmount?: string, pnl?: string, rate?: string}} f
 * @returns {{key: string, label: string, ok: boolean, detail: string}[]}
 */
export function checkConsistency(f) {
    const checks = [];
    const buy = toNum(f.buyAmount);
    const hold = toNum(f.holdings);
    const avg = toNum(f.buyPrice);

    if ([buy, hold, avg].every((v) => Number.isFinite(v) && v > 0)) {
        // 매수평균가는 화면에 소수 자릿수만큼 반올림돼 보이므로 그 오차를 허용
        const tol = hold * 0.5 * 10 ** -decimalsOf(f.buyPrice) + 1;
        const expected = hold * avg;
        checks.push({
            key: 'amount',
            label: '매수금액 = 보유수량 × 매수평균가',
            ok: Math.abs(expected - buy) <= tol,
            detail: `계산값 ${Math.round(expected).toLocaleString('ko-KR')}`,
        });
    }

    const evalAmt = toNum(f.evalAmount);
    const pnl = toNum(f.pnl);
    if ([buy, evalAmt, pnl].every(Number.isFinite)) {
        const expected = evalAmt - buy;
        checks.push({
            key: 'pnl',
            label: '평가손익 = 평가금액 − 매수금액',
            ok: Math.abs(expected - pnl) <= PNL_TOLERANCE,
            detail: `계산값 ${expected.toLocaleString('ko-KR')}`,
        });
    }

    const rate = toNum(f.rate);
    if (buy > 0 && [pnl, rate].every(Number.isFinite)) {
        const expected = (pnl / buy) * 100;
        checks.push({
            key: 'rate',
            label: '수익률 = 평가손익 ÷ 매수금액',
            ok: Math.abs(expected - rate) <= RATE_TOLERANCE,
            detail: `계산값 ${expected.toFixed(2)}%`,
        });
    }

    return checks;
}

/**
 * OCR 텍스트에서 수익률 화면의 숫자들을 찾아 서로 맞는 조합을 고른다.
 * 맞는 조합이 없으면 null을 반환한다.
 *
 * 평가손익과 수익률이 모두 계산값과 맞으면 바로 채택한다.
 * strict 가 false 이면, 둘 중 하나만 맞는 조합도 채택한다 (partial: true).
 * 큰 빨간/파란 숫자는 OCR이 앞자리를 놓치는 경우가 있어서(예: 14,243,072 → 1,243,072) 필요하다.
 * 다만 저해상도에서는 틀린 평가금액이 우연히 통과할 수 있으므로, 호출한 쪽에서 확인 안내를 띄운다.
 * @param {string} text
 * @param {{strict?: boolean}} [options]
 * @returns {{buyAmount: string, evalAmount: string, pnl: string, holdings: string, buyPrice: string, rate: string, partial: boolean} | null}
 */
export function findProfitValues(text, { strict = true } = {}) {
    const tokens = [...text.matchAll(NUM_RE)].map((m) => {
        const raw = cleanNumber(m[0]);
        return { raw, value: Number(raw), decimals: decimalsOf(raw) };
    });

    // 금액 후보: 정수 (쉼표 포함 여부와 무관)
    const ints = tokens.filter((t) => t.decimals === 0 && t.value >= MIN_AMOUNT);
    // 수량·평균가 후보: 소수점이 있는 숫자
    const decs = tokens.filter((t) => t.decimals > 0 && t.value > 0);
    const rates = [...text.matchAll(RATE_RE)].map((m) => Math.abs(Number(m[1])));
    let partialHit = null;

    for (const buyTok of ints) {
        for (const evalTok of ints) {
            if (evalTok === buyTok) continue;
            const pnl = evalTok.value - buyTok.value;
            if (pnl === 0) continue;

            // 평가손익(화면 숫자)과 수익률이 계산값과 맞는지
            const pnlRate = Math.abs((pnl / buyTok.value) * 100);
            const pnlSeen = ints.some((t) => t.value === Math.abs(pnl));
            const rateSeen = rates.some((r) => Math.abs(r - pnlRate) <= RATE_TOLERANCE);
            const full = pnlSeen && rateSeen;
            if (!full && (strict || partialHit || (!pnlSeen && !rateSeen))) continue;

            for (const holdTok of decs) {
                for (const avgTok of decs) {
                    if (holdTok === avgTok) continue;
                    // 보유수량은 매수평균가보다 소수 자릿수가 많다 (예: 8자리 vs 1자리)
                    if (holdTok.decimals < avgTok.decimals) continue;

                    const tol = holdTok.value * 0.5 * 10 ** -avgTok.decimals + 1;
                    if (Math.abs(holdTok.value * avgTok.value - buyTok.value) > tol) continue;

                    const hit = {
                        buyAmount: buyTok.raw,
                        evalAmount: evalTok.raw,
                        pnl: String(pnl),
                        holdings: holdTok.raw,
                        buyPrice: avgTok.raw,
                        rate: (pnl < 0 ? '-' : '') + pnlRate.toFixed(2),
                        partial: !full,
                    };
                    if (full) return hit;
                    if (!partialHit) partialHit = hit;
                }
            }
        }
    }
    return partialHit;
}

function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 티커 찾기: 화면의 "(TRUMP)" 같은 괄호 표기를 우선 사용하고, 없으면 업비트 종목 목록과 대조한다.
 * @returns {string} 대문자 티커 (없으면 빈 문자열)
 */
export function findTicker(text, markets = []) {
    const paren = text.match(/\(\s*([A-Za-z][A-Za-z0-9]{1,14})\s*\)/);
    if (paren) return paren[1].toUpperCase();

    const upper = text.toUpperCase();
    const hits = markets
        .filter((m) => m.ticker.length >= 2)
        .filter((m) => {
            const re = new RegExp(`(^|[^A-Z0-9])${escapeRegExp(m.ticker)}($|[^A-Z0-9])`);
            return re.test(upper);
        })
        .sort((a, b) => b.ticker.length - a.ticker.length);

    return hits.length > 0 ? hits[0].ticker : '';
}

/**
 * 확인 화면의 입력값으로 기록 객체를 만든다.
 * 현재가는 화면의 평가금액 ÷ 보유수량으로 계산해 최근 현재가로 넣는다.
 */
export function buildRecordFromForm(f, koreanName) {
    const ticker = f.ticker.trim().toUpperCase();
    const buyPrice = toNum(f.buyPrice);
    const holdings = toNum(f.holdings);
    const buyAmount = toNum(f.buyAmount);
    const evalAmount = toNum(f.evalAmount);
    const now = new Date().toISOString();

    const hasCurrent = Number.isFinite(evalAmount) && holdings > 0;
    const lastCurrentPrice = hasCurrent ? Number((evalAmount / holdings).toFixed(4)) : null;

    return {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        createdAt: now,
        coinName: koreanName || ticker,
        ticker,
        buyPrice,
        takeProfit: null,
        target1: null,
        target2: null,
        target3: null,
        buyAmount,
        holdings,
        lastCurrentPrice,
        updatedAt: lastCurrentPrice !== null ? now : null,
    };
}
