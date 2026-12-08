import assert from 'node:assert/strict';
import { access, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { serve } from '../scripts/serve.mjs';

const args = process.argv.slice(2);
const evidenceFile = args[0] === '--evidence' && args[1];
const candidates = [
  process.env.BROWSER_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean);
let executable;
for (const candidate of candidates) {
  try {
    await access(candidate);
    executable = candidate;
    break;
  } catch {}
}
if (!executable) throw new Error('Set BROWSER_PATH to installed Chromium, Chrome or Edge');

const server = await serve(0);
const evidence = {
  executable,
  url: server.url,
  cases: [],
};
let browser;
try {
  browser = await chromium.launch({
    executablePath: executable,
    headless: true,
    args: ['--disable-background-timer-throttling'],
  });
  evidence.version = browser.version();
  const page = await browser.newPage({ viewport: { width: 1390, height: 930 }, acceptDownloads: true });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: server.url });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => {
    if (response.status() >= 400) errors.push(response.status() + ' ' + response.url());
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  await page.goto(server.url);
  const status = text => page.waitForFunction(value => document.querySelector('#status').textContent.includes(value), text);
  const scrollTop = () => page.locator('#viewport').evaluate(node => node.scrollTop);
  const reading = key => page.locator('.reading[data-key="' + key + '"]');
  const box = key => reading(key).evaluate(node => {
    const viewport = document.querySelector('#viewport');
    const rect = node.getBoundingClientRect();
    return {
      top: rect.top - viewport.getBoundingClientRect().top,
      height: rect.height,
      viewport: viewport.clientHeight,
    };
  });
  const sample = async () => {
    await page.locator('#snapshot').click();
    return page.locator('#window-facts').evaluate(facts =>
      Object.fromEntries([...facts.querySelectorAll('dt')].map(node => [node.textContent, node.nextElementSibling.textContent])));
  };
  async function download(button) {
    const pending = page.waitForEvent('download');
    await page.locator(button).click();
    const result = await pending;
    const chunks = [];
    for await (const chunk of await result.createReadStream()) chunks.push(chunk);
    return JSON.parse(Buffer.concat(chunks));
  }

  await status('Opened Estuary Survey Field Manual');
  await page.waitForFunction(() => Number(document.querySelector('#window-facts dt:nth-last-of-type(2) + dd').textContent) > 0);
  const initial = await sample();
  const resident = await page.locator('.reading').count();
  assert.ok(resident > 2 && resident < 20);
  assert.ok(Number(initial['Observer deliveries']) > 0);
  const initialTop = await scrollTop();
  assert.equal(initialTop, 0);
  evidence.cases.push({ case: 'initial residency', resident, facts: initial });

  const selected = await reading('reading-1').locator('p').first().evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
    return node.textContent;
  });
  await page.locator('#copy-selection').click();
  await status('Copied ' + selected.length);
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), selected);
  await page.evaluate(() => window.getSelection().removeAllRanges());
  evidence.cases.push({ case: 'native selection copy', characters: selected.length });

  await page.locator('#chapter-list button').nth(7).click();
  await status('Arrived · Western Pools');
  const cold = await box('reading-141');
  assert.ok(Math.abs(cold.top) <= 2);
  assert.ok(await scrollTop() > 10000);
  assert.equal(await reading('reading-1').count(), 0);
  await page.locator('#back').click();
  await status('Arrived · Freshwater Gate');
  assert.ok(Math.abs((await box('reading-1')).top) <= 2);
  await page.locator('#forward').click();
  await status('Arrived · Western Pools');
  evidence.cases.push({ case: 'cold chapter and history', target: 'reading-141', box: cold, restoredTop: await scrollTop() });

  await page.locator('#back').click();
  await status('Arrived · Freshwater Gate');
  await page.locator('#page-down').click();
  await page.waitForFunction(() => document.querySelector('#viewport').scrollTop > 200);
  await page.locator('[data-pane="marks"]').click();
  await page.locator('#mark-label').fill('Reference point');
  await page.locator('#mark-form button').click();
  await status('Saved reading mark');
  const saved = await scrollTop();
  await page.reload();
  await status('Opened Estuary Survey Field Manual');
  await page.locator('[data-pane="marks"]').click();
  await page.getByRole('button', { name: 'Reference point' }).click();
  await status('Arrived · Freshwater Gate');
  const restored = await scrollTop();
  assert.ok(Math.abs(saved - restored) <= 2);
  await page.locator('#manual-file').setInputFiles(fileURLToPath(new URL('../app/samples/estuary-revised.json', import.meta.url)));
  await page.waitForFunction(() => document.querySelector('#edition').textContent === 'Edition 2026.2');
  await page.locator('[data-pane="marks"]').click();
  assert.equal(await page.getByRole('button', { name: 'Reference point' }).isDisabled(), true);
  evidence.cases.push({ case: 'saved position and edition guard', saved, restored, revisedDisabled: true });

  await page.reload();
  await status('Opened Estuary Survey Field Manual');
  await page.locator('[data-pane="find"]').click();
  await page.locator('#query').fill('Handover 4');
  await page.locator('#matches button').first().click();
  await status('Arrived · Freshwater Gate / Reference post');
  await reading('reading-4').locator('button').click();
  await page.waitForFunction(() => document.querySelector('[data-key="reading-4"] button')?.getAttribute('aria-expanded') === 'true');
  const expanded = await box('reading-4');
  await reading('reading-4').locator('button').click();
  const compact = await box('reading-4');
  assert.ok(expanded.height > compact.height + 100);
  await page.locator('#audit-open').click();
  assert.match(await page.locator('#audit-coverage').innerText(), /of 240 readings measured/);
  const audit = await download('#audit-export');
  assert.ok(audit.all.measured > 0);
  assert.equal(audit.all.count, 240);
  await page.locator('#audit-next-unknown').click();
  await status('Arrived ·');
  assert.equal(await page.locator('#height-audit').evaluate(node => node.open), false);
  evidence.cases.push({
    case: 'real note reflow and height audit',
    expanded: expanded.height,
    compact: compact.height,
    measured: audit.all.measured,
    absoluteResidualP95: audit.all.absolute.p95,
  });

  await page.setViewportSize({ width: 980, height: 930 });
  await page.waitForFunction(width => document.querySelector('#viewport').clientWidth < width, audit.width);
  await page.locator('#audit-open').click();
  if (!(await page.locator('#audit-heading').innerText()).includes('pass ' + (audit.epoch + 1))) {
    await page.waitForFunction(() => document.querySelector('#window-facts').textContent.includes('Content width'));
    await page.locator('#audit-refresh').click();
  }
  const narrow = await download('#audit-export');
  assert.ok(narrow.width < audit.width);
  assert.equal(narrow.epoch, audit.epoch + 1);
  await page.locator('#audit-close').click();
  await page.setViewportSize({ width: 1390, height: 930 });
  await page.waitForFunction(width => document.querySelector('#viewport').clientWidth === width, audit.width);
  evidence.cases.push({
    case: 'new width measurement pass',
    widths: [audit.width, narrow.width],
    epochs: [audit.epoch, narrow.epoch],
    narrowMeasured: narrow.all.measured,
  });

  await page.locator('#stations').fill('5');
  await page.locator('#frames').fill('10');
  await page.locator('#start-walk').click();
  await page.waitForFunction(() => document.querySelector('#walk-status').textContent.startsWith('complete ·'));
  const walk = await download('#export-walk');
  assert.equal(walk.stations.length, 5);
  const walkFacts = walk.stations.map(station => {
    assert.equal(station.move.ok, true);
    assert.ok(station.readings.every(reading => reading.present && reading.targetHeight > 0));
    assert.equal(station.readings.length, 10);
    assert.ok(station.timing.intervals.count >= 5);
    return {
      key: station.key,
      status: station.status,
      arrivalMs: station.move.elapsed,
      intervals: station.timing.intervals,
      nodes: Math.max(...station.readings.map(reading => reading.nodes)),
      resident: Math.max(...station.readings.map(reading => reading.resident)),
      layoutReadMaxMs: Math.max(...station.readings.map(reading => reading.layoutReadMs)),
      readings: station.readings,
    };
  });
  evidence.cases.push({ case: 'measured station walk', stations: walkFacts });
  evidence.environment = walk.environment;

  await page.locator('#page-up').click();
  await page.locator('#capture-duration').fill('2');
  await page.locator('#trace-start').click();
  for (const delta of [-650, -710, -590, 360, -430]) {
    await page.locator('#viewport').evaluate((node, pixels) => {
      node.scrollTop += pixels;
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, delta);
  }
  await page.waitForFunction(() => document.querySelector('#trace-result').hidden === false);
  const trace = await download('#trace-save');
  assert.equal(trace.eligibility.ok, true);
  assert.ok(trace.analysis.mounted > 0 && trace.analysis.evicted > 0);
  assert.ok(trace.analysis.backwardPixels > 1200);
  assert.ok(trace.timing.intervals.count > 10);
  const traceDone = await scrollTop();
  await page.locator('#trace-revisit').click();
  await page.waitForFunction(before =>
    Math.abs(document.querySelector('#viewport').scrollTop - before) > 500, traceDone);
  evidence.cases.push({
    case: 'scroll trace and checkpoint',
    samples: trace.analysis.samples,
    mounted: trace.analysis.mounted,
    evicted: trace.analysis.evicted,
    travel: trace.analysis.forwardPixels + trace.analysis.backwardPixels,
    nodePeak: trace.analysis.nodes.max,
    readCost: trace.analysis.readCosts,
    intervals: trace.timing.intervals,
    checkpoints: trace.analysis.peaks,
  });

  await page.locator('[data-pane="find"]').click();
  await page.locator('#kind').selectOption('table');
  await page.locator('#query').fill('T123 / 1500');
  await page.locator('#matches button').first().click();
  await status('Arrived · Clay Bank / Cross-section');
  const table = reading('reading-123');
  const residentRows = await table.locator('tbody tr[data-row]').count();
  assert.ok(residentRows > 4 && residentRows < 200, 'resident rows ' + residentRows);
  const tableDom = await table.evaluate(node => node.getElementsByTagName('*').length);
  assert.ok(tableDom < 1500, 'table DOM ' + tableDom);
  const tbodyHeight = await table.locator('tbody').evaluate(node => node.getBoundingClientRect().height);
  assert.ok(tbodyHeight > 80000, 'tbody extent ' + tbodyHeight);
  assert.equal(await table.locator('thead th').count(), 3);
  assert.equal(await table.evaluate(node => node.querySelector('table').getAttribute('aria-rowcount')), '2401');
  const columnDrift = await table.evaluate(node => {
    const head = node.querySelector('thead th').getBoundingClientRect();
    const cell = node.querySelector('tbody tr[data-row] td').getBoundingClientRect();
    return Math.abs(head.left - cell.left) + Math.abs(head.width - cell.width);
  });
  assert.ok(columnDrift < 1, 'column drift ' + columnDrift);
  evidence.cases.push({ case: 'long table window', residentRows, tableDom, tbodyHeight: Math.round(tbodyHeight), columnDrift });

  await page.locator('#viewport').evaluate(node => { node.scrollTop += 90000; });
  await page.waitForFunction(() => {
    const rows = [...document.querySelectorAll('[data-key="reading-123"] tbody tr[data-row]')];
    return rows.length > 4 && Number(rows[0].dataset.row) > 500;
  });
  const deepRows = await table.locator('tbody tr[data-row]').evaluateAll(nodes => nodes.map(node => Number(node.dataset.row)));
  for (let i = 1; i < deepRows.length; i++) assert.equal(deepRows[i], deepRows[i - 1] + 1);
  assert.match(await table.locator('tbody tr[data-row] td').first().textContent(), /^T123 \/ \d+$/);
  evidence.cases.push({ case: 'fast drag into table depth', firstRow: deepRows[0], residentRows: deepRows.length });

  const topRow = () => page.locator('#viewport').evaluate(() => {
    const frame = document.querySelector('#viewport').getBoundingClientRect();
    for (const row of document.querySelectorAll('[data-key="reading-123"] tbody tr[data-row]')) {
      const box = row.getBoundingClientRect();
      if (box.bottom > frame.top + 1) return row.dataset.row;
    }
    return null;
  });
  const kept = await topRow();
  for (let i = 0; i < 8; i++) {
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.equal(await topRow(), kept, 'row under the reader was swapped at frame ' + i);
  }
  evidence.cases.push({ case: 'reading row survives height corrections', row: kept });

  await page.locator('[data-pane="marks"]').click();
  await page.locator('#mark-label').fill('Deep table row');
  await page.locator('#mark-form button').click();
  await status('Saved reading mark');
  const savedDeep = await scrollTop();
  const savedRow = Number(await topRow());
  await page.reload();
  await status('Opened Estuary Survey Field Manual');
  await page.locator('[data-pane="marks"]').click();
  await page.getByRole('button', { name: 'Deep table row' }).click();
  await status('Arrived · Clay Bank / Cross-section');
  const restoredDeep = await scrollTop();
  assert.ok(Math.abs(savedDeep - restoredDeep) < 1500, savedDeep + ' vs ' + restoredDeep);
  const restoredRow = Number(await topRow());
  assert.ok(restoredRow > 500, 'restored row ' + restoredRow);
  assert.ok(Math.abs(restoredRow - savedRow) <= 30, savedRow + ' vs ' + restoredRow);
  evidence.cases.push({ case: 'mark restores a readable deep row', saved: savedDeep, restored: restoredDeep, savedRow, restoredRow });

  const supported = await cdp.send('Performance.getMetrics');
  evidence.chromiumMetrics = Object.fromEntries(supported.metrics
    .filter(item => ['Nodes', 'LayoutCount', 'RecalcStyleCount', 'LayoutDuration', 'RecalcStyleDuration', 'TaskDuration'].includes(item.name))
    .map(item => [item.name, item.value]));
  assert.ok(evidence.chromiumMetrics.LayoutCount > 0);
  assert.equal(errors.length, 0, errors.join('\n'));
  if (evidenceFile) await writeFile(evidenceFile, JSON.stringify(evidence, null, 2) + '\n');
  console.log('Chromium ' + evidence.version + ' · ' + evidence.cases.length + ' cases');
  for (const item of evidence.cases) console.log('ok · ' + item.case);
} finally {
  await browser?.close();
  await server.close();
}
