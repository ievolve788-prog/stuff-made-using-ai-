// ==UserScript==
// @name         FreshRSS Reels Companion
// @namespace    https://local.freshrss-reels
// @version      1.1.1
// @description  Shows a random unread FreshRSS post beside Instagram Reels / YouTube Shorts, swaps it on every new reel, and marks it read.
// @match        https://www.instagram.com/*
// @match        https://www.youtube.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @connect      192.168.1.15
// @connect      localhost
// @connect      *
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* ------------------------------------------------------------------ *
   *  Settings (persisted with GM_setValue, never touched by the page)   *
   * ------------------------------------------------------------------ */
  const DEFAULTS = {
    url: 'http://192.168.1.15:8749',
    username: 'admin',
    password: '',          // your FreshRSS *API password* (Settings -> Profile)
    api: 'auto',           // auto | greader | fever
    enabled: true,         // master switch
    collapsed: false,      // panel shrunk to a pill
    autoAdvance: true,     // new post on every new reel
    autoMark: true,        // mark posts read after they've been on screen a bit
    markDelay: 2,          // seconds on screen before marking read
    showImages: true,
    snippetChars: 600,
    side: 'left',          // left | right of the video
    poolSize: 40,          // posts fetched per refresh
    cacheMinutes: 10,
    debug: false,
  };

  const S = {
    get(k) {
      try {
        const v = GM_getValue('s_' + k, undefined);
        return v === undefined ? DEFAULTS[k] : v;
      } catch (e) { return DEFAULTS[k]; }
    },
    set(k, v) { try { GM_setValue('s_' + k, v); } catch (e) { /* ignore */ } },
  };

  const log = (...a) => { if (S.get('debug')) console.log('[freshrss-reels]', ...a); };
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function sample(arr, n) {            // n random distinct items (Fisher-Yates partial)
    const a = arr.slice();
    n = Math.min(n, a.length);
    for (let i = 0; i < n; i++) {
      const j = i + Math.floor(Math.random() * (a.length - i));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a.slice(0, n);
  }

  /* Small MD5 (Fever's api_key is md5("user:apipassword")). */
  function md5(str) {
    const bytes = new TextEncoder().encode(str);
    const len = bytes.length;
    const blocks = ((len + 8) >> 6) + 1;
    const w = new Uint32Array(blocks * 16);
    for (let i = 0; i < len; i++) w[i >> 2] |= bytes[i] << ((i % 4) * 8);
    w[len >> 2] |= 0x80 << ((len % 4) * 8);
    w[blocks * 16 - 2] = (len * 8) >>> 0;
    w[blocks * 16 - 1] = Math.floor((len * 8) / 4294967296);
    const K = new Uint32Array(64);
    for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296);
    const R = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
    let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
    for (let off = 0; off < w.length; off += 16) {
      let A = a0, B = b0, C = c0, D = d0;
      for (let i = 0; i < 64; i++) {
        let F, g;
        if (i < 16) { F = (B & C) | (~B & D); g = i; }
        else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
        else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
        else { F = C ^ (B | ~D); g = (7 * i) % 16; }
        F = (F + A + K[i] + w[off + g]) >>> 0;
        A = D; D = C; C = B;
        const s = R[(i >> 4) * 4 + (i & 3)];
        B = (B + ((F << s) | (F >>> (32 - s)))) >>> 0;
      }
      a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
    }
    return [a0, b0, c0, d0]
      .map((x) => [0, 8, 16, 24].map((s) => ((x >>> s) & 255).toString(16).padStart(2, '0')).join(''))
      .join('');
  }

  /* GM_xmlhttpRequest as a promise. Bypasses CORS and https->http mixed-content blocking. */
  const FORM = 'application/x-www-form-urlencoded';
  function form(obj) {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(obj)) {
      if (Array.isArray(v)) v.forEach((x) => p.append(k, x)); else p.append(k, v);
    }
    return p.toString();
  }
  function gm(o) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: o.method || 'GET',
        url: o.url,
        headers: o.headers || {},
        data: o.data,
        timeout: o.timeout || 120000,
        anonymous: true,
        onload: (r) => {
          if (r.status >= 200 && r.status < 300) return resolve(r);
          const e = new Error('HTTP ' + r.status); e.status = r.status; reject(e);
        },
        onerror: () => reject(new Error('network error (is the URL right and reachable?)')),
        ontimeout: () => reject(new Error('timed out')),
      });
    });
  }

  const base = () => String(S.get('url') || '').trim().replace(/\/+$/, '');

  /* ------------------------------------------------------------------ *
   *  Backends. Both return normalized posts:                            *
   *  { id, ref, api, title, url, author, feed, html, time, read }       *
   * ------------------------------------------------------------------ */
  const GR_READ = 'user/-/state/com.google/read';
  const GR_LIST = 'user/-/state/com.google/reading-list';
  const trimHtml = (s) => String(s || '').slice(0, 6000);

  /* --- Google Reader compatible API (/api/greader.php) ---------------
   * Light on the server: asks only for ids of a few thousand unread posts
   * and marks read with a tiny edit-tag call (no 240k-id responses).     */
  const greader = {
    name: 'greader',
    auth: null,
    token: null,
    root() { return base() + '/api/greader.php'; },

    async login() {
      const r = await gm({
        method: 'POST',
        url: this.root() + '/accounts/ClientLogin',
        headers: { 'Content-Type': FORM },
        data: form({ Email: S.get('username'), Passwd: S.get('password') }),
        timeout: 30000,
      });
      const m = /Auth=(\S+)/.exec(r.responseText || '');
      if (!m) throw new Error('Google Reader login failed (check username / API password)');
      this.auth = m[1];
      this.token = null;
    },

    async call(path, { method = 'GET', params, body, timeout } = {}, retried) {
      if (!this.auth) await this.login();
      let url = this.root() + path;
      if (params) url += '?' + form(params);
      try {
        return await gm({
          method, url, timeout,
          headers: { Authorization: 'GoogleLogin auth=' + this.auth, ...(body ? { 'Content-Type': FORM } : {}) },
          data: body ? form(body) : undefined,
        });
      } catch (e) {
        if (e.status === 401 && !retried) { this.auth = null; return this.call(path, { method, params, body, timeout }, true); }
        throw e;
      }
    },

    async postToken() {
      if (!this.token) {
        const r = await this.call('/reader/api/0/token');
        this.token = String(r.responseText || '').trim();
      }
      return this.token;
    },

    async fetchPool(n) {
      // Alternate between the newest and oldest unread so the mix isn't only fresh posts.
      const order = Math.random() < 0.5 ? 'n' : 'o';
      const idsRes = await this.call('/reader/api/0/stream/items/ids', {
        params: { output: 'json', s: GR_LIST, xt: GR_READ, n: 2000, r: order },
      });
      const refs = (JSON.parse(idsRes.responseText).itemRefs || []).map((x) => x.id);
      if (!refs.length) return [];
      const res = await this.call('/reader/api/0/stream/items/contents', {
        method: 'POST', body: { output: 'json', i: sample(refs, n) },
      });
      return (JSON.parse(res.responseText).items || []).map((it) => ({
        id: String(it.id),
        ref: String(it.id),
        api: 'greader',
        title: it.title || '(untitled)',
        url: (it.canonical && it.canonical[0] && it.canonical[0].href) ||
             (it.alternate && it.alternate[0] && it.alternate[0].href) || '',
        author: it.author || '',
        feed: (it.origin && it.origin.title) || '',
        html: trimHtml((it.summary && it.summary.content) || (it.content && it.content.content)),
        time: it.published ? it.published * 1000 : 0,
        read: false,
      }));
    },

    async setRead(item, read) {
      const T = await this.postToken();
      await this.call('/reader/api/0/edit-tag', {
        method: 'POST', body: { i: item.ref, [read ? 'a' : 'r']: GR_READ, T },
      });
    },
  };

  /* --- Fever API (/api/fever.php) -------------------------------------
   * Known to work on your server, but every call returns the full unread
   * id list, so it is slow with a big backlog. Used as the fallback.     */
  const fever = {
    name: 'fever',
    feeds: null,

    async call(params) {
      const key = md5(S.get('username') + ':' + S.get('password'));
      const r = await gm({
        method: 'POST',
        url: base() + '/api/fever.php?api&' + form(params),
        headers: { 'Content-Type': FORM },
        data: form({ api_key: key }),
        timeout: 180000,
      });
      const j = JSON.parse(r.responseText);
      if (!j.auth) throw new Error('Fever login failed (check username / API password)');
      return j;
    },

    async fetchPool(n) {
      const j = await this.call({ unread_item_ids: '' });
      const ids = String(j.unread_item_ids || '').split(',').filter(Boolean);
      if (!ids.length) return [];
      if (!this.feeds) {
        try {
          const f = await this.call({ feeds: '' });
          this.feeds = Object.fromEntries((f.feeds || []).map((x) => [x.id, x.title]));
        } catch (e) { this.feeds = {}; }
      }
      const k = await this.call({ items: '', with_ids: sample(ids, n).join(',') });
      return (k.items || []).map((it) => ({
        id: 'f' + it.id,
        ref: String(it.id),
        api: 'fever',
        title: it.title || '(untitled)',
        url: it.url || '',
        author: it.author || '',
        feed: this.feeds[it.feed_id] || '',
        html: trimHtml(it.html),
        time: it.created_on_time ? it.created_on_time * 1000 : 0,
        read: false,
      }));
    },

    async setRead(item, read) {
      await this.call({ mark: 'item', as: read ? 'read' : 'unread', id: item.ref });
    },
  };

  const BACKENDS = { greader, fever };
  const Api = {
    sticky: null,            // backend that worked this session in 'auto' mode
    note: '',                // shown in the panel footer
    async fetchPool(n) {
      const mode = S.get('api');
      if (mode === 'greader' || mode === 'fever') return BACKENDS[mode].fetchPool(n);
      if (this.sticky) return BACKENDS[this.sticky].fetchPool(n);
      try {
        const out = await greader.fetchPool(n);
        this.sticky = 'greader';
        this.note = '';
        return out;
      } catch (e) {
        log('greader failed, falling back to fever:', e);
        const out = await fever.fetchPool(n);        // throws if this fails too
        this.sticky = 'fever';
        this.note = 'Using Fever API (Google Reader API unavailable: ' + e.message + ')';
        return out;
      }
    },
    setRead(item, read) { return BACKENDS[item.api].setRead(item, read); },
    reset() { this.sticky = null; this.note = ''; greader.auth = null; greader.token = null; fever.feeds = null; },
  };

  /* ------------------------------------------------------------------ *
   *  State: pool of posts, shuffled deck (no repeats), history, marking *
   * ------------------------------------------------------------------ */
  /* A plain callback list instead of EventTarget/Event: a userscript can't be sure those built-ins
   * are untouched on a heavy page, and a dispatch that silently does nothing would leave the panel
   * showing a stale post. Listener errors are caught so one bad listener can't stop the others. */
  const bus = {
    fns: {},
    on(type, fn) { (this.fns[type] = this.fns[type] || []).push(fn); },
    fire(type) { for (const fn of this.fns[type] || []) { try { fn(); } catch (e) { UI.fail(type, e); } } },
  };
  const emit = () => bus.fire('change');

  const St = {
    pool: [],
    poolAt: 0,
    deck: [],
    history: [],          // posts shown this page-load, newest last
    hIdx: -1,             // pointer into history (for Prev/Next)
    marked: new Set(),    // ids we've marked read (persisted, capped)
    loading: false,
    error: '',
    current: null,

    loadCache() {
      try {
        const m = JSON.parse(GM_getValue('marked', '[]'));
        this.marked = new Set(m);
        const c = JSON.parse(GM_getValue('cache', 'null'));
        if (c && Array.isArray(c.pool)) {
          this.pool = c.pool.filter((p) => !this.marked.has(p.id));
          this.poolAt = c.at || 0;
        }
      } catch (e) { log('cache load failed', e); }
    },
    saveCache() {
      try {
        GM_setValue('cache', JSON.stringify({ at: this.poolAt, pool: this.pool }));
        GM_setValue('marked', JSON.stringify([...this.marked].slice(-3000)));
      } catch (e) { log('cache save failed', e); }
    },
    stale() { return Date.now() - this.poolAt > S.get('cacheMinutes') * 60000; },
    configured() { return !!(S.get('url') && S.get('username') && S.get('password')); },

    // Returns a promise that settles when the (possibly already running) fetch is done, so callers
    // that arrive mid-load wait for it instead of finding an empty pool.
    refresh(force) {
      if (this.loading) return this.p;
      if (!this.configured()) { this.error = ''; emit(); return Promise.resolve(); }
      if (!force && this.pool.length && !this.stale()) return Promise.resolve();
      this.p = this._fetch();
      return this.p;
    },
    async _fetch() {
      this.loading = true; this.error = ''; emit();
      try {
        const items = await Api.fetchPool(S.get('poolSize'));
        const fresh = items.filter((p) => !this.marked.has(p.id));
        if (fresh.length) {
          this.pool = fresh; this.poolAt = Date.now(); this.deck = [];
          this.saveCache();
        } else if (!items.length) {
          this.error = 'No unread posts found. Inbox zero!';
        }
      } catch (e) {
        this.error = 'Couldn’t reach FreshRSS: ' + (e && e.message ? e.message : e);
        log('refresh failed', e);
      } finally {
        this.loading = false; emit();
      }
    },

    // Deal the next post from a shuffled deck; reshuffle only when it runs out.
    next() {
      if (this.hIdx < this.history.length - 1) {            // stepping forward after "Prev"
        this.hIdx++; return (this.current = this.history[this.hIdx]);
      }
      if (this.stale() && !this.loading) this.refresh(true);  // refresh in background, keep serving
      if (!this.deck.length) {
        const recent = new Set(this.history.slice(-5).map((p) => p.id));
        let cand = this.pool.filter((p) => !this.marked.has(p.id) && !recent.has(p.id));
        if (!cand.length) cand = this.pool.filter((p) => !this.marked.has(p.id));
        this.deck = sample(cand, cand.length);
      }
      const it = this.deck.pop();
      if (!it) return null;
      this.history.push(it);
      if (this.history.length > 200) this.history.shift();
      this.hIdx = this.history.length - 1;
      return (this.current = it);
    },
    prev() {
      if (this.hIdx > 0) { this.hIdx--; return (this.current = this.history[this.hIdx]); }
      return this.current;
    },
    markedAdd(id) { this.marked.add(id); this.saveCache(); },
    markedDel(id) { this.marked.delete(id); this.saveCache(); },
  };

  /* One request at a time: your server is slow, piling up requests makes it slower. */
  const Marker = {
    q: [],
    busy: false,
    enqueue(item, read) {
      this.q = this.q.filter((j) => j.item.id !== item.id);   // coalesce toggles
      if (!!item.read === read && item.mark !== 'err') return;
      item.mark = 'pending'; item.err = '';
      this.q.push({ item, read });
      emit(); this.pump();
    },
    async pump() {
      if (this.busy) return;
      this.busy = true;
      while (this.q.length) {
        const { item, read } = this.q.shift();
        try {
          await Api.setRead(item, read);
          item.read = read; item.mark = 'ok';
          read ? St.markedAdd(item.id) : St.markedDel(item.id);
        } catch (e) {
          item.mark = 'err'; item.err = e && e.message ? e.message : String(e);
          log('mark failed', item.id, e);
        }
        emit();
      }
      this.busy = false;
    },
  };

  /* ------------------------------------------------------------------ *
   *  UI: styles + icons (lives in a closed shadow root, so Instagram's   *
   *  CSS can't leak in and its JS can't read the password field)         *
   * ------------------------------------------------------------------ */
  const CSS = `
:host { all: initial; }
* { box-sizing: border-box; }
.wrap {
  --bg: #ffffff; --bg2: #f4f5f7; --fg: #15171a; --muted: #6b7280; --line: #e3e5e8;
  --accent: #e8590c; --ok: #2f9e44; --bad: #d6336c; --shadow: 0 10px 30px rgba(0,0,0,.10), 0 1px 3px rgba(0,0,0,.08);
  position: fixed; z-index: 2147483000; top: 72px; left: 96px; width: 380px;
  font: 13px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", sans-serif; color: var(--fg);
  display: none;
}
.wrap[data-theme="dark"] {
  --bg: #1b1d21; --bg2: #25282d; --fg: #eceef1; --muted: #9aa1ab; --line: #343840;
  --accent: #ff8a3d; --ok: #51cf66; --bad: #ff6b9a; --shadow: 0 10px 30px rgba(0,0,0,.55), 0 1px 3px rgba(0,0,0,.4);
}
.wrap.on { display: block; }
button { font: inherit; color: inherit; cursor: pointer; }
.panel { background: var(--bg); border: 1px solid var(--line); border-radius: 16px; box-shadow: var(--shadow);
  max-height: calc(100vh - 110px); display: flex; flex-direction: column; overflow: hidden; }
.panel[hidden], .pill[hidden] { display: none; }
header { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 8px 10px 14px; border-bottom: 1px solid var(--line); }
.brand { display: flex; align-items: center; gap: 8px; font-weight: 650; letter-spacing: .01em; min-width: 0; }
.brand svg { width: 18px; height: 18px; color: var(--accent); flex: none; }
.brand span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.brand small { font-weight: 500; color: var(--muted); white-space: nowrap; }
.btns { display: flex; gap: 0; flex: none; }
.ib { width: 26px; height: 26px; flex: none; display: grid; place-items: center; border: 0; background: transparent; border-radius: 8px; color: var(--muted); }
.ib:hover { background: var(--bg2); color: var(--fg); }
.ib.active { color: var(--accent); }
.ib svg { width: 16px; height: 16px; }
.ib[disabled] { opacity: .35; cursor: default; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; padding: 10px 14px 0; }
.chip { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px 3px 8px; border-radius: 999px; border: 1px solid var(--line); background: var(--bg2); color: var(--muted); font-size: 12px; }
.chip i { width: 8px; height: 8px; border-radius: 50%; background: var(--line); display: inline-block; }
.chip.on { color: var(--fg); border-color: color-mix(in srgb, var(--accent) 55%, var(--line)); }
.chip.on i { background: var(--accent); }
.body { padding: 12px 14px 12px; overflow: auto; overscroll-behavior: contain; min-height: 120px; }
.card.enter { animation: enter .22s ease-out; }
@keyframes enter { from { transform: translateY(6px); } to { transform: none; } }
.thumb { width: 100%; aspect-ratio: 16/9; object-fit: cover; border-radius: 10px; background: var(--bg2); margin-bottom: 10px; display: block; }
.meta { display: flex; flex-wrap: wrap; gap: 4px 6px; color: var(--muted); font-size: 12px; margin-bottom: 4px; }
.meta .feed { color: var(--accent); font-weight: 600; }
.title { display: block; color: var(--fg); font-weight: 650; font-size: 16px; line-height: 1.3; text-decoration: none; margin-bottom: 8px; overflow-wrap: anywhere; }
.title:hover { text-decoration: underline; }
.snippet { margin: 0 0 12px; color: color-mix(in srgb, var(--fg) 82%, var(--muted)); white-space: pre-wrap; overflow-wrap: anywhere; }
.actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.btn { display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px; border-radius: 9px; border: 1px solid var(--line); background: var(--bg2); font-size: 12.5px; text-decoration: none; color: var(--fg); }
.btn:hover { border-color: var(--muted); }
.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.btn svg { width: 14px; height: 14px; }
.badge { font-size: 12px; color: var(--muted); }
.badge.ok { color: var(--ok); } .badge.err { color: var(--bad); cursor: pointer; }
.msg { color: var(--muted); padding: 18px 4px; text-align: center; }
.msg b { color: var(--fg); display: block; margin-bottom: 4px; }
.msg .btn { margin-top: 10px; }
.status { padding: 7px 14px; border-top: 1px solid var(--line); color: var(--muted); font-size: 11.5px; display: flex; gap: 8px; align-items: center; }
.status:empty { display: none; }
.status { flex-wrap: wrap; }
.dbg { font: 11px/1.3 ui-monospace, SFMono-Regular, Menlo, monospace; opacity: .85; overflow-wrap: anywhere; }
.spin { width: 12px; height: 12px; border: 2px solid var(--line); border-top-color: var(--accent); border-radius: 50%; animation: sp .8s linear infinite; flex: none; }
@keyframes sp { to { transform: rotate(360deg); } }
.pill { display: inline-flex; align-items: center; gap: 4px; background: var(--bg); border: 1px solid var(--line); border-radius: 999px; box-shadow: var(--shadow); padding: 3px 4px 3px 12px; color: var(--muted); }
.pill b { color: var(--fg); font-weight: 650; display: inline-flex; gap: 6px; align-items: center; }
.pill svg.rss { width: 14px; height: 14px; color: var(--accent); }
.pill.off svg.rss { color: var(--muted); }
/* settings */
.set { display: grid; gap: 10px; }
.set label { display: grid; gap: 3px; color: var(--muted); font-size: 12px; }
.set input[type=text], .set input[type=password], .set input[type=number], .set select {
  width: 100%; padding: 6px 8px; border-radius: 8px; border: 1px solid var(--line); background: var(--bg2); color: var(--fg); font: inherit; }
.set .row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.set .chk { display: flex; align-items: center; gap: 8px; color: var(--fg); }
.set .foot { display: flex; gap: 8px; justify-content: flex-end; position: sticky; bottom: -12px; background: var(--bg); padding: 10px 0 2px; border-top: 1px solid var(--line); }
.set details { border-top: 1px solid var(--line); padding-top: 8px; }
.set summary { cursor: pointer; color: var(--muted); font-size: 12px; }
.set details[open] summary { margin-bottom: 10px; }
.adv { display: grid; gap: 10px; }
.hint { color: var(--muted); font-size: 11.5px; }
`;

  const ICON = {
    rss: '<path d="M4 11a9 9 0 0 1 9 9"/><path d="M4 4a16 16 0 0 1 16 16"/><circle cx="5" cy="19" r="1"/>',
    power: '<path d="M12 2v10"/><path d="M18.4 6.6a9 9 0 1 1-12.77.04"/>',
    left: '<path d="m15 18-6-6 6-6"/>',
    right: '<path d="m9 18 6-6-6-6"/>',
    refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
    gear: '<path d="M20 7h-9"/><path d="M14 17H5"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>',
    minus: '<path d="M5 12h14"/>',
    plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    ext: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
    swap: '<path d="M8 3 4 7l4 4"/><path d="M4 7h16"/><path d="m16 21 4-4-4-4"/><path d="M20 17H4"/>',
    undo: '<path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/>',
  };
  const svg = (name, cls) =>
    '<svg ' + (cls ? 'class="' + cls + '" ' : '') + 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + ICON[name] + '</svg>';

  /* Tiny DOM helper: h('div', {class:'x', onclick: fn}, child, 'text') */
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === false || v == null) continue;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'html') el.innerHTML = v;       // only ever used with our own static SVG strings
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }

  /* ---- helpers for placing the panel next to the playing reel ---- */
  const vidIds = new WeakMap();
  let vidSeq = 0;
  const vid = (v) => { if (!vidIds.has(v)) vidIds.set(v, ++vidSeq); return vidIds.get(v); };

  function mainVideo() {                       // the <video> with the most visible area
    let best = null, bestA = 0;
    for (const v of document.querySelectorAll('video')) {
      const r = v.getBoundingClientRect();
      const w = Math.min(r.right, innerWidth) - Math.max(r.left, 0);
      const hh = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
      if (r.width < 80 || r.height < 80 || w <= 0 || hh <= 0) continue;
      if (w * hh > bestA) { bestA = w * hh; best = v; }
    }
    return best;
  }

  function pageIsDark() {
    for (const el of [document.body, document.documentElement]) {
      const m = el && getComputedStyle(el).backgroundColor.match(/[\d.]+/g);
      if (m && (m.length < 4 || +m[3] > 0.05)) return (0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2]) < 128;
    }
    return matchMedia('(prefers-color-scheme: dark)').matches;
  }

  /* ---- turn feed HTML into safe text + one thumbnail (never injects feed HTML) ---- */
  function digest(item) {
    const doc = new DOMParser().parseFromString(item.html || '', 'text/html');
    let img = '';
    const first = doc.querySelector('img[src]');
    if (first) { try { const u = new URL(first.getAttribute('src'), item.url || location.href); if (/^https?:$/.test(u.protocol)) img = u.href; } catch (e) { /* ignore */ } }
    doc.querySelectorAll('script,style,noscript,iframe').forEach((n) => n.remove());
    doc.querySelectorAll('br').forEach((b) => b.replaceWith('\n'));
    doc.querySelectorAll('p,div,li,h1,h2,h3,h4,blockquote,tr').forEach((n) => n.append('\n'));
    let text = (doc.body.textContent || '').replace(/[ \t ]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    const max = S.get('snippetChars');
    if (text.length > max) text = text.slice(0, max).replace(/\s+\S*$/, '') + '…';
    return { text, img };
  }
  function ago(ms) {
    if (!ms) return '';
    const s = Math.max(0, (Date.now() - ms) / 1000);
    if (s < 3600) return Math.max(1, Math.round(s / 60)) + 'm ago';
    if (s < 86400) return Math.round(s / 3600) + 'h ago';
    if (s < 86400 * 60) return Math.round(s / 86400) + 'd ago';
    return new Date(ms).toLocaleDateString();
  }

  /* Thumbnails are fetched through GM_xmlhttpRequest and shown as data: URLs. Loading them straight
   * from the feed would be blocked on https pages (mixed content) and by Instagram's image CSP. */
  const thumbCache = new Map();
  function fetchThumb(url) {
    if (thumbCache.has(url)) return thumbCache.get(url);
    const p = new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET', url, responseType: 'blob', timeout: 20000, anonymous: true, headers: { Accept: 'image/*' },
        onload: (r) => {
          const b = r.response;
          if (r.status < 200 || r.status >= 300 || !b || b.size > 2e6 || !/^image\//.test(b.type)) return reject(new Error('not an image'));
          const fr = new FileReader(); fr.onload = () => resolve(fr.result); fr.onerror = () => reject(fr.error); fr.readAsDataURL(b);
        },
        onerror: () => reject(new Error('image fetch failed')), ontimeout: () => reject(new Error('image timed out')),
      });
    });
    thumbCache.set(url, p);
    p.catch(() => thumbCache.delete(url));
    if (thumbCache.size > 40) thumbCache.delete(thumbCache.keys().next().value);
    return p;
  }

  const UI = {
    routeOn: false, settingsOpen: false, lastId: null, width: 380,

    mount() {
      this.host = document.createElement('div');
      this.host.style.cssText = 'all:initial';
      const root = this.host.attachShadow({ mode: 'closed' });
      root.append(h('style', {}, CSS));
      this.wrap = h('div', { class: 'wrap' });
      this.pill = h('div', { class: 'pill' });
      this.panel = h('section', { class: 'panel' });
      this.wrap.append(this.pill, this.panel);
      root.append(this.wrap);
      // keep typing / scrolling inside the panel from reaching Instagram's shortcuts
      for (const t of ['keydown', 'keyup', 'keypress']) this.host.addEventListener(t, (e) => e.stopPropagation());
      this.panel.addEventListener('wheel', (e) => e.stopPropagation(), { passive: true });
      document.documentElement.append(this.host);
      bus.on('change', () => this.render());
      addEventListener('resize', () => this.place());
      this.render();
    },

    setRoute(on) { this.routeOn = on; this.wrap.classList.toggle('on', on); },

    place() {
      if (!this.routeOn) return;
      const v = mainVideo(), side = S.get('side'), W = innerWidth;
      const NAV = 76, GAP = 22, ACTIONS = 78;
      let width = 380, left;
      if (v) {
        const r = v.getBoundingClientRect();
        if (side === 'left') { width = clamp(r.left - GAP - NAV, 250, 430); left = Math.max(8, r.left - GAP - width); }
        else { left = r.right + ACTIONS; width = clamp(W - left - 16, 250, 430); if (left + width > W - 8) left = Math.max(8, W - width - 8); }
      } else left = side === 'left' ? NAV + 12 : W - width - 16;
      this.width = width;
      this.wrap.style.left = left + 'px';
      this.wrap.dataset.theme = pageIsDark() ? 'dark' : 'light';
      this.wrap.style.width = (S.get('enabled') && !S.get('collapsed')) ? width + 'px' : 'auto';
    },

    ib(icon, title, onclick, extra) {
      return h('button', { class: 'ib' + (extra && extra.active ? ' active' : ''), title, 'aria-label': title, onclick, disabled: extra && extra.disabled, html: svg(icon) });
    },

    /* Never let a rendering bug leave a stale post on screen without saying so. */
    render() {
      if (!this.wrap) return;
      try { this.draw(); this.renders = (this.renders || 0) + 1; } catch (e) { this.fail('render', e); }
    },

    fail(where, e) {
      const msg = where + ': ' + (e && e.message ? e.message : e);
      if (this.lastFail === msg) return;                 // don't spam the 300 ms poll
      this.lastFail = msg;
      console.error('[freshrss-reels]', where, e);
      try {
        this.panel.hidden = false; this.pill.hidden = true;
        this.panel.replaceChildren(h('div', { class: 'body' }, h('div', { class: 'msg' }, h('b', {}, 'FreshRSS panel hit an error'), msg,
          h('div', {}, h('button', { class: 'btn', onclick: () => { this.lastFail = ''; this.render(); } }, 'Retry')))));
      } catch (e2) { /* nothing more we can do */ }
    },

    draw() {
      const enabled = S.get('enabled'), full = enabled && !S.get('collapsed');
      this.panel.hidden = !full; this.pill.hidden = full;
      this.wrap.style.width = full ? this.width + 'px' : 'auto';
      if (!full) return this.renderPill(enabled);
      const A = Actions;
      this.panel.replaceChildren(
        h('header', {},
          h('div', { class: 'brand', html: svg('rss') + '<span>FreshRSS</span>' }),
          h('div', { class: 'btns' },
            this.ib('left', 'Previous post', A.prev, { disabled: St.hIdx <= 0 }),
            this.ib('right', 'Next post', A.next),
            this.ib('refresh', 'Fetch a fresh batch of unread posts', () => { St.deck = []; St.refresh(true); }),
            this.ib('gear', 'Settings', () => { this.settingsOpen = !this.settingsOpen; this.render(); }, { active: this.settingsOpen }),
            this.ib('minus', 'Collapse', () => A.set('collapsed', true)),
            this.ib('power', 'Turn off', () => A.set('enabled', false)))),
        h('div', { class: 'chips' },
          this.chip('autoAdvance', 'New post per reel'),
          this.chip('autoMark', 'Mark read'),
          this.chip('showImages', 'Images')),
        h('div', { class: 'body' }, this.settingsOpen ? this.settingsView() : this.bodyView()),
        this.statusView());
    },

    renderPill(enabled) {
      this.pill.className = 'pill' + (enabled ? '' : ' off');
      this.pill.replaceChildren(
        h('b', { html: svg('rss', 'rss') + '<span>FreshRSS' + (enabled ? '' : ' (off)') + '</span>' }),
        enabled ? this.ib('plus', 'Expand', () => Actions.set('collapsed', false)) : null,
        this.ib('power', enabled ? 'Turn off' : 'Turn on', () => Actions.set('enabled', !enabled), { active: enabled }));
    },

    chip(key, label) {
      const on = !!S.get(key);
      return h('button', { class: 'chip' + (on ? ' on' : ''), title: 'Toggle: ' + label, onclick: () => Actions.set(key, !on) },
        h('i'), label);
    },

    bodyView() {
      const it = St.current;
      if (!St.configured()) return h('div', { class: 'msg' }, h('b', {}, 'Connect your FreshRSS'), 'Add your server URL, username and API password.',
        h('div', {}, h('button', { class: 'btn primary', onclick: () => { this.settingsOpen = true; this.render(); } }, 'Open settings')));
      if (!it) {
        if (St.loading) return h('div', { class: 'msg' }, h('b', {}, 'Loading posts…'), 'The first load can take a while on a big inbox.');
        if (St.error) return h('div', { class: 'msg' }, h('b', {}, St.error), h('button', { class: 'btn', onclick: () => St.refresh(true) }, 'Try again'));
        return h('div', { class: 'msg' }, h('b', {}, 'Loading posts…'),
          h('div', {}, h('button', { class: 'btn', onclick: Actions.next }, 'Show one now')));
      }
      const d = digest(it);
      const host = (() => { try { return new URL(it.url).hostname.replace(/^www\./, ''); } catch (e) { return ''; } })();
      let thumb = null;
      if (S.get('showImages') && d.img) {
        thumb = h('img', { class: 'thumb', alt: '' });
        fetchThumb(d.img).then((src) => { thumb.src = src; }).catch(() => thumb.remove());
      }
      const card = h('article', { class: 'card' + (this.lastId !== it.id ? ' enter' : '') },
        thumb,
        h('div', { class: 'meta' }, h('span', { class: 'feed' }, it.feed || host || 'Post'), it.author && it.author !== it.feed ? h('span', {}, '· ' + it.author) : null, it.time ? h('span', {}, '· ' + ago(it.time)) : null),
        h('a', { class: 'title', href: it.url || '#', target: '_blank', rel: 'noopener noreferrer' }, it.title),
        d.text ? h('p', { class: 'snippet' }, d.text) : null,
        h('div', { class: 'actions' }, this.markControl(it), it.url ? h('a', { class: 'btn', href: it.url, target: '_blank', rel: 'noopener noreferrer', html: svg('ext') + 'Open' }) : null));
      this.lastId = it.id;
      return card;
    },

    markControl(it) {
      if (it.mark === 'pending') return h('span', { class: 'badge' }, 'Marking…');
      if (it.mark === 'err') return h('span', { class: 'badge err', title: it.err, onclick: () => Marker.enqueue(it, !it.read) }, 'Couldn’t sync — retry');
      if (it.read) return h('span', { class: 'badge ok' }, '✓ Marked read ', h('button', { class: 'btn', style: 'padding:2px 8px', onclick: () => Marker.enqueue(it, false) }, 'Undo'));
      return h('button', { class: 'btn primary', onclick: () => Marker.enqueue(it, true), html: svg('check') + 'Mark read' });
    },

    statusView() {
      const parts = [];
      if (St.loading) parts.push(h('i', { class: 'spin' }), h('span', {}, 'Refreshing unread posts…'));
      else if (St.error && St.current) parts.push(h('span', {}, St.error));
      else if (Api.note) parts.push(h('span', {}, Api.note));
      else if (St.pool.length) parts.push(h('span', {}, St.pool.length + ' posts in rotation'));
      this.dbgEl = S.get('debug') ? h('span', { class: 'dbg' }, this.dbgText || '') : null;   // live reel-detection readout
      if (this.dbgEl) parts.push(this.dbgEl);
      return h('div', { class: 'status' }, parts);
    },

    setDbg(t) { this.dbgText = t; if (this.dbgEl && this.dbgEl.textContent !== t) this.dbgEl.textContent = t; },

    settingsView() {
      const val = (k) => S.get(k);
      const f = {};                                   // field refs, read on save
      const text = (k, label, type) => h('label', {}, label, (f[k] = h('input', { type: type || 'text', value: String(val(k)), autocomplete: 'off', spellcheck: 'false' })));
      const num = (k, label, min, max) => h('label', {}, label, (f[k] = h('input', { type: 'number', min, max, value: String(val(k)) })));
      const sel = (k, label, opts) => h('label', {}, label,
        (f[k] = h('select', {}, opts.map(([v, l]) => h('option', { value: v, selected: v === val(k) }, l)))));
      const chk = (k, label) => h('label', { class: 'chk' }, (f[k] = h('input', { type: 'checkbox', checked: !!val(k) })), label);

      const save = () => {
        const before = [S.get('url'), S.get('username'), S.get('password'), S.get('api')].join('\n');
        S.set('url', f.url.value.trim()); S.set('username', f.username.value.trim()); S.set('password', f.password.value);
        S.set('api', f.api.value); S.set('side', f.side.value);
        S.set('poolSize', clamp(parseInt(f.poolSize.value, 10) || 40, 5, 200));
        S.set('cacheMinutes', clamp(parseInt(f.cacheMinutes.value, 10) || 10, 1, 240));
        S.set('markDelay', clamp(parseFloat(f.markDelay.value) || 0, 0, 60));
        S.set('snippetChars', clamp(parseInt(f.snippetChars.value, 10) || 600, 100, 4000));
        S.set('debug', f.debug.checked);
        this.settingsOpen = false;
        const after = [S.get('url'), S.get('username'), S.get('password'), S.get('api')].join('\n');
        if (before !== after) { Api.reset(); St.pool = []; St.poolAt = 0; St.deck = []; St.current = null; St.history = []; St.hIdx = -1; }
        bus.fire('settings');
        this.place(); this.render();
        St.refresh(true).then(() => { if (!St.current) Actions.next(); });
      };

      return h('div', { class: 'set' },
        text('url', 'FreshRSS URL (no /api)'),
        h('div', { class: 'row' }, text('username', 'Username'), text('password', 'API password', 'password')),
        h('div', { class: 'row' },
          sel('side', 'Panel side', [['left', 'Left of video'], ['right', 'Right of video']]),
          num('markDelay', 'Mark read after (s)', 0, 60)),
        h('div', { class: 'hint' }, 'Use the API password from FreshRSS \u2192 Settings \u2192 Profile, not your login password. Stored only in Tampermonkey.'),
        h('details', {}, h('summary', {}, 'Advanced'),
          h('div', { class: 'adv' },
            sel('api', 'API', [['auto', 'Auto (Google Reader, fall back to Fever)'], ['greader', 'Google Reader only'], ['fever', 'Fever only']]),
            h('div', { class: 'row' }, num('poolSize', 'Posts per batch', 5, 200), num('cacheMinutes', 'Refresh every (min)', 1, 240)),
            num('snippetChars', 'Snippet length (characters)', 100, 4000),
            chk('debug', 'Debug logging (browser console)'))),
        h('div', { class: 'foot' },
          h('button', { class: 'btn', onclick: () => { this.settingsOpen = false; this.render(); } }, 'Cancel'),
          h('button', { class: 'btn primary', onclick: save }, 'Save')));
    },
  };

  /* ------------------------------------------------------------------ *
   *  Behaviour: detect a new reel, swap the post, mark read, toggles     *
   * ------------------------------------------------------------------ */
  const active = () => S.get('enabled') && !S.get('collapsed');

  function routeOk() {
    const hn = location.hostname, p = location.pathname;
    if (hn.endsWith('instagram.com')) return /^\/reels?(\/|$)/.test(p);
    if (hn.endsWith('youtube.com')) return /^\/shorts(\/|$)/.test(p);
    return false;
  }

  let markTimer = null;
  function armMark(item) {                       // mark only what was really on screen for a moment
    clearTimeout(markTimer);
    if (!item || !S.get('autoMark') || !active() || item.read || item.mark === 'pending') return;
    markTimer = setTimeout(() => {
      if (document.hidden || !active() || !routeOk() || St.current !== item) return;
      Marker.enqueue(item, true);
    }, Math.max(0, S.get('markDelay')) * 1000);
  }

  function advance() {
    if (!St.configured()) return emit();
    const it = St.next();
    if (it) { armMark(it); return emit(); }
    emit();                                       // pool empty: fetch, then show the first post
    St.refresh(true).then(() => { const n = St.next(); armMark(n); emit(); });
  }

  const Actions = {
    next: () => advance(),
    prev: () => { armMark(St.prev()); emit(); },
    set(k, v) {
      S.set(k, v);
      bus.fire('settings');
      UI.place(); UI.render();
    },
  };

  bus.on('settings', () => {
    armMark(St.current);
    if (active() && routeOk() && !St.current) advance();
  });

  /* ---- detecting "a new reel" ----
   * Two independent signals, because neither site is consistent about both:
   *   u = the reel/short id in the URL          (always on YouTube Shorts, usually on Instagram)
   *   e = which <video> is most on screen, and s = that video's source (in case the element is reused)
   * Either one changing means a new reel. One swipe often moves them a little apart in time, so we
   * wait for them to settle, and a lone "other" signal right after a swap counts as the same swipe.
   * Going from "nothing known" to "something" (URL gaining an id, a video appearing) is not a swipe. */
  const sig = () => {
    const m = location.pathname.match(/^\/(?:reels?|shorts)\/([^/?#]+)/), v = mainVideo();
    return { u: m ? m[1] : '', e: v ? vid(v) : 0, s: v ? (v.currentSrc || v.src || '') : '' };
  };
  const same = (a, b) => a.u === b.u && a.e === b.e && a.s === b.s;
  const keep = (b, c) => ({ u: c.u || b.u, e: c.e || b.e, s: c.s || b.s });     // remember last non-empty value

  let wasOn = false, ref = null, pend = null, settleT = null, lastAdv = 0, lastTrig = '', swaps = 0;

  function settle(cur) {
    if (!ref || !routeOk()) return;
    const cu = !!(ref.u && cur.u && ref.u !== cur.u);
    const ce = !!(ref.e && cur.e && ref.e !== cur.e);
    const cs = !ce && !!(ref.s && cur.s && ref.s !== cur.s);
    ref = keep(ref, cur);
    const cv = ce || cs;
    if (!cu && !cv) return;
    const t = (cu ? 'u' : '') + (cv ? 'v' : ''), now = Date.now();
    const lag = now - lastAdv < 2000 && lastTrig.length === 1 && t.length === 1 && t !== lastTrig;
    log('new reel', { by: t, lagging: lag, url: cur.u, video: cur.e });
    if (lag) return;                                   // other half of a swipe we already handled
    lastTrig = t; lastAdv = now;
    if (S.get('autoAdvance')) { swaps++; advance(); }
  }

  function showNow() {                                 // first post the moment we land, no scroll needed
    if (St.current) return armMark(St.current);        // came back to reels: keep what's showing
    advance();
  }

  function tick() { try { tickInner(); } catch (e) { UI.fail('tick', e); } }
  function tickInner() {
    const on = routeOk();
    UI.setRoute(on);
    if (!on) { wasOn = false; ref = pend = null; clearTimeout(settleT); return; }
    UI.place();
    const cur = sig();
    if (!wasOn) {
      wasOn = true; ref = cur; pend = null; lastAdv = 0; lastTrig = '';
      if (S.get('enabled')) { St.refresh(false); if (active()) showNow(); }
    }
    if (S.get('debug')) UI.setDbg('swaps ' + swaps + ' · renders ' + (UI.renders || 0) + ' · url ' + (cur.u || '–') + ' · video #' + (cur.e || '–'));
    if (!active()) { ref = keep(ref, cur); pend = null; return; }
    if (same(cur, ref)) { pend = null; clearTimeout(settleT); return; }
    if (pend && same(cur, pend)) return;               // already waiting for this to settle
    pend = cur;
    clearTimeout(settleT);
    settleT = setTimeout(() => { pend = null; try { settle(sig()); } catch (e) { UI.fail('swap', e); } }, 350);
  }

  /* ---- start ---- */
  St.loadCache();
  UI.mount();
  if (S.get('enabled')) St.refresh(false);             // start loading posts as soon as the site opens
  setInterval(tick, 300);
  tick();

  // Scrolls, key presses and video start-ups prompt an immediate look instead of waiting for the next poll.
  let poke = 0;
  const nudge = () => { if (!poke) poke = setTimeout(() => { poke = 0; tick(); }, 120); };
  for (const t of ['scroll', 'wheel', 'touchend', 'keyup', 'playing', 'loadedmetadata'])
    addEventListener(t, nudge, { capture: true, passive: true });

  addEventListener('keydown', (e) => {          // Alt+Shift+F: show / hide the panel
    if (e.altKey && e.shiftKey && e.code === 'KeyF') {
      e.preventDefault();
      if (!S.get('enabled')) { S.set('enabled', true); Actions.set('collapsed', false); }
      else Actions.set('collapsed', !S.get('collapsed'));
    }
  }, true);

  try {
    GM_registerMenuCommand('FreshRSS panel: turn on / off', () => Actions.set('enabled', !S.get('enabled')));
    GM_registerMenuCommand('FreshRSS panel: collapse / expand', () => Actions.set('collapsed', !S.get('collapsed')));
    GM_registerMenuCommand('FreshRSS panel: settings', () => { S.set('enabled', true); S.set('collapsed', false); UI.settingsOpen = true; UI.render(); });
    GM_registerMenuCommand('FreshRSS panel: fetch a new batch', () => { St.deck = []; St.refresh(true); });
  } catch (e) { /* menu not available */ }
})();
