/**
 * 語音轉文字：呼叫 OpenAI 相容的 /audio/transcriptions API（例如 OpenAI、Groq 等）。
 * 規格 §6.2：開發第一週以真實錄音比較各家辨識率後再定案；此處保持供應商可替換。
 * 請選用「不將資料用於訓練」的方案。
 */
export interface SttConfig {
  url?: string;
  key?: string;
  model?: string;
}

export async function transcribe(cfg: SttConfig, audio: ArrayBuffer, mime: string, fetcher: typeof fetch = fetch): Promise<string | null> {
  if (!cfg.url || !cfg.key) return null;
  const form = new FormData();
  const ext = mime.includes('mp4') || mime.includes('m4a') ? 'm4a' : mime.includes('webm') ? 'webm' : mime.includes('ogg') ? 'ogg' : 'mp3';
  form.append('file', new File([audio], `audio.${ext}`, { type: mime }));
  form.append('model', cfg.model ?? 'whisper-1');
  form.append('language', 'zh');
  form.append('prompt', '以下是台灣保險業務員的訪談紀錄，請使用繁體中文。常見詞：實支實付、附約、豁免、照會、要保書、強制險、任意險、第三人責任險、理賠、續保。');
  const res = await fetcher(cfg.url, { method: 'POST', headers: { authorization: `Bearer ${cfg.key}` }, body: form });
  if (!res.ok) {
    console.error('STT failed', res.status, await res.text());
    return null;
  }
  const j = (await res.json()) as { text?: string };
  return j.text?.trim() || null;
}
