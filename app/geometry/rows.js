import { PrefixSums, estimateTableRow, tableCellColumns } from './heights.js';

export function estimateTableRows(block, width) {
  const cellColumns = tableCellColumns(width, block.columns.length);
  return block.rows.map(row => estimateTableRow(row, cellColumns));
}

export class RowHeights {
  constructor(estimates) {
    this.epoch = 0;
    this.reset(estimates);
  }

  reset(estimates) {
    this.heights = Float64Array.from(estimates);
    this.known = new Uint8Array(this.heights.length);
    this.sums = new PrefixSums(this.heights);
    this.measured = 0;
    this.epoch++;
  }

  get total() {
    return this.sums.prefix(this.heights.length);
  }

  top(index) {
    const count = Math.min(Math.max(0, index), this.heights.length);
    return this.sums.prefix(Math.trunc(count));
  }

  locate(pixel) {
    return this.sums.containing(Math.max(0, pixel));
  }

  accept(index, height) {
    if (!Number.isInteger(index) || index < 0 || index >= this.heights.length) return null;
    if (!Number.isFinite(height) || height < 1) return null;
    const first = !this.known[index];
    const previous = this.heights[index];
    const delta = height - previous;
    if (first) {
      this.known[index] = 1;
      this.measured++;
    }
    if (!first && Math.abs(delta) < 0.015625) return null;
    this.heights[index] = height;
    this.sums.add(index, delta);
    return { index, first, previous, height, delta };
  }
}

function clamp(value, low, high) {
  return Math.max(low, Math.min(value, Math.max(low, high)));
}

// Rows between top and bottom (tbody-relative pixels) stay resident, plus a
// pixel reserve on each side. A table entirely outside the reserve keeps only
// the rows nearest the viewport, so continuous scrolling still finds them.
export function planRowWindow(rows, top, bottom, margin) {
  const total = rows.total;
  const pad = Math.max(0, margin);
  const low = clamp(top - pad, 0, total);
  const high = clamp(bottom + pad, 0, total);
  let first;
  let last;
  if (high > low) {
    first = rows.locate(low);
    last = rows.locate(high - .001);
  } else {
    const nearest = bottom + pad <= 0 ? Math.max(0, total - .001) : 0;
    first = last = rows.locate(nearest);
  }
  return {
    first,
    last,
    before: rows.top(first),
    after: Math.max(0, total - rows.top(last + 1)),
  };
}

// The row being read at the top of the viewport, with its pixel offset, so a
// later height correction can put it back where the reader left it.
export function snapshotRowAnchor(rows, visibleTop) {
  const pixel = clamp(visibleTop, 0, Math.max(0, rows.total - .001));
  const row = rows.locate(pixel);
  return { row, offset: pixel - rows.top(row) };
}

export function resolveRowAnchor(rows, anchor) {
  const height = rows.heights[anchor.row] ?? 0;
  return rows.top(anchor.row) + clamp(anchor.offset, 0, Math.max(0, height - .01));
}
