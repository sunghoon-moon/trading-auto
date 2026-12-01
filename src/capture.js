import html2canvas from 'html2canvas';

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 요소 하나를 PNG로 저장 (페이지 어디에 있어도 요소 영역 기준으로 캡처) */
export async function captureElement(element, filename) {
  if (!element) return;

  await document.fonts.ready;
  await sleep(50);

  // 화면에서 축소(FitScale)돼 있어도 실제 이미지는 원래 크기여야 하므로
  // 변환이 적용되지 않는 레이아웃 크기를 쓴다.
  const width = element.offsetWidth;
  const height = element.offsetHeight;
  const canvas = await html2canvas(element, {
    scale: 2,
    width,
    height,
    useCORS: true,
    backgroundColor: null,
    removeContainer: true,
    logging: false,
    // 캡처용 복제 DOM에만 적용하는 보정
    onclone: (clonedDoc) => {
      if (!element.id) return;
      const cloned = clonedDoc.getElementById(element.id);
      if (!cloned) return;

      // html2canvas는 텍스트 baseline을 브라우저보다 아래로 그리므로(폰트 크기에 비례),
      // 'ubCapture' 클래스에서만 텍스트를 위로 보정한다. (화면 미리보기는 그대로)
      cloned.classList.add('ubCapture');

      // 화면용 축소/잘림 해제 (조상 요소의 transform, overflow)
      let node = cloned.parentElement;
      while (node && node !== clonedDoc.documentElement) {
        node.style.transform = 'none';
        node.style.overflow = 'visible';
        if (node.hasAttribute('data-fitscale')) {
          node.style.height = 'auto';
          node.style.maxWidth = 'none';
        }
        node = node.parentElement;
      }
    },
  });

  const link = document.createElement('a');
  link.href = canvas.toDataURL('image/png');
  link.download = filename;
  link.click();
}
