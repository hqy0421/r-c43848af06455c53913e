import { planRowWindow, snapshotRowAnchor, resolveRowAnchor } from '../geometry/rows.js';
import { BoxObserver } from './measurement.js';

function spacerRow(columns) {
  const row = document.createElement('tr');
  row.className = 'row-space';
  row.setAttribute('aria-hidden', 'true');
  const cell = document.createElement('td');
  cell.colSpan = columns;
  row.append(cell);
  return { row, cell };
}

// Keeps the rows of one table resident around the viewport. The header row
// and the column layout stay mounted; off-screen rows are replaced by two
// spacer rows that hold the scroll space the evicted rows still occupy.
export class TableWindow {
  constructor(block, article, viewport, rows, schedule) {
    this.block = block;
    this.article = article;
    this.viewport = viewport;
    this.rows = rows;
    this.schedule = schedule;
    this.table = article.querySelector('table');
    this.tbody = this.table.tBodies[0];
    this.nodes = new Map();
    this.counters = { mounted: 0, evicted: 0, changed: 0, corrections: 0 };
    this.observer = new BoxObserver(() => this.schedule('rows'));
    this.before = spacerRow(block.columns.length);
    this.after = spacerRow(block.columns.length);
    this.tbody.append(this.before.row, this.after.row);
    this.plan = null;
  }

  mountRow(index) {
    const node = document.createElement('tr');
    node.dataset.row = index;
    node.setAttribute('aria-rowindex', String(index + 2));
    if (index % 2) node.className = 'row-alt';
    let first = null;
    for (const value of this.block.rows[index]) {
      const cell = document.createElement('td');
      cell.textContent = value;
      if (!first) first = cell;
      node.append(cell);
    }
    this.nodes.set(index, node);
    this.observer.watch(first, index, this.rows.epoch);
    this.counters.mounted++;
    return node;
  }

  evictRow(index) {
    const node = this.nodes.get(index);
    this.observer.forget(node.firstElementChild);
    node.remove();
    this.nodes.delete(index);
    this.counters.evicted++;
  }

  reconcile(plan) {
    for (const index of this.nodes.keys()) {
      if (index < plan.first || index > plan.last) this.evictRow(index);
    }
    let cursor = this.before.row.nextElementSibling;
    for (let index = plan.first; index <= plan.last; index++) {
      const node = this.nodes.get(index) ?? this.mountRow(index);
      if (node !== cursor) this.tbody.insertBefore(node, cursor);
      cursor = node.nextElementSibling;
    }
    this.before.cell.style.height = plan.before + 'px';
    this.after.cell.style.height = plan.after + 'px';
    this.plan = plan;
  }

  // frameTop is the viewport's content top in client coordinates. Reads the
  // tbody box before mutating, so each commit costs one layout per table.
  update(frameTop, frameHeight, margin) {
    const rect = this.tbody.getBoundingClientRect();
    const top = frameTop - rect.top;
    const bottom = top + frameHeight;
    const samples = this.observer.take(this.rows.epoch);
    let anchor = null;
    if (samples.length && rect.bottom > frameTop && rect.top < frameTop + frameHeight) {
      anchor = snapshotRowAnchor(this.rows, top);
    }
    let changed = 0;
    for (const sample of samples) {
      if (this.rows.accept(sample.index, sample.height)) changed++;
    }
    this.counters.changed += changed;
    let shift = 0;
    if (anchor && changed) {
      const delta = resolveRowAnchor(this.rows, anchor) - top;
      if (Math.abs(delta) > .75) {
        this.viewport.scrollTop += delta;
        this.counters.corrections++;
        shift = delta;
      }
    }
    this.reconcile(planRowWindow(this.rows, top + shift, bottom + shift, margin));
  }

  // Locates the row holding an article-relative offset, for confirming that a
  // saved position inside the table is actually readable.
  probe(offsetInArticle) {
    const frame = this.viewport.getBoundingClientRect();
    const frameTop = frame.top + this.viewport.clientTop;
    const tbody = this.tbody.getBoundingClientRect();
    const start = tbody.top - this.article.getBoundingClientRect().top;
    if (offsetInArticle < start) return null;
    const y = Math.min(offsetInArticle - start, Math.max(0, this.rows.total - .001));
    const index = this.rows.locate(y);
    const top = tbody.top - frameTop + this.rows.top(index);
    const height = this.rows.heights[index];
    return {
      index,
      resident: this.nodes.has(index),
      measured: Boolean(this.rows.known[index]),
      overlap: Math.max(0, Math.min(top + height, this.viewport.clientHeight) - Math.max(top, 0)),
    };
  }

  stats() {
    return {
      key: this.block.id,
      rows: this.rows.heights.length,
      resident: this.nodes.size,
      measured: this.rows.measured,
      ...this.counters,
    };
  }

  dispose() {
    this.observer.close();
    this.nodes.clear();
  }
}
