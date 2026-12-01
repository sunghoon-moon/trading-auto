import { useLayoutEffect, useRef, useState } from 'react';

/**
 * 고정 폭(width px)으로 그려야 하는 캡처 영역을, 화면이 좁을 때 비율만 줄여서 보여준다.
 * 레이아웃 크기(offsetWidth/offsetHeight)는 그대로이므로 이미지 저장 결과에는 영향이 없다.
 * (캡처할 때는 capture.js 의 onclone 에서 transform/overflow 를 풀어서 렌더링한다)
 */
export default function FitScale({ width, children, className = '' }) {
    const outerRef = useRef(null);
    const innerRef = useRef(null);
    const [scale, setScale] = useState(1);
    const [height, setHeight] = useState(null);

    useLayoutEffect(() => {
        const outer = outerRef.current;
        const inner = innerRef.current;
        if (!outer || !inner) return undefined;

        const update = () => {
            const avail = outer.clientWidth;
            const next = avail > 0 ? Math.min(1, avail / width) : 1;
            setScale(next);
            setHeight(inner.offsetHeight * next);
        };

        update();
        if (typeof ResizeObserver === 'undefined') return undefined;
        const observer = new ResizeObserver(update);
        observer.observe(outer);
        observer.observe(inner);
        return () => observer.disconnect();
    }, [width]);

    return (
        <div
            ref={outerRef}
            className={`fitScale ${className}`}
            data-fitscale="true"
            style={{ maxWidth: width, height: height === null ? undefined : height }}
        >
            <div
                ref={innerRef}
                className="fitScaleInner"
                style={{ width, transform: scale < 1 ? `scale(${scale})` : undefined }}
            >
                {children}
            </div>
        </div>
    );
}
