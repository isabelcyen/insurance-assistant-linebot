import { useState } from 'react';
import { api, getToken } from '../lib/api';
import { ErrorBox } from '../components';
import { PdfImport } from './ImportPdf';

interface Upload {
  id: string;
  headers: string[];
  mapping: Record<string, string | null>;
  row_count: number;
  fields: Record<string, { label: string; required?: boolean }>;
}
interface PreviewRow {
  row: number;
  values: Record<string, string>;
  errors: string[];
  warnings: string[];
}

/** Excel 另存的 CSV 常是 Big5：先試 UTF-8（嚴格），失敗改用 Big5 */
async function readCsv(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^﻿/, '');
  } catch {
    return new TextDecoder('big5').decode(buf);
  }
}

export function ImportPage() {
  const [mode, setMode] = useState<'pdf' | 'csv'>('pdf');
  return (
    <>
      <h1>📥 匯入中心</h1>
      <div className="tabs">
        <span className={`tab ${mode === 'pdf' ? 'active' : ''}`} onClick={() => setMode('pdf')} style={{ cursor: 'pointer' }}>
          保單 PDF（富邦產險／insure80）
        </span>
        <span className={`tab ${mode === 'csv' ? 'active' : ''}`} onClick={() => setMode('csv')} style={{ cursor: 'pointer' }}>
          到期名單 CSV
        </span>
      </div>
      {mode === 'pdf' ? <PdfImport /> : <CsvImport />}
    </>
  );
}

function CsvImport() {
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [up, setUp] = useState<Upload | null>(null);
  const [mapping, setMapping] = useState<Record<string, string | null>>({});
  const [dateFormat, setDateFormat] = useState<'ad' | 'roc'>('roc');
  const [preview, setPreview] = useState<{ counts: { ok: number; warnings: number; errors: number }; rows: PreviewRow[] } | null>(null);
  const [result, setResult] = useState<{ created: number; skipped: number } | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  };

  const onFile = (f: File) =>
    run(async () => {
      const text = await readCsv(f);
      const r = await api.post<Upload>('/imports', text, { 'content-type': 'text/csv' });
      setUp(r);
      setMapping(r.mapping);
      setStep(2);
    });

  const toPreview = () =>
    run(async () => {
      await api.put(`/imports/${up!.id}/mapping`, { mapping, date_format: dateFormat });
      setPreview(await api.get(`/imports/${up!.id}/preview`));
      setStep(3);
    });

  const commit = () =>
    run(async () => {
      setResult(await api.post(`/imports/${up!.id}/commit`, {}));
      setStep(4);
    });

  const downloadErrors = async () => {
    const res = await fetch(`/api/v1/imports/${up!.id}/errors.csv`, { headers: { authorization: `Bearer ${getToken()}` } });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(await res.blob());
    a.download = 'import-errors.csv';
    a.click();
  };

  return (
    <>
      <div className="tabs">
        {['1 上傳', '2 對應欄位', '3 預覽', '4 完成'].map((l, i) => (
          <span key={l} className={`tab ${step === i + 1 ? 'active' : ''}`}>
            {l}
          </span>
        ))}
      </div>
      <ErrorBox error={err} />

      {step === 1 && (
        <div className="card">
          <div className="body">
            <p>從保險公司系統或 Excel 匯出 CSV（UTF-8 或 Big5 都可以）。第一列需為標題，例如：客戶姓名、手機、車牌、廠牌、車型、出廠年月、險種、保險公司、保單號碼、生效日、到期日、保費。</p>
            <p className="muted">匯入後會自動建立客戶、保單、續保案件與提醒（前 30／15／10／5／3 天）。已存在的保單（同保單號碼，或同車牌＋同到期日）會略過。原始檔案在匯入完成後即刪除。</p>
            <input type="file" accept=".csv,text/csv" disabled={busy} onChange={(e) => e.target.files?.[0] && onFile(e.target.files[0])} />
          </div>
        </div>
      )}

      {step === 2 && up && (
        <div className="card">
          <div className="body">
            <p>共 {up.row_count} 筆。請確認每個欄位對應：</p>
            <table className="tbl">
              <tbody>
                {up.headers.map((h) => (
                  <tr key={h}>
                    <td>{h}</td>
                    <td>
                      <select value={mapping[h] ?? ''} onChange={(e) => setMapping({ ...mapping, [h]: e.target.value || null })}>
                        <option value="">（不匯入）</option>
                        {Object.entries(up.fields).map(([k, f]) => (
                          <option key={k} value={k}>
                            {f.label}
                            {f.required ? '＊' : ''}
                          </option>
                        ))}
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="row" style={{ margin: '10px 0' }}>
              日期格式：
              <label>
                <input type="radio" checked={dateFormat === 'roc'} onChange={() => setDateFormat('roc')} /> 民國（115/03/01）
              </label>
              <label>
                <input type="radio" checked={dateFormat === 'ad'} onChange={() => setDateFormat('ad')} /> 西元（2026-03-01）
              </label>
            </div>
            <button className="btn primary" disabled={busy} onClick={toPreview}>
              下一步：預覽
            </button>
          </div>
        </div>
      )}

      {step === 3 && preview && up && (
        <div className="card">
          <div className="body">
            <p>
              ✅ 可匯入 {preview.counts.ok} 筆（其中 ⚠️ 提醒 {preview.counts.warnings} 筆）｜❌ 錯誤 {preview.counts.errors} 筆
            </p>
            <div style={{ overflowX: 'auto', maxHeight: 400 }}>
              <table className="tbl">
                <thead>
                  <tr>
                    <th>列</th>
                    <th>客戶姓名</th>
                    <th>車牌</th>
                    <th>到期日</th>
                    <th>狀態</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.rows.map((r) => (
                    <tr key={r.row} style={{ background: r.errors.length ? '#fdecea' : r.warnings.length ? '#fff8e1' : undefined }}>
                      <td>{r.row}</td>
                      <td>{r.values.customer_name}</td>
                      <td>{r.values.plate}</td>
                      <td>{r.values.expiry_date}</td>
                      <td>{[...r.errors, ...r.warnings].join('；') || 'OK'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="row" style={{ marginTop: 10 }}>
              <button className="btn" onClick={() => setStep(2)}>
                上一步
              </button>
              <button className="btn primary" disabled={busy || preview.counts.ok === 0} onClick={commit}>
                匯入 {preview.counts.ok} 筆
              </button>
              {preview.counts.errors > 0 && (
                <button className="btn" onClick={downloadErrors}>
                  ⬇️ 錯誤清單
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {step === 4 && result && (
        <div className="banner ok">
          ✅ 匯入完成：新增 {result.created} 筆，略過（已存在或錯誤）{result.skipped} 筆。續保案件與提醒已建立。
          <div>
            <button className="btn sm" onClick={() => (setStep(1), setUp(null), setPreview(null), setResult(null))}>
              再匯入一個檔案
            </button>
          </div>
        </div>
      )}
    </>
  );
}
