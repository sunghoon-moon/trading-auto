import { useEffect, useState } from 'react';
import './ImageSheet.css';

/**
 * 캡처된 이미지를 화면 아래 패널로 보여 준다. (iPhone 전용: 길게 눌러 사진에 저장)
 * capture.js 가 'capture-ready' 이벤트로 이미지를 넘긴다.
 */
export default function ImageSheet() {
    const [items, setItems] = useState([]);

    useEffect(() => {
        const onReady = (e) => {
            const { dataUrl, filename } = e.detail;
            setItems((prev) => [...prev, { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, dataUrl, filename }]);
        };
        window.addEventListener('capture-ready', onReady);
        return () => window.removeEventListener('capture-ready', onReady);
    }, []);

    if (items.length === 0) return null;

    return (
        <div className="imgSheet" role="dialog" aria-label="생성된 이미지">
            <div className="imgSheetHead">
                <b>생성된 이미지 {items.length}장</b>
                <button type="button" className="adm-btn sm" onClick={() => setItems([])}>
                    닫기
                </button>
            </div>
            <p className="imgSheetHint">이미지를 길게 눌러 &quot;사진에 저장&quot;을 선택하세요.</p>
            <div className="imgSheetList">
                {items.map((it) => (
                    <figure key={it.id}>
                        <img src={it.dataUrl} alt={it.filename} />
                        <figcaption>{it.filename}</figcaption>
                    </figure>
                ))}
            </div>
        </div>
    );
}
