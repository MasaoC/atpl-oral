// 読み上げ（ブラウザ標準の音声合成。iPhone・Mac とも追加の費用なし）
export const supported = typeof window !== 'undefined' && 'speechSynthesis' in window;

let voice = null;
function pickVoice() {
  if (!supported) return;
  const vs = speechSynthesis.getVoices();
  voice = vs.find((v) => v.lang === 'ja-JP' && /Kyoko|O-ren|Otoya|Hattori/.test(v.name))
    || vs.find((v) => v.lang === 'ja-JP') || vs.find((v) => v.lang?.startsWith('ja')) || null;
}
if (supported) {
  pickVoice();
  speechSynthesis.addEventListener?.('voiceschanged', pickVoice);
}

/** 読みやすい文に整える（記号や Markdown を外す） */
export function plain(s) {
  return String(s ?? '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/[⟦⟧「」『』]/g, '')
    .replace(/→/g, '、')
    .replace(/[／/]/g, '、')
    .replace(/\s+/g, ' ')
    .trim();
}

// テストで差し替えられるように、実際に話す処理はここに置く
export const engine = {
  speak(text, rate) {
    return new Promise((resolve) => {
      if (!supported || !text) { resolve(); return; }
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'ja-JP';
      if (voice) u.voice = voice;
      u.rate = rate;
      let done = false;
      const finish = () => { if (!done) { done = true; clearTimeout(timer); resolve(); } };
      u.onend = finish;
      u.onerror = finish;
      // 読み終わりの通知が来ないことがある（iPhone）ので、長さから時間切れを決めておく
      const timer = setTimeout(finish, (text.length * 0.3 / rate + 5) * 1000);
      speechSynthesis.speak(u);
    });
  },
  cancel() { if (supported) speechSynthesis.cancel(); },
};

export async function speak(text, rate = 1) {
  // iPhone の Safari は、止めた直後に読ませると無視することがあるので、読み上げ中なら止めて少し待つ
  if (supported && (speechSynthesis.speaking || speechSynthesis.pending)) {
    engine.cancel();
    await new Promise((r) => setTimeout(r, 150));
  }
  return engine.speak(plain(text), rate);
}
export const stop = () => engine.cancel();

// 画面が消えると読み上げも止まるので、聞き流しの間は画面を点けておく（対応している端末だけ）
let lock = null;
export async function keepAwake(on) {
  try {
    if (on && !lock && navigator.wakeLock) lock = await navigator.wakeLock.request('screen');
    else if (!on && lock) { await lock.release(); lock = null; }
  } catch { lock = null; }
}
