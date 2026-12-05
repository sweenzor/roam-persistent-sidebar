// Persistent Sidebar: keeps every window in Roam's right sidebar, with its order and whether it is
// collapsed or pinned, and whether the sidebar is open, and puts them all back when Roam starts again.
import { readWindows, restore, sameState, windowKey } from './sidebar.js';
import { createStore } from './store.js';
import { changes, createLog, LOG_PAGE } from './log.js';

const TAG = '[persistent-sidebar]';
const SAVE_DELAY = 300;
const RESTORE_TRIES = 3, RESTORE_RETRY_DELAY = 1000;
// How long Roam gets to put a pinned search back itself before the extension adds it.
const PINNED_WAIT = 8000, PINNED_POLL = 250;
// For this long after the restore, a saved window that goes missing while nobody has clicked or typed
// is put back rather than saved as gone: in a big graph Roam sets up its own sidebar late, after the
// restore, and takes out windows added before that (Matthew's graph, 2026-12-04: the first two the
// restore added). At most PUT_BACK_TRIES times.
const SETTLE = 30000, PUT_BACK_TRIES = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sidebarOpen = () => !!document.querySelector('#roam-right-sidebar-content');

let stop = null;

async function start(extensionAPI) {
  const api = window.roamAlphaAPI;
  const graph = api.graph ?? {};
  const store = createStore(`${graph.type ?? 'hosted'}:${graph.name ?? location.hash.split('/')[2] ?? ''}`);
  let stopped = false, timer = null, last = null, observer = null;
  let saved = null, settleUntil = 0, touched = false, putBacks = 0, puttingBack = false;
  const touch = (e) => { if (e.isTrusted) touched = true; }; // a person, not a script
  window.addEventListener('pointerdown', touch, true);
  window.addEventListener('keydown', touch, true);
  const has = (uid) => { try { return !!api.data.pull('[:block/uid]', [':block/uid', uid]); } catch { return false; } };
  /** Saved windows that are not in the sidebar `now`, though their page or block is there. */
  const lost = (now) => {
    const keys = new Set(now.windows.map(windowKey));
    return (saved?.windows ?? []).filter((w) => !keys.has(windowKey(w)) && (w.type === 'search-query' ? !!w.query : !!w.uid && has(w.uid)));
  };
  /** Roam took out windows the restore had put back: put them back again, once at a time. */
  const putBack = async () => {
    puttingBack = true;
    putBacks++;
    let result = { ok: false, failed: [] };
    try { result = await restore(api, saved, { cancelled: () => stopped, addPinnedSearches: true }); } catch (e) { result.failed.push({ step: 'restore', error: e?.message ?? String(e) }); }
    puttingBack = false;
    if (stopped) return;
    if (!result.ok) console.warn(TAG, 'could not put back the sidebar:', result.failed.map((f) => `${f.step}${f.window ? ` ${f.window}` : ''}: ${f.error}`).join('; '));
    schedule();
  };
  const log = createLog(api, () => extensionAPI?.settings?.get('log-page'));
  const logging = () => !!extensionAPI?.settings?.get('log');
  const titleOf = (uid) => api.data.pull('[:node/title]', [':block/uid', uid])?.[':node/title'] ?? null;

  const current = () => ({ open: sidebarOpen(), windows: readWindows(api.ui.rightSidebar) });
  const save = (state) => store.save({ ...state, t: Date.now() });
  const check = ({ quiet = false } = {}) => {
    timer = null;
    let now;
    try { now = current(); } catch { return; }
    if (sameState(now, last)) return;
    if (puttingBack) { schedule(); return; }
    if (!touched && Date.now() < settleUntil && putBacks < PUT_BACK_TRIES && lost(now).length) { putBack(); return; }
    if (!quiet && logging()) {
      try { log.add(changes(last.windows, now.windows, titleOf)); } catch (e) { console.warn(TAG, 'could not log:', e?.message ?? e); }
    }
    last = now;
    save(now);
  };
  const schedule = () => { if (!timer && !stopped) timer = setTimeout(check, SAVE_DELAY); };
  const flush = () => { if (timer) { clearTimeout(timer); check(); } };

  stop = () => {
    if (stopped) return;
    observer?.disconnect();
    window.removeEventListener('beforeunload', flush);
    window.removeEventListener('pointerdown', touch, true);
    window.removeEventListener('keydown', touch, true);
    // A change still waiting out the delay is saved now. It is not logged: nothing is written to the
    // graph once the extension is unloaded, and log lines still waiting are dropped.
    if (timer) { clearTimeout(timer); check({ quiet: true }); }
    stopped = true;
    log.stop();
    store.close(); // after the save above is written; also closes a connection that is still opening
  };

  // Give Roam a moment to put back its own pinned windows first, so they are not added twice.
  await sleep(500);
  if (stopped) return;
  saved = await store.load();
  if (stopped) return;
  let restored = true;
  if (saved) {
    // Restore only does what is missing, so it is run again while Roam is still bringing back a pinned
    // search, and after a step that failed (Roam not ready yet, say), three times at most.
    const deadline = Date.now() + PINNED_WAIT;
    for (let failures = 0; !stopped;) {
      let result;
      try { result = await restore(api, saved, { cancelled: () => stopped, addPinnedSearches: Date.now() >= deadline }); } catch (e) { result = { ok: false, failed: [{ step: 'restore', error: e?.message ?? String(e) }] }; }
      restored = result.ok;
      if (restored || stopped) break;
      if (result.failed.length) {
        console.warn(TAG, `could not restore the sidebar (try ${++failures} of ${RESTORE_TRIES}):`, result.failed.map((f) => `${f.step}${f.window ? ` ${f.window}` : ''}: ${f.error}`).join('; '));
        if (failures >= RESTORE_TRIES) break;
        await sleep(RESTORE_RETRY_DELAY);
      } else await sleep(PINNED_POLL);
    }
    await sleep(300);
  }
  if (stopped) return;
  settleUntil = Date.now() + SETTLE;
  last = current();
  if (restored && !touched && lost(last).length) { restored = false; putBack(); }
  // Only a sidebar that came back whole replaces the save. After a restore that failed the old save
  // stays as it is, for the next start, until the sidebar is next changed by hand.
  if (restored) save(last);

  // Any change to the sidebar (a window opened, closed, moved, collapsed or pinned, or the sidebar
  // opened or closed) changes the page, so watch the page and compare after it settles.
  observer = new MutationObserver(schedule);
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  window.addEventListener('beforeunload', flush);
}

function settingsPanel(extensionAPI) {
  extensionAPI?.settings?.panel?.create({
    tabTitle: 'Persistent Sidebar',
    settings: [
      {
        id: 'log',
        name: 'Sidebar log',
        description: 'Add every window opened in, closed from, pinned or unpinned in the right sidebar to the sidebar log page, with the time.',
        action: { type: 'switch' },
      },
      {
        id: 'log-page',
        name: 'Sidebar log page',
        description: 'The page the sidebar log is added to.',
        action: { type: 'input', placeholder: LOG_PAGE },
      },
    ],
  });
}

export default {
  onload: ({ extensionAPI } = {}) => {
    settingsPanel(extensionAPI);
    start(extensionAPI).catch((e) => console.warn(TAG, e?.message ?? e));
  },
  onunload: () => { stop?.(); stop = null; },
};
