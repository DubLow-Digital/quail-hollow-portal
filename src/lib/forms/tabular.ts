import { normalizeCell, officeColumns, type FormRow, type TableField } from './schema';

/**
 * Rows pasted from Excel (tab-separated) or read from a CSV file, matched to the columns
 * Quail Hollow fills in. Runs in the browser; the server cleans the result again with
 * cleanPrefill before saving it on the request.
 */

/** Splits CSV or TSV text into rows of cells. Quotes, doubled quotes and line breaks inside quotes are handled. */
export function parseDelimited(text: string, delimiter?: ',' | '\t'): string[][] {
  const src = text.replace(/^\uFEFF/, '');
  const firstLine = src.split(/\r?\n/, 1)[0] ?? '';
  const sep = delimiter ?? (firstLine.includes('\t') ? '\t' : ',');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell.trim() === '') {
      quoted = true;
      cell = '';
    } else if (ch === sep) {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell.trim());
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell.trim());
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c !== ''));
}

/** Lowercase letters and digits only, so "Check #" and "check" compare loosely. */
function key(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function headerMatches(cell: string, label: string, id: string): boolean {
  const c = key(cell);
  if (!c) return false;
  for (const candidate of [key(label), key(id)]) {
    if (!candidate) continue;
    if (c === candidate) return true;
    const [short, long] = c.length < candidate.length ? [c, candidate] : [candidate, c];
    if (short.length >= 3 && long.startsWith(short)) return true;
  }
  return false;
}

export interface TabularResult {
  rows: FormRow[];
  /** The first line was read as column names. */
  header: boolean;
  /** Column names in the header that did not match any column (ignored). */
  ignored: string[];
  /** Office columns that got no data. */
  missing: string[];
}

/**
 * Reads pasted or uploaded rows for one table. When the first line names the columns
 * (case and punctuation ignored, loose prefix match: "Check Number" matches "Check #"),
 * columns are matched by name; otherwise they are taken in order.
 */
export function rowsForTable(text: string, table: TableField): TabularResult {
  const cols = officeColumns(table);
  const grid = parseDelimited(text);
  if (grid.length === 0 || cols.length === 0)
    return { rows: [], header: false, ignored: [], missing: cols.map((c) => c.label) };

  const first = grid[0]!;
  const mapping: (string | null)[] = first.map(() => null);
  const used = new Set<string>();
  first.forEach((cell, i) => {
    const hit = cols.find((c) => !used.has(c.id) && headerMatches(cell, c.label, c.id));
    if (hit) {
      mapping[i] = hit.id;
      used.add(hit.id);
    }
  });
  const header = used.size > 0;
  const body = header ? grid.slice(1) : grid;
  if (!header) cols.forEach((c, i) => (mapping[i] = c.id));

  const rows: FormRow[] = [];
  for (const line of body) {
    const row: FormRow = {};
    for (const c of cols) row[c.id] = '';
    line.forEach((cell, i) => {
      const colId = mapping[i];
      const col = colId ? cols.find((c) => c.id === colId) : undefined;
      if (col) row[col.id] = normalizeCell(col.type, cell);
    });
    if (Object.values(row).some((v) => v !== '')) rows.push(row);
  }

  const filled = new Set(mapping.filter((m): m is string => m !== null));
  return {
    rows,
    header,
    ignored: header ? first.filter((cell, i) => cell && mapping[i] === null) : [],
    missing: cols.filter((c) => !filled.has(c.id)).map((c) => c.label),
  };
}
