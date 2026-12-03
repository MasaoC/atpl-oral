// 学習済みの問題の内容が更新されたとき、前に学習した版との違いを作る。
// 以前の版の内容は、問題データの history（git の履歴から作る）にある
const texts = (points) => (points || []).map((p) => p.text);
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** 前に学習した版より新しくなっていれば { from, to, changes } を返す。学習していない・更新なしなら null */
export function pendingUpdate(card, x, history) {
  if (!x?.history?.length) return null;
  const from = x.history[x.history.length - 1].qrev ?? 1;
  const to = card.rev ?? 1;
  if (to <= from) return null;
  const versions = history?.[card.id] || {};
  const rev = Object.keys(versions).map(Number).filter((r) => r <= from).sort((a, b) => b - a)[0];
  return { from, to, changes: rev ? diffCard(versions[rev], card) : null };
}

/** 以前の版と今の版の違い */
export function diffCard(old, card) {
  const out = [];
  if (!same(old.question, card.question)) out.push({ field: '質問', before: old.question, after: card.question });
  if (!same(old.conclusion, card.conclusion)) out.push({ field: '結論', before: old.conclusion, after: card.conclusion });
  const a = texts(old.points);
  const b = texts(card.points);
  const removed = a.filter((t) => !b.includes(t));
  const added = b.filter((t) => !a.includes(t));
  if (removed.length || added.length) out.push({ field: '要点', removed, added });
  for (const [k, name] of [['mnemonic', '語呂'], ['basis', '根拠'], ['notes', '補足'], ['example', '解答例']]) {
    if (!same(old[k] || null, card[k] || null)) out.push({ field: name, other: true });
  }
  return out;
}
