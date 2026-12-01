import { createWorker, PSM } from 'tesseract.js';

/**
 * 인식 전처리 방식. 앞에서부터 시도하고, 결과가 검증되면 멈춘다.
 *  - luma: 밝기 기준 흑백 (기본)
 *  - max: RGB 중 가장 밝은 값 기준 흑백. 다크 화면의 빨간/파란 숫자(평가손익·수익률)가 더 또렷해진다.
 *  - binarize: 흑백 두 단계로 나눠 흐린 글자를 진하게 만든다.
 * 같은 이미지라도 기기·해상도에 따라 OCR 결과가 조금씩 달라지므로 방식과 크기를 바꿔 다시 읽는다.
 */
const VARIANTS = [
    { width: 1600, gray: 'luma' },
    { width: 2200, gray: 'max', stretch: true },
    { width: 2600, gray: 'max', stretch: true, binarize: true },
];

function otsuThreshold(hist, total) {
    let sum = 0;
    for (let i = 0; i < 256; i += 1) sum += i * hist[i];
    let sumB = 0;
    let weightB = 0;
    let best = 0;
    let threshold = 128;
    for (let i = 0; i < 256; i += 1) {
        weightB += hist[i];
        if (weightB === 0) continue;
        const weightF = total - weightB;
        if (weightF === 0) break;
        sumB += i * hist[i];
        const meanB = sumB / weightB;
        const meanF = (sum - sumB) / weightF;
        const between = weightB * weightF * (meanB - meanF) ** 2;
        if (between > best) {
            best = between;
            threshold = i;
        }
    }
    return threshold;
}

/** 흑백 변환 → 어두운 배경이면 반전 → (선택) 대비 늘리기 / 이진화 */
function prepareImage(bitmap, variant) {
    const scale = Math.min(3, Math.max(1, variant.width / bitmap.width));
    const width = Math.round(bitmap.width * scale);
    const height = Math.round(bitmap.height * scale);

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, width, height);

    const image = ctx.getImageData(0, 0, width, height);
    const data = image.data;
    const pixels = data.length / 4;
    let sum = 0;
    for (let i = 0; i < data.length; i += 4) {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const gray = variant.gray === 'max' ? Math.max(r, g, b) : 0.299 * r + 0.587 * g + 0.114 * b;
        data[i] = gray;
        sum += gray;
    }

    const invert = sum / pixels < 128;
    const hist = new Array(256).fill(0);
    for (let i = 0; i < data.length; i += 4) {
        const v = Math.round(invert ? 255 - data[i] : data[i]);
        data[i] = v;
        hist[v] += 1;
    }

    // 대비 늘리기: 하위/상위 1% 를 0/255 로 맞춘다
    let lo = 0;
    let hi = 255;
    if (variant.stretch) {
        let acc = 0;
        for (lo = 0; lo < 255 && acc + hist[lo] < pixels * 0.01; lo += 1) acc += hist[lo];
        acc = 0;
        for (hi = 255; hi > lo && acc + hist[hi] < pixels * 0.01; hi -= 1) acc += hist[hi];
        if (hi - lo < 16) {
            lo = 0;
            hi = 255;
        }
    }
    const threshold = variant.binarize ? otsuThreshold(hist, pixels) : -1;

    for (let i = 0; i < data.length; i += 4) {
        let v = data[i];
        if (variant.stretch) v = Math.max(0, Math.min(255, ((v - lo) * 255) / (hi - lo)));
        if (threshold >= 0) v = data[i] > threshold ? 255 : 0;
        data[i] = v;
        data[i + 1] = v;
        data[i + 2] = v;
        data[i + 3] = 255;
    }

    ctx.putImageData(image, 0, 0);
    return canvas;
}

/**
 * 이미지에서 텍스트 추출.
 * 숫자와 영문 티커만 읽도록 제한하고, 흩어진 텍스트용 PSM(sparse text)을 사용.
 * accept(text)가 true를 반환하면 그 결과에서 멈추고, 아니면 다른 전처리로 다시 읽는다.
 * @param {File} file
 * @param {(progress: {percent: number, pass: number, total: number}) => void} [onProgress]
 * @param {(text: string) => boolean} [accept]
 * @returns {Promise<{text: string, texts: string[], accepted: boolean}>}
 */
export async function recognizeProfitShot(file, onProgress, accept) {
    const bitmap = await createImageBitmap(file);
    let pass = 0;

    const worker = await createWorker('eng', 1, {
        logger: (m) => {
            if (onProgress && m.status === 'recognizing text') {
                onProgress({ percent: Math.round(m.progress * 100), pass: pass + 1, total: VARIANTS.length });
            }
        },
    });

    const texts = [];
    try {
        await worker.setParameters({
            tessedit_pageseg_mode: PSM.SPARSE_TEXT,
            tessedit_char_whitelist:
                '0123456789.,%()-ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz ',
            preserve_interword_spaces: '1',
        });

        for (pass = 0; pass < VARIANTS.length; pass += 1) {
            const canvas = prepareImage(bitmap, VARIANTS[pass]);
            const { data } = await worker.recognize(canvas);
            texts.push(data.text);
            if (accept && accept(data.text)) {
                return { text: data.text, texts, accepted: true };
            }
        }
        return { text: texts.join('\n'), texts, accepted: false };
    } finally {
        if (bitmap.close) bitmap.close();
        await worker.terminate();
    }
}
