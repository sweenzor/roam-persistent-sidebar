// Stress run for data loss: many ways of changing the sidebar and ending Roam, each followed by a
// start, in Roam's real desktop app signed in to the hosted test graph.
//
//   DISPLAY=:99 ROAM_EMAIL=… ROAM_PASSWORD=… node test/real-roam/stress.mjs
//   STRESS_ONLY=<regexp>   run only the scenarios whose name matches
//
// Needs xdotool and a window manager (openbox) on the display: Roam is quit through its File menu.
//
// The build is served with a tracer in front of it (TRACER below), so from the moment Roam loads the
// extension every call to roamAlphaAPI.ui.rightSidebar (by anyone: this extension, Autopin, Roam's
// own UI goes around it), every change of the sidebar (polled every 15 ms), every write of the save
// and every page event (beforeunload, pagehide, hashchange) is kept, in localStorage, across the quit.
// The extension's own debug log (src/debug.js) is read too. A scenario fails when a window that was in
// the sidebar before the end is not there after the start: that is the bug being hunted.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  roam, log, sleep, evalIn, MAC, serve, stopServing, launchRoam, quitRoam, quitLikeAPerson, waitFor, shot, signIn, openGraph, loadDevExtension,
  servedUrl, sb, clearSidebar, APP_URL,
} from './roam.mjs';

const EMAIL = process.env.ROAM_EMAIL, PASSWORD = process.env.ROAM_PASSWORD;
delete process.env.ROAM_EMAIL; delete process.env.ROAM_PASSWORD;
if (!EMAIL || !PASSWORD) { console.log('ROAM_EMAIL and ROAM_PASSWORD are needed: the public help graph keeps nothing in the sidebar.'); process.exit(1); }
const GRAPH = process.env.ROAM_GRAPH || 'vault-spike-hosted';
const OTHER_GRAPH = process.env.ROAM_OTHER_GRAPH || 'biggee-test-graph';
const DIST = path.resolve(process.env.DIST || path.join(import.meta.dirname, '../..'));
const AUTOPIN = process.env.AUTOPIN_DIST ? path.resolve(process.env.AUTOPIN_DIST) : null;
const OUT = path.resolve(process.env.OUT || 'stress-out');
const ONLY = process.env.STRESS_ONLY ? new RegExp(process.env.STRESS_ONLY, 'i') : null;
const KEY = `persistent-sidebar:hosted:${GRAPH}`, DEBUG_KEY = `persistent-sidebar-debug:hosted:${GRAPH}`, TRACE_KEY = 'ps-stress-trace';
fs.mkdirSync(OUT, { recursive: true });
roam.out = OUT; roam.logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stress-'));

// ---------- the tracer, in the page ----------
const TRACER = () => {
  if (window.__psTrace) return;
  const KEY = 'ps-stress-trace', MAX = 6000;
  const rawSet = Storage.prototype.setItem;
  let all = [];
  try { all = JSON.parse(localStorage.getItem(KEY) ?? '[]'); } catch { /* start again */ }
  let dirty = false;
  const ev = (kind, data) => { all.push([Date.now(), kind, data]); dirty = true; };
  const flush = () => { if (!dirty) return; dirty = false; if (all.length > MAX) all = all.slice(-MAX); try { rawSet.call(localStorage, KEY, JSON.stringify(all)); } catch { /* full */ } };
  window.__psTrace = { ev, flush, clear: () => { all = []; dirty = true; flush(); } };
  setInterval(flush, 150);
  ev('tracer', location.hash);
  const keyOf = (w) => `${w.type}:${w['search-query-str'] ?? w['block-uid'] ?? w['page-uid'] ?? w['mentions-uid']}`;
  // Writes of the save.
  Storage.prototype.setItem = function (k, v) {
    if (String(k).startsWith('persistent-sidebar:')) {
      try { const s = JSON.parse(v); ev('save', [s.open ? 'open' : 'closed', s.windows.map((w) => `${w.type}:${w.query ?? w.uid}${w.pinned ? ' p' : ''}`)]); } catch { ev('save', 'unreadable'); }
    }
    return rawSet.call(this, k, v);
  };
  // The sidebar, every 15 ms, and every call to its API.
  let prev = '', wrapped = false;
  const wrap = (sb) => {
    wrapped = true;
    for (const name of ['addWindow', 'removeWindow', 'pinWindow', 'unpinWindow', 'setWindowOrder', 'collapseWindow', 'expandWindow', 'open', 'close']) {
      const orig = sb[name];
      if (typeof orig !== 'function') continue;
      try {
        sb[name] = function (arg) {
          const w = arg?.window, what = w ? `${keyOf(w)}${w.order != null ? ` to ${w.order}` : ''}` : '';
          ev('call', [name, what]);
          let r;
          try { r = orig.apply(this, arguments); } catch (e) { ev('threw', [name, what, e?.message ?? String(e)]); throw e; }
          Promise.resolve(r).then(() => ev('done', [name, what]), (e) => ev('failed', [name, what, e?.message ?? String(e)]));
          return r;
        };
      } catch (e) { ev('nowrap', [name, e.message]); }
    }
  };
  setInterval(() => {
    try {
      const sb = window.roamAlphaAPI?.ui?.rightSidebar;
      if (!sb) return;
      if (!wrapped) wrap(sb);
      const d = JSON.stringify([document.querySelector('#roam-right-sidebar-content') ? 'open' : 'closed',
        [...sb.getWindows()].sort((a, b) => a.order - b.order).map((w) => `${keyOf(w)}${w['pinned?'] ? ' p' : ''}${w['collapsed?'] ? ' c' : ''}`)]);
      if (d !== prev) { ev('state', JSON.parse(d)); prev = d; }
    } catch (e) { ev('error', e.message); }
  }, 15);
  // Roam's database while it loads and after: whether the saved windows' blocks are in it (every 15 ms,
  // when that changes) and how many blocks it holds (every 200 ms, when that changes).
  let prevMissing = '[]', prevBlocks = -1;
  const savedUids = () => {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k.startsWith('persistent-sidebar:')) { try { return JSON.parse(localStorage.getItem(k)).windows.map((w) => w.uid).filter(Boolean); } catch { return []; } }
    }
    return [];
  };
  setInterval(() => {
    try {
      const pull = window.roamAlphaAPI?.data?.pull;
      if (!pull) return;
      const missing = savedUids().filter((u) => { try { return !pull('[:block/uid]', [':block/uid', u]); } catch { return true; } }).map((u) => `block:${u}`);
      const d = JSON.stringify(missing);
      if (d !== prevMissing) { ev('not in the database', missing); prevMissing = d; }
    } catch (e) { ev('error', e.message); }
  }, 15);
  setInterval(() => {
    try {
      const q = window.roamAlphaAPI?.data?.q;
      if (!q) return;
      const n = q('[:find (count ?e) . :where [?e :block/uid]]') ?? 0;
      if (n !== prevBlocks) { ev('blocks in the database', n); prevBlocks = n; }
    } catch (e) { ev('error', e.message); }
  }, 200);
  // Roam's own stored list of pinned windows (the user's settings in the graph, `right-sidebar-pinned`),
  // which Roam reads when it next starts: every 100 ms, when it changed.
  let prevPinned = null;
  setInterval(() => {
    try {
      const q = window.roamAlphaAPI?.data?.q;
      if (!q) return;
      const all = JSON.stringify(q('[:find ?s :where [_ :user/settings ?s]]') ?? []);
      const at = all.indexOf('right-sidebar-pinned');
      const ids = at < 0 ? null : [...new Set(all.slice(at).match(/sidebar-(?:block|outline|mentions|graph|search-query)-[\w-]+/g) ?? [])].map((id) => id.replace(/^sidebar-/, '').replace('-', ':'));
      const d = JSON.stringify(ids);
      if (d !== prevPinned) { ev('roam-pinned', ids ?? 'no setting'); prevPinned = d; }
    } catch (e) { if (prevPinned !== 'error') { ev('roam-pinned', `error ${e.message}`); prevPinned = 'error'; } }
  }, 100);
  for (const type of ['beforeunload', 'pagehide', 'hashchange', 'visibilitychange']) {
    window.addEventListener(type, () => { ev(type, type === 'hashchange' ? location.hash : document.visibilityState); if (type !== 'visibilitychange') flush(); }, true);
  }
  for (const type of ['pointerdown', 'keydown']) window.addEventListener(type, (e) => { if (e.isTrusted) ev(type, e.key ?? ''); }, true);
  const warn = console.warn;
  console.warn = (...a) => { if (String(a[0]).includes('persistent-sidebar')) ev('warn', a.join(' ').slice(0, 300)); return warn.apply(console, a); };
};

/** The build with the tracer in front, in a folder of its own. */
function tracedBuild() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-traced-'));
  fs.writeFileSync(path.join(dir, 'extension.js'), `(${TRACER.toString()})();\n${fs.readFileSync(path.join(DIST, 'extension.js'), 'utf8')}`);
  for (const f of ['README.md', 'CHANGELOG.md']) if (fs.existsSync(path.join(DIST, f))) fs.copyFileSync(path.join(DIST, f), path.join(dir, f));
  return dir;
}

// ---------- in the page ----------
const sidebarNow = () => evalIn(() => ({
  open: !!document.querySelector('#roam-right-sidebar-content'),
  windows: [...window.roamAlphaAPI.ui.rightSidebar.getWindows()].sort((a, b) => a.order - b.order).map((w) => ({
    key: `${w.type}:${w['search-query-str'] ?? w['block-uid'] ?? w['page-uid'] ?? w['mentions-uid']}`, collapsed: !!w['collapsed?'], pinned: !!w['pinned?'],
  })),
}));
const savedNow = () => evalIn((key) => {
  const s = JSON.parse(localStorage.getItem(key) ?? 'null');
  return s && { open: s.open, windows: s.windows.map((w) => ({ key: `${w.type}:${w.query ?? w.uid}`, collapsed: w.collapsed, pinned: w.pinned })) };
}, KEY);
const PAGES = Array.from({ length: 13 }, (_, i) => `Persistent Sidebar CI long ${i + 1}`);
/** Thirteen windows, as Matthew had (2026-12-04): all blocks, each on a page of its own. Keys, top first. */
const blockKeys = () => evalIn(async (titles) => {
  const api = window.roamAlphaAPI;
  const uidOf = (t) => api.data.q('[:find ?u . :in $ ?t :where [?p :node/title ?t] [?p :block/uid ?u]]', t);
  const firstChild = (u) => api.data.q('[:find ?c . :in $ ?u :where [?p :block/uid ?u] [?p :block/children ?b] [?b :block/order 0] [?b :block/uid ?c]]', u);
  for (const t of titles) if (!uidOf(t)) await api.data.page.create({ page: { title: t } });
  await new Promise((r) => setTimeout(r, 500));
  for (const t of titles) if (!firstChild(uidOf(t))) await api.data.block.create({ location: { 'parent-uid': uidOf(t), order: 0 }, block: { string: `A block on ${t}` } });
  await new Promise((r) => setTimeout(r, 1000));
  return titles.map((t) => `block:${firstChild(uidOf(t))}`);
}, PAGES);
let K = []; // the thirteen keys
/** A window key from the trace (`block:uid p c`) as its number among the thirteen plus its marks. */
const num = (key) => { const [k, ...marks] = String(key).split(' '); const i = K.indexOf(k); return i >= 0 ? `${i + 1}${marks.join('')}` : String(key); };
const short = (s) => s ? `${s.open ? 'open' : 'closed'} [${s.windows.map((w) => `${K.includes(w.key) ? K.indexOf(w.key) + 1 : w.key}${w.pinned ? 'p' : ''}${w.collapsed ? 'c' : ''}`).join(' ')}]` : 'nothing';
const traceClear = () => evalIn(() => window.__psTrace?.clear());
const traceRead = () => evalIn((k) => { window.__psTrace?.flush(); return JSON.parse(localStorage.getItem(k) ?? '[]'); }, TRACE_KEY);
const debugRead = () => evalIn((k) => JSON.parse(localStorage.getItem(k) ?? '[]'), DEBUG_KEY);
/** The trace as lines, times as seconds from `t0`. */
function traceLines(trace, t0) {
  return trace.map(([t, kind, d]) => {
    const at = `${((t - t0) / 1000).toFixed(2)}`;
    if (kind === 'state' || kind === 'save') return `${at} ${kind} ${Array.isArray(d) ? `${d[0]} [${d[1].map(num).join(' ')}]` : d}`;
    if (kind === 'not in the database') return `${at} saved windows not in Roam's database: [${d.map(num).join(' ')}]`;
    if (kind === 'roam-pinned') return `${at} Roam's stored pinned list ${Array.isArray(d) ? `[${d.map(num).join(' ')}]` : d}`;
    if (kind === 'call' || kind === 'done' || kind === 'failed' || kind === 'threw') return `${at} ${kind} ${d[0]} ${num(d[1])}${d[2] ? ` (${d[2]})` : ''}`;
    return `${at} ${kind} ${typeof d === 'string' ? d : JSON.stringify(d)}`;
  });
}

/**
 * What went wrong on the way, even when every window was there in the end (a restore that tries again
 * hides it): after Roam was ended at `tEnd`, a window that was in the sidebar and then was not, with no
 * removeWindow call for it, and a window added more than once.
 */
function oddities(trace, tEnd) {
  const odd = [], adds = new Map();
  let prev = null, removed = new Set();
  for (const [t, kind, d] of trace) {
    if (t < tEnd) continue;
    if (kind === 'tracer') { prev = null; removed = new Set(); adds.clear(); }
    else if (kind === 'call' && d[0] === 'removeWindow') removed.add(d[1]);
    else if (kind === 'call' && d[0] === 'addWindow') {
      adds.set(d[1], (adds.get(d[1]) ?? 0) + 1);
      if (adds.get(d[1]) === 2) odd.push(`${num(d[1])} added again ${((t - tEnd) / 1000).toFixed(2)} s after the end`);
    } else if (kind === 'not in the database' && d.length) odd.push(`${d.map(num).join(' ')} not in Roam's database ${((t - tEnd) / 1000).toFixed(2)} s after the end`);
    else if (kind === 'state' && Array.isArray(d)) {
      const now = new Set(d[1].map((k) => k.split(' ')[0]));
      for (const k of prev ?? []) if (!now.has(k) && !removed.has(k)) odd.push(`${num(k)} went out of the sidebar by itself ${((t - tEnd) / 1000).toFixed(2)} s after the end`);
      prev = now;
    }
  }
  return odd;
}

// ---------- Roam ----------
let autopinLoaded = false, copy2Loaded = false;
/** Starts Roam and opens the graph, once: no plan check, no reload, as a person starting Roam. */
async function start({ slow = 1, graph = GRAPH } = {}) {
  await launchRoam();
  await signIn(EMAIL, PASSWORD);
  let cdp = null;
  if (slow > 1) { cdp = await roam.page.context().newCDPSession(roam.page); await cdp.send('Emulation.setCPUThrottlingRate', { rate: slow }); }
  await openGraph(graph, { dismiss: false });
  return cdp;
}
/**
 * Changes the graph from somewhere else while Roam is closed: a second Roam with a profile of its own
 * (as on another computer; no extension in it) signs in, runs `fn(arg)` in the graph, and is quit once
 * Roam has had time to send the changes.
 */
const OTHER = fs.mkdtempSync(path.join(os.tmpdir(), 'roam-other-'));
async function elsewhere(fn, arg) {
  await launchRoam({ profile: OTHER });
  await signIn(EMAIL, PASSWORD);
  await openGraph(GRAPH, { dismiss: false });
  await sleep(1500);
  await evalIn(fn, arg);
  await sleep(10000);
  log('  elsewhere: done,', await evalIn(() => document.querySelector('.rm-sync')?.className ?? 'no sync mark'), '| quit by', await quitLikeAPerson('menu'));
}
const unslow = async (cdp) => { if (cdp) { await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {}); await cdp.detach().catch(() => {}); } };
/** Ends Roam: 'menu', 'keys', 'close' (as a person, through X), 'SIGTERM', 'SIGKILL', or 'reload' (the page only). */
async function end(how) {
  if (how === 'reload') { await roam.page.reload(); await openGraph(GRAPH, { dismiss: false }); return 'reload'; }
  if (how === 'SIGTERM' || how === 'SIGKILL') { await quitRoam(how); return how; }
  if (how === 'appquit' && !MAC) return quitLikeAPerson('menu');
  return quitLikeAPerson(how);
}
/** Waits until the sidebar has not changed for `quiet` ms (the restore is over), at most `max`. */
async function settled(quiet = 4000, max = 45000) {
  const t0 = Date.now();
  let prev = '', since = Date.now();
  while (Date.now() - t0 < max) {
    const d = JSON.stringify(await sidebarNow().catch(() => null));
    if (d !== prev) { prev = d; since = Date.now(); }
    if (Date.now() - since >= quiet) return;
    await sleep(250);
  }
}
/** Clears the sidebar and opens `keys` in it, top first; pins them if `pin`. Waits for the save. */
async function fill(keys, { pin = false, gap = 150 } = {}) {
  await clearSidebar();
  await sleep(1200);
  await sb(`for (const k of [...arg.keys].reverse()) { await sb.addWindow({ window: w(k) }); await new Promise((r) => setTimeout(r, arg.gap)); }
    await new Promise((r) => setTimeout(r, 1200));
    if (arg.pin) for (const k of arg.keys) { const x = sb.getWindows().find((x) => x['block-uid'] === k.split(':')[1]); if (!x?.['pinned?']) await sb.pinWindow({ window: w(k) }); }`, { keys, pin, gap });
  await sleep(2000);
}
const results = [];
/**
 * One scenario. `setup` leaves the sidebar as it should be kept and returns the keys expected back
 * (default: what is in the sidebar when it returns); then Roam is ended with `how`, started again
 * (`between`, if given, runs while Roam is closed; `during` runs while it starts and may end and start
 * it again), and the sidebar and the
 * save are compared with what was expected.
 */
async function scenario(name, { setup, how = 'menu', slow = 1, between, during, expectPinned } = {}) {
  if (ONLY && !ONLY.test(name)) return;
  log(`=== ${name}`);
  const r = { name, how };
  try {
    await traceClear();
    const t0 = Date.now();
    const given = await setup?.();
    const before = await sidebarNow();
    const expected = given ?? before.windows.map((w) => w.key);
    r.before = short(before);
    r.savedBefore = short(await savedNow());
    r.how = await end(how);
    const tEnd = Date.now();
    if (between) await between();
    let cdp = null;
    if (how !== 'reload') cdp = await start({ slow });
    if (during) cdp = (await during({ cdp, slow })) ?? cdp;
    await settled(4000, 45000 * Math.max(1, slow / 2));
    await unslow(cdp);
    await sleep(1500);
    const after = await sidebarNow(), saved = await savedNow();
    const has = new Set(after.windows.map((w) => w.key)), savedHas = new Set((saved?.windows ?? []).map((w) => w.key));
    r.after = short(after); r.saved = short(saved);
    r.lost = expected.filter((k) => !has.has(k)).map((k) => K.indexOf(k) + 1 || k);
    r.lostFromSave = expected.filter((k) => !savedHas.has(k)).map((k) => K.indexOf(k) + 1 || k);
    r.extra = after.windows.filter((w) => !expected.includes(w.key)).map((w) => K.indexOf(w.key) + 1 || w.key);
    r.order = JSON.stringify(after.windows.map((w) => w.key).filter((k) => expected.includes(k))) === JSON.stringify(expected.filter((k) => has.has(k)));
    if (expectPinned != null) r.pins = after.windows.every((w) => w.pinned === expectPinned);
    r.ok = !r.lost.length && !r.lostFromSave.length;
    const trace = await traceRead(), debug = await debugRead();
    r.odd = oddities(trace, tEnd);
    r.trace = traceLines(trace, t0);
    r.debug = debug.filter((e) => e.at).slice(-40).map((e) => `${e.at.slice(11)} ${e.event}${e.why ? ` (${e.why})` : ''}${e.windows ? ` ${e.open ? 'open' : 'closed'} [${e.windows.map((w) => num(w.replace(' pinned', ' p').replace(' collapsed', ' c'))).join(' ')}]` : ''}${e.added ? ` added [${e.added.map(num).join(' ')}] skipped [${(e.skipped ?? []).map(num).join(' ')}] failed ${JSON.stringify(e.failed)} ok ${e.ok}` : ''}`);
    r.endAt = ((tEnd - t0) / 1000).toFixed(2);
    log(`${r.ok ? 'PASS' : 'LOST'} ${name}: before ${r.before} | after ${r.after} | saved ${r.saved}${r.lost.length ? ` | LOST ${r.lost.join(', ')}` : ''}${r.lostFromSave.length ? ` | LOST FROM SAVE ${r.lostFromSave.join(', ')}` : ''}${r.extra.length ? ` | extra ${r.extra.join(', ')}` : ''}${r.order ? '' : ' | order differs'}${r.pins === false ? ' | pins differ' : ''}${r.odd.length ? ` | ODD: ${r.odd.join('; ')}` : ''} (ended by ${r.how})`);
    if (!r.ok || r.odd.length || process.env.STRESS_VERBOSE) { log(`  trace (s from the scenario's start; Roam ended at ${r.endAt}):`); for (const l of r.trace.slice(-400)) console.log(`    ${l}`); log('  debug log:'); for (const l of r.debug) console.log(`    ${l}`); }
    if (!r.ok) await shot(`lost-${name.replace(/\W+/g, '-').toLowerCase().slice(0, 60)}`);
  } catch (e) {
    r.error = e.message.split('\n')[0];
    log(`ERROR ${name}: ${e.stack ?? e.message}`);
    // Get back to a running Roam on the graph for the next scenario.
    try { await quitRoam('SIGKILL'); await start(); await settled(); } catch (e2) { log('could not recover:', e2.message); }
  }
  results.push(r);
}
const api = (body, arg) => sb(body, arg);
/** Unpins `keys` one by one, bottom first, `gap` ms apart, as Matthew did by hand. */
const unpinBottomUp = (keys, gap = 400) => api(`for (const k of [...arg.keys].reverse()) { await sb.unpinWindow({ window: w(k) }); await new Promise((r) => setTimeout(r, arg.gap)); }`, { keys, gap });
/** Clicks the pin of every window in the sidebar, bottom first, with real mouse clicks. */
async function unpinByClicking(gap = 350) {
  const n = await roam.page.locator('#roam-right-sidebar-content .rm-sidebar-window').count();
  let clicked = 0;
  for (let i = n - 1; i >= 0; i--) {
    const pin = roam.page.locator('#roam-right-sidebar-content .rm-sidebar-window').nth(i).locator('.bp3-icon-pin').first();
    if (!(await pin.count())) continue;
    await pin.scrollIntoViewIfNeeded().catch(() => {});
    await pin.click({ timeout: 3000 }).then(() => clicked++, () => {});
    await sleep(gap);
  }
  return clicked;
}

async function main() {
  const traced = tracedBuild();
  serve(traced, { copy2: DIST, ...(AUTOPIN ? { autopin: AUTOPIN } : {}) });
  log(`build ${DIST} with the tracer, graph ${GRAPH}`);
  await start();
  await loadDevExtension();
  await waitFor('the extension', () => evalIn(() => !!window.__psTrace), 20000);
  K = await blockKeys();
  log('windows:', K.join(', '));
  const all = () => fill(K);
  const allPinned = () => fill(K, { pin: true });
  const pinnedThenStart = async () => { await allPinned(); await end('menu'); await start(); await settled(); };

  // ----- R. The graph is not as Roam left it when it starts again: it was changed from somewhere else
  // while Roam was closed (another computer, the phone, Roam's MCP server), or Roam was killed with
  // changes it had not sent yet. Roam then starts from its copy on this computer and catches up, which a
  // run on a fresh profile never does.
  const elsewhereBlocks = (n) => () => elsewhere(async (n) => {
    const api = window.roamAlphaAPI, title = 'Persistent Sidebar CI elsewhere';
    const uidOf = () => api.data.q('[:find ?u . :in $ ?t :where [?p :node/title ?t] [?p :block/uid ?u]]', title);
    if (uidOf()) { await api.data.page.delete({ page: { uid: uidOf() } }); await new Promise((r) => setTimeout(r, 500)); }
    await api.data.page.create({ page: { title } });
    await new Promise((r) => setTimeout(r, 500));
    for (let i = 0; i < n; i++) await api.data.block.create({ location: { 'parent-uid': uidOf(), order: 0 }, block: { string: `Written elsewhere ${i}` } });
  }, n);
  /** Elsewhere, the blocks in the sidebar themselves are edited. */
  const elsewhereEdits = () => elsewhere(async (uids) => {
    for (const uid of uids) await window.roamAlphaAPI.data.block.update({ block: { uid, string: `A block edited elsewhere at ${Date.now()}` } });
  }, K.map((k) => k.split(':')[1]));
  const localBlocks = (n) => api(`const t = 'Persistent Sidebar CI local'; const uidOf = () => window.roamAlphaAPI.data.q('[:find ?u . :in $ ?t :where [?p :node/title ?t] [?p :block/uid ?u]]', t);
    if (!uidOf()) { await window.roamAlphaAPI.data.page.create({ page: { title: t } }); await new Promise((r) => setTimeout(r, 300)); }
    for (let i = 0; i < arg; i++) window.roamAlphaAPI.data.block.create({ location: { 'parent-uid': uidOf(), order: 0 }, block: { string: 'Written just before the end ' + i } });`, n);
  await scenario('R 20 blocks written elsewhere while Roam was closed', { setup: all, between: elsewhereBlocks(20) });
  await scenario('R 400 blocks written elsewhere while Roam was closed', { setup: all, between: elsewhereBlocks(400) });
  await scenario('R 400 blocks written elsewhere while Roam was closed, start slowed 6 times', { slow: 6, setup: all, between: elsewhereBlocks(400) });
  await scenario('R the blocks in the sidebar edited elsewhere while Roam was closed', { setup: all, between: elsewhereEdits });
  await scenario('R 200 blocks written here and Roam killed at once', { how: 'SIGKILL', setup: async () => { await all(); await localBlocks(200); return K; } });
  await scenario('R 200 blocks written here, Roam killed at once, 200 written elsewhere', { how: 'SIGKILL', setup: async () => { await all(); await localBlocks(200); return K; }, between: elsewhereBlocks(200) });
  await scenario('R 200 blocks written here, File > Quit at once, 200 written elsewhere', { setup: async () => { await all(); await localBlocks(200); return K; }, between: elsewhereBlocks(200) });
  await scenario('R thirteen pinned through a start, unpinned bottom first, 400 blocks written elsewhere', { setup: async () => { await pinnedThenStart(); await unpinBottomUp(K); await sleep(1500); return K; }, between: elsewhereBlocks(400) });

  // ----- S. Roam's own stored list of pinned windows is behind the sidebar when Roam ends. Matthew
  // (2026-12-04) unpinned thirteen one by one over 28 s and the two lost at the next start were the
  // first two he unpinned: a stored list that still held the other eleven as pinned would fit.
  /** Thirteen in the sidebar, the top eleven pinned through a start, so Roam's stored list is those eleven. */
  const elevenPinnedThenStart = async () => {
    await all();
    await api('for (const k of arg) { await sb.pinWindow({ window: w(k) }); await new Promise((r) => setTimeout(r, 150)); }', K.slice(0, 11));
    await sleep(6000);
    await end('menu'); await start(); await settled();
  };
  /** Rewrites the save as if all had been unpinned, without touching the sidebar: Roam's stored list stays as it is. */
  const saveAllUnpinned = () => evalIn((key) => { const s = JSON.parse(localStorage.getItem(key)); for (const x of s.windows) x.pinned = false; s.t = Date.now(); localStorage.setItem(key, JSON.stringify(s)); }, KEY);
  for (const [how, slow] of [['SIGKILL', 1], ['menu', 1], ['SIGKILL', 6]]) {
    await scenario(`S the save says thirteen unpinned, Roam's stored list says eleven pinned, ended by ${how}${slow > 1 ? `, start slowed ${slow} times` : ''}`, { how, slow, setup: async () => { await elevenPinnedThenStart(); await saveAllUnpinned(); await sleep(2500); return K; } });
  }
  await scenario("S the save says thirteen unpinned, Roam's stored list says the bottom eleven pinned, killed", { how: 'SIGKILL', setup: async () => {
    await all();
    await api('for (const k of arg) { await sb.pinWindow({ window: w(k) }); await new Promise((r) => setTimeout(r, 150)); }', K.slice(2));
    await sleep(6000); await end('menu'); await start(); await settled(); await saveAllUnpinned(); await sleep(2500); return K;
  } });
  // The same by hand, with the times from Matthew's log (ms between his thirteen unpins), then File > Quit.
  const GAPS = [4362, 3760, 2968, 1068, 2800, 1983, 1024, 2855, 1291, 2432, 1910, 1820];
  for (const wait of [0, 700, 2000, 5000]) {
    await scenario(`S thirteen pinned through a start, unpinned bottom first at Matthew's pace, File > Quit ${wait} ms after the last`, { setup: async () => {
      await pinnedThenStart();
      await api('const ks = [...arg.keys].reverse(); for (const [i, k] of ks.entries()) { await sb.unpinWindow({ window: w(k) }); if (i < arg.gaps.length) await new Promise((r) => setTimeout(r, arg.gaps[i])); }', { keys: K, gaps: GAPS });
      await sleep(wait); return K;
    } });
  }
  await scenario("S thirteen pinned through a start, unpinned bottom first at Matthew's pace, killed at once", { how: 'SIGKILL', setup: async () => {
    await pinnedThenStart();
    await api('const ks = [...arg.keys].reverse(); for (const [i, k] of ks.entries()) { await sb.unpinWindow({ window: w(k) }); if (i < arg.gaps.length) await new Promise((r) => setTimeout(r, arg.gaps[i])); }', { keys: K, gaps: GAPS });
    return K;
  } });

  // ----- A. Plain: nothing pinned, each way of ending Roam.
  for (const how of ['menu', 'keys', 'close', ...(MAC ? ['appquit'] : []), 'SIGTERM', 'SIGKILL', 'reload']) await scenario(`A thirteen unpinned blocks, ended by ${how}`, { setup: all, how });

  // ----- B. A change just before the end: the save waits 300 ms after a change.
  for (const ms of [0, 100, 250, 400, 1000]) {
    await scenario(`B a window opened ${ms} ms before File > Quit`, { setup: async () => { await fill(K.slice(1)); await api(`sb.addWindow({ window: w(arg) }); await new Promise((r) => setTimeout(r, ${ms}));`, K[0]); return K; } });
  }
  for (const ms of [0, 250, 1000]) {
    await scenario(`B a window opened ${ms} ms before Roam is killed`, { how: 'SIGKILL', setup: async () => { await fill(K.slice(1)); await api(`sb.addWindow({ window: w(arg) }); await new Promise((r) => setTimeout(r, ${ms}));`, K[0]); return ms >= 1000 ? K : K.slice(1); } });
  }
  for (const ms of [0, 250, 1000]) {
    await scenario(`B the two bottom windows closed ${ms} ms before File > Quit`, { setup: async () => { await all(); await api(`sb.removeWindow({ window: w(arg[0]) }); sb.removeWindow({ window: w(arg[1]) }); await new Promise((r) => setTimeout(r, ${ms}));`, K.slice(-2)); return K.slice(0, -2); } });
  }

  // ----- C. Matthew's case: all thirteen pinned for a while (a start with them pinned, so Roam keeps
  // them itself), then all unpinned bottom first, then File > Quit.
  for (const [label, wait] of [['at once', 0], ['1 s later', 1000], ['20 s later', 20000]]) {
    await scenario(`C thirteen pinned through a start, unpinned bottom first, File > Quit ${label}`, { setup: async () => { await pinnedThenStart(); await unpinBottomUp(K); await sleep(wait); return K; } });
  }
  await scenario('C thirteen pinned through a start, unpinned by clicking each pin bottom first, File > Quit', { setup: async () => { await pinnedThenStart(); log('pins clicked:', await unpinByClicking()); await sleep(1500); return K; } });
  await scenario('C thirteen pinned through a start, unpinned top first, File > Quit', { setup: async () => { await pinnedThenStart(); await unpinBottomUp([...K].reverse()); await sleep(1500); return K; } });
  await scenario('C thirteen pinned through a start, the bottom two unpinned, File > Quit', { setup: async () => { await pinnedThenStart(); await unpinBottomUp(K.slice(-2)); await sleep(1500); return K; } });
  await scenario('C thirteen pinned through a start, unpinned bottom first, slowed 6 times', { slow: 6, setup: async () => { await pinnedThenStart(); await unpinBottomUp(K); await sleep(1500); return K; } });

  // ----- D. Ending Roam while it is still starting (the restore is running or just over).
  for (const ms of [300, 700, 1200, 2500]) {
    await scenario(`D File > Quit ${ms} ms into a start, then a start`, { setup: all, during: async () => { await sleep(ms); await end('menu'); return start(); } });
    await scenario(`D killed ${ms} ms into a start, then a start`, { setup: all, during: async () => { await sleep(ms); await end('SIGKILL'); return start(); } });
  }
  await scenario('D reloaded twice while starting', { setup: all, during: async () => { await sleep(500); await roam.page.reload(); await sleep(800); await roam.page.reload(); await openGraph(GRAPH, { dismiss: false }); } });
  await scenario('D slowed 6 times, File > Quit 3 s into the start, then a start', { slow: 6, setup: all, during: async ({ cdp }) => { await sleep(3000); await unslow(cdp); await end('menu'); return start(); } });

  // ----- E. Leaving the graph without quitting: the graph list, another graph, and back.
  await scenario('E to the graph list and back, then File > Quit', { setup: async () => { await all(); await roam.page.goto(APP_URL); await sleep(4000); await openGraph(GRAPH, { dismiss: false }); await settled(); return K; } });
  await scenario('E to another graph and back, then File > Quit', { setup: async () => { await all(); await openGraph(OTHER_GRAPH, { dismiss: false }).catch((e) => log('other graph:', e.message.split('\n')[0])); await sleep(4000); await openGraph(GRAPH, { dismiss: false }); await settled(); return K; } });
  await scenario('E to the graph list, File > Quit there', { setup: async () => { await all(); await roam.page.goto(APP_URL); await sleep(3000); return K; } });

  // ----- F. The sidebar closed.
  await scenario('F sidebar closed, File > Quit', { setup: async () => { await all(); await api('await sb.close(); await new Promise((r) => setTimeout(r, 1500));'); return K; } });
  await scenario('F sidebar closed 100 ms before File > Quit', { setup: async () => { await all(); await api('sb.close(); await new Promise((r) => setTimeout(r, 100));'); return K; } });

  // ----- G. With Autopin loaded beside it (Matthew had it on).
  if (AUTOPIN) {
    await loadDevExtension(servedUrl('autopin')); autopinLoaded = true;
    await scenario('G Autopin: thirteen blocks (it pins them), File > Quit', { setup: all });
    await scenario('G Autopin: thirteen unpinned bottom first, File > Quit', { setup: async () => { await all(); await end('menu'); await start(); await settled(); await unpinBottomUp(K); await sleep(1500); return K; } });
    await scenario('G Autopin: thirteen unpinned by clicking, bottom first, File > Quit', { setup: async () => { await all(); await end('menu'); await start(); await settled(); log('pins clicked:', await unpinByClicking()); await sleep(1500); return K; } });
    await scenario('G Autopin: thirteen unpinned bottom first, slowed 6 times', { slow: 6, setup: async () => { await all(); await end('menu'); await start(); await settled(); await unpinBottomUp(K); await sleep(1500); return K; } });
    await scenario('G Autopin: thirteen unpinned, File > Quit at once', { setup: async () => { await all(); await end('menu'); await start(); await settled(); await unpinBottomUp(K, 60); return K; } });
    await scenario('G Autopin: thirteen unpinned, killed', { how: 'SIGKILL', setup: async () => { await all(); await end('menu'); await start(); await settled(); await unpinBottomUp(K); await sleep(1500); return K; } });
  }
  // ----- H. With a second copy of this extension as well (a Roam Depot copy next to a developer one).
  await loadDevExtension(servedUrl('copy2')); copy2Loaded = true;
  await scenario('H two copies: thirteen blocks, File > Quit', { setup: all });
  await scenario('H two copies: thirteen unpinned bottom first, File > Quit', { setup: async () => { await all(); await end('menu'); await start(); await settled(); await unpinBottomUp(K); await sleep(1500); return K; } });
  await scenario('H two copies: thirteen unpinned bottom first, slowed 6 times', { slow: 6, setup: async () => { await all(); await end('menu'); await start(); await settled(); await unpinBottomUp(K); await sleep(1500); return K; } });
  await scenario('H two copies: File > Quit 700 ms into a start, then a start', { setup: all, during: async () => { await sleep(700); await end('menu'); return start(); } });
}

function writeResults(failure) {
  const lost = results.filter((r) => r.ok === false), errors = results.filter((r) => r.error), odd = results.filter((r) => r.odd?.length);
  const lines = [
    `# Stress run: ${lost.length ? `${lost.length} of ${results.length} scenarios LOST windows` : `no window lost in ${results.length} scenarios`}${odd.length ? `, ${odd.length} had a window go out of the sidebar by itself or added twice` : ''}${errors.length ? `, ${errors.length} did not run through` : ''}`, '',
    `Commit ${process.env.GITHUB_SHA?.slice(0, 7) ?? 'local'}${process.env.STRESS_BUILD ? `, the extension as built at ${process.env.STRESS_BUILD}` : ''}, graph \`${GRAPH}\`${autopinLoaded ? ', Autopin loaded from G on' : ''}${copy2Loaded ? ', second copy from H on' : ''}.`, '',
    failure ? `**Stopped early:** ${failure}\n` : '',
    '| Scenario | Ended by | Before | After the start | Saved | Lost | Lost from the save | On the way |', '|---|---|---|---|---|---|---|---|',
    ...results.map((r) => r.error ? `| ${r.name} | ${r.how} | | **did not run:** ${r.error} | | | | |`
      : `| ${r.name} | ${r.how} | ${r.before} | ${r.after}${r.order ? '' : ' (order differs)'} | ${r.saved} | ${r.lost.length ? `**${r.lost.join(', ')}**` : ''} | ${r.lostFromSave.length ? `**${r.lostFromSave.join(', ')}**` : ''} | ${r.odd?.length ? `**${r.odd.join('; ')}**` : ''} |`), '',
  ];
  fs.writeFileSync(path.join(OUT, 'STRESS.md'), lines.join('\n'));
  for (const r of results) if (r.trace) fs.writeFileSync(path.join(OUT, `${r.name.replace(/\W+/g, '-').toLowerCase().slice(0, 80)}.txt`), [`${r.name}: ${r.ok ? 'pass' : 'LOST'}`, `before ${r.before}; after ${r.after}; saved ${r.saved}; Roam ended at ${r.endAt} s by ${r.how}`, '', 'trace:', ...r.trace, '', 'debug log:', ...r.debug].join('\n'));
  return { lost: lost.length, errors: errors.length, odd: odd.length };
}

let failure = '';
try { await main(); } catch (e) { failure = e.message.split('\n')[0]; log('ERROR', e.stack ?? e.message); }
try { if (roam.page) await clearSidebar(); } catch { /* best effort */ }
await quitRoam('SIGTERM').catch(() => {});
stopServing();
const sum = writeResults(failure);
console.log(fs.readFileSync(path.join(OUT, 'STRESS.md'), 'utf8'));
log(sum.lost ? `${sum.lost} SCENARIOS LOST WINDOWS` : 'no window lost');
if (sum.odd) log(`${sum.odd} SCENARIOS HAD A WINDOW GO OUT BY ITSELF OR ADDED TWICE`);
process.exit(sum.lost || failure ? 1 : 0);
