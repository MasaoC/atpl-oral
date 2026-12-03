// FSRS-5 の簡略実装。評価 g: 1=Again(NG) 2=Hard(まぁまぁ) 3=Good(OK)
// 参考: https://github.com/open-spaced-repetition/fsrs4anki/wiki/The-Algorithm
const W = [0.40255, 1.18385, 3.173, 15.69105, 7.1949, 0.5345, 1.4604, 0.0046, 1.54575, 0.1192,
  1.01925, 1.9395, 0.11, 0.29605, 2.2698, 0.2315, 2.9898, 0.51655, 0.6621];
const DECAY = -0.5;
const FACTOR = 19 / 81; // R(S, S) = 0.9 になる係数

const clampD = (d) => Math.min(10, Math.max(1, d));
const initD = (g) => clampD(W[4] - Math.exp(W[5] * (g - 1)) + 1);

/** 経過日数 t、安定度 S のときの想起確率 */
export function retrievability(t, S) {
  return Math.pow(1 + (FACTOR * Math.max(0, t)) / S, DECAY);
}

/** 想起確率が r まで下がるまでの日数 */
export function intervalDays(S, r) {
  return (S / FACTOR) * (Math.pow(r, 1 / DECAY) - 1);
}

function nextD(D, g) {
  const d1 = D - W[6] * (g - 3) * (10 - D) / 9;
  return clampD(W[7] * initD(4) + (1 - W[7]) * d1);
}

function recallS(D, S, R, g) {
  const hard = g === 2 ? W[15] : 1;
  return S * (Math.exp(W[8]) * (11 - D) * Math.pow(S, -W[9]) * (Math.exp(W[10] * (1 - R)) - 1) * hard + 1);
}

function forgetS(D, S, R) {
  const s = W[11] * Math.pow(D, -W[12]) * (Math.pow(S + 1, W[13]) - 1) * Math.exp(W[14] * (1 - R));
  return Math.min(s, S);
}

const shortTermS = (S, g) => S * Math.exp(W[17] * (g - 3 + W[18]));

/**
 * 1回の評価で記憶状態を更新する。
 * @param {object|null} st  直前の状態 {S, D}（初回は null）
 * @param {number} g        評価 1〜3
 * @param {number} elapsedDays  前回からの経過日数（実数）
 * @param {boolean} sameDay     前回と同じ学習日か
 */
export function step(st, g, elapsedDays, sameDay) {
  if (!st) return { S: W[g - 1], D: initD(g) };
  let S;
  if (sameDay) {
    S = shortTermS(st.S, g);
  } else {
    const R = retrievability(elapsedDays, st.S);
    S = g === 1 ? forgetS(st.D, st.S, R) : recallS(st.D, st.S, R, g);
  }
  return { S: Math.max(0.05, S), D: nextD(st.D, g) };
}
