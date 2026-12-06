// src/sidebar.js
function targetUid(w) {
  return w["block-uid"] ?? w["page-uid"] ?? w["mentions-uid"] ?? null;
}
function windowKey(w) {
  return w.type === "search-query" ? `search-query:${w["search-query-str"] ?? w.query ?? ""}` : `${w.type}:${w.uid ?? targetUid(w)}`;
}
function toSaved(w) {
  const s = { type: w.type, collapsed: !!w["collapsed?"], pinned: !!w["pinned?"] };
  if (w.type === "search-query") s.query = w["search-query-str"] ?? "";
  else s.uid = targetUid(w);
  return s;
}
function readWindows(sidebar) {
  return [...sidebar.getWindows() ?? []].sort((a, b) => a.order - b.order).map(toSaved).filter((w) => w.type && (w.uid || w.type === "search-query"));
}
function apiWindow(s) {
  return s.type === "search-query" ? { type: s.type, "search-query-str": s.query } : { type: s.type, "block-uid": s.uid };
}
var sameState = (a, b) => JSON.stringify(a) === JSON.stringify(b);
async function restore(api, saved, { exists, cancelled = () => false, addPinnedSearches = false } = {}) {
  const sb = api.ui.rightSidebar;
  const has = exists ?? ((uid) => !!api.data.pull("[:block/uid]", [":block/uid", uid]));
  const usable = (s) => s.type === "search-query" ? !!s.query : !!s.uid && has(s.uid);
  const wanted = (saved.windows ?? []).filter(usable);
  const skipped = (saved.windows ?? []).filter((s) => !usable(s)).map(windowKey);
  const failed = [];
  const waiting = [];
  const added = [];
  const result = () => ({ count: wanted.length, added, skipped, failed, waiting, cancelled: cancelled(), ok: !failed.length && !waiting.length && !cancelled() });
  const step = async (what, w, call) => {
    if (cancelled()) return false;
    try {
      await call();
      return true;
    } catch (e) {
      failed.push({ step: what, window: w ? windowKey(w) : null, error: e?.message ?? String(e) });
      return false;
    }
  };
  const keysNow = () => readWindows(sb).map(windowKey);
  const open = new Set(keysNow());
  for (const w of [...wanted].reverse()) {
    if (open.has(windowKey(w))) continue;
    if (w.type === "search-query" && w.pinned && !addPinnedSearches) {
      waiting.push(windowKey(w));
      continue;
    }
    if (await step("add", w, () => sb.addWindow({ window: apiWindow(w) }))) added.push(windowKey(w));
  }
  const present = new Set(keysNow());
  for (const w of wanted) {
    const k = windowKey(w);
    if (!present.has(k) && !waiting.includes(k) && !failed.some((f) => f.window === k) && !cancelled()) failed.push({ step: "add", window: k, error: "not in the sidebar after it was added" });
  }
  const inOrder = wanted.filter((w) => present.has(windowKey(w)));
  for (const [i, w] of inOrder.entries()) {
    if (keysNow()[i] !== windowKey(w)) await step("order", w, () => sb.setWindowOrder({ window: { ...apiWindow(w), order: i } }));
  }
  if (!cancelled() && inOrder.some((w, i) => keysNow()[i] !== windowKey(w))) failed.push({ step: "order", window: null, error: "the windows did not end up in the saved order" });
  const now = new Map(readWindows(sb).map((w) => [windowKey(w), w]));
  for (const w of wanted) {
    const cur = now.get(windowKey(w));
    if (!cur) continue;
    if (w.collapsed && !cur.collapsed) await step("collapse", w, () => sb.collapseWindow({ window: apiWindow(w) }));
    if (!w.collapsed && cur.collapsed) await step("expand", w, () => sb.expandWindow({ window: apiWindow(w) }));
    if (w.pinned && !cur.pinned) await step("pin", w, () => sb.pinWindow({ window: apiWindow(w) }));
  }
  if (saved.open === false) await step("close", null, () => sb.close());
  else if (saved.open && wanted.length) await step("open", null, () => sb.open());
  return result();
}

// src/store.js
var DB = "persistent-sidebar";
var STORE = "state";
var openDb = (idb) => new Promise((res, rej) => {
  const r = idb.open(DB, 1);
  r.onupgradeneeded = () => r.result.createObjectStore(STORE);
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
function createStore(key, { idb = globalThis.indexedDB, ls = globalThis.localStorage } = {}) {
  const lsKey = `${DB}:${key}`;
  let opening = null, closed = false, writes = Promise.resolve();
  const getDb = () => {
    if (closed) return Promise.reject(new Error("closed"));
    return opening ??= openDb(idb).catch((e) => {
      opening = null;
      throw e;
    });
  };
  async function load() {
    let a = null, b = null;
    try {
      a = JSON.parse(ls.getItem(lsKey) ?? "null");
    } catch {
    }
    try {
      const d = await getDb();
      b = await new Promise((res, rej) => {
        const q = d.transaction(STORE).objectStore(STORE).get(key);
        q.onsuccess = () => res(q.result ?? null);
        q.onerror = () => rej(q.error);
      });
    } catch {
    }
    if (!a) return b;
    if (!b) return a;
    return (b.t ?? 0) > (a.t ?? 0) ? b : a;
  }
  function save(state) {
    try {
      ls.setItem(lsKey, JSON.stringify(state));
    } catch {
    }
    if (closed) return writes;
    const opened = getDb();
    opened.catch(() => {
    });
    writes = writes.then(async () => {
      const d = await opened;
      await new Promise((res, rej) => {
        const tx = d.transaction(STORE, "readwrite", { durability: "strict" });
        tx.objectStore(STORE).put(state, key);
        tx.oncomplete = res;
        tx.onerror = () => rej(tx.error);
        tx.onabort = () => rej(tx.error);
      });
    }).catch(() => {
    });
    return writes;
  }
  function close() {
    if (closed) return writes;
    closed = true;
    const pending = opening;
    opening = null;
    writes = writes.then(() => pending).then((d) => d?.close(), () => {
    });
    return writes;
  }
  return { load, save, close };
}

// src/log.js
var LOG_PAGE = "Sidebar Log";
function plain(text) {
  const t = String(text ?? "").replace(/`/g, "'").replace(/\s+/g, " ").trim();
  return t ? `\`${t}\`` : "";
}
function describeWindow(w, titleOf) {
  if (w.type === "search-query") return `Search: ${plain(w.query)}`;
  const title = titleOf(w.uid);
  const ref = title != null ? `[[${title}]]` : `((${w.uid}))`;
  if (w.type === "mentions") return `References to: ${ref}`;
  if (w.type === "graph") return `Graph of ${ref}`;
  return ref;
}
function changes(before, after, titleOf) {
  const was = new Set(before.map(windowKey)), is = new Set(after.map(windowKey));
  const opened = after.filter((w) => !was.has(windowKey(w))), closed = before.filter((w) => !is.has(windowKey(w)));
  const search = (w) => w.type === "search-query";
  const edited = Math.min(opened.filter(search).length, closed.filter(search).length);
  const skip = (list) => {
    let n = edited;
    return list.filter((w) => !(search(w) && n-- > 0));
  };
  const pinnedBefore = new Map(before.map((w) => [windowKey(w), !!w.pinned]));
  const kept = after.filter((w) => was.has(windowKey(w)) && pinnedBefore.get(windowKey(w)) !== !!w.pinned);
  return [
    ...skip(opened).map((w) => `Opened ${describeWindow(w, titleOf)}`),
    ...kept.map((w) => `${w.pinned ? "Pinned" : "Unpinned"} ${describeWindow(w, titleOf)}`),
    ...skip(closed).map((w) => `Closed ${describeWindow(w, titleOf)}`)
  ];
}
function missed(saved, after, result, titleOf) {
  const is = new Set(after.map(windowKey));
  const skipped = new Set(result?.skipped ?? []);
  const errors = new Map((result?.failed ?? []).filter((f) => f.window).map((f) => [f.window, f.error]));
  const whole = (result?.failed ?? []).find((f) => !f.window && f.step === "restore")?.error;
  return saved.filter((w) => !is.has(windowKey(w))).map((w) => {
    const k = windowKey(w);
    const why = skipped.has(k) ? "not found in the graph" : errors.has(k) ? plain(errors.get(k)) : whole ? plain(whole) : result?.cancelled ? "the restore was stopped" : "not in the sidebar";
    return `Not restored ${describeWindow(w, titleOf)}: ${why}`;
  });
}
var pad = (n) => String(n).padStart(2, "0");
function createLog(api, pageTitle = () => LOG_PAGE) {
  let queue = Promise.resolve(), stopped = false;
  const q = (query, ...args) => api.data.q(query, ...args);
  async function write(lines, when) {
    if (stopped) return;
    const title = (pageTitle() ?? "").trim() || LOG_PAGE;
    let page = q("[:find ?u . :in $ ?t :where [?p :node/title ?t] [?p :block/uid ?u]]", title);
    if (!page) {
      page = api.util.generateUID();
      await api.data.page.create({ page: { title, uid: page } });
      if (stopped) return;
    }
    const day = `[[${api.util.dateToPageTitle(when)}]]`;
    const kids = q("[:find ?u ?s ?o :in $ ?p :where [?pp :block/uid ?p] [?pp :block/children ?b] [?b :block/uid ?u] [?b :block/string ?s] [?b :block/order ?o]]", page).sort((a, b) => a[2] - b[2]);
    let dayUid = kids.length && kids[kids.length - 1][1] === day ? kids[kids.length - 1][0] : null;
    if (!dayUid) {
      dayUid = api.util.generateUID();
      await api.data.block.create({ location: { "parent-uid": page, order: "last" }, block: { string: day, uid: dayUid } });
      if (stopped) return;
    }
    const time = `${pad(when.getHours())}:${pad(when.getMinutes())}`;
    for (const line of lines) {
      if (stopped) return;
      await api.data.block.create({ location: { "parent-uid": dayUid, order: "last" }, block: { string: `${time} ${line}` } });
    }
  }
  return {
    add(lines, when = /* @__PURE__ */ new Date()) {
      if (!lines.length || stopped) return queue;
      queue = queue.then(() => write(lines, when)).catch((e) => console.warn("[persistent-sidebar] could not write the sidebar log:", e?.message ?? e));
      return queue;
    },
    stop() {
      stopped = true;
    }
  };
}

// src/debug.js
var DEBUG_MAX = 200;
var brief = (windows = []) => windows.map((w) => `${w.type}:${w.type === "search-query" ? w.query : w.uid}${w.pinned ? " pinned" : ""}${w.collapsed ? " collapsed" : ""}`);
function localTime(d = /* @__PURE__ */ new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}
function createDebug(key, { ls = globalThis.localStorage, max = DEBUG_MAX, now = () => /* @__PURE__ */ new Date() } = {}) {
  const lsKey = `persistent-sidebar-debug:${key}`;
  return (event, data = {}) => {
    try {
      let list = [];
      try {
        list = JSON.parse(ls.getItem(lsKey) ?? "[]");
      } catch {
      }
      if (!Array.isArray(list)) list = [];
      list.push({ at: localTime(now()), event, ...data });
      ls.setItem(lsKey, JSON.stringify(list.slice(-max)));
    } catch {
    }
  };
}

// src/index.js
var TAG = "[persistent-sidebar]";
var SAVE_DELAY = 300;
var RESTORE_TRIES = 3;
var RESTORE_RETRY_DELAY = 1e3;
var PINNED_WAIT = 8e3;
var PINNED_POLL = 250;
var sleep = (ms) => new Promise((r) => setTimeout(r, ms));
var sidebarOpen = () => !!document.querySelector("#roam-right-sidebar-content");
var stop = null;
async function start(extensionAPI) {
  const api = window.roamAlphaAPI;
  const graph = api.graph ?? {};
  const key = `${graph.type ?? "hosted"}:${graph.name ?? location.hash.split("/")[2] ?? ""}`;
  const store = createStore(key);
  const debug = createDebug(key);
  const seen = () => {
    try {
      const s = current();
      return { open: s.open, windows: brief(s.windows) };
    } catch (e) {
      return { error: e?.message ?? String(e) };
    }
  };
  let stopped = false, timer = null, last = null, observer = null;
  const log = createLog(api, () => extensionAPI?.settings?.get("log-page"));
  const logging = () => !!extensionAPI?.settings?.get("log");
  const titleOf = (uid) => api.data.pull("[:node/title]", [":block/uid", uid])?.[":node/title"] ?? null;
  const current = () => ({ open: sidebarOpen(), windows: readWindows(api.ui.rightSidebar) });
  debug("load", { ...seen(), url: location.hash });
  const save = (state, why) => {
    debug("save", { why, open: state.open, windows: brief(state.windows) });
    return store.save({ ...state, t: Date.now() });
  };
  const check = ({ quiet = false, why = "change" } = {}) => {
    timer = null;
    let now;
    try {
      now = current();
    } catch {
      return;
    }
    if (sameState(now, last)) return;
    if (!quiet && logging()) {
      try {
        log.add(changes(last.windows, now.windows, titleOf));
      } catch (e) {
        console.warn(TAG, "could not log:", e?.message ?? e);
      }
    }
    last = now;
    save(now, why);
  };
  const schedule = () => {
    if (!timer && !stopped) timer = setTimeout(check, SAVE_DELAY);
  };
  const flush = () => {
    debug("beforeunload", { pending: !!timer, ...seen() });
    if (timer) {
      clearTimeout(timer);
      check({ why: "beforeunload" });
    }
  };
  const pagehide = () => debug("pagehide", seen());
  stop = () => {
    if (stopped) return;
    observer?.disconnect();
    window.removeEventListener("beforeunload", flush);
    window.removeEventListener("pagehide", pagehide);
    debug("unload", { pending: !!timer, ...seen() });
    if (timer) {
      clearTimeout(timer);
      check({ quiet: true, why: "unload" });
    }
    stopped = true;
    log.stop();
    store.close();
  };
  await sleep(500);
  if (stopped) return;
  const saved = await store.load();
  if (stopped) return;
  debug("read save", saved ? { savedAt: saved.t ? localTime(new Date(saved.t)) : null, open: saved.open, windows: brief(saved.windows), now: seen() } : { save: null, now: seen() });
  let restored = true, result = null;
  if (saved) {
    const deadline = Date.now() + PINNED_WAIT;
    for (let failures = 0; !stopped; ) {
      try {
        result = await restore(api, saved, { cancelled: () => stopped, addPinnedSearches: Date.now() >= deadline });
      } catch (e) {
        result = { ok: false, failed: [{ step: "restore", error: e?.message ?? String(e) }] };
      }
      restored = result.ok;
      debug("restore", { ok: result.ok, added: result.added, skipped: result.skipped, failed: result.failed, waiting: result.waiting, cancelled: result.cancelled, ...seen() });
      if (restored || stopped) break;
      if (result.failed.length) {
        console.warn(TAG, `could not restore the sidebar (try ${++failures} of ${RESTORE_TRIES}):`, result.failed.map((f) => `${f.step}${f.window ? ` ${f.window}` : ""}: ${f.error}`).join("; "));
        if (failures >= RESTORE_TRIES) break;
        await sleep(RESTORE_RETRY_DELAY);
      } else await sleep(PINNED_POLL);
    }
    await sleep(300);
  }
  if (stopped) return;
  last = current();
  if (restored) save(last, "restored");
  else debug("save kept", { reason: "the restore did not finish", ...seen() });
  if (saved && logging()) {
    try {
      log.add(missed(saved.windows ?? [], last.windows, result, titleOf));
      const gone = (saved.windows ?? []).filter((w) => w.uid && !api.data.pull("[:block/uid]", [":block/uid", w.uid]));
      if (gone.length) setTimeout(() => {
        if (stopped || !logging()) return;
        try {
          log.add(gone.filter((w) => api.data.pull("[:block/uid]", [":block/uid", w.uid])).map((w) => `Found in the graph 20 s after the start: ${describeWindow(w, titleOf)}`));
        } catch (e) {
          console.warn(TAG, "could not log:", e?.message ?? e);
        }
      }, 2e4);
    } catch (e) {
      console.warn(TAG, "could not log:", e?.message ?? e);
    }
  }
  for (const ms of [5e3, 2e4]) setTimeout(() => {
    if (!stopped) debug(`${ms / 1e3} s after the restore`, seen());
  }, ms);
  observer = new MutationObserver(schedule);
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  window.addEventListener("beforeunload", flush);
  window.addEventListener("pagehide", pagehide);
}
function settingsPanel(extensionAPI) {
  extensionAPI?.settings?.panel?.create({
    tabTitle: "Persistent Sidebar",
    settings: [
      {
        id: "log",
        name: "Sidebar log",
        description: "Add every window opened in, closed from, pinned or unpinned in the right sidebar to the sidebar log page, with the time.",
        action: { type: "switch" }
      },
      {
        id: "log-page",
        name: "Sidebar log page",
        description: "The page the sidebar log is added to.",
        action: { type: "input", placeholder: LOG_PAGE }
      }
    ]
  });
}
var src_default = {
  onload: ({ extensionAPI } = {}) => {
    settingsPanel(extensionAPI);
    start(extensionAPI).catch((e) => console.warn(TAG, e?.message ?? e));
  },
  onunload: () => {
    stop?.();
    stop = null;
  }
};
export {
  src_default as default
};
