import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseManual, ManualError } from '../app/document/parse.js';
import { Catalog, searchCatalog } from '../app/document/catalog.js';
import { HeightIndex } from '../app/geometry/heights.js';
import { RowHeights, estimateTableRows, planRowWindow, snapshotRowAnchor, resolveRowAnchor } from '../app/geometry/rows.js';
import { snapshotAnchor, resolveAnchor, planWindow, pageTarget } from '../app/geometry/window.js';
import { ReadingTrail } from '../app/navigation/trail.js';
import { markEligibility, ReadingMarks } from '../app/navigation/marks.js';
import { SampleRing, describeNumbers, summarizeWindow } from '../app/metrics/series.js';
import { walkOptions, classifyStation } from '../app/metrics/walk.js';
import { analyzeTrace, traceEligibility } from '../app/metrics/scroll-trace.js';
import { compileHeightAudit, auditRows, auditNext, auditStatus } from '../app/metrics/height-audit.js';

const data = JSON.parse(readFileSync(new URL('../app/samples/estuary.json', import.meta.url)));
const catalog = new Catalog(parseManual(data));

test('identity and shape survive an imported manual with all reading types', () => {
  assert.equal(catalog.size, 240);
  assert.equal(catalog.chapters.length, 12);
  assert.equal(catalog.chapterStart('reach-3').key, 'reading-41');
  assert.ok(Object.values(catalog.counts).every(count => count > 0));
  assert.equal(catalog.stations(3).at(-1), 'reading-240');
});

test('parser rejects an ambiguous block identity and an incomplete table row', () => {
  const duplicate = structuredClone(data);
  duplicate.chapters[1].blocks[2].id = duplicate.chapters[0].blocks[0].id;
  assert.throws(() => parseManual(duplicate), ManualError);
  const malformed = structuredClone(data);
  malformed.chapters[0].blocks[2].rows[0].pop();
  assert.throws(() => parseManual(malformed), /rows\[0\]/);
});

test('search includes unmounted table rows and notes with chapter and type filters', () => {
  const tables = searchCatalog(catalog, 'Lower marker visible', { kind: 'table', chapter: 'reach-2' });
  assert.ok(tables.total > 0);
  assert.ok(tables.matches.every(match => match.field === 'row'));
  assert.ok(tables.matches.every(match => catalog.find(match.key).chapter.id === 'reach-2'));
  const count = searchCatalog(catalog, 'reference', { limit: 4 });
  assert.equal(count.matches.length, 4);
  assert.ok(count.total > 4);
});

test('height index applies fractional updates and assigns exact boundaries to the next block', () => {
  const heights = new HeightIndex(catalog, 800, new Set());
  const start = heights.total;
  const first = heights.accept(0, heights.heights[0] + 42.25);
  assert.equal(first.delta, 42.25);
  assert.equal(heights.measured, 1);
  assert.equal(heights.total - start, 42.25);
  assert.equal(heights.locate(heights.top(1)), 1);
  assert.equal(heights.locate(heights.top(1) - .01), 0);
  assert.equal(heights.accept(0, heights.heights[0]), null);
  heights.reset(640, new Set());
  assert.equal(heights.measured, 0);
});

test('row heights estimate every table row and track measured corrections', () => {
  const table = catalog.find('reading-123').block;
  const estimates = estimateTableRows(table, 800);
  assert.equal(estimates.length, table.rows.length);
  assert.ok(estimates.every(height => height >= 37));
  const rows = new RowHeights(estimates);
  const start = rows.total;
  const change = rows.accept(1200, rows.heights[1200] + 33.5);
  assert.equal(change.first, true);
  assert.equal(rows.measured, 1);
  assert.equal(rows.total - start, 33.5);
  assert.equal(rows.locate(rows.top(1201)), 1201);
  assert.equal(rows.locate(rows.top(1201) - .01), 1200);
  assert.equal(rows.accept(1200, rows.heights[1200]), null);
  assert.equal(rows.accept(-1, 40), null);
  assert.equal(rows.accept(2400, 40), null);
});

test('row window covers the visible range with reserve and follows a deep jump', () => {
  const rows = new RowHeights(Array.from({ length: 2400 }, () => 40));
  const win = planRowWindow(rows, 20000, 21000, 500);
  assert.equal(win.first, 487);
  assert.equal(win.last, 537);
  assert.equal(win.before, 487 * 40);
  assert.equal(win.after, (2400 - 538) * 40);
  assert.ok(Math.abs(win.before + (win.last + 1 - win.first) * 40 + win.after - rows.total) < 1e-8);
  const topEdge = planRowWindow(rows, 0, 500, 500);
  assert.equal(topEdge.first, 0);
  const bottomEdge = planRowWindow(rows, rows.total - 200, rows.total, 500);
  assert.equal(bottomEdge.last, 2399);
  assert.equal(bottomEdge.after, 0);
});

test('row window keeps the nearest rows when the table leaves the reserve', () => {
  const rows = new RowHeights(Array.from({ length: 100 }, () => 10));
  const above = planRowWindow(rows, -2000, -1000, 50);
  assert.equal(above.first, 99);
  assert.equal(above.last, 99);
  const below = planRowWindow(rows, 2000, 2100, 50);
  assert.equal(below.first, 0);
  assert.equal(below.last, 0);
});

test('a row correction above the reader shifts the anchor, one below does not', () => {
  const rows = new RowHeights(Array.from({ length: 400 }, () => 40));
  const anchor = snapshotRowAnchor(rows, 10005);
  assert.equal(anchor.row, 250);
  assert.equal(anchor.offset, 5);
  rows.accept(100, rows.heights[100] + 76);
  assert.equal(resolveRowAnchor(rows, anchor), 10005 + 76);
  rows.accept(300, rows.heights[300] + 90);
  assert.equal(resolveRowAnchor(rows, anchor), 10005 + 76);
  rows.accept(250, rows.heights[250] + 12);
  assert.equal(resolveRowAnchor(rows, anchor), 10005 + 76);
});

test('an upstream height correction changes absolute pixels but preserves key and offset', () => {
  const heights = new HeightIndex(catalog, 780, new Set());
  const top = heights.top(103) + 36;
  const anchor = snapshotAnchor(catalog, heights, top);
  heights.accept(1, heights.heights[1] + 76);
  assert.deepEqual(anchor, { ...catalog.identity, key: 'reading-104', offset: 36 });
  assert.equal(resolveAnchor(catalog, heights, anchor, 550).top, top + 76);
  assert.equal(resolveAnchor(catalog, heights, { ...anchor, edition: 'old' }, 550).ok, false);
});

test('pixel reserve contains the visible range and clamps a final page', () => {
  const heights = new HeightIndex(catalog, 720, new Set());
  const win = planWindow(heights, heights.top(60), 520, 700);
  assert.equal(win.firstVisible, 60);
  assert.ok(win.first < win.firstVisible);
  assert.ok(win.last > win.lastVisible);
  assert.ok(Math.abs(win.before + heights.top(win.last + 1) - heights.top(win.first) +
    win.after - heights.total) < 1e-8);
  assert.equal(pageTarget(heights, heights.total - 521, 520, 1), heights.total - 520);
});

test('history updates only on arrival and a new departure replaces the forward branch', () => {
  const trail = new ReadingTrail(2);
  const a = { ...catalog.identity, key: 'reading-1', offset: 5 };
  const b = { ...a, key: 'reading-90' };
  const c = { ...a, key: 'reading-150' };
  trail.depart(a, b);
  assert.equal(trail.arrive('back', b, c), false);
  assert.equal(trail.arrive('back', b, a), true);
  assert.deepEqual(trail.target('forward'), b);
  trail.depart(a, c);
  assert.equal(trail.target('forward'), null);
});

test('saved readings survive storage reload and retain edition checking', () => {
  const store = new Map();
  const storage = { getItem: key => store.get(key), setItem: (key, value) => store.set(key, value) };
  const model = new ReadingMarks(storage);
  const place = { ...catalog.identity, key: 'reading-4', offset: 17 };
  const saved = model.add(place, 'Reed edge');
  assert.ok(saved);
  const reopened = new ReadingMarks(storage);
  assert.deepEqual(reopened.list(catalog)[0].place, place);
  assert.equal(markEligibility({ place: { ...place, edition: 'old' } }, catalog).ok, false);
  assert.equal(reopened.remove(saved.id), true);
  assert.equal(new ReadingMarks(storage).list(catalog).length, 0);
});

test('metrics preserve interval order when the buffer wraps and separate frame and DOM limits', () => {
  const buffer = new SampleRing(3);
  [17, 16, 33, 52].forEach(gap => buffer.push({ gap }));
  assert.deepEqual(buffer.after(0).map(entry => entry.gap), [16, 33, 52]);
  const timing = summarizeWindow(buffer.after(0), [], 24);
  assert.deepEqual(timing.bands, { within: 1, late: 1, double: 1, paused: 0 });
  assert.equal(describeNumbers([2, 4, 6, 8]).median, 5);
  assert.equal(classifyStation([{ present: true, nodes: 18 }], timing, walkOptions()).status, 'over');
  assert.equal(classifyStation([{ present: false, nodes: 18 }], timing, walkOptions()).status, 'incomplete');
  assert.throws(() => walkOptions({ frames: 2 }));
});

test('height audit separates predictions from observations and finds a cold reading', () => {
  const heights = new HeightIndex(catalog, 720, new Set());
  heights.accept(0, heights.heights[0] + 16);
  const surface = { catalog, heights, expanded: new Set(), anchor: { key: 'reading-1' } };
  const audit = compileHeightAudit(surface);
  assert.equal(audit.all.measured, 1);
  assert.equal(audit.all.residuals.p95, 16);
  assert.equal(auditRows(audit, { measured: 'estimated' }).length, 239);
  assert.equal(auditNext(audit, {}).key, 'reading-2');
  heights.reset(620, surface.expanded);
  assert.equal(auditStatus(audit, surface), 'different width');
});

test('trace checkpoints follow real direction changes and reject mixed widths', () => {
  const anchor = { ...catalog.identity, key: 'reading-1', offset: 0 };
  const raw = [0, 60, 120, 60].map((top, index) => ({
    anchor, top, stamp: 17 * index, epoch: 1,
    keys: ['reading-1'], visibleKeys: ['reading-1'],
    mounted: 1, evicted: 0, changed: 0, reports: 1, nodes: 12, resident: 1, readCost: .2,
  }));
  const timing = { lost: false, intervals: { count: 3 } };
  const analysis = analyzeTrace(raw, timing);
  assert.equal(analysis.forwardPixels, 120);
  assert.equal(analysis.backwardPixels, 60);
  assert.equal(analysis.directions.length, 2);
  assert.equal(traceEligibility({ status: 'complete', timing, analysis }).ok, true);
  raw.at(-1).epoch++;
  assert.equal(traceEligibility({ status: 'complete', timing, analysis: analyzeTrace(raw, timing) }).ok, false);
});
