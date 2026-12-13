/** 瀏覽器語音輸入（Web Speech API；iOS Safari／Android Chrome 支援度不一，不支援時隱藏按鈕） */
type Rec = { lang: string; interimResults: boolean; continuous: boolean; start(): void; stop(): void; onresult: (e: any) => void; onend: () => void; onerror: (e: any) => void };

export function speechSupported(): boolean {
  return typeof window !== 'undefined' && !!((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition);
}

export function startDictation(onText: (t: string, final: boolean) => void, onEnd: () => void): () => void {
  const C = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
  const r: Rec = new C();
  r.lang = 'zh-TW';
  r.interimResults = true;
  r.continuous = true;
  r.onresult = (e) => {
    for (let i = e.resultIndex; i < e.results.length; i++) onText(e.results[i][0].transcript, e.results[i].isFinal);
  };
  r.onend = onEnd;
  r.onerror = onEnd;
  r.start();
  return () => r.stop();
}
