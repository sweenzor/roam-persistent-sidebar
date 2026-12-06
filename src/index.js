// Persistent Sidebar: keeps every window in Roam's right sidebar, with its order and whether it is
// collapsed or pinned, and whether the sidebar is open, and puts them all back when Roam starts again.
import { readWindows, restore, sameState } from './sidebar.js';
import { createStore } from './store.js';
import { changes, createLog, describeWindow, missed, LOG_PAGE } from './log.js';
import { brief, createDebug, localTime } from './debug.js';

const TAG = '[persistent-sidebar]';
const SAVE_DELAY = 300;
const RESTORE_TRIES = 3, RESTORE_RETRY_DELAY = 1000;
// How long Roam gets to put a pinned search back itself before the extension adds it.
const PINNED_WAIT = 8000, PINNED_POLL = 250;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sidebarOpen = () => !!document.querySelector('#roam-right-sidebar-content');

let stop = null;

async function start(extensionAPI) {
  const api = window.roamAlphaAPI;
  const graph = api.graph ?? {};
  const key = `${graph.type ?? 'hosted'}:${graph.name ?? location.hash.split('/')[2] ?? ''}`;
  const store = createStore(key);
  const debug = createDebug(key);
  /** The sidebar now, for the debug log. */
  const seen = () => { try { const s = current(); return { open: s.open, windows: brief(s.windows) }; } catch (e) { return { error: e?.message ?? String(e) }; } };
  let stopped = false, timer = null, last = null, observer = null;
  const log = createLog(api, () => extensionAPI?.settings?.get('log-page'));
  const logging = () => !!extensionAPI?.settings?.get('log');
  const titleOf = (uid) => api.data.pull('[:node/title]', [':block/uid', uid])?.[':node/title'] ?? null;

  const current = () => ({ open: sidebarOpen(), windows: readWindows(api.ui.rightSidebar) });
  debug('load', { ...seen(), url: location.hash });
  const save = (state, why) => {
    debug('save', { why, open: state.open, windows: brief(state.windows) });
    return store.save({ ...state, t: Date.now() });
  };
  const check = ({ quiet = false, why = 'change' } = {}) => {
    timer = null;
    let now;
    try { now = current(); } catch { return; }
    if (sameState(now, last)) return;
    if (!quiet && logging()) {
      try { log.add(changes(last.windows, now.windows, titleOf)); } catch (e) { console.warn(TAG, 'could not log:', e?.message ?? e); }
    }
    last = now;
    save(now, why);
  };
  const schedule = () => { if (!timer && !stopped) timer = setTimeout(check, SAVE_DELAY); };
  const flush = () => {
    debug('beforeunload', { pending: !!timer, ...seen() });
    if (timer) { clearTimeout(timer); check({ why: 'beforeunload' }); }
  };
  const pagehide = () => debug('pagehide', seen());

  stop = () => {
    if (stopped) return;
    observer?.disconnect();
    window.removeEventListener('beforeunload', flush);
    window.removeEventListener('pagehide', pagehide);
    debug('unload', { pending: !!timer, ...seen() });
    // A change still waiting out the delay is saved now. It is not logged: nothing is written to the
    // graph once the extension is unloaded, and log lines still waiting are dropped.
    if (timer) { clearTimeout(timer); check({ quiet: true, why: 'unload' }); }
    stopped = true;
    log.stop();
    store.close(); // after the save above is written; also closes a connection that is still opening
  };

  // Give Roam a moment to put back its own pinned windows first, so they are not added twice.
  await sleep(500);
  if (stopped) return;
  const saved = await store.load();
  if (stopped) return;
  debug('read save', saved ? { savedAt: saved.t ? localTime(new Date(saved.t)) : null, open: saved.open, windows: brief(saved.windows), now: seen() } : { save: null, now: seen() });
  let restored = true, result = null;
  if (saved) {
    // Restore only does what is missing, so it is run again while Roam is still bringing back a pinned
    // search, and after a step that failed (Roam not ready yet, say), three times at most.
    const deadline = Date.now() + PINNED_WAIT;
    for (let failures = 0; !stopped;) {
      try { result = await restore(api, saved, { cancelled: () => stopped, addPinnedSearches: Date.now() >= deadline }); } catch (e) { result = { ok: false, failed: [{ step: 'restore', error: e?.message ?? String(e) }] }; }
      restored = result.ok;
      debug('restore', { ok: result.ok, added: result.added, skipped: result.skipped, failed: result.failed, waiting: result.waiting, cancelled: result.cancelled, ...seen() });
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
  last = current();
  // Only a sidebar that came back whole replaces the save. After a restore that failed the old save
  // stays as it is, for the next start, until the sidebar is next changed by hand.
  if (restored) save(last, 'restored');
  else debug('save kept', { reason: 'the restore did not finish', ...seen() });
  // A saved window that is not back is written to the sidebar log with the reason, when the log is on:
  // otherwise a window lost at a start leaves nothing to go by. One whose page or block was not found
  // is looked for again 20 s later, and a line says so if it is in the graph then.
  if (saved && logging()) {
    try {
      log.add(missed(saved.windows ?? [], last.windows, result, titleOf));
      const gone = (saved.windows ?? []).filter((w) => w.uid && !api.data.pull('[:block/uid]', [':block/uid', w.uid]));
      if (gone.length) setTimeout(() => {
        if (stopped || !logging()) return;
        try { log.add(gone.filter((w) => api.data.pull('[:block/uid]', [':block/uid', w.uid])).map((w) => `Found in the graph 20 s after the start: ${describeWindow(w, titleOf)}`)); } catch (e) { console.warn(TAG, 'could not log:', e?.message ?? e); }
      }, 20000);
    } catch (e) { console.warn(TAG, 'could not log:', e?.message ?? e); }
  }
  // What the sidebar looks like a little later, when Roam has settled (its own pinned windows, say).
  for (const ms of [5000, 20000]) setTimeout(() => { if (!stopped) debug(`${ms / 1000} s after the restore`, seen()); }, ms);

  // Any change to the sidebar (a window opened, closed, moved, collapsed or pinned, or the sidebar
  // opened or closed) changes the page, so watch the page and compare after it settles.
  observer = new MutationObserver(schedule);
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  window.addEventListener('beforeunload', flush);
  window.addEventListener('pagehide', pagehide);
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
