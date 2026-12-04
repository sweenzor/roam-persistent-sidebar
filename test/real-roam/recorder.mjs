// Records Roam's window as a demo GIF: CDP screencast frames, a drawn pointer that follows the mouse,
// captions, and pauses that cut the waiting out. Used by demo-gif.mjs only; nothing here is published
// but the GIF it makes, and the workflow reads every frame for an email address before keeping it.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The pointer, the click ring and the caption, drawn into Roam's page. pointer-events: none, so
// nothing they cover stops a click.
const OVERLAY = `(() => {
  if (document.getElementById('demo-pointer')) return;
  const css = document.createElement('style');
  css.id = 'demo-style';
  css.textContent = \`
    #demo-pointer{position:fixed;left:0;top:0;width:22px;height:22px;z-index:2147483647;pointer-events:none;transform:translate(-100px,-100px);filter:drop-shadow(0 1px 1.5px rgba(0,0,0,.45))}
    .demo-ring{position:fixed;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;border:3px solid rgba(19,124,189,.85);z-index:2147483646;pointer-events:none;animation:demo-ring .45s ease-out forwards}
    @keyframes demo-ring{from{transform:scale(.3);opacity:1}to{transform:scale(1.3);opacity:0}}
    #demo-caption{position:fixed;left:50%;bottom:26px;transform:translateX(-50%);z-index:2147483645;pointer-events:none;background:rgba(32,43,51,.92);color:#fff;font:600 19px/1.3 -apple-system,"Segoe UI",Helvetica,Arial,sans-serif;padding:10px 20px;border-radius:8px;white-space:nowrap;box-shadow:0 4px 14px rgba(0,0,0,.25);transition:opacity .2s}
    #demo-caption:empty{opacity:0}
    #demo-card{position:fixed;inset:0;z-index:2147483644;pointer-events:none;background:rgba(32,43,51,.94);color:#fff;display:flex;align-items:center;justify-content:center;font:600 30px/1.3 -apple-system,"Segoe UI",Helvetica,Arial,sans-serif;text-align:center}
    #demo-card:empty{display:none}\`;
  document.head.appendChild(css);
  const p = document.createElement('div');
  p.id = 'demo-pointer';
  p.innerHTML = '<svg width="22" height="22" viewBox="0 0 22 22"><path d="M3 2 L3 18 L7.5 14 L10.5 20.5 L13.2 19.3 L10.3 12.9 L16.5 12.9 Z" fill="#fff" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/></svg>';
  document.body.appendChild(p);
  const c = document.createElement('div'); c.id = 'demo-caption'; document.body.appendChild(c);
  const k = document.createElement('div'); k.id = 'demo-card'; document.body.appendChild(k);
  addEventListener('mousemove', (e) => { p.style.transform = 'translate(' + (e.clientX - 3) + 'px,' + (e.clientY - 2) + 'px)'; }, true);
  addEventListener('mousedown', (e) => {
    const r = document.createElement('div'); r.className = 'demo-ring'; r.style.left = e.clientX + 'px'; r.style.top = e.clientY + 'px';
    document.body.appendChild(r); setTimeout(() => r.remove(), 600);
  }, true);
})()`;

export class Recorder {
  constructor(dir, { width, height }) {
    this.dir = dir; this.width = width; this.height = height;
    fs.mkdirSync(dir, { recursive: true });
    this.frames = []; // { file, t } and { end: t } where a pause cuts the recording
    this.n = 0; this.recording = false; this.cdp = null; this.page = null;
    this.x = width / 2; this.y = height / 2;
  }
  /** Follows `page` through `cdp` (again after a restart) and draws the overlay into it. */
  async attach(page, cdp) {
    this.page = page; this.cdp = cdp;
    cdp.on('Page.screencastFrame', async ({ data, sessionId }) => {
      cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
      if (this.recording) this.save(data);
    });
    await page.evaluate(OVERLAY);
    await cdp.send('Page.startScreencast', { format: 'png', maxWidth: this.width, maxHeight: this.height, everyNthFrame: 1 });
    await page.mouse.move(this.x, this.y);
  }
  async detach() {
    this.pause();
    await this.cdp?.send('Page.stopScreencast').catch(() => {});
    this.cdp = null; this.page = null;
  }
  save(data) {
    const file = path.join(this.dir, `f${String(++this.n).padStart(5, '0')}.png`);
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    this.frames.push({ file, t: Date.now() });
  }
  /** Starts (or goes on) recording, from what the window shows now. */
  async resume() {
    if (this.recording) return;
    const { data } = await this.cdp.send('Page.captureScreenshot', { format: 'png' });
    this.recording = true;
    this.save(data);
  }
  /** Stops recording; the time until the next resume() is cut out. */
  pause() {
    if (!this.recording) return;
    this.recording = false;
    this.frames.push({ end: Date.now() });
  }
  hold(ms) { return sleep(ms); }
  caption(text) { return this.page.evaluate((t) => { document.getElementById('demo-caption').textContent = t; }, text); }
  card(text) { return this.page.evaluate((t) => { document.getElementById('demo-card').textContent = t; }, text); }

  /** Moves the pointer to (x, y) the way a hand does: eased, in about `ms`. */
  async moveTo(x, y, ms = 450) {
    const steps = Math.max(6, Math.round(ms / 22));
    const [x0, y0] = [this.x, this.y];
    for (let i = 1; i <= steps; i++) {
      const k = i / steps, e = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
      await this.page.mouse.move(x0 + (x - x0) * e, y0 + (y - y0) * e);
      await sleep(ms / steps);
    }
    this.x = x; this.y = y;
  }
  async clickAt(x, y, { modifiers = [] } = {}) {
    await this.moveTo(x, y);
    await sleep(120);
    for (const m of modifiers) await this.page.keyboard.down(m);
    await this.page.mouse.down(); await sleep(70); await this.page.mouse.up();
    for (const m of modifiers) await this.page.keyboard.up(m);
    await sleep(150);
  }
  /** The middle of the first visible element matching `selector` (or found by `fn` in the page). */
  async centerOf(selector) {
    const at = await this.page.evaluate((s) => {
      const e = [...document.querySelectorAll(s)].find((e) => { const r = e.getBoundingClientRect(); return r.width && r.height; });
      if (!e) return null;
      const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, selector);
    if (!at) throw new Error(`nothing to point at: ${selector}`);
    return at;
  }
  async click(selector, opts) { const at = await this.centerOf(selector); await this.clickAt(at.x, at.y, opts); }
  async type(text, delay = 110) { for (const ch of text) { await this.page.keyboard.type(ch); await sleep(delay); } }

  /** Writes the GIF (and an MP4 of the same, not committed) from the frames kept, at their real timing. */
  finish(gif, { fps = 12, width = this.width, colors = 192 } = {}) {
    this.pause();
    const list = [];
    for (let i = 0; i < this.frames.length; i++) {
      const f = this.frames[i];
      if (f.end) continue;
      const next = this.frames[i + 1];
      const dur = Math.max(0.04, ((next ? (next.end ?? next.t) : Date.now()) - f.t) / 1000);
      list.push(`file '${f.file}'`, `duration ${dur.toFixed(3)}`);
    }
    const last = this.frames.filter((f) => f.file).at(-1);
    list.push(`file '${last.file}'`); // the concat demuxer drops the last duration otherwise
    const concat = path.join(this.dir, 'frames.txt');
    fs.writeFileSync(concat, list.join('\n') + '\n');
    const scale = width === this.width ? '' : `scale=${width}:-1:flags=lanczos,`;
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', concat,
      '-vf', `fps=${fps},${scale}split[a][b];[a]palettegen=max_colors=${colors}:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`,
      '-loop', '0', gif]);
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', concat,
      '-vf', `fps=30,${scale}format=yuv420p`, '-c:v', 'libx264', '-crf', '20', '-movflags', '+faststart', gif.replace(/\.gif$/, '.mp4')]);
    return fs.statSync(gif).size;
  }
}
