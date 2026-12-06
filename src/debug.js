// Debug log, kept on this computer next to the save and never written to the graph: the last 200
// things the extension did with the sidebar (each load, restore, save, quit and unload), with the
// local time and the windows at that moment. Read it in Roam's developer console:
//   JSON.parse(localStorage['persistent-sidebar-debug:hosted:<graph>'])
export const DEBUG_MAX = 200;

/** One window in short: `outline:<uid>`, `search-query:<text>`, then pinned and collapsed if so. */
export const brief = (windows = []) => windows.map((w) => `${w.type}:${w.type === 'search-query' ? w.query : w.uid}${w.pinned ? ' pinned' : ''}${w.collapsed ? ' collapsed' : ''}`);

/** Local time with milliseconds, e.g. 2026-12-06 08:31:05.123. */
export function localTime(d = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

export function createDebug(key, { ls = globalThis.localStorage, max = DEBUG_MAX, now = () => new Date() } = {}) {
  const lsKey = `persistent-sidebar-debug:${key}`;
  /** Adds `event` with `data` to the log. Never throws: the log must not break the extension. */
  return (event, data = {}) => {
    try {
      let list = [];
      try { list = JSON.parse(ls.getItem(lsKey) ?? '[]'); } catch { /* unreadable: start again */ }
      if (!Array.isArray(list)) list = [];
      list.push({ at: localTime(now()), event, ...data });
      ls.setItem(lsKey, JSON.stringify(list.slice(-max)));
    } catch { /* full or blocked */ }
  };
}
