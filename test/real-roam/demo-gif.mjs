// Records the demo GIF of Persistent Sidebar in Roam's real desktop app (the Linux build, under Xvfb),
// signed in to the hosted test graph with the build loaded through Roam Depot's developer mode: pages
// opened in the right sidebar, Roam quit and started again, the sidebar back as it was.
//
//   DISPLAY=:99 ROAM_EMAIL=… ROAM_PASSWORD=… OUT=docs/images node test/real-roam/demo-gif.mjs
//
// Same made-up trip pages as screenshots.mjs. See .github/workflows/demo-gif.yml.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  roam, log, sleep, evalIn, serve, stopServing, launchRoam, quitRoam, waitFor, signIn, openGraph, loadDevExtension,
  clearSidebar, logSettings,
} from './roam.mjs';
import { Recorder } from './recorder.mjs';

const EMAIL = process.env.ROAM_EMAIL, PASSWORD = process.env.ROAM_PASSWORD;
delete process.env.ROAM_EMAIL; delete process.env.ROAM_PASSWORD;
const GRAPH = process.env.ROAM_GRAPH || 'vault-spike-hosted';
const DIST = path.resolve(process.env.DIST || path.join(import.meta.dirname, '../../dist'));
const OUT = path.resolve(process.env.OUT || 'docs/images');
const KEY = `persistent-sidebar:hosted:${GRAPH}`;
const WIDTH = 1280, HEIGHT = 800;

fs.mkdirSync(OUT, { recursive: true });
roam.logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'real-roam-'));

// A few pages to fill the sidebar with. Each entry is a block, or [block, its children].
const PAGES = {
  'Lisbon trip': [
    'Dates: May 12 to May 19',
    'Staying in [[Alfama]]',
    ['Things to book', ['Train to [[Sintra]]', 'Dinner at one of the [[Restaurants to try]]']],
    'Go through the [[Packing list]] the night before',
  ],
  'Packing list': ['Passport', 'Walking shoes', 'Rain jacket', 'Plug adapter'],
  'Restaurants to try': ['Cervejaria Ramiro for seafood', 'Time Out Market for lunch', 'Pastéis de Belém, go early'],
  Sintra: ['Take the early train from Rossio', 'Pena Palace', 'Quinta da Regaleira'],
  Alfama: ['Miradouro de Santa Luzia at sunset', 'Fado on Thursday night'],
};

/** Makes the pages that are missing, and returns the uid of each page plus Sintra's first block. */
const makePages = () => evalIn(async (PAGES) => {
  const api = window.roamAlphaAPI;
  const uidOf = (t) => api.data.q('[:find ?u . :in $ ?t :where [?p :node/title ?t] [?p :block/uid ?u]]', t);
  const add = async (parent, items) => {
    for (const [order, item] of items.entries()) {
      const [string, children] = Array.isArray(item) ? item : [item, []];
      const uid = api.util.generateUID();
      await api.data.block.create({ location: { 'parent-uid': parent, order }, block: { string, uid } });
      await add(uid, children);
    }
  };
  // A page can be there already and empty, made by a [[link]] to it from another page.
  const empty = (uid) => !api.data.q('[:find ?b . :in $ ?u :where [?p :block/uid ?u] [?p :block/children ?b]]', uid);
  const uids = {};
  for (const [title, items] of Object.entries(PAGES)) {
    if (!uidOf(title)) await api.data.page.create({ page: { title, uid: api.util.generateUID() } });
    uids[title] = uidOf(title);
    if (empty(uids[title])) await add(uids[title], items);
  }
  await new Promise((r) => setTimeout(r, 500));
  uids.block = api.data.q('[:find ?c . :in $ ?u :where [?p :block/uid ?u] [?p :block/children ?b] [?b :block/order 0] [?b :block/uid ?c]]', uids.Sintra);
  return uids;
}, PAGES);

const openPage = async (title) => {
  await evalIn((title) => window.roamAlphaAPI.ui.mainWindow.openPage({ page: { title } }), title);
  await waitFor(`the page "${title}"`, () => evalIn((t) => document.querySelector('.roam-article .rm-title-display')?.textContent.trim() === t, title), 20000);
  await sleep(1500);
};
const windowCount = () => evalIn(() => window.roamAlphaAPI.ui.rightSidebar.getWindows().length);
const savedCount = () => evalIn((key) => JSON.parse(localStorage.getItem(key) ?? 'null')?.windows.length ?? -1, KEY);
const closeToasts = () => evalIn(() => document.querySelectorAll('.bp3-toast .bp3-button').forEach((b) => b.click()));

let cdp = null;
async function start() {
  await launchRoam();
  await signIn(EMAIL, PASSWORD);
  await openGraph(GRAPH);
  cdp = await roam.page.context().newCDPSession(roam.page);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
}

const LINKS = ['Packing list', 'Restaurants to try', 'Sintra'];
async function main() {
  serve(DIST);
  await start();
  await sleep(1000);
  await loadDevExtension();
  await waitFor('the extension to save the sidebar', async () => (await savedCount()) >= 0, 20000);
  await logSettings({ on: false, page: '' });
  await clearSidebar();
  await evalIn(() => window.roamAlphaAPI.ui.rightSidebar.close());
  await makePages();
  await openPage('Lisbon trip');
  await closeToasts();
  await sleep(1000);

  const rec = new Recorder(path.join(roam.logDir, 'frames'), { width: WIDTH, height: HEIGHT });
  await rec.attach(roam.page, cdp);
  await rec.moveTo(WIDTH * 0.35, HEIGHT * 0.3, 10);
  await rec.resume();

  // 1. Pages opened in the right sidebar (shift-click on a link)
  await rec.caption('Shift-click pages into the right sidebar');
  await rec.hold(1000);
  for (const [i, title] of LINKS.entries()) {
    const at = await evalIn((t) => {
      const e = [...document.querySelectorAll('.roam-article .rm-page-ref')].find((e) => (e.dataset.linkTitle ?? e.textContent.trim()) === t);
      const r = e?.getBoundingClientRect(); return r ? { x: r.left + Math.min(r.width / 2, 40), y: r.top + r.height / 2 } : null;
    }, title);
    if (!at) throw new Error(`no link to ${title} on the page`);
    await rec.clickAt(at.x, at.y, { modifiers: ['Shift'] });
    await waitFor(`${title} in the sidebar`, async () => (await windowCount()) === i + 1, 10000);
    await rec.hold(900);
  }
  await rec.moveTo(WIDTH * 0.75, HEIGHT * 0.55, 500);
  await rec.hold(1200);

  // 2. Quit and start again
  await rec.caption('');
  await rec.card('Quit Roam … and start it again');
  await rec.hold(1800);
  await rec.detach();
  await waitFor('the sidebar to be saved', async () => (await savedCount()) === LINKS.length, 15000);
  await sleep(1000);
  await quitRoam('SIGTERM');
  // recorded from the moment the graph shows: the extension then puts the sidebar back
  await start();
  await rec.attach(roam.page, cdp);
  await rec.caption('Roam opens again …');
  await rec.resume();
  await waitFor(`${LINKS.length} windows back in the sidebar`, async () => (await windowCount()) === LINKS.length, 30000);
  await rec.hold(700);
  await rec.caption('Persistent Sidebar: the sidebar is back as you left it');
  await sleep(800);
  await closeToasts();
  await rec.moveTo(WIDTH * 0.75, HEIGHT * 0.5, 600);
  await rec.hold(3200);
  rec.pause();
  const order = await evalIn(() => window.roamAlphaAPI.ui.rightSidebar.getWindows().map((w) => w['page-uid'] ?? w['block-uid']));
  log('restored windows', order.length);
  const size = rec.finish(path.join(OUT, 'demo.gif'));
  log('gif', (size / 1e6).toFixed(1), 'MB');
}

let failure = '';
try { await main(); } catch (e) { failure = e.message.split('\n')[0]; log('ERROR', e.stack ?? e.message); }
try { if (roam.page) { await clearSidebar(); await sleep(1500); } } catch { /* best effort */ }
await quitRoam('SIGTERM').catch(() => {});
stopServing();
log(failure ? `FAILED: ${failure}` : 'DONE', '->', OUT);
process.exit(failure ? 1 : 0);
