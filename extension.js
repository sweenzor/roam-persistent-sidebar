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
  const wanted = (saved.windows ?? []).filter((s) => s.type === "search-query" ? !!s.query : !!s.uid && has(s.uid));
  const failed = [];
  const waiting = [];
  const result = () => ({ count: wanted.length, failed, waiting, cancelled: cancelled(), ok: !failed.length && !waiting.length && !cancelled() });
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
    await step("add", w, () => sb.addWindow({ window: apiWindow(w) }));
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

// src/index.js
var TAG = "[persistent-sidebar]";
var SAVE_DELAY = 300;
var RESTORE_TRIES = 3;
var RESTORE_RETRY_DELAY = 1e3;
var PINNED_WAIT = 8e3;
var PINNED_POLL = 250;
var SETTLE = 3e4;
var PUT_BACK_TRIES = 3;
var sleep = (ms) => new Promise((r) => setTimeout(r, ms));
var sidebarOpen = () => !!document.querySelector("#roam-right-sidebar-content");
var stop = null;
async function start(extensionAPI) {
  const api = window.roamAlphaAPI;
  const graph = api.graph ?? {};
  const store = createStore(`${graph.type ?? "hosted"}:${graph.name ?? location.hash.split("/")[2] ?? ""}`);
  let stopped = false, timer = null, last = null, observer = null;
  let saved = null, settleUntil = 0, touched = false, putBacks = 0, puttingBack = false;
  const touch = (e) => {
    if (e.isTrusted) touched = true;
  };
  window.addEventListener("pointerdown", touch, true);
  window.addEventListener("keydown", touch, true);
  const has = (uid) => {
    try {
      return !!api.data.pull("[:block/uid]", [":block/uid", uid]);
    } catch {
      return false;
    }
  };
  const lost = (now) => {
    const keys = new Set(now.windows.map(windowKey));
    return (saved?.windows ?? []).filter((w) => !keys.has(windowKey(w)) && (w.type === "search-query" ? !!w.query : !!w.uid && has(w.uid)));
  };
  const putBack = async () => {
    puttingBack = true;
    putBacks++;
    let result = { ok: false, failed: [] };
    try {
      result = await restore(api, saved, { cancelled: () => stopped, addPinnedSearches: true });
    } catch (e) {
      result.failed.push({ step: "restore", error: e?.message ?? String(e) });
    }
    puttingBack = false;
    if (stopped) return;
    if (!result.ok) console.warn(TAG, "could not put back the sidebar:", result.failed.map((f) => `${f.step}${f.window ? ` ${f.window}` : ""}: ${f.error}`).join("; "));
    schedule();
  };
  const log = createLog(api, () => extensionAPI?.settings?.get("log-page"));
  const logging = () => !!extensionAPI?.settings?.get("log");
  const titleOf = (uid) => api.data.pull("[:node/title]", [":block/uid", uid])?.[":node/title"] ?? null;
  const current = () => ({ open: sidebarOpen(), windows: readWindows(api.ui.rightSidebar) });
  const save = (state) => store.save({ ...state, t: Date.now() });
  const check = ({ quiet = false } = {}) => {
    timer = null;
    let now;
    try {
      now = current();
    } catch {
      return;
    }
    if (sameState(now, last)) return;
    if (puttingBack) {
      schedule();
      return;
    }
    if (!touched && Date.now() < settleUntil && putBacks < PUT_BACK_TRIES && lost(now).length) {
      putBack();
      return;
    }
    if (!quiet && logging()) {
      try {
        log.add(changes(last.windows, now.windows, titleOf));
      } catch (e) {
        console.warn(TAG, "could not log:", e?.message ?? e);
      }
    }
    last = now;
    save(now);
  };
  const schedule = () => {
    if (!timer && !stopped) timer = setTimeout(check, SAVE_DELAY);
  };
  const flush = () => {
    if (timer) {
      clearTimeout(timer);
      check();
    }
  };
  stop = () => {
    if (stopped) return;
    observer?.disconnect();
    window.removeEventListener("beforeunload", flush);
    window.removeEventListener("pointerdown", touch, true);
    window.removeEventListener("keydown", touch, true);
    if (timer) {
      clearTimeout(timer);
      check({ quiet: true });
    }
    stopped = true;
    log.stop();
    store.close();
  };
  await sleep(500);
  if (stopped) return;
  saved = await store.load();
  if (stopped) return;
  let restored = true;
  if (saved) {
    const deadline = Date.now() + PINNED_WAIT;
    for (let failures = 0; !stopped; ) {
      let result;
      try {
        result = await restore(api, saved, { cancelled: () => stopped, addPinnedSearches: Date.now() >= deadline });
      } catch (e) {
        result = { ok: false, failed: [{ step: "restore", error: e?.message ?? String(e) }] };
      }
      restored = result.ok;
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
  settleUntil = Date.now() + SETTLE;
  last = current();
  if (restored && !touched && lost(last).length) {
    restored = false;
    putBack();
  }
  if (restored) save(last);
  observer = new MutationObserver(schedule);
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  window.addEventListener("beforeunload", flush);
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
