// 学習ログを GitHub の private リポジトリに置く（GitHub API を直接呼ぶ）。
// - 各端末は自分のファイル sync/<端末ID>/<YYYY-MM>.jsonl だけを書く（追記のみ。端末どうしで衝突しない）
// - 他の端末のログは、ファイルの sha が変わったものだけ読む
// cfg = { repo: 'owner/name', token: 'github_pat_...', branch: 'main' }
import { toB64 } from './crypto.js';

const API = 'https://api.github.com';
export const FILE_RE = /^sync\/dev-[a-z0-9]{4,20}\/\d{4}-\d{2}\.jsonl$/;

async function call(cfg, path, { method = 'GET', body, raw = false } = {}) {
  const r = await fetch(API + path, {
    method,
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) {
    const err = new Error(`GitHub ${r.status}`);
    err.status = r.status;
    throw err;
  }
  return raw ? r.text() : r.json();
}

export const parseLines = (t) => t.split('\n').filter((l) => l.trim()).flatMap((l) => {
  try { return [JSON.parse(l)]; } catch { return []; }
});

/** 学習ログのファイル一覧 { path: sha } */
export async function listFiles(cfg) {
  const tree = await call(cfg, `/repos/${cfg.repo}/git/trees/${encodeURIComponent(cfg.branch || 'main')}?recursive=1`);
  return Object.fromEntries(tree.tree.filter((t) => t.type === 'blob' && FILE_RE.test(t.path)).map((t) => [t.path, t.sha]));
}

export async function readFile(cfg, sha) {
  return parseLines(await call(cfg, `/repos/${cfg.repo}/git/blobs/${sha}`, { raw: true }));
}

/** ファイルを書き込み、新しい sha を返す。sha は既存ファイルを上書きするときに必要 */
export async function writeFile(cfg, path, events, sha, message) {
  const text = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
  const r = await call(cfg, `/repos/${cfg.repo}/contents/${path}`, {
    method: 'PUT',
    body: { message, content: toB64(new TextEncoder().encode(text)), branch: cfg.branch || 'main', ...(sha ? { sha } : {}) },
  });
  return r.content.sha;
}

/** 接続の確認（リポジトリが見えて、書き込める権限があるか） */
export async function check(cfg) {
  const r = await call(cfg, `/repos/${cfg.repo}`);
  if (!r.private) throw Object.assign(new Error('public リポジトリには学習ログを置けません'), { status: 'public' });
  if (r.permissions && !r.permissions.push) throw Object.assign(new Error('書き込み権限がありません'), { status: 'perm' });
  return r;
}
