// Drives Roam's real desktop app (the Linux build, under Xvfb) over the Chrome DevTools Protocol with
// Playwright, for run.mjs. Adapted from sweenzor/roam-vaults (extension/test/real-roam/roam.mjs).
//
// The build under test is served from a local URL and loaded through Roam Depot's developer mode. Roam
// loads it again from that URL on every launch. Credentials are passed to signIn() only; Roam itself is
// started without them in its environment. Nothing here logs Roam's own console or log, and shot()
// takes no screenshot before the graph is open.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = (() => { try { return require('playwright-core'); } catch { return require('playwright'); } })();

export const APP_URL = 'https://roamresearch.com/?server-port=3333#/app';
const ROAM_BIN = process.env.ROAM_BIN || 'roam-research';
/** macOS (Roam's .app, driven with osascript) or Linux (the .deb under Xvfb, driven with xdotool). */
export const MAC = process.platform === 'darwin';
const ROAM_APP = ROAM_BIN.replace(/\/Contents\/MacOS\/.*$/, '');
const CDP_PORT = 9222, SERVE_PORT = 8766;
export const EXT_URL = `http://127.0.0.1:${SERVE_PORT}/ci/`;
/** The URL serve() gives the folder served under `prefix`. */
export const servedUrl = (prefix) => `http://127.0.0.1:${SERVE_PORT}/${prefix}/`;

export const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The open Roam: `page` is its main window, `signedIn` turns true once the graph is open. */
export const roam = { browser: null, page: null, signedIn: false, out: null, logDir: null, shotN: 0 };
export const evalIn = (fn, arg) => roam.page.evaluate(fn, arg);

const cmdline = (pid) => { try { return MAC ? execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }) : fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { return ''; } };
function roamPids() {
  if (MAC) { try { return execFileSync('pgrep', ['-f', 'Roam Research.app/Contents/'], { encoding: 'utf8' }).split('\n').filter(Boolean); } catch { return []; } }
  return fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).filter((pid) => {
    try { return /Roam Research|roam-research/.test(fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8')); } catch { return false; }
  });
}

// ---------- extension server (Roam Depot developer extension from URL) ----------
let server = null;
/** Serves `dir` at EXT_URL (/ci/), and each of `more` ({ prefix: dir }) at /<prefix>/. */
export function serve(dir, more = {}) {
  server = http.createServer((q, s) => {
    const h = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Private-Network': 'true', 'Access-Control-Allow-Headers': '*', 'Cache-Control': 'no-store' };
    if (q.method === 'OPTIONS') { s.writeHead(204, h); return s.end(); }
    const url = decodeURIComponent(q.url.split('?')[0]);
    const prefix = Object.keys(more).find((p) => url.startsWith(`/${p}/`));
    const root = path.resolve(prefix ? more[prefix] : dir);
    const rel = url.replace(/^\/[^/]+\//, '');
    const f = path.join(root, rel);
    if (!f.startsWith(root) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { s.writeHead(404, h); return s.end(); }
    h['Content-Type'] = f.endsWith('.js') ? 'text/javascript' : f.endsWith('.md') ? 'text/markdown' : 'text/plain';
    s.writeHead(200, h); s.end(q.method === 'HEAD' ? undefined : fs.readFileSync(f));
  }).listen(SERVE_PORT, '127.0.0.1');
}
export const stopServing = () => server?.close();

// ---------- Roam ----------
/** Starts Roam. `profile`: a folder for a profile of its own, as Roam on another computer would have. */
export async function launchRoam({ profile } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ROAM_|GITHUB_TOKEN|ACTIONS_)/.test(k)));
  const out = fs.openSync(path.join(roam.logDir, 'roam.log'), 'a');
  // On a Mac the app stays running after its window is closed: then it is opened again, as from the Dock.
  if (MAC && roamPids().length) execFileSync('open', ['-a', ROAM_APP]);
  else spawn(ROAM_BIN, [...(MAC ? [] : ['--no-sandbox']), `--remote-debugging-port=${CDP_PORT}`, ...(profile ? [`--user-data-dir=${profile}`] : [])], { env, detached: true, stdio: ['ignore', out, out] }).unref();
  for (let i = 0; i < 90; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json();
      if (list.some((t) => t.type === 'page' && t.url.includes('roamresearch.com'))) break;
    } catch { /* not up yet */ }
    await sleep(1000);
  }
  roam.browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
  const ctx = roam.browser.contexts()[0];
  roam.page = null;
  for (let i = 0; i < 30 && !roam.page; i++) {
    roam.page = ctx.pages().find((p) => p.url().includes('roamresearch.com') && !p.url().includes('sw.js')) ?? null;
    if (!roam.page) await sleep(1000);
  }
  if (!roam.page) throw new Error('Roam window not found over CDP');
  roam.page.on('console', (m) => { if (m.text().includes('[persistent-sidebar]')) log('[page]', m.text().slice(0, 300)); });
  roam.page.on('crash', () => log('[crash] Roam\'s window crashed'));
  await roam.page.setViewportSize?.({ width: 1200, height: 773 }).catch(() => {});
}
/** Stops Roam. SIGKILL goes to every Roam process, as a crash would. SIGTERM goes to the main process
 *  only, which then quits the way closing the window does. */
export async function quitRoam(signal = 'SIGTERM', grace = 15000) {
  try { await roam.browser?.close(); } catch { /* already gone */ }
  roam.browser = null; roam.page = null;
  const pids = roamPids();
  const main = pids.filter((pid) => { const c = cmdline(pid); return c && !c.includes('--type='); });
  for (const pid of signal === 'SIGKILL' || !main.length ? pids : main) { try { process.kill(+pid, signal); } catch { /* gone */ } }
  for (let t = 0; t < grace && roamPids().length; t += 500) await sleep(500);
  for (const pid of roamPids()) { try { process.kill(+pid, 'SIGKILL'); } catch { /* gone */ } }
  await sleep(1000);
}
/** If Roam is asking "Close with unsaved changes?" (it holds a quit back while changes are not saved
 *  yet), clicks Close, as a person would. True when the question was there. */
async function answerUnsavedDialog() {
  let b = null;
  try {
    b = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`, { timeout: 5000 });
    const page = b.contexts()[0].pages().find((p) => p.url().includes('roamresearch.com') && !p.url().includes('sw.js'));
    if (!page) return false;
    return await page.evaluate(() => {
      if (!/Close with unsaved changes\?/.test(document.body.innerText)) return false;
      [...document.querySelectorAll('.bp3-overlay button, .bp3-dialog button, .bp3-alert button')].find((x) => x.textContent.trim() === 'Close')?.click();
      return true;
    });
  } catch { return false; } finally { try { await b?.close(); } catch { /* gone */ } }
}
const osa = (...lines) => execFileSync('osascript', lines.flatMap((l) => ['-e', l]), { encoding: 'utf8', timeout: 20000 }).trim();
/** Quits Roam the way a person does. Linux, through X (needs xdotool and a window manager): `menu`
 *  clicks File > Quit with the mouse, `keys` clicks into the window and presses Ctrl+Q, `close` closes
 *  the window. macOS, through System Events: `menu` clicks Roam Research > Quit Roam Research, `keys`
 *  presses Cmd+Q, `close` clicks the window's red button (the app stays running, and the next
 *  launchRoam() opens it again as from the Dock), `appquit` sends the app the quit event (what the Dock's
 *  Quit does). Returns how Roam went: the way asked for, with a note when Roam asked about unsaved
 *  changes, or 'SIGTERM' when that did not end it. */
export async function quitLikeAPerson(how = 'menu', grace = 15000) {
  const x = (...args) => execFileSync('xdotool', args, { encoding: 'utf8', env: { ...process.env, DISPLAY: process.env.DISPLAY || ':99' } }).trim();
  try { await roam.browser?.close(); } catch { /* already gone */ }
  roam.browser = null; roam.page = null;
  let did = how;
  try {
    if (MAC) {
      const front = ['tell application "System Events" to tell process "Roam Research" to set frontmost to true', 'delay 0.4'];
      if (how === 'menu') {
        try { osa(...front, 'tell application "System Events" to tell process "Roam Research" to click menu item "Quit Roam Research" of menu 1 of menu bar item "Roam Research" of menu bar 1'); } catch (e) {
          log(`menu: ${e.message.split('\n').slice(0, 2).join(' ')}; items: ${(() => { try { return osa('tell application "System Events" to tell process "Roam Research" to get name of every menu item of menu 1 of menu bar item 2 of menu bar 1'); } catch (e2) { return e2.message.split('\n')[0]; } })()}`);
          throw e;
        }
      } else if (how === 'keys') osa(...front, 'tell application "System Events" to keystroke "q" using command down');
      else if (how === 'close') osa(...front, 'tell application "System Events" to tell process "Roam Research" to click (first button of window 1 whose subrole is "AXCloseButton")');
      else osa('tell application "Roam Research" to quit');
    } else {
      const id = x('search', '--onlyvisible', '--class', 'roam').split('\n')[0];
      const geo = x('getwindowgeometry', id);
      const [, wx, wy] = geo.match(/Position: (\d+),(\d+)/).map(Number);
      if (how === 'menu') {
        x('mousemove', String(wx + 16), String(wy - 7), 'click', '1');
        await sleep(700);
        x('mousemove', String(wx + 32), String(wy + 72), 'click', '1');
      } else if (how === 'keys') {
        x('mousemove', String(wx + 250), String(wy + 30), 'click', '1'); // a blank part of Roam's top bar
        await sleep(300);
        x('key', 'ctrl+q');
      } else x('windowclose', id);
    }
  } catch (e) {
    log(`quit by ${how} failed: ${e.message.split('\n').slice(0, 2).join(' ')}`);
    if (MAC && how !== 'appquit') { did = `appquit (${how} failed)`; try { osa('tell application "Roam Research" to quit'); } catch (e2) { log(`quit event failed: ${e2.message.split('\n')[0]}`); } }
  }
  if (MAC && how === 'close' && did === how) {
    // The window goes, the app stays: wait until its window is gone from the debugging port.
    for (let t = 0; t < 8000; t += 500) {
      await sleep(500);
      try { if (!(await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json()).some((p) => p.type === 'page' && p.url.includes('roamresearch.com'))) break; } catch { break; }
    }
    if (await answerUnsavedDialog()) { did += ' + Close in "unsaved changes"'; await sleep(3000); }
    return roamPids().length ? `${did} (app still running)` : did;
  }
  let asked = false;
  for (let t = 0; t < grace && roamPids().length; t += 250) {
    await sleep(250);
    if (!asked && t >= 3000 && t % 2000 < 250 && await answerUnsavedDialog()) { asked = true; did += ' + Close in "unsaved changes"'; }
  }
  if (roamPids().length) { did = `SIGTERM (${did} did not end it)`; await quitRoam('SIGTERM'); } else await sleep(1000);
  return did;
}
export async function waitFor(label, fn, timeout = 30000, every = 250) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { const last = await fn(); if (last) return last; } catch { /* page navigating */ }
    await sleep(every);
  }
  throw new Error(`timed out after ${timeout / 1000} s waiting for ${label}`);
}
export async function shot(name) {
  if (!roam.signedIn || !roam.page || !roam.out) return; // never photograph the sign-in screen
  const f = path.join(roam.out, `${String(++roam.shotN).padStart(2, '0')}-${name}.png`);
  await roam.page.screenshot({ path: f }).catch((e) => log('screenshot failed', e.message));
}

export async function signIn(email, password) {
  const page = roam.page;
  const form = await waitFor('the sign-in form or a graph', () => evalIn(() =>
    document.querySelector('input[name="password"], input[type="password"]') ? 'form'
      : document.querySelector('.roam-app, .rm-graph-list, .roam-body') || /HOSTED GRAPHS/i.test(document.body.innerText) ? 'in' : null), 90000);
  if (form === 'in') { log('already signed in'); return; }
  if (!email || !password) throw new Error('ROAM_EMAIL and ROAM_PASSWORD are not set');
  let step = 'email';
  try {
    await page.fill('input[name="email"], input[type="email"]', email);
    step = 'password';
    await page.focus('input[name="password"], input[type="password"]');
    await page.keyboard.insertText(password);
    step = 'Sign In button';
    await page.locator('button', { hasText: /^Sign In$/ }).first().click();
  } catch (e) {
    const why = e.message.split('\n')[0].split(email).join('***').split(password).join('***');
    throw new Error(`could not fill in the sign-in form (${step}): ${why}`);
  }
  await waitFor('sign-in to finish', () => evalIn(() => !document.querySelector('input[type="password"]')), 60000)
    .catch(() => { throw new Error('sign-in failed: check the ROAM_EMAIL and ROAM_PASSWORD secrets'); });
  log('signed in');
}
/** Opens the graph; `dismiss` presses Escape on any dialog then (to the page, a key a person pressed). */
export async function openGraph(graph, { dismiss = true } = {}) {
  // Only the part after # changes: the address Roam's app started with (its query differs by platform) stays.
  if (!roam.page.url().includes(`#/app/${graph}`)) await evalIn((g) => { location.hash = `#/app/${g}`; }, graph);
  await waitFor(`graph ${graph} to load`, () => evalIn(() => {
    if (/error loading your graph/i.test(document.body.innerText)) throw new Error('graph error');
    return !!(window.roamAlphaAPI?.data?.q && document.querySelector('.roam-main .roam-article, .roam-main .roam-log-container, .rm-title-display'));
  }), 180000).catch(async (e) => {
    // What the window shows instead, with anything like an email address taken out.
    const seen = await evalIn(() => `${location.href.replace(/^[^#]*/, (u) => u.replace(/[^/?&=#:.\w-]/g, ''))} | api ${!!window.roamAlphaAPI} | ${document.body.innerText.replace(/\S+@\S+/g, '<email>').replace(/\s+/g, ' ').slice(0, 500)}`).catch((e2) => `(page not readable: ${e2.message.split('\n')[0]})`);
    throw new Error(`${e.message}; the window shows: ${seen}`);
  });
  roam.signedIn = true;
  if (dismiss) await dismissDialogs();
  log('graph open');
}
export async function dismissDialogs() {
  for (let i = 0; i < 3; i++) {
    if (!(await evalIn(() => !!document.querySelector('.bp3-dialog, .bp3-overlay-open')))) return;
    await roam.page.keyboard.press('Escape'); await sleep(500);
  }
}

// ---------- Settings dialog / Roam Depot ----------
const clickLeaf = (text, scope = '.bp3-dialog') => evalIn(([text, scope]) => {
  const el = [...document.querySelectorAll(`${scope} *`)].find((e) => e.children.length === 0 && e.textContent.trim() === text);
  el?.click(); return !!el;
}, [text, scope]);
async function openSettings() {
  if (await evalIn(() => !!document.querySelector('.bp3-dialog'))) return;
  const more = roam.page.locator('.rm-topbar .bp3-icon-more').first();
  if (await more.count()) await more.click(); else await roam.page.mouse.click(1088, 22);
  await waitFor('the More menu', () => evalIn(() => !!document.querySelector('.bp3-menu-item')), 5000);
  await evalIn(() => [...document.querySelectorAll('.bp3-menu-item')].find((e) => /^Settings/.test(e.innerText.trim()))?.click());
  await waitFor('the Settings dialog', () => evalIn(() => !!document.querySelector('.bp3-dialog')), 10000);
}
async function clickHeaderIcon(label, name) {
  const btn = roam.page.locator('.bp3-dialog .rm-extensions-installed__header', { hasText: label }).locator(`button.bp3-icon-${name}`).first();
  await btn.waitFor({ timeout: 10000 });
  let last = null;
  for (let i = 0; i < 20; i++) {
    const box = await btn.boundingBox();
    if (box && last && box.x === last.x && box.y === last.y) break;
    last = box; await sleep(150);
  }
  await btn.click();
}
/** Loads the served build (or the extension at `url`) as a Roam Depot developer extension, unless it is loaded already. */
export async function loadDevExtension(url = EXT_URL) {
  const page = roam.page;
  await openSettings();
  await waitFor('Roam Depot in Settings', () => clickLeaf('Roam Depot'), 10000);
  await waitFor('the Roam Depot settings', () => evalIn(() => /Installed Extensions/.test(document.querySelector('.bp3-dialog')?.innerText ?? '')), 15000);
  if (await evalIn((url) => (document.querySelector('.bp3-dialog')?.innerText ?? '').includes(url.replace(/\/$/, '')), url)) {
    log('developer extension already loaded'); await dismissDialogs(); return;
  }
  if (!(await evalIn(() => /Developer Extensions/.test(document.querySelector('.bp3-dialog')?.innerText ?? '')))) {
    await clickHeaderIcon('Installed Extensions', 'cog');
    await waitFor('"Enable developer mode"', () => clickLeaf('Enable developer mode', '.bp3-popover'), 5000);
    await waitFor('the Developer Extensions row', () => evalIn(() => /Developer Extensions/.test(document.querySelector('.bp3-dialog')?.innerText ?? '')), 5000);
  }
  await clickHeaderIcon('Developer Extensions', 'link');
  const input = page.locator('input[placeholder^="Something like"]');
  await input.waitFor({ timeout: 5000 });
  await input.fill(url);
  await sleep(500); // an instant click after typing loads nothing: Roam's input state lags a moment
  await page.locator('.bp3-dialog button', { hasText: 'Load remote extension' }).click();
  await sleep(3000);
  await dismissDialogs();
}

// ---------- the sidebar, pages and this extension's settings ----------
/** Runs `fn(sidebar, w)` in the page, where `w(key)` turns a window key back into an API window. */
export const sb = (body, arg) => evalIn(async ([body, arg]) => {
  const sb = window.roamAlphaAPI.ui.rightSidebar;
  const w = (key) => { const [type, id] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)]; return type === 'search-query' ? { type, 'search-query-str': id } : { type, 'block-uid': id }; };
  return new Function('sb', 'w', 'arg', `return (async () => { ${body} })()`)(sb, w, arg);
}, [body, arg]);

export async function clearSidebar() {
  await sb(`for (const x of sb.getWindows()) { const k = x.type + ':' + (x['search-query-str'] ?? x['block-uid'] ?? x['page-uid'] ?? x['mentions-uid']);
    if (x['pinned?']) await sb.unpinWindow({ window: w(k) }); await sb.removeWindow({ window: w(k) }); }`);
}
export const deletePage = (title) => evalIn(async (title) => {
  const uid = window.roamAlphaAPI.data.q('[:find ?u . :in $ ?t :where [?p :node/title ?t] [?p :block/uid ?u]]', title);
  if (uid) await window.roamAlphaAPI.data.page.delete({ page: { uid } });
}, title);
/** Opens the Persistent Sidebar tab in Settings. */
export async function openExtensionSettings() {
  await evalIn(() => document.querySelector('.rm-topbar .bp3-icon-more')?.click());
  await waitFor('the More menu', () => evalIn(() => !!document.querySelector('.bp3-menu-item')), 5000);
  await evalIn(() => [...document.querySelectorAll('.bp3-menu-item')].find((e) => /^Settings/.test(e.innerText.trim()))?.click());
  await waitFor('the Persistent Sidebar settings tab', () => evalIn(() => {
    const tab = [...document.querySelectorAll('.bp3-dialog *')].find((e) => e.children.length === 0 && /^Persistent Sidebar/.test(e.textContent.trim()));
    tab?.click(); return !!tab;
  }), 15000);
}
/** Finds a control in the open settings tab by the name on its row, and marks it [data-ps-control].
 *  The dialog keeps other tabs' controls around, so the first switch in it is not ours. */
export const settingsControl = (name, selector) => evalIn(([name, selector]) => {
  const label = [...document.querySelectorAll('.bp3-dialog *')].find((e) => e.children.length === 0 && e.textContent.trim() === name && e.offsetParent);
  let row = label;
  while (row && !row.querySelector(selector)) row = row.parentElement;
  const el = row?.closest('.bp3-dialog') ? row.querySelector(selector) : null;
  if (!el) return null;
  document.querySelectorAll('[data-ps-control]').forEach((e) => e.removeAttribute('data-ps-control'));
  el.setAttribute('data-ps-control', '');
  return { checked: !!el.checked, value: el.value ?? '' };
}, [name, selector]);
/** Opens the Persistent Sidebar settings tab, sets the Sidebar log switch (`on`) and the Sidebar log
 *  page field (`page`) when given, calls `beforeClose` with the tab still open, and returns how the
 *  switch was before. */
export async function logSettings({ on, page, beforeClose }) {
  await openExtensionSettings();
  const sw = () => settingsControl('Sidebar log', '.bp3-switch input');
  const was = await waitFor('the Sidebar log switch', sw, 10000);
  if (on !== undefined && was.checked !== on) {
    await evalIn(() => document.querySelector('[data-ps-control]').click());
    await sleep(800);
    if ((await sw())?.checked !== on) throw new Error(`could not turn the Sidebar log switch ${on ? 'on' : 'off'}`);
  }
  if (page !== undefined) {
    await waitFor('the Sidebar log page field', () => settingsControl('Sidebar log page', 'input:not([type="checkbox"])'), 10000);
    await roam.page.locator('[data-ps-control]').fill(page);
    await roam.page.keyboard.press('Tab');
    await sleep(1000);
  }
  await beforeClose?.();
  await roam.page.keyboard.press('Escape'); await sleep(500);
  return { on: was.checked };
}
