import { store } from './store.js';
import * as cr from './crypto.js';
import * as speech from './speech.js';
import { pendingUpdate } from './updates.js';
import {
  computeAll, todayQueue, dueReviews, newQuota, eligibleNew, dayIndex, dayStartTs, IMPORTANCE, LEARN_DELAY,
  INTRO_DEADLINE_DAYS, SWEEP_DAYS,
} from './scheduler.js';

const $app = document.getElementById('app');
const FEEDBACK_CATS = ['要確認の回答', '答えが誤り', '情報が古い', '長すぎる', '分割すべき', '質問があいまい', 'その他'];
const RATING_LABEL = { ok: 'OK', meh: 'まぁまぁ', ng: 'NG' };
const TYPE_LABEL = { qa: '', list: '列挙', basis: '根拠', self: '自分の言葉で' };
// 評価の目安（問題の種類ごと）。列挙は言えた項目の割合からおすすめを出す
const CRITERIA = {
  qa: 'OK＝結論が言えた（言い回しは違ってよい） ／ まぁまぁ＝要点が1つ抜けた・詰まった ／ NG＝結論が言えない・誤り',
  list: '言えた項目をタップ：9割以上 OK ／ 6割以上 まぁまぁ ／ 未満 NG',
  basis: 'OK＝内容と根拠の名前が言えた（言い回しは違ってよい） ／ まぁまぁ＝根拠の名前だけ出ない ／ NG＝内容が言えない',
  self: 'OK＝解答例の要素をおおむね押さえた ／ まぁまぁ＝要素が1つ抜けた ／ NG＝説明できない',
};
const suggestRating = (got, total) => (got / total >= 0.9 ? 'ok' : got / total >= 0.6 ? 'meh' : 'ng');
const MODE_LABEL = {
  today: '今日の学習', extra: '新規の追加', mock: '模擬審査', chapter: '章別', weak: '弱点', reverse: '逆引き', listen: '聞き流し',
  check: '要確認を確かめる',
};
const NO_RECORD = ['reverse', 'listen', 'check']; // 評価を記録しないモード
const BROWSE = ['reverse', 'check']; // 答えを見て「次へ」で進むモード（評価しない）
/** 要確認のうち、B777 との違い（787 の値や Rev.5 の機種例）を確かめるもの */
const TYPE_CHECK = /787|777|Rev\.?5/;
const typeCheckCards = () => DATA.cards.filter((c) => c.flags?.some((f) => TYPE_CHECK.test(f)));
const IMP_RANK = { 高: 0, 中: 1, 低: 2 };
const LEARN_MODES = ['today', 'extra', 'chapter']; // 初めての問題を「まず覚える」から始めるモード

let DATA = null;
let byId = new Map();
let sched = null;
let screen = 'home';
let session = null;
let modal = null;
let flash = '';
let zoom = null; // 拡大表示中の画像
let ghForm = { repo: '', token: '', msg: '', ok: null }; // GitHub 設定の入力中の値と結果（失敗しても消さない）

// ---------- 共通 ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const md = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/\n/g, '<br>');
const settings = () => ({
  examDate: DATA.examDate, newPerDay: null, learnFirst: true, voice: false, voiceAuto: false, thinkSec: 8, voiceRate: 1, voicePoints: true,
  ...store.settings(),
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const md2 = (idx) => { const d = new Date(dayStartTs(idx)); return `${d.getMonth() + 1}/${d.getDate()}`; };
const WD = '日月火水木金土';
const now = () => Date.now();

function recompute() {
  sched = computeAll(DATA.cards, store.all(), DATA.resolutions, settings(), now());
}

/** 書きかけの「自分の答え」を保存する（評価や再描画で消えないように） */
function saveSelfDraft() {
  const ta = document.getElementById('self-text');
  if (!ta) return false;
  const id = ta.dataset.id;
  const saved = sched.selfAnswers.get(id)?.text || '';
  if (ta.value === saved) return false;
  store.add({ t: 'self', id, text: ta.value });
  recompute();
  return true;
}

let lastRenderKey = '';

function render() {
  saveSelfDraft();
  const key = screen === 'session' && session ? `${session.kind}:${session.pos}:${session.revealed}` : screen;
  const openDetails = key === lastRenderKey
    ? [...document.querySelectorAll('#app details')].map((d) => d.open) : null;
  const html = { home: viewHome, session: viewSession, done: viewDone, settings: viewSettings, feedback: viewFeedbackList }[screen]();
  $app.innerHTML = html + (modal ? viewModal() : '') + (flash ? `<div class="flash">${esc(flash)}</div>` : '')
    + (zoom ? `<div class="zoom-bg" data-act="unzoom">${imgTag(zoom, 'unzoom')}</div>` : '');
  hydrateImages();
  if (openDetails) document.querySelectorAll('#app details').forEach((d, i) => { if (i < openDetails.length) d.open = openDetails[i]; });
  lastRenderKey = key;
  if (flash) setTimeout(() => { flash = ''; document.querySelector('.flash')?.remove(); }, 2000);
  const ta = document.querySelector('[data-autofocus]');
  if (ta) ta.focus();
}

const imgURLs = new Map();
const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' };
function imageURL(name) {
  if (!DATA.encrypted) return Promise.resolve(`images/${name}`);
  if (!imgURLs.has(name)) {
    imgURLs.set(name, (async () => {
      const r = await fetch(`images/${name}.enc`);
      if (!r.ok) throw new Error(r.status);
      const buf = await cr.decryptBytes(await r.arrayBuffer());
      const head = new Uint8Array(buf, 0, 4);
      const type = head[0] === 0xff && head[1] === 0xd8 ? 'image/jpeg' : head[0] === 0x89 && head[1] === 0x50 ? 'image/png'
        : MIME[name.split('.').pop().toLowerCase()] || 'image/jpeg';
      return URL.createObjectURL(new Blob([buf], { type }));
    })());
  }
  return imgURLs.get(name);
}
function hydrateImages() {
  document.querySelectorAll('#app img[data-img]:not([src])').forEach((img) => {
    imageURL(img.dataset.img).then((u) => { img.src = u; }, () => { img.alt = '画像を読み込めません'; });
  });
}
const imgTag = (name, act = 'zoom') => `<img data-img="${esc(name)}" data-act="${act}" alt="" ${DATA.encrypted ? '' : `src="images/${esc(name)}"`}>`;

function go(s) { screen = s; modal = null; render(); window.scrollTo(0, 0); }

// ---------- 試験までの見通し ----------
function viewOutlook(t, nq) {
  const today = dayIndex(t);
  const target = sched.examDay - INTRO_DEADLINE_DAYS;
  const firsts = DATA.cards.map((c) => sched.info.get(c.id).firstAt).filter((f) => f != null);
  const startDay = firsts.length ? Math.min(...firsts.map(dayIndex)) : today;
  // ペースは終わった日（昨日まで、最大7日）で測る。今日の分は、入れたほうが速くなるときだけ入れる
  const span = Math.min(7, today - startDay);
  const past = span > 0 ? firsts.filter((f) => dayIndex(f) >= today - span && dayIndex(f) < today).length / span : 0;
  const withToday = firsts.filter((f) => dayIndex(f) >= today - span).length / (span + 1);
  const pace = Math.max(past, withToday);
  const daysToTarget = target - today + 1;
  const need = daysToTarget > 0 ? Math.ceil(nq.unseen / daysToTarget) : nq.unseen;
  const finish = pace > 0 ? today + Math.ceil(nq.unseen / pace) - 1 : null;
  let plan;
  if (!nq.unseen) {
    plan = '<div class="ol-main good">全問を一通り学習しました</div>';
  } else if (span === 0) {
    plan = `<div class="ol-main">1日 <b>${need}</b> 問のペースで、${md2(target)} までに一通り終わります</div>
      <div class="sub">今日の新規 ${nq.introducedToday}/${nq.quota}。明日から、実際のペースで見通しを出します。</div>`;
  } else {
    const ok = finish != null && finish <= target;
    plan = `<div class="ol-main ${ok ? 'good' : 'late'}">${finish != null
      ? `最近${span}日のペース（1日 ${pace.toFixed(1)} 問）なら、一通り終わるのは <b>${md2(finish)}</b>`
      : '最近の新規がなく、このままでは終わりません'}
      <span class="ol-tag">${ok ? '順調' : '遅れ'}</span></div>
      ${ok ? '' : `<div class="sub">目標に間に合わせるには 1日 <b>${need}</b> 問（「新規を5問追加」も使えます）</div>`}`;
  }
  const forecast = Array.from({ length: 7 }, (_, i) => {
    const d = today + i;
    const n = DATA.cards.filter((c) => {
      const x = sched.info.get(c.id);
      if (x.firstAt == null || x.due == null) return false;
      const dd = dayIndex(x.due);
      return i === 0 ? dd <= d : dd === d;
    }).length;
    return { d, n };
  });
  const max = Math.max(1, ...forecast.map((f) => f.n));
  const bars = forecast.map((f, i) => `<div class="fc"><div class="fc-n">${f.n}</div>
    <div class="fc-bar"><div style="height:${Math.round((f.n / max) * 100)}%"></div></div>
    <div class="fc-d">${i === 0 ? '今日' : `${md2(f.d)}<br>${WD[new Date(dayStartTs(f.d)).getDay()]}`}</div></div>`).join('');
  return `<section class="outlook"><h2>試験までの見通し</h2>
    ${plan}
    <div class="sub">目標：試験の${INTRO_DEADLINE_DAYS}日前（${md2(target)}）までに全${DATA.cards.length}問を一通り。
      最終週（${md2(sched.examDay - SWEEP_DAYS)}〜）は全問をもう一度出します。</div>
    <div class="label">今後7日の復習の数（新規は別）</div>
    <div class="forecast">${bars}</div></section>`;
}

// ---------- ホーム ----------
function viewHome() {
  const t = now();
  const today = dayIndex(t);
  const daysLeft = sched.examDay - today;
  const due = dueReviews(DATA.cards, sched, t).length;
  const nq = newQuota(DATA.cards, sched, settings(), t);
  const seen = DATA.cards.filter((c) => sched.info.get(c.id).firstAt != null);
  const high = DATA.cards.filter((c) => sched.info.get(c.id).importance === '高');
  const highOk = high.filter((c) => (sched.info.get(c.id).R ?? 0) >= 0.9).length;
  const solid = seen.filter((c) => { const x = sched.info.get(c.id); return x.reviews >= 2 && (x.R ?? 0) >= 0.9; }).length;
  const openFb = sched.feedback.filter((f) => !f.resolution).length;
  const checkLeft = typeCheckCards().filter((c) => !flagNote(c.id)).length;
  const chapters = [...new Set(DATA.cards.map((c) => c.chapter))];
  const st = store.status();
  const todayDone = DATA.cards.filter((c) => sched.info.get(c.id).history.some((h) => dayIndex(h.at) === today)).length;

  const chapterRows = chapters.map((ch) => {
    const cs = DATA.cards.filter((c) => c.chapter === ch);
    const s = cs.filter((c) => sched.info.get(c.id).firstAt != null);
    const avgR = s.length ? s.reduce((a, c) => a + sched.info.get(c.id).R, 0) / s.length : 0;
    const cover = s.length / cs.length;
    const level = s.length === 0 ? 'none' : avgR >= 0.9 ? 'good' : avgR >= 0.75 ? 'mid' : 'low';
    return `<div class="chapter">
      <div class="ch-name">${esc(ch)}</div>
      <div class="ch-bar"><div class="ch-fill ${level}" style="width:${Math.round(cover * 100)}%"></div></div>
      <div class="ch-num">${s.length}/${cs.length}${s.length ? ` ・ ${Math.round(avgR * 100)}%` : ''}</div>
      <div class="ch-btns">
        <button class="small" data-act="start" data-kind="chapter" data-chapter="${esc(ch)}">練習</button>
        <button class="small" data-act="start" data-kind="mock" data-chapter="${esc(ch)}">模擬</button>
        ${speech.supported ? `<button class="small" data-act="start" data-kind="listen" data-chapter="${esc(ch)}" title="聞き流し">聞く</button>` : ''}
      </div></div>`;
  }).join('');

  return `
  <header class="top"><h1>ATPL口述</h1><button class="link" data-act="go" data-to="settings">設定</button></header>
  ${DATA.errors?.length ? `<div class="warn">問題データにエラーがあります（${DATA.errors.length}件）。<br>${DATA.errors.slice(0, 5).map(esc).join('<br>')}</div>` : ''}
  <section class="hero">
    <div class="countdown"><span class="big">${daysLeft >= 0 ? daysLeft : '-'}</span>日<div class="sub">試験日 ${esc(settings().examDate)}</div></div>
    <div class="today">
      <div>復習 <b>${due}</b> ・ 新規 <b>${nq.remaining}</b><span class="sub">（1日 ${nq.quota}）</span></div>
      <button class="primary" data-act="start" data-kind="today" ${due + nq.remaining === 0 ? 'disabled' : ''}>今日の学習を始める</button>
      <div class="sub">今日やった問題 ${todayDone}${nq.unseen ? ` ・ 未学習 ${nq.unseen}
        <button class="link light" data-act="start" data-kind="extra">新規を5問追加</button>` : ''}</div>
    </div>
  </section>
  <section class="stats">
    <div><div class="label">学習済み</div><div class="val">${seen.length}<small>/${DATA.cards.length}</small></div></div>
    <div><div class="label">重要度「高」の定着</div><div class="val">${highOk}<small>/${high.length}</small></div></div>
    <div><div class="label">定着（2回以上・想起90%以上）</div><div class="val">${solid}<small>/${DATA.cards.length}</small></div></div>
  </section>
  ${viewOutlook(t, nq)}
  <section class="modes">
    <button data-act="start" data-kind="mock">模擬審査（全章を審査の流れで）</button>
    <button data-act="start" data-kind="weak" ${seen.length ? '' : 'disabled'}>弱点 20問</button>
    <button data-act="start" data-kind="reverse">逆引き（根拠 → 内容）</button>
    ${checkLeft ? `<button data-act="start" data-kind="check">要確認を確かめる（B777 との違い・残り ${checkLeft}問）</button>` : ''}
    ${speech.supported ? '<button data-act="start" data-kind="listen">聞き流し（音声・全章）</button>' : ''}
  </section>
  <section><h2>章ごとの定着</h2><div class="chapters">${chapterRows}</div>
    <div class="sub">バーは学習済みの割合、％は現在の平均想起確率</div></section>
  <section class="foot">
    <button class="link" data-act="go" data-to="feedback">不備メモ：未対応 ${openFb} 件</button>
    <span class="sync ${st.ok === false ? 'bad' : ''}">${esc(st.message)}${st.pending ? ` ・ 未送信 ${st.pending}` : ''}</span>
  </section>`;
}

// ---------- 出題 ----------
function ancestors(id) {
  const out = [];
  let c = byId.get(id);
  while (c?.parent && byId.has(c.parent) && !out.includes(c.parent)) { out.push(c.parent); c = byId.get(c.parent); }
  return out;
}

function startSession(kind, chapter) {
  const t = now();
  let queue = [];
  const inChapter = (c) => !chapter || c.chapter === chapter;
  if (kind === 'today') queue = todayQueue(DATA.cards, sched, settings(), t);
  else if (kind === 'extra') queue = eligibleNew(DATA.cards, sched).slice(0, 5).map((c) => c.id);
  else if (kind === 'mock' || kind === 'chapter' || kind === 'listen') {
    queue = DATA.cards.filter(inChapter).sort((a, b) => a.order - b.order).map((c) => c.id);
  } else if (kind === 'weak') {
    const score = (c) => { const x = sched.info.get(c.id); return x.lapses * 2 + (1 - (x.R ?? 1)) * 5 + (x.lastRating === 'ng' ? 3 : 0); };
    queue = DATA.cards.filter((c) => sched.info.get(c.id).firstAt != null)
      .sort((a, b) => score(b) - score(a)).slice(0, 20).map((c) => c.id);
  } else if (kind === 'check') {
    // メモ済みのものは除き、重要度（本人が変えたもの）の高い順、審査の流れの順
    const imp = (c) => IMP_RANK[sched.info.get(c.id).importance] ?? 1;
    queue = typeCheckCards().filter((c) => !flagNote(c.id))
      .sort((a, b) => imp(a) - imp(b) || a.order - b.order).map((c) => c.id);
  } else if (kind === 'reverse') {
    const items = [];
    for (const c of DATA.cards.filter(inChapter)) (c.basis || []).forEach((b, i) => items.push({ cardId: c.id, i }));
    queue = items.sort(() => Math.random() - 0.5);
  }
  if (!queue.length) { flash = '出題できる問題がありません'; render(); return; }
  session = {
    kind, chapter, queue, pos: 0, revealed: false, shownAt: t, revealMs: null,
    results: { ok: 0, meh: 0, ng: 0 }, last: null, skip: new Set(), startedAt: t, checked: null,
    paused: false, thinking: false, heard: 0, learning: false,
  };
  prepareCard();
  go('session');
  if (kind === 'listen') speech.keepAwake(true);
  voiceQuestion();
}

function current() { return session.queue[session.pos]; }

function advance() {
  session.pos += 1;
  if (session.kind === 'mock') {
    while (session.pos < session.queue.length && ancestors(session.queue[session.pos]).some((a) => session.skip.has(a))) {
      session.pos += 1;
    }
  }
  session.revealed = false;
  session.shownAt = now();
  session.revealMs = null;
  session.checked = null;
  session.thinking = false;
  if (session.pos < session.queue.length) prepareCard();
  if (session.pos >= session.queue.length) { stopVoice(); speech.keepAwake(false); recompute(); go('done'); store.sync(); return; }
  render();
  window.scrollTo(0, 0);
  voiceQuestion();
}

function reveal() {
  if (session.revealed) return;
  session.revealed = true;
  session.revealMs = now() - session.shownAt;
  session.thinking = false;
  render();
  voiceAnswer();
}

// ---------- 読み上げ ----------
let voiceRun = 0; // 読み上げの世代。問題が変わったら古い読み上げの続きは捨てる
const voiceOn = () => speech.supported && screen === 'session' && session && session.kind !== 'reverse'
  && (session.kind === 'listen' || settings().voice) && !session.paused;

function stopVoice() {
  voiceRun += 1;
  speech.stop();
  if (session) session.thinking = false;
}

async function voiceQuestion() {
  if (!voiceOn() || (session.revealed && !session.learning)) return;
  const run = ++voiceRun;
  const s = settings();
  const card = byId.get(current());
  await speech.speak(card.question, s.voiceRate);
  if (run !== voiceRun) return;
  if (session.learning) { voiceAnswer(); return; }
  if (session.revealed) return;
  if (session.kind === 'listen' || s.voiceAuto) {
    session.thinking = true;
    render();
    await sleep(Number(s.thinkSec) * 1000);
    if (run !== voiceRun || session.revealed) return;
    reveal();
  }
}

async function voiceAnswer() {
  if (!voiceOn()) return;
  const run = ++voiceRun;
  const s = settings();
  const card = byId.get(current());
  await speech.speak(card.conclusion, s.voiceRate);
  const top = (card.points || []).filter((p) => p.level === 0).map((p) => p.text);
  if (run === voiceRun && top.length && (card.type === 'list' || s.voicePoints)) {
    await speech.speak(`要点。${top.join('。')}`, s.voiceRate);
  }
  if (run !== voiceRun || session.kind !== 'listen') return;
  session.heard += 1;
  await sleep(1500);
  if (run === voiceRun) advance();
}

function rate(rating) {
  if (!session.revealed || session.learning || NO_RECORD.includes(session.kind)) return;
  stopVoice();
  saveSelfDraft();
  const id = current();
  const card = byId.get(id);
  const rc = recallCount(card);
  const e = store.add({
    t: 'review', id, qrev: card.rev, rating, ms: session.revealMs, mode: session.kind,
    ...(rc && session.checked ? { recall: rc } : {}),
  });
  for (const f of unseenNotes(id)) store.add({ t: 'note-seen', fid: f.fid, id });
  session.results[rating] += 1;
  let reinsertAt = null;
  if (rating === 'ng') {
    if (session.kind === 'mock') session.skip.add(id);
    else if (session.queue.length - session.pos - 1 >= 2) {
      // 間に2問以上はさむ（最大4問）。残りが少なければ、10分後の再出題に任せる
      reinsertAt = Math.min(session.pos + 5, session.queue.length);
      session.queue.splice(reinsertAt, 0, id);
    }
  }
  session.last = { eid: e.eid, id, reinsertAt, pos: session.pos, rating };
  recompute();
  advance();
}

function undo() {
  const l = session?.last;
  if (!l) return;
  store.add({ t: 'undo', target: l.eid });
  session.results[l.rating] = (session.results[l.rating] || 1) - 1;
  if (l.reinsertAt != null && session.queue[l.reinsertAt] === l.id) session.queue.splice(l.reinsertAt, 1);
  if (session.kind === 'mock') session.skip.delete(l.id);
  session.pos = l.pos;
  session.revealed = false;
  session.shownAt = now();
  session.checked = null;
  session.last = null;
  recompute();
  prepareCard();
  go('session');
  voiceQuestion();
}

/** 初めての問題なら「まず覚える」表示にする（答えを最初から見せる） */
function prepareCard() {
  const id = current();
  session.learning = settings().learnFirst !== false && LEARN_MODES.includes(session.kind)
    && typeof id === 'string' && sched.info.get(id)?.firstAt == null;
  if (session.learning || session.kind === 'check') session.revealed = true;
}

/** 「覚えた」：記録して、数問あとに確認の問題として出し直す */
function learn() {
  if (!session.learning) return;
  stopVoice();
  const id = current();
  const card = byId.get(id);
  saveSelfDraft();
  const e = store.add({ t: 'learn', id, qrev: card.rev, mode: session.kind });
  session.results.learn = (session.results.learn || 0) + 1;
  let reinsertAt = null;
  if (session.queue.length - session.pos - 1 >= 2) {
    reinsertAt = Math.min(session.pos + 5, session.queue.length);
    session.queue.splice(reinsertAt, 0, id);
  }
  session.last = { eid: e.eid, id, reinsertAt, pos: session.pos, rating: 'learn' };
  recompute();
  advance();
}

function unseenNotes(id) {
  return sched.feedback.filter((f) => f.id === id && f.resolution && !sched.seenNotes.has(f.fid));
}

function badges(card) {
  const x = sched.info.get(card.id);
  const b = [];
  if (card.mark) b.push(`<span class="badge mark">${esc(card.mark)}</span>`);
  for (const a of card.asked || []) b.push(`<span class="badge ${a === '関' ? 'seki' : 'team'}">${esc(a)}</span>`);
  if (TYPE_LABEL[card.type]) b.push(`<span class="badge type">${TYPE_LABEL[card.type]}</span>`);
  b.push(`<span class="badge imp imp-${x.importance}">重要度 ${x.importance}</span>`);
  if (pendingUpdate(card, x, DATA.history)) b.push('<span class="badge upd">内容更新</span>');
  if (x.firstAt == null) b.push('<span class="badge new">新規</span>');
  else if (x.learnedAt != null && !x.history.length) b.push('<span class="badge new">確認</span>');
  else if (x.lastRating) b.push(`<span class="badge last-${x.lastRating}">前回 ${RATING_LABEL[x.lastRating]}</span>`);
  if (card.flags?.length) b.push('<span class="badge flag">要確認</span>');
  return b.join('');
}

/** 列挙問題の「言えた数」。部分点の対象でなければ null */
function recallCount(card) {
  if (session?.learning || card.type !== 'list' || !card.points?.length) return null;
  const top = card.points.map((p, i) => i).filter((i) => card.points[i].level === 0);
  if (top.length < 2) return null;
  const checked = session.checked || new Set();
  return { got: top.filter((i) => checked.has(i)).length, total: top.length };
}

function viewPoints(points, checkable = false) {
  if (!points?.length) return '';
  let html = '';
  let level = -1;
  points.forEach((p, i) => {
    while (level < p.level) { html += '<ul>'; level += 1; }
    while (level > p.level) { html += '</ul>'; level -= 1; }
    if (checkable && p.level === 0) {
      const on = session.checked?.has(i);
      html += `<li class="check ${on ? 'on' : ''}" data-act="check" data-i="${i}" role="checkbox" aria-checked="${on ? 'true' : 'false'}">${md(p.text)}</li>`;
    } else html += `<li>${md(p.text)}</li>`;
  });
  while (level >= 0) { html += '</ul>'; level -= 1; }
  return `<div class="points ${checkable ? 'checkable' : ''}">${html}</div>`;
}

function sessionHeader(extra = '') {
  const left = session.queue.length - session.pos;
  const canUndo = session.last && !NO_RECORD.includes(session.kind);
  const voiceBtn = speech.supported && !BROWSE.includes(session.kind) && session.kind !== 'listen'
    ? `<button class="link" data-act="voice-toggle" title="読み上げ">${settings().voice ? '🔊' : '🔇'}</button>` : '';
  return `<header class="top session-top">
    <button class="link" data-act="home">← ホーム</button>
    <span class="mode">${MODE_LABEL[session.kind]}${session.chapter ? `：${esc(session.chapter)}` : ''} ・ 残り ${left}</span>
    <span class="hdr-btns">${canUndo ? `<button class="link" data-act="undo" title="Z：前の評価を取り消して、前の問題に戻る">↩ 前に戻る</button>
      <button class="link" data-act="fb-last" title="前の問題に不備メモを書く">⚑ 前の不備メモ</button>` : ''}${voiceBtn}${extra}</span></header>`;
}

function viewSession() {
  if (session.kind === 'reverse') return viewReverse();
  const card = byId.get(current());
  const x = sched.info.get(card.id);
  const notes = unseenNotes(card.id);
  const selfAns = sched.selfAnswers.get(card.id)?.text || '';
  const parent = card.parent && byId.get(card.parent);

  const upd = pendingUpdate(card, x, DATA.history);
  const rc = recallCount(card);
  const sug = rc && session.checked ? suggestRating(rc.got, rc.total) : null;
  const sugCls = (r) => (sug === r ? ' suggest' : '');
  const checking = session.kind === 'check';
  const flagsBox = card.flags?.length ? `<div class="flags"><b>要確認</b><ul>${card.flags.map((f) => `<li>${md(f)}</li>`).join('')}</ul>
        ${flagNote(card.id) ? `<div class="flag-note">メモ済み：${esc(flagNote(card.id))}</div>` : ''}
        <button class="small" data-act="fb-flag">${flagNote(card.id) ? 'メモを追加' : 'わかったことをメモ'}</button></div>` : '';
  let answer = '';
  if (session.revealed) {
    answer = `
    <div class="answer">
      ${checking ? `<div class="learn-note">B777 の資料（AOM・QRH・OM など）で確かめて、わかったことをメモしてください。</div>${flagsBox}` : ''}
      ${upd ? viewUpdate(upd) : ''}
      ${notes.map((f) => `<div class="improved"><b>改善されました</b><br>前回のメモ：${esc(f.memo || f.cats?.join('、'))}<br>改善内容：${esc(f.resolution.summary || '')}</div>`).join('')}
      <div class="conclusion">${md(card.conclusion)}</div>
      ${rc ? `<div class="recall">言えた項目 <b>${rc.got}/${rc.total}</b>${session.checked
        ? ` → おすすめ <span class="r-${sug}">${RATING_LABEL[sug]}</span>` : '<span class="sub">（言えたものをタップ）</span>'}</div>` : ''}
      ${viewPoints(card.points, !!rc)}
      ${card.mnemonic ? `<div class="mnemonic"><span class="label">語呂</span>${md(card.mnemonic)}</div>` : ''}
      ${card.type === 'self' ? `<div class="self">
          ${card.example ? `<details ${selfAns ? '' : 'open'}><summary>解答例</summary><div>${md(card.example)}</div></details>` : ''}
          <label class="label">自分の答え</label>
          <textarea id="self-text" data-id="${esc(card.id)}" rows="5" placeholder="ここに自分の答えを書く（評価すると自動で保存）">${esc(selfAns)}</textarea>
          <button class="small" data-act="self-save">保存</button></div>` : ''}
      ${card.images?.length ? `<div class="images">${card.images.map((i) => imgTag(i)).join('')}</div>` : ''}
      ${card.basis?.length ? `<details class="basis"><summary>根拠（${card.basis.map((b) => esc(b.ref)).join('、')}）</summary>
          ${card.basis.map((b) => `<div class="basis-item"><div class="ref">${esc(b.ref)}</div><div>${md(b.text)}</div></div>`).join('')}</details>` : ''}
      ${card.notes ? `<details class="notes"><summary>補足</summary><div>${md(card.notes)}</div></details>` : ''}
      ${checking ? '' : flagsBox}
      <div class="meta">
        <span>重要度</span>
        <span class="seg">${IMPORTANCE.map((v) => `<button class="${x.importance === v ? 'on' : ''}" data-act="importance" data-value="${v}">${v}</button>`).join('')}</span>
        <span class="sub">${esc(card.id)}${session.revealMs != null ? ` ・ 回答まで ${(session.revealMs / 1000).toFixed(1)}秒` : ''} ・ ${esc((card.sources || []).join(' / '))}</span>
      </div>
    </div>
    <div class="rate-bar">
      ${settings().hideCriteria ? '' : `<div class="criteria">${esc(CRITERIA[card.type] || CRITERIA.qa)}</div>`}
      <button class="r-ok${sugCls('ok')}" data-act="rate" data-r="ok">OK<kbd>1</kbd></button>
      <button class="r-meh${sugCls('meh')}" data-act="rate" data-r="meh">まぁまぁ<kbd>2</kbd></button>
      <button class="r-ng${sugCls('ng')}" data-act="rate" data-r="ng">NG<kbd>3</kbd></button>
      <button class="r-fb" data-act="fb">⚑ 不備<kbd>F</kbd></button>
    </div>`;
  } else {
    answer = `<div class="rate-bar"><button class="primary reveal" data-act="reveal">答えを見る<kbd>Space</kbd></button>
      <button class="r-fb" data-act="fb">⚑ 不備<kbd>F</kbd></button></div>`;
  }
  if (checking) {
    answer = answer.slice(0, answer.indexOf('<div class="rate-bar">')) + `<div class="rate-bar">
        <button class="primary" data-act="fb-flag">わかったことをメモ</button>
        <button data-act="next">次へ<kbd>Space</kbd></button>
        <button class="r-fb" data-act="fb">⚑ 不備<kbd>F</kbd></button></div>`;
  }
  if (session.learning) {
    const bar = '<div class="rate-bar">';
    const i = answer.indexOf(bar);
    answer = `<div class="learn-note">初めての問題です。答えを読んで覚えてください。数問あとに確認の問題として出ます。</div>`
      + answer.slice(0, i) + `${bar}
        <button class="primary learn-btn" data-act="learn">覚えた<kbd>Space</kbd></button>
        <button class="r-fb" data-act="fb">⚑ 不備<kbd>F</kbd></button></div>`;
  }
  const think = session.thinking ? `<div class="think"><div style="animation-duration:${Number(settings().thinkSec)}s"></div></div>` : '';
  if (session.kind === 'listen') {
    answer = (session.revealed ? answer.slice(0, answer.indexOf('<div class="rate-bar">')) : '')
      + `<div class="rate-bar">${think}
        <button class="primary" data-act="listen-pause">${session.paused ? '▶ 再開' : '⏸ 一時停止'}<kbd>Space</kbd></button>
        <button data-act="listen-next">⏭ 次へ<kbd>→</kbd></button>
        <button class="r-fb" data-act="fb">⚑ 不備<kbd>F</kbd></button></div>`;
  } else if (think) {
    answer = answer.replace('<div class="rate-bar">', `<div class="rate-bar">${think}`);
  }

  return `${sessionHeader()}
  <main class="card">
    <div class="chapter-name">${esc(card.chapter)}</div>
    <div class="badges">${badges(card)}</div>
    ${parent ? `<div class="parent">↳ 「${esc(parent.question)}」に続く質問</div>` : ''}
    <h2 class="question">${md(card.question)}</h2>
    ${card.variants?.length ? `<div class="variants">別の聞かれ方：${card.variants.map(esc).join(' ／ ')}</div>` : ''}
    ${answer}
  </main>`;
}

/** 前に学習した版からの変更（次に評価するまで表示する） */
function viewUpdate(u) {
  const rows = (u.changes || []).map((c) => {
    if (c.other) return `<li>${esc(c.field)}も変わりました</li>`;
    if (c.field === '要点') {
      return `<li>要点${c.removed.map((t) => `<div class="del">− ${md(t)}</div>`).join('')}${c.added.map((t) => `<div class="add">＋ ${md(t)}</div>`).join('')}</li>`;
    }
    return `<li>${esc(c.field)}<div class="del">以前：${md(c.before)}</div></li>`;
  }).join('');
  return `<div class="updated"><b>内容が更新されました</b>
    <span class="sub">（前に学習した版 ${u.from} → 今 ${u.to}）</span>
    ${rows ? `<ul>${rows}</ul>` : '<div class="sub">以前の内容は記録がありません。答えを確認し直してください。</div>'}</div>`;
}

function viewReverse() {
  const it = current();
  const card = byId.get(it.cardId);
  const b = card.basis[it.i];
  return `${sessionHeader()}
  <main class="card">
    <div class="chapter-name">${esc(card.chapter)}</div>
    <h2 class="question">「${esc(b.ref)}」には何が書いてある？</h2>
    ${session.revealed ? `<div class="answer">
        <div class="basis-item"><div>${md(b.text)}</div></div>
        <div class="sub">関連する問題：${esc(card.question)}（${esc(card.id)}）</div></div>
      <div class="rate-bar"><button class="primary" data-act="next">次へ<kbd>Space</kbd></button></div>`
    : `<div class="rate-bar"><button class="primary reveal" data-act="reveal">答えを見る<kbd>Space</kbd></button></div>`}
  </main>`;
}

function viewDone() {
  const r = session.results;
  const mins = Math.round((now() - session.startedAt) / 60000);
  const moreDue = ['today', 'extra'].includes(session.kind) ? dueReviews(DATA.cards, sched, now()).length : 0;
  const learning = DATA.cards.filter((c) => {
    const x = sched.info.get(c.id);
    return (x.lastRating === 'ng' || (x.learnedAt != null && !x.history.length)) && x.due > now() && x.due - now() <= LEARN_DELAY;
  }).length;
  return `<header class="top"><h1>おつかれさまでした</h1></header>
  <section class="done">
    ${session.kind === 'listen' ? `<p>${session.heard} 問を聞きました（${mins}分）。評価は記録していません。</p>`
    : session.kind === 'reverse' ? `<p>${session.queue.length} 件を確認しました（${mins}分）。</p>`
    : session.kind === 'check' ? `<p>${session.queue.length} 問を見ました（${mins}分）。メモした問題 ${session.queue.filter((id) => flagNote(id)).length} 問。</p>
      <p class="sub">メモは Claude Code で「未対応の不備メモを処理して」と頼むと、問題に反映されます。</p>`
    : `<div class="result">${r.learn ? `<span>覚えた ${r.learn}</span>` : ''}<span class="r-ok">OK ${r.ok}</span><span class="r-meh">まぁまぁ ${r.meh}</span><span class="r-ng">NG ${r.ng}</span></div>
      <p>${mins}分</p>`}
    ${moreDue ? `<p>まだ期限が来ている問題が ${moreDue} 問あります。</p><button class="primary" data-act="start" data-kind="today">続ける</button>` : ''}
    ${learning ? `<p class="sub">NG と「覚えた」の問題 ${learning} 問は、約10分後に確認の問題として出ます。</p>` : ''}
    <button data-act="home">ホームへ</button>
    ${session.last && !NO_RECORD.includes(session.kind) ? `<div><button class="link" data-act="undo">↩ 最後の問題に戻る（評価を取り消す）</button>
      <button class="link" data-act="fb-last">⚑ 最後の問題に不備メモ</button></div>` : ''}
  </section>`;
}

// ---------- 不備メモ ----------
/** この問題の要確認に書いた、未対応のメモ（最新） */
function flagNote(id) {
  const f = sched.feedback.filter((x) => x.id === id && !x.resolution && x.cats?.includes('要確認の回答')).pop();
  return f?.memo || '';
}

function viewModal() {
  const card = byId.get(modal.id);
  const forFlag = modal.flag && card.flags?.length;
  return `<div class="modal-bg"><div class="modal">
    <h3>${forFlag ? '要確認へのメモ' : '問題の不備メモ'}</h3>
    <div class="sub">${esc(card.id)}：${esc(card.question)}</div>
    ${forFlag ? `<div class="flags"><ul>${card.flags.map((f) => `<li>${md(f)}</li>`).join('')}</ul></div>` : ''}
    <div class="cats">${FEEDBACK_CATS.map((c) => `<label><input type="checkbox" name="cat" value="${c}" ${forFlag && c === '要確認の回答' ? 'checked' : ''}> ${c}</label>`).join('')}</div>
    <textarea id="fb-memo" rows="5" placeholder="${forFlag
    ? 'わかったこと（例：B777 は 〜。根拠は OM 〜。教官に確認済み、など）'
    : 'どう直すとよいか（例：結論を「〜」に変える、要点の③は不要、など）'}" data-autofocus></textarea>
    <div class="modal-btns"><button data-act="fb-cancel">キャンセル</button><button class="primary" data-act="fb-save">保存（⌘Enter）</button></div>
  </div></div>`;
}

function saveFeedback() {
  const cats = [...document.querySelectorAll('input[name=cat]:checked')].map((i) => i.value);
  const memo = document.getElementById('fb-memo').value.trim();
  if (!cats.length && !memo) { flash = '分類かメモを入力してください'; render(); return; }
  const card = byId.get(modal.id);
  const fid = `fb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  store.add({ t: 'feedback', fid, id: card.id, qrev: card.rev, cats, memo });
  modal = null;
  flash = '不備メモを保存しました';
  recompute();
  render();
}

function viewFeedbackList() {
  const items = [...sched.feedback].sort((a, b) => (!!a.resolution - !!b.resolution) || b.at - a.at);
  const row = (f) => {
    const card = byId.get(f.id);
    return `<div class="fb-item ${f.resolution ? 'done' : ''}">
      <div class="sub">${new Date(f.at).toLocaleString('ja-JP')} ・ ${esc(f.id)} ${f.resolution ? '・ 対応済み' : '・ 未対応'}</div>
      <div class="fb-q">${esc(card?.question || '（削除された問題）')}</div>
      <div>${(f.cats || []).map((c) => `<span class="badge">${esc(c)}</span>`).join('')} ${esc(f.memo)}</div>
      ${f.resolution ? `<div class="sub">改善内容：${esc(f.resolution.summary || '')}</div>` : ''}</div>`;
  };
  return `<header class="top"><button class="link" data-act="home">← ホーム</button><h1>不備メモ</h1></header>
  <section>
    <p class="sub">メモは学習ログと一緒に sync/ に保存されます。Claude Code で「未対応の不備メモを処理して」と頼むと、問題を改善します。</p>
    ${items.length ? items.map(row).join('') : '<p>まだありません。</p>'}
  </section>`;
}

// ---------- 設定 ----------
function viewSettings() {
  const s = settings();
  const d = store.device();
  const g = store.github();
  return `<header class="top"><button class="link" data-act="home">← ホーム</button><h1>設定</h1></header>
  <section class="form">
    <label>試験日<input type="date" id="set-exam" value="${esc(s.examDate)}"></label>
    <label>1日の新規の数（空欄で自動：試験の28日前までに出し切る）<input type="number" id="set-new" min="0" value="${s.newPerDay ?? ''}"></label>
    <label>この端末の名前<input type="text" id="set-dev" value="${esc(d.name)}"></label>
    <label class="inline"><input type="checkbox" id="set-learn" ${s.learnFirst !== false ? 'checked' : ''}> 初めての問題は、まず答えを見て覚えてから出す（模擬審査を除く）</label>
    <label class="inline"><input type="checkbox" id="set-criteria" ${s.hideCriteria ? '' : 'checked'}> 答えの画面に評価の目安を表示する</label>
    ${speech.supported ? `<h2>読み上げ</h2>
    <label class="inline"><input type="checkbox" id="set-voice" ${s.voice ? 'checked' : ''}> 学習中に読み上げる（質問と答え。学習画面の 🔊 でも切り替え）</label>
    <label class="inline"><input type="checkbox" id="set-voice-auto" ${s.voiceAuto ? 'checked' : ''}> 考える時間のあと、自動で答えを読む</label>
    <label class="inline"><input type="checkbox" id="set-voice-points" ${s.voicePoints ? 'checked' : ''}> 要点も読む（列挙の問題は常に読む）</label>
    <label>考える時間（秒）<input type="number" id="set-think" min="0" max="60" value="${esc(s.thinkSec)}"></label>
    <label>読む速さ<select id="set-rate">${[0.8, 0.9, 1, 1.1, 1.2, 1.4].map((r) => `<option value="${r}" ${Number(s.voiceRate) === r ? 'selected' : ''}>${r === 1 ? '標準' : `${r}倍`}</option>`).join('')}</select></label>
    <div class="row"><button data-act="voice-test">試しに読む</button></div>` : ''}
    <button class="primary" data-act="settings-save">保存</button>
  </section>
  <section class="form">
    <h2>データ</h2>
    <div class="sub">端末ID：${esc(d.id)} ・ ログ ${store.all().length} 件 ・ 問題データ ${esc(new Date(DATA.builtAt).toLocaleString('ja-JP'))}</div>
    <button data-act="sync">今すぐ同期</button>
    <button data-act="export">ログを書き出す（JSON）</button>
    <label class="file">ログを取り込む<input type="file" id="import-file" accept="application/json"></label>
  </section>
  <section class="form">
    <h2>GitHub で同期</h2>
    <div class="sub">学習ログを private リポジトリの sync/ に保存し、Mac と iPhone で共有します。トークンはこの端末にだけ保存されます。
      ${g ? `<br>現在：${esc(g.repo)}（${esc(store.status().message)}）` : ''}</div>
    <div class="gh-state ${g ? 'on' : ''}">${g ? `この端末：${esc(g.repo)} と同期する設定です` : 'この端末：未設定'}</div>
    <label>リポジトリ（ユーザー名/リポジトリ名）<input type="text" id="gh-repo" placeholder="ユーザー名/atpl-oral-src" value="${esc(ghForm.repo || g?.repo || '')}" autocapitalize="off" autocorrect="off" spellcheck="false"></label>
    <label>トークン（Fine-grained、Contents の読み書き）<input type="password" id="gh-token" placeholder="${g ? '変更するときだけ入力' : 'github_pat_...'}" value="${esc(ghForm.token)}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"></label>
    <div class="row"><button class="primary" data-act="gh-save">保存して同期</button>
      ${g ? '<button data-act="gh-off">この端末の GitHub 同期をやめる</button>' : ''}</div>
    ${ghForm.msg ? `<div class="gh-msg ${ghForm.ok ? 'ok' : 'bad'}">${esc(ghForm.msg)}</div>` : ''}
  </section>
  ${DATA.encrypted ? `<section class="form"><h2>合言葉</h2>
    <div class="sub">この端末は合言葉を記憶しています。端末を手放すときなどは忘れさせてください。</div>
    <button data-act="forget-key">この端末の合言葉を忘れる</button></section>` : ''}`;
}

// ---------- 操作 ----------
document.addEventListener('click', (ev) => {
  const el = ev.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  const a = {
    go: () => go(el.dataset.to),
    home: () => { stopVoice(); speech.keepAwake(false); recompute(); go('home'); },
    'voice-toggle': () => {
      const on = !settings().voice;
      store.setSettings({ voice: on });
      if (on) { render(); if (session.revealed) voiceAnswer(); else voiceQuestion(); } else { stopVoice(); render(); }
    },
    'voice-test': () => speech.speak('読み上げの確認です。質問を読んだあと、考える時間をおいて答えを読みます。',
      Number(document.getElementById('set-rate')?.value) || 1),
    'listen-pause': () => togglePause(),
    'listen-next': () => { stopVoice(); advance(); },
    start: () => startSession(el.dataset.kind, el.dataset.chapter),
    reveal,
    next: advance,
    rate: () => rate(el.dataset.r),
    undo,
    learn,
    check: () => {
      if (!session.checked) session.checked = new Set();
      const i = Number(el.dataset.i);
      if (session.checked.has(i)) session.checked.delete(i); else session.checked.add(i);
      render();
    },
    importance: () => {
      store.add({ t: 'importance', id: current(), value: el.dataset.value });
      recompute();
      render();
    },
    'self-save': () => {
      flash = saveSelfDraft() ? '自分の答えを保存しました' : '変更はありません';
      render();
    },
    fb: () => { quietForModal(); modal = { id: session.kind === 'reverse' ? current().cardId : current() }; render(); },
    'fb-last': () => { modal = { id: session.last.id }; render(); },
    'fb-flag': () => { quietForModal(); modal = { id: current(), flag: true }; render(); },
    'fb-cancel': () => { modal = null; render(); },
    'fb-save': saveFeedback,
    'settings-save': () => {
      const nv = document.getElementById('set-new').value;
      store.setSettings({
        examDate: document.getElementById('set-exam').value || DATA.examDate,
        newPerDay: nv === '' ? null : Number(nv),
        hideCriteria: !document.getElementById('set-criteria').checked,
        learnFirst: document.getElementById('set-learn').checked,
        ...(speech.supported ? {
          voice: document.getElementById('set-voice').checked,
          voiceAuto: document.getElementById('set-voice-auto').checked,
          voicePoints: document.getElementById('set-voice-points').checked,
          thinkSec: Math.max(0, Math.min(60, Number(document.getElementById('set-think').value) || 0)),
          voiceRate: Number(document.getElementById('set-rate').value) || 1,
        } : {}),
      });
      store.setDeviceName(document.getElementById('set-dev').value || store.device().name);
      recompute();
      flash = '保存しました';
      render();
    },
    sync: async () => { await store.sync(); recompute(); flash = store.status().message; render(); },
    'gh-save': async () => {
      const repo = document.getElementById('gh-repo').value.trim().replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '');
      const typed = document.getElementById('gh-token').value.trim();
      const token = typed || store.github()?.token;
      ghForm = { repo, token: typed, msg: '確認中…', ok: null };
      render();
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !token) {
        ghForm.msg = 'リポジトリ名（例：ユーザー名/atpl-oral-src）とトークンを入力してください';
        ghForm.ok = false;
        render();
        return;
      }
      const cfg = { repo, token, branch: 'main' };
      try {
        await store.checkGithub(cfg);
      } catch (e) {
        ghForm.msg = e.status === 'public' || e.status === 'perm' ? e.message
          : e.status === 401 ? 'トークンが無効です（コピーし直すか、期限・削除を確認）'
            : e.status === 403 ? 'トークンの権限が足りません（Contents: Read and write）'
              : e.status === 404 ? 'リポジトリが見つかりません（名前と、トークンの対象リポジトリを確認）'
                : `接続できません（${e.message}）`;
        ghForm.ok = false;
        render();
        return;
      }
      store.setGithub(cfg);
      const st = await store.syncNow();
      recompute();
      ghForm = { repo: '', token: '', msg: st.ok ? `保存しました。${st.message}` : `保存しましたが、同期に失敗：${st.message}`, ok: !!st.ok };
      render();
    },
    'gh-off': () => { store.setGithub(null); ghForm = { repo: '', token: '', msg: 'この端末の GitHub 同期をやめました', ok: null }; render(); },
    'forget-key': () => {
      if (!confirm('合言葉を忘れさせます。次に開くとき、もう一度入力が必要です。')) return;
      cr.forgetKey();
      location.reload();
    },
    zoom: () => { zoom = el.dataset.img; render(); },
    unzoom: () => { zoom = null; render(); },
    export: () => {
      const blob = new Blob([store.exportJSON()], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      Object.assign(document.createElement('a'), { href: url, download: `atpl-log-${new Date().toISOString().slice(0, 10)}.json` }).click();
      URL.revokeObjectURL(url);
    },
  }[act];
  if (a) a();
});

document.addEventListener('change', async (ev) => {
  if (ev.target.id === 'import-file' && ev.target.files[0]) {
    const n = store.importJSON(await ev.target.files[0].text());
    recompute();
    flash = `${n} 件を取り込みました`;
    render();
  }
});

document.addEventListener('keydown', (ev) => {
  if (zoom && ev.key === 'Escape') { zoom = null; render(); return; }
  if (modal) {
    if (ev.key === 'Escape') { modal = null; render(); }
    if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) saveFeedback();
    return;
  }
  if (screen !== 'session' || /^(TEXTAREA|INPUT)$/.test(ev.target.tagName)) return;
  const k = ev.key.toLowerCase();
  if (session.kind === 'listen' && (k === ' ' || k === 'arrowright')) {
    ev.preventDefault();
    if (k === ' ') togglePause(); else { stopVoice(); advance(); }
    return;
  }
  if (session.learning && (k === ' ' || k === '1' || k === 'enter')) {
    ev.preventDefault();
    learn();
    return;
  }
  if (k === ' ') {
    ev.preventDefault();
    if (!session.revealed) reveal();
    else if (BROWSE.includes(session.kind)) advance();
  } else if (session.revealed && !BROWSE.includes(session.kind) && ['1', '2', '3'].includes(k)) {
    rate({ 1: 'ok', 2: 'meh', 3: 'ng' }[k]);
  } else if (k === 'f') {
    ev.preventDefault();
    quietForModal();
    modal = { id: session.kind === 'reverse' ? current().cardId : current() };
    render();
  } else if (k === 'z' && session.last) undo();
  else if (k === 'escape') { stopVoice(); speech.keepAwake(false); recompute(); go('home'); }
});

/** 不備メモを書く間は読み上げを止める。聞き流しは一時停止にして、あとで再開できるようにする */
function quietForModal() {
  if (session?.kind === 'listen') session.paused = true;
  stopVoice();
}

function togglePause() {
  session.paused = !session.paused;
  if (session.paused) { stopVoice(); render(); return; }
  render();
  if (session.revealed) voiceAnswer(); else voiceQuestion();
}

store.onStatus(() => { if (screen === 'home') render(); });

// ---------- 起動 ----------
/** 合言葉を入れる画面。正しく開けたらデータを返す */
function unlock(env) {
  return new Promise((resolve) => {
    $app.innerHTML = `<header class="top"><h1>ATPL口述</h1></header>
      <form class="form lock" id="lock">
        <p>問題データは暗号化されています。合言葉を入力してください。<br><span class="sub">この端末に記憶するので、入力は最初の1回だけです。</span></p>
        <input type="password" id="pass" autocomplete="current-password" data-autofocus>
        <button class="primary" type="submit">開く</button>
        <div class="sub" id="lock-msg"></div>
      </form>`;
    const form = document.getElementById('lock');
    const msg = document.getElementById('lock-msg');
    document.getElementById('pass').focus();
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const pass = document.getElementById('pass').value;
      if (!pass) return;
      msg.textContent = '確認中…';
      try {
        const raw = await cr.deriveKey(pass, env.kdf);
        const data = await cr.openEnvelope(env, raw);
        cr.saveKey(env.kdf, raw);
        resolve(data);
      } catch {
        msg.textContent = '合言葉が違います';
      }
    });
  });
}

/** 問題データを読む。ローカルサーバーなら data.json、GitHub Pages なら暗号化した data.enc */
async function loadData() {
  try {
    const r = await fetch('data.json', { cache: 'no-store' });
    if (r.ok) return await r.json();
  } catch { /* data.enc を試す */ }
  const r = await fetch('data.enc', { cache: 'no-cache' });
  if (!r.ok) throw new Error(`data.enc ${r.status}`);
  const env = await r.json();
  if (!('DecompressionStream' in window) || !crypto?.subtle) {
    throw new Error('この端末のブラウザは古いため、暗号化した問題データを開けません（iOS 16.4 以降が必要）');
  }
  let data = null;
  const raw = cr.cachedKey(env.kdf);
  if (raw) {
    try { data = await cr.openEnvelope(env, raw); } catch { cr.forgetKey(); }
  }
  if (!data) data = await unlock(env);
  return { ...data, encrypted: true };
}

async function init() {
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
    navigator.storage?.persist?.();
  }
  try {
    DATA = await loadData();
  } catch (e) {
    $app.innerHTML = `<div class="warn">問題データを読み込めませんでした。${/iOS/.test(e.message) ? esc(e.message)
      : 'Mac では tools/serve.py で起動しているか、iPhone では通信できるかを確認してください。'}</div>`;
    return;
  }
  byId = new Map(DATA.cards.map((c) => [c.id, c]));
  recompute();
  go('home');
  await store.sync();
  recompute();
  if (screen === 'home') render();
  // アプリを閉じる・切り替えるときに未送信分を送る
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState === 'hidden') {
      if (screen === 'session' && session?.kind === 'listen' && !session.paused) { session.paused = true; stopVoice(); render(); }
      store.sync();
    }
    else if (screen === 'home') { await store.sync(); recompute(); render(); }
  });
}

init();
