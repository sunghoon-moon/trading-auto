import { createWorker, PSM } from 'tesseract.js';

/**
 * 인식 전처리: 흑백 변환 후 어두운 배경이면 반전 (업비트 다크 화면 인식률 향상)
 * 해상도가 낮으면 확대해서 작은 숫자도 읽히도록 함
 */
async function prepareImage(file) {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(3, Math.max(1, 1600 / bitmap.width));
    const width = Math.round(bitmap.width * scale);
    const height = Math.round(bitmap.height * scale);

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, width, height);
    if (bitmap.close) bitmap.close();

    const image = ctx.getImageData(0, 0, width, height);
    const data = image.data;
    let sum = 0;
    for (let i = 0; i < data.length; i += 4) {
        const gray = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        data[i] = gray;
        data[i + 1] = gray;
        data[i + 2] = gray;
        sum += gray;
    }

    const pixels = data.length / 4;
    const isDark = sum / pixels < 128;
    if (isDark) {
        for (let i = 0; i < data.length; i += 4) {
            data[i] = 255 - data[i];
            data[i + 1] = 255 - data[i + 1];
            data[i + 2] = 255 - data[i + 2];
        }
    }

    ctx.putImageData(image, 0, 0);
    return canvas;
}

/**
 * 이미지에서 텍스트 추출.
 * 숫자와 영문 티커만 읽도록 제한하고, 흩어진 텍스트용 PSM(sparse text)을 사용.
 * @param {File} file
 * @param {(percent: number) => void} [onProgress]
 * @returns {Promise<string>}
 */
export async function recognizeProfitShot(file, onProgress) {
    const canvas = await prepareImage(file);

    const worker = await createWorker('eng', 1, {
        logger: (m) => {
            if (onProgress && m.status === 'recognizing text') {
                onProgress(Math.round(m.progress * 100));
            }
        },
    });

    try {
        await worker.setParameters({
            tessedit_pageseg_mode: PSM.SPARSE_TEXT,
            tessedit_char_whitelist:
                '0123456789.,%()-ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz ',
            preserve_interword_spaces: '1',
        });
        const { data } = await worker.recognize(canvas);
        return data.text;
    } finally {
        await worker.terminate();
    }
}
