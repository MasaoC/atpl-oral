// 学習ログの保存と同期。
// - ログは端末内（localStorage）に保存し、未送信分は outbox に溜める
// - 同期先に送り、全端末のログを取り込む。同期先は
//   GitHub の private リポジトリ（設定してあれば）→ ローカルサーバーの /api/events → なし（端末内だけ）
import * as gh from './github.js';

const K = {
  events: 'atpl.events', outbox: 'atpl.outbox', settings: 'atpl.settings', device: 'atpl.device',
  github: 'atpl.github', ghShas: 'atpl.github.shas',
};
const LOCAL_DELAY = 1500; // ローカルサーバーへは評価のたびに送る
const GITHUB_DELAY = 20000; // GitHub へはまとめて送る（1回の送信が1コミットになるため）

const load = (k, d) => {
  try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; }
};
const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));
const rand = (n = 10) => {
  const a = crypto.getRandomValues(new Uint8Array(n));
  return [...a].map((b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');
};

let listeners = [];
let syncTimer = null;
let status = { ok: null, pending: 0, message: '未同期' };
let running = null;
let again = false; // 同期中に新しい記録が増えたら、終わってからもう一度送る

function device() {
  let d = load(K.device, null);
  if (!d || !/^dev-[a-z0-9]{4,20}$/.test(d.id || '')) {
    d = { id: `dev-${rand()}`, name: /iPhone|iPad/.test(navigator.userAgent) ? 'iPhone' : 'Mac' };
    save(K.device, d);
  }
  return d;
}

function merge(list) {
  const seen = new Map();
  for (const e of list) if (e && e.eid && !seen.has(e.eid)) seen.set(e.eid, e);
  return [...seen.values()].sort((a, b) => a.at - b.at);
}

const month = (at) => {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};
const hhmm = () => new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
const isLocalHost = () => /^(localhost|127\.0\.0\.1|\d+\.\d+\.\d+\.\d+|.*\.local)$/.test(location.hostname);

function removeFromOutbox(evs) {
  const sent = new Set(evs.map((e) => e.eid));
  save(K.outbox, load(K.outbox, []).filter((e) => !sent.has(e.eid)));
}

async function syncLocalServer() {
  const outbox = load(K.outbox, []);
  if (outbox.length) {
    const r = await fetch('api/events', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device: device(), events: outbox }),
    });
    if (!r.ok) throw new Error(`送信失敗 ${r.status}`);
    save(K.events, merge([...load(K.events, []), ...outbox]));
    removeFromOutbox(outbox); // 送信中に追加された分は残す
  }
  const r = await fetch('api/events', { cache: 'no-store' });
  if (!r.ok) throw new Error(`取得失敗 ${r.status}`);
  save(K.events, merge([...load(K.events, []), ...(await r.json())]));
}

async function syncGitHub(cfg) {
  const me = device().id;
  // 取り込み済みのファイルの sha。ログが空なら（端末のデータを消した等）全部読み直す
  const st = load(K.ghShas, {});
  const shas = st.repo === cfg.repo && load(K.events, []).length ? st.shas || {} : {};
  const remote = await gh.listFiles(cfg);
  const pulled = [];
  for (const [path, sha] of Object.entries(remote)) {
    if (shas[path] === sha) continue;
    pulled.push(...await gh.readFile(cfg, sha));
    shas[path] = sha;
  }
  save(K.events, merge([...load(K.events, []), ...pulled]));
  save(K.ghShas, { repo: cfg.repo, shas });

  const outbox = load(K.outbox, []);
  const byMonth = new Map();
  for (const e of outbox) byMonth.set(month(e.at), [...(byMonth.get(month(e.at)) || []), e]);
  for (const [m, evs] of byMonth) {
    const path = `sync/${me}/${m}.jsonl`;
    const existing = remote[path] ? await gh.readFile(cfg, remote[path]) : [];
    shas[path] = await gh.writeFile(cfg, path, merge([...existing, ...evs]), remote[path],
      `学習ログ ${device().name} ${evs.length}件`);
    save(K.ghShas, { repo: cfg.repo, shas });
    save(K.events, merge([...load(K.events, []), ...evs]));
    removeFromOutbox(evs);
  }
}

function notify() {
  status.pending = load(K.outbox, []).length;
  for (const f of listeners) f(status);
}

export const store = {
  device,
  setDeviceName(name) { save(K.device, { ...device(), name }); },

  settings() { return load(K.settings, {}); },
  setSettings(patch) { save(K.settings, { ...this.settings(), ...patch }); },

  /** GitHub 同期の設定 { repo, token, branch }。端末ごとに保存し、ログには入れない */
  github() { return load(K.github, null); },
  setGithub(cfg) {
    if (cfg) save(K.github, cfg); else localStorage.removeItem(K.github);
    localStorage.removeItem(K.ghShas);
  },
  checkGithub: (cfg) => gh.check(cfg),

  all() { return merge([...load(K.events, []), ...load(K.outbox, [])]); },

  /** イベントを追記する（at・eid・dev は自動で付く） */
  add(ev) {
    const d = device();
    const e = { ...ev, at: ev.at ?? Date.now(), dev: d.id, eid: `${d.id}-${Date.now().toString(36)}-${rand()}` };
    save(K.outbox, [...load(K.outbox, []), e]);
    notify();
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => this.sync(), this.github() ? GITHUB_DELAY : LOCAL_DELAY);
    return e;
  },

  /** 実行中の同期が終わるのを待ってから、今の設定で同期し直す（設定を変えた直後に使う） */
  async syncNow() {
    if (running) await running;
    return this.sync();
  },

  status() { return status; },
  onStatus(f) { listeners.push(f); },

  /** 未送信分を送り、全端末のログを取り込む。同期先がなければ端末内だけで動く */
  async sync() {
    if (running) { again = true; return running; } // 同時に2回走らせない
    clearTimeout(syncTimer);
    running = (async () => {
      // 先に一度待つ。待たずに終わると、下の running = null が代入より先に走り、
      // 古い結果（「同期先が未設定」など）が返り続ける
      await null;
      const cfg = this.github();
      try {
        if (cfg?.repo && cfg?.token) {
          await syncGitHub(cfg);
          status = { ok: true, message: `GitHub と同期済み ${hhmm()}` };
        } else if (isLocalHost()) {
          await syncLocalServer();
          status = { ok: true, message: `同期済み ${hhmm()}` };
        } else {
          status = { ok: null, message: '同期先が未設定（端末内に保存中。設定から GitHub を登録）' };
        }
      } catch (err) {
        const why = err.status === 401 ? 'トークンが無効か期限切れ'
          : err.status === 403 || err.status === 404 ? 'リポジトリかトークンの権限を確認'
            : navigator.onLine === false ? 'オフライン' : '同期先に接続できません';
        status = { ok: false, message: `${why}（端末内に保存中）` };
      }
      running = null;
      notify();
      if (again) {
        again = false;
        if (status.ok && load(K.outbox, []).length) setTimeout(() => this.sync(), 1000);
      }
      return status;
    })();
    return running;
  },

  /** すべてのログを JSON で書き出す */
  exportJSON() {
    return JSON.stringify({ exportedAt: new Date().toISOString(), device: device(), events: this.all() }, null, 1);
  },

  /** 書き出した JSON を取り込む（重複は除く） */
  importJSON(text) {
    const data = JSON.parse(text);
    const evs = Array.isArray(data) ? data : data.events;
    const known = new Set(this.all().map((e) => e.eid));
    const fresh = evs.filter((e) => e.eid && !known.has(e.eid));
    save(K.outbox, [...load(K.outbox, []), ...fresh]);
    notify();
    return fresh.length;
  },
};
