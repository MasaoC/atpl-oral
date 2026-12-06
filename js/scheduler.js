// 学習ログ（イベント）から各問題の記憶状態・次回の出題日を計算する。
// ログは追記のみ。状態は毎回ログを再生して求めるので、端末間のマージはログの和集合で済む。
import { step, retrievability, intervalDays } from './fsrs.js';

export const MIN = 60e3;
export const DAY = 86400e3;
const DAY_START_HOUR = 4; // 学習日の区切り（午前4時）

export const RATING = { ok: 3, meh: 2, ng: 1 };
export const LEARN_DELAY = 10 * MIN; // NG のあと、次に出すまでの時間
export const SLOW_MS = 30e3;          // OK でもこれより遅ければ間隔を短くする（口述は話し始めるまでに時間がかかるので長め）
export const SLOW_FACTOR = 0.8;
export const INTRO_DEADLINE_DAYS = 28;       // 試験日の何日前までに新規を出し切るか
const LATEST_DUE_DAYS = 3;            // 復習日は試験日の何日前までに収めるか
export const SWEEP_DAYS = 7;                 // 試験の何日前から全問を一巡させるか
const HIGH_R_DAYS = 14;               // 試験の何日前から目標保持率を上げるか

// 重要度ごとの目標保持率 [通常, 試験直前]。高いほど間隔が短くなり、よく出る
export const IMPORTANCE = ['高', '中', '低'];
const TARGET_R = { 高: [0.95, 0.97], 中: [0.9, 0.95], 低: [0.85, 0.9] };

/** 学習日の番号（午前4時区切りのローカル日付） */
export function dayIndex(ts) {
  const d = new Date(ts - DAY_START_HOUR * 3600e3);
  return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY);
}

/** 学習日の開始時刻（ローカル午前4時） */
export function dayStartTs(idx) {
  const d = new Date(idx * DAY);
  return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), DAY_START_HOUR).getTime();
}

export function examDayIndex(examDate) {
  const [y, m, d] = examDate.split('-').map(Number);
  return dayIndex(new Date(y, m - 1, d, 12).getTime());
}

/** id から決まる 0..n-1 の値（期限の分散用） */
function hashMod(id, n) {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % n;
}

/** 問題データに重要度がないときの既定値 */
export function defaultImportance(card) {
  if (card.importance) return card.importance;
  const asked = card.asked || [];
  if (card.mark === '◎' || asked.includes('関') || (asked.includes('A') && asked.includes('B'))) return '高';
  return '中';
}

/** 頻出度と重要度のスコア。新規の出題順と復習の並びに使う */
export function priority(card, importance) {
  let p = { 高: 4, 中: 0, 低: -4 }[importance || defaultImportance(card)];
  if (card.mark === '◎') p += 3;
  else if (card.mark === '●' || card.mark === '・') p += 1;
  const asked = card.asked || [];
  if (asked.includes('関')) p += 3;
  if (asked.includes('A')) p += 1;
  if (asked.includes('B')) p += 1;
  if ((card.sources || []).some((s) => s.startsWith('合体版'))) p += 1;
  return p;
}

function dueAfter(card, st, g, lastAt, ms, examDay, importance) {
  if (g === 1) return lastAt + LEARN_DELAY;
  const lastDay = dayIndex(lastAt);
  const r = TARGET_R[importance][examDay - lastDay <= HIGH_R_DAYS ? 1 : 0];
  let iv = intervalDays(st.S, r);
  if (g === 3 && ms && ms > SLOW_MS) iv *= SLOW_FACTOR;
  let dueDay = lastDay + Math.max(1, Math.round(iv));
  const latest = examDay - LATEST_DUE_DAYS;
  if (lastDay < examDay && dueDay > latest) {
    dueDay = Math.max(lastDay + 1, latest - hashMod(card.id, 7));
  }
  return dayStartTs(dueDay);
}

/**
 * 全問題の状態を計算する。
 * @returns {{info: Map<string, object>, feedback: object[], selfAnswers: Map<string, object>, seenNotes: Set<string>}}
 */
export function computeAll(cards, events, resolutions, settings, now) {
  const examDay = examDayIndex(settings.examDate);
  const undone = new Set(events.filter((e) => e.t === 'undo').map((e) => e.target));
  const evs = events.filter((e) => !undone.has(e.eid) && e.t !== 'undo');
  // 「記憶度をリセット」付きで改善された問題は、その時点で状態を消す
  for (const [fid, r] of Object.entries(resolutions || {})) {
    if (r.resetSrs && r.qid) evs.push({ t: 'reset', id: r.qid, at: Date.parse(r.at) || 0, fid });
  }
  evs.sort((a, b) => a.at - b.at);

  const info = new Map(cards.map((c) => [c.id, {
    id: c.id, st: null, due: null, reviews: 0, lapses: 0, lastAt: null, lastRating: null,
    firstAt: null, learnedAt: null, history: [], importance: defaultImportance(c), importanceByUser: false,
    lastG: null, lastMs: null,
  }]));
  const feedback = [];
  const selfAnswers = new Map();
  const seenNotes = new Set();

  for (const e of evs) {
    if (e.t === 'review') {
      const x = info.get(e.id);
      if (!x) continue;
      const g = RATING[e.rating];
      const sameDay = x.lastAt != null && dayIndex(x.lastAt) === dayIndex(e.at);
      const elapsed = x.lastAt == null ? 0 : (e.at - x.lastAt) / DAY;
      x.st = step(x.st, g, elapsed, sameDay);
      x.due = dueAfter({ id: e.id }, x.st, g, e.at, e.ms, examDay, x.importance);
      x.reviews += 1;
      if (g === 1) x.lapses += 1;
      x.lastAt = e.at;
      x.lastRating = e.rating;
      x.lastG = g;
      x.lastMs = e.ms;
      x.firstAt ??= e.at;
      x.history.push({ at: e.at, rating: e.rating, ms: e.ms, mode: e.mode, qrev: e.qrev ?? 1 });
    } else if (e.t === 'learn') {
      // 初めての問題を「まず覚えた」。記憶の状態はまだ作らず、10分後に確認の問題として出す
      const x = info.get(e.id);
      if (!x || x.firstAt != null) continue;
      x.firstAt = e.at;
      x.learnedAt = e.at;
      x.due = e.at + LEARN_DELAY;
    } else if (e.t === 'importance') {
      const x = info.get(e.id);
      if (!x || !IMPORTANCE.includes(e.value)) continue;
      x.importance = e.value;
      x.importanceByUser = true;
      // 変更した時点で次回の出題日を計算し直す
      if (x.st && x.lastAt != null) x.due = dueAfter({ id: e.id }, x.st, x.lastG, x.lastAt, x.lastMs, examDay, x.importance);
    } else if (e.t === 'reset') {
      const x = info.get(e.id);
      // 未学習に戻し、新規として出し直す
      if (x) Object.assign(x, { st: null, due: null, lastAt: null, lastRating: null, lastG: null, lastMs: null, firstAt: null, learnedAt: null });
    } else if (e.t === 'feedback') {
      feedback.push({ ...e, resolution: resolutions?.[e.fid] || null });
    } else if (e.t === 'self') {
      selfAnswers.set(e.id, e);
    } else if (e.t === 'note-seen') {
      seenNotes.add(e.fid);
    }
  }

  // 試験前の一巡：最終週より前に最後に見た問題は、最終週の中で必ず一度出す
  const today = dayIndex(now);
  const sweepStart = examDay - SWEEP_DAYS;
  for (const x of info.values()) {
    if (x.lastAt == null || x.due == null) continue;
    if (today >= sweepStart && today < examDay && dayIndex(x.lastAt) < sweepStart) {
      x.due = Math.min(x.due, dayStartTs(sweepStart + hashMod(x.id, 4)));
    }
  }
  for (const x of info.values()) {
    x.R = x.st && x.lastAt != null ? retrievability((now - x.lastAt) / DAY, x.st.S) : null;
    x.examR = x.st && x.lastAt != null
      ? retrievability((dayStartTs(examDay) - x.lastAt) / DAY, x.st.S) : null;
  }
  return { info, feedback, selfAnswers, seenNotes, examDay };
}

const imp = (sched, c) => sched.info.get(c.id).importance;

/** 今日の新規の数 */
export function newQuota(cards, sched, settings, now) {
  const today = dayIndex(now);
  const unseen = cards.filter((c) => sched.info.get(c.id).firstAt == null);
  const introducedToday = cards.filter((c) => {
    const f = sched.info.get(c.id).firstAt;
    return f != null && dayIndex(f) === today;
  }).length;
  let quota;
  if (settings.newPerDay != null && settings.newPerDay !== '') {
    quota = Number(settings.newPerDay);
  } else {
    const deadline = sched.examDay - INTRO_DEADLINE_DAYS;
    const days = Math.max(1, deadline - today + 1);
    quota = Math.ceil((unseen.length + introducedToday) / days);
  }
  return { quota, introducedToday, remaining: Math.max(0, quota - introducedToday), unseen: unseen.length };
}

/** 新規として出してよい問題（親の問題を一度 OK/まぁまぁ にしてから子を出す） */
export function eligibleNew(cards, sched) {
  const byId = new Map(cards.map((c) => [c.id, c]));
  const passed = (id) => sched.info.get(id)?.history.some((h) => h.rating !== 'ng');
  return cards
    .filter((c) => sched.info.get(c.id).firstAt == null)
    .filter((c) => !c.parent || !byId.has(c.parent) || passed(c.parent))
    .sort((a, b) => priority(b, imp(sched, b)) - priority(a, imp(sched, a)) || a.order - b.order);
}

/** 期限が来ている復習 */
export function dueReviews(cards, sched, now) {
  return cards
    .filter((c) => {
      const x = sched.info.get(c.id);
      return x.firstAt != null && x.due != null && x.due <= now;
    })
    .sort((a, b) => priority(b, imp(sched, b)) - priority(a, imp(sched, a))
      || sched.info.get(a.id).due - sched.info.get(b.id).due);
}

/** 今日の学習の出題キュー（復習の間に新規を混ぜる） */
export function todayQueue(cards, sched, settings, now) {
  const reviews = dueReviews(cards, sched, now).map((c) => c.id);
  const { remaining } = newQuota(cards, sched, settings, now);
  const news = eligibleNew(cards, sched).slice(0, remaining).map((c) => c.id);
  const q = [];
  while (reviews.length || news.length) {
    for (let i = 0; i < 3 && reviews.length; i++) q.push(reviews.shift());
    if (news.length) q.push(news.shift());
  }
  return q;
}
