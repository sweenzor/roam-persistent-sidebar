import { test } from 'node:test';
import assert from 'node:assert/strict';
import { brief, createDebug, localTime } from '../src/debug.js';

const memoryLs = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), m }; };

test('the debug log keeps the newest entries, with local time and the data given', () => {
  const ls = memoryLs();
  const debug = createDebug('hosted:g', { ls, max: 3, now: () => new Date(2026, 11, 6, 8, 5, 9, 7) });
  for (const n of [1, 2, 3, 4]) debug('save', { n });
  const list = JSON.parse(ls.getItem('persistent-sidebar-debug:hosted:g'));
  assert.deepEqual(list.map((e) => e.n), [2, 3, 4]);
  assert.equal(list[0].at, '2026-12-06 08:05:09.007');
  assert.equal(list[0].event, 'save');
});

test('the debug log never throws, also when storage is full or holds something else', () => {
  const debug = createDebug('k', { ls: { getItem: () => '{"not":"a list"}', setItem: () => { throw new Error('full'); } } });
  assert.doesNotThrow(() => debug('save'));
});

test('windows in short', () => {
  assert.deepEqual(brief([{ type: 'block', uid: 'b1', pinned: true }, { type: 'search-query', query: 'x', collapsed: true }]), ['block:b1 pinned', 'search-query:x collapsed']);
  assert.equal(localTime(new Date(2026, 0, 2, 3, 4, 5, 60)), '2026-01-02 03:04:05.060');
});
