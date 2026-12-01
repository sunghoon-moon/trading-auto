import { useEffect, useMemo, useRef, useState } from 'react';
import { recognizeProfitShot } from './ocr';
import {
    buildRecordFromForm,
    checkConsistency,
    findProfitValues,
    findTicker,
    toNum,
} from './profitParser';
import './ScreenshotImport.css';

const EMPTY_FORM = {
    ticker: '',
    buyPrice: '',
    holdings: '',
    buyAmount: '',
    evalAmount: '',
    pnl: '',
    rate: '',
};

const FIELDS = [
    { key: 'ticker', label: '티커' },
    { key: 'buyPrice', label: '매수평균가' },
    { key: 'holdings', label: '보유수량' },
    { key: 'buyAmount', label: '매수금액' },
    { key: 'evalAmount', label: '평가금액' },
    { key: 'pnl', label: '평가손익' },
    { key: 'rate', label: '수익률(%)' },
];

/** 수익률 화면 스크린샷을 읽어 기록을 추가하는 패널 (기록·최신화 탭 상단) */
export default function ScreenshotImport({ markets, records, onAdd }) {
    const [file, setFile] = useState(null);
    const [previewUrl, setPreviewUrl] = useState('');
    const [busy, setBusy] = useState(false);
    const [progress, setProgress] = useState({ percent: 0, pass: 1, total: 1 });
    const [form, setForm] = useState(EMPTY_FORM);
    const [autoOk, setAutoOk] = useState(null); // true 자동 검증 통과 / false 실패 / null 아직 없음
    const [ocrText, setOcrText] = useState('');
    const [message, setMessage] = useState('');
    const [dragging, setDragging] = useState(false);
    const inputRef = useRef(null);

    useEffect(() => {
        return () => {
            if (previewUrl) URL.revokeObjectURL(previewUrl);
        };
    }, [previewUrl]);

    const checks = useMemo(() => checkConsistency(form), [form]);
    const hasForm = autoOk !== null || Object.values(form).some((v) => v !== '');

    const loadFile = (picked) => {
        if (!picked) return;
        setFile(picked);
        setPreviewUrl(URL.createObjectURL(picked));
        setForm(EMPTY_FORM);
        setAutoOk(null);
        setOcrText('');
        setMessage('');
    };

    const handleFile = (e) => {
        loadFile(e.target.files && e.target.files[0]);
    };

    // 드래그 앤 드롭 (PC)
    const hasFiles = (e) => Array.from(e.dataTransfer.types || []).includes('Files');

    const handleDragOver = (e) => {
        if (busy || !hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setDragging(true);
    };

    const handleDragLeave = (e) => {
        // 자식 요소로 이동할 때 깜빡이지 않도록 영역 밖으로 나갈 때만 해제
        if (e.currentTarget.contains(e.relatedTarget)) return;
        setDragging(false);
    };

    const handleDrop = (e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        setDragging(false);
        if (busy) return;
        const dropped = Array.from(e.dataTransfer.files || []).find((f) => f.type.startsWith('image/'));
        if (!dropped) {
            setMessage('이미지 파일만 놓을 수 있습니다.');
            return;
        }
        if (inputRef.current) inputRef.current.value = '';
        loadFile(dropped);
    };

    const handleRecognize = async () => {
        if (!file) return;
        setBusy(true);
        setProgress({ percent: 0, pass: 1, total: 1 });
        setMessage('이미지 인식 중… (처음에는 언어 데이터를 내려받아 조금 걸릴 수 있습니다)');
        try {
            const result = await recognizeProfitShot(
                file,
                setProgress,
                (t) => findProfitValues(t) !== null
            );
            const allText = result.texts.join('\n');
            setOcrText(result.texts.join('\n\n----- 다시 읽기 -----\n\n'));
            const ticker = findTicker(allText, markets);

            // 1) 모든 숫자가 맞는 조합 (한 번 읽은 결과 → 여러 번 읽은 숫자 합친 결과)
            // 2) 없으면 평가손익·수익률 중 하나만 맞는 조합 (읽은 순서대로)
            let values = result.accepted ? findProfitValues(result.text) : findProfitValues(allText);
            if (!values) {
                for (const t of [...result.texts, allText]) {
                    values = findProfitValues(t, { strict: false });
                    if (values) break;
                }
            }

            if (values) {
                const { partial, ...fields } = values;
                setForm({ ticker, ...fields });
                setAutoOk(true);
                setMessage(
                    partial
                        ? '인식 완료 — 평가손익(또는 수익률)이 흐리게 읽혀 계산값으로 채웠습니다. 화면 숫자와 같은지 확인 후 추가하세요.'
                        : '인식 완료 — 숫자끼리 계산이 맞습니다. 확인 후 기록에 추가하세요.'
                );
            } else {
                setForm({ ...EMPTY_FORM, ticker });
                setAutoOk(false);
                setMessage(
                    `자동 인식에 실패했습니다. (${result.texts.length}번 다시 읽음) 화면을 자르거나 줄이지 않은 원본 스크린샷으로 다시 시도해 주세요.`
                );
            }
        } catch (err) {
            console.error(err);
            setMessage('이미지 인식 중 오류가 발생했습니다.');
        } finally {
            setBusy(false);
        }
    };

    const setField = (key) => (e) => {
        const value = e.target.value;
        setForm((prev) => ({ ...prev, [key]: value }));
    };

    const reset = () => {
        setFile(null);
        setPreviewUrl('');
        setForm(EMPTY_FORM);
        setAutoOk(null);
        setOcrText('');
        if (inputRef.current) inputRef.current.value = '';
    };

    const handleAdd = () => {
        const ticker = form.ticker.trim().toUpperCase();
        const buy = toNum(form.buyAmount);
        const hold = toNum(form.holdings);
        const avg = toNum(form.buyPrice);

        if (!ticker) {
            setMessage('티커를 입력하세요.');
            return;
        }
        if (!(avg > 0 && hold > 0 && buy > 0)) {
            setMessage('매수평균가, 보유수량, 매수금액을 입력하세요.');
            return;
        }

        const failed = checks.filter((c) => !c.ok);
        if (failed.length > 0) {
            const names = failed.map((c) => c.label).join(', ');
            if (!window.confirm(`계산이 맞지 않는 항목이 있습니다.\n(${names})\n그래도 추가할까요?`)) return;
        }

        const dup = records.some(
            (r) =>
                r.ticker === ticker &&
                r.buyAmount === buy &&
                Math.abs(r.holdings - hold) < 1e-8
        );
        if (dup && !window.confirm('같은 종목·매수금액·보유수량 기록이 이미 있습니다. 그래도 추가할까요?')) {
            return;
        }

        const koreanName = (markets.find((m) => m.ticker === ticker) || {}).koreanName;
        const record = buildRecordFromForm({ ...form, ticker }, koreanName);
        onAdd(record);
        setMessage(`${record.coinName} 기록을 추가했습니다. 아래 목록에서 선택해 현재가를 입력하세요.`);
        reset();
    };

    return (
        <div
            className={`adm-panel shotImport${dragging ? ' dragging' : ''}`}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
        >
            <div className="adm-panel-title">스크린샷으로 기록 추가</div>
            <div className="shotDropHint">
                {dragging ? '여기에 놓으세요' : '수익률 화면 이미지를 이 영역으로 끌어다 놓거나 아래에서 파일을 선택하세요.'}
            </div>

            <div className="inputWrap">
                <input
                    ref={inputRef}
                    type="file"
                    accept="image/*"
                    onChange={handleFile}
                    disabled={busy}
                />
            </div>

            {previewUrl && <img className="shotPreview" src={previewUrl} alt="업로드한 수익률 화면" />}

            <div className="btnRow">
                <button
                    type="button"
                    className="adm-btn primary"
                    onClick={handleRecognize}
                    disabled={!file || busy}
                >
                    {busy
                        ? `인식 중… ${progress.pass > 1 ? `(다시 읽기 ${progress.pass}/${progress.total}) ` : ''}${progress.percent}%`
                        : '인식하기'}
                </button>
            </div>

            {hasForm && (
                <>
                    <div className="shotGrid">
                        {FIELDS.map((f) => (
                            <div className="inputWrap" key={f.key}>
                                <div className="label">{f.label}</div>
                                <input
                                    type="text"
                                    value={form[f.key]}
                                    onChange={setField(f.key)}
                                    disabled={busy}
                                />
                            </div>
                        ))}
                    </div>

                    {checks.length > 0 && (
                        <div className="shotChecks">
                            {checks.map((c) => (
                                <div key={c.key} className={c.ok ? 'shotOk' : 'shotNg'}>
                                    {c.ok ? '확인' : '불일치'} · {c.label} ({c.detail})
                                </div>
                            ))}
                        </div>
                    )}

                    <div className="btnRow">
                        <button type="button" className="adm-btn primary" onClick={handleAdd} disabled={busy}>
                            기록에 추가
                        </button>
                    </div>
                </>
            )}

            {message && <div className="shotMsg">{message}</div>}

            {ocrText && (
                <details className="shotOcr">
                    <summary>OCR 원문 보기</summary>
                    <pre>{ocrText}</pre>
                </details>
            )}
        </div>
    );
}
