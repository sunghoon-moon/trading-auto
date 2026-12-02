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
  // 배경 이미지 비율이 소수점으로 떨어질 때(예: 361.95px → offsetHeight 362px)
  // 하단 1px 빈틈에 아티팩트가 생기지 않도록 내림(floor) 높이를 사용한다.
  const width = element.offsetWidth;
  const bgImg = element.querySelector(':scope > img');
  const height =
    bgImg && bgImg.naturalWidth > 0 && bgImg.naturalHeight > 0
      ? Math.floor((width * bgImg.naturalHeight) / bgImg.naturalWidth)
      : element.offsetHeight;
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

      isolateCapture(clonedDoc, cloned);
    },
  });

  const dataUrl = canvas.toDataURL('image/png');

  // iPhone/iPad 사파리는 자동 다운로드가 저장되지 않고 팝업만 뜬다.
  // 대신 화면(ImageSheet)에 이미지를 띄워 길게 눌러 "사진에 저장"하게 한다.
  if (isIOS()) {
    window.dispatchEvent(new CustomEvent('capture-ready', { detail: { dataUrl, filename } }));
    return;
  }

  const link = document.createElement('a');
  link.href = dataUrl;
  link.download = filename;
  link.click();
}

/**
 * 캡처 영역 밖의 요소(고정 패널, 상단 바, 다른 카드 등)가 겹쳐서 이미지에 섞이지 않도록
 * 복제 DOM에서 숨긴다. (조상 요소는 레이아웃 유지를 위해 그대로 둔다)
 */
function isolateCapture(clonedDoc, cloned) {
  const keep = new Set();
  let n = cloned;
  while (n) {
    keep.add(n);
    n = n.parentElement;
  }
  cloned.querySelectorAll('*').forEach((el) => keep.add(el));

  clonedDoc.body.querySelectorAll('*').forEach((el) => {
    if (!keep.has(el)) el.style.setProperty('visibility', 'hidden', 'important');
  });

}

export function isIOS() {
  const ua = navigator.userAgent || '';
  const iPadOS = navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
  return /iPad|iPhone|iPod/.test(ua) || iPadOS;
}
