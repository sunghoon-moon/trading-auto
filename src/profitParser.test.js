import { findProfitValues, findTicker } from './profitParser';

// 실제 PIEVERSE 스크린샷 OCR 결과 (평가손익 14,243,072 의 앞자리를 놓친 경우)
const PIEVERSE_MISREAD = `4

mo A (A)

BIE

l

1,243,072

(PIEVERSE)

TaE

AOI2

21.89%

13,265.35629435 PIEVERSE

4,905.0 KRW

79,309,644 KRW

65,066,572 KRW`;

const PIEVERSE_OK = PIEVERSE_MISREAD.replace('1,243,072', '14,243,072');

const EXPECTED = {
    buyAmount: '65066572',
    evalAmount: '79309644',
    pnl: '14243072',
    holdings: '13265.35629435',
    buyPrice: '4905.0',
    rate: '21.89',
};

test('모든 숫자가 맞으면 strict 모드에서 바로 채택한다', () => {
    expect(findProfitValues(PIEVERSE_OK)).toEqual({ ...EXPECTED, partial: false });
});

test('평가손익 앞자리를 놓치면 strict 모드는 실패한다', () => {
    expect(findProfitValues(PIEVERSE_MISREAD)).toBeNull();
});

test('평가손익을 놓쳐도 수익률이 맞으면 계산값으로 채운다 (partial)', () => {
    expect(findProfitValues(PIEVERSE_MISREAD, { strict: false })).toEqual({ ...EXPECTED, partial: true });
});

test('수익률도 평가손익도 맞지 않으면 채택하지 않는다', () => {
    const broken = PIEVERSE_MISREAD.replace('21.89%', '2.89%');
    expect(findProfitValues(broken, { strict: false })).toBeNull();
});

test('괄호 안 티커를 찾는다', () => {
    expect(findTicker(PIEVERSE_MISREAD)).toBe('PIEVERSE');
});
