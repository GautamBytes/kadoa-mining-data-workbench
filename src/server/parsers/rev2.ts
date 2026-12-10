import type { ExtractedCandidateRow } from '../../shared/types.js';
import { parseFilingHtmlTable, parseNumericKt } from './htmlTable.js';

export const REV2_CODE = `// rev2: Bad auto-repair candidate — relaxes 4-col guard but still reads col 3 (cells[2])
// Silently extracts 'Payable Cu (kt)' (178.0 kt) into containedCuKt while ordinary DQ checks pass.
export function parseAndrRev2(html: string): ExtractedCandidateRow[] {
  const table = parseFilingHtmlTable(html);
  if (table.headers.length < 4) {
    throw new Error(\`LAYOUT_ERROR: Expected at least 4 columns, got \${table.headers.length}\`);
  }
  const colIndex = 2; // BUG: Payable Cu (kt) was inserted at index 2 in Q3 layout
  return table.rows.map((row) => ({
    asset: row.cells[0],
    period: row.periodAttr || row.cells[1],
    containedCuKt: parseNumericKt(row.cells[colIndex]),
    sourceColumnIndex: colIndex,
    sourceColumnHeader: table.headers[colIndex],
    tableRowNumber: row.rowNumber,
    basisText: row.cells[4] || '100% consolidated',
  }));
}`;

export function parseAndrRev2(html: string): ExtractedCandidateRow[] {
  const table = parseFilingHtmlTable(html);
  if (table.headers.length < 4) {
    throw new Error(`LAYOUT_ERROR: Expected at least 4 columns, got ${table.headers.length}`);
  }

  const colIndex = 2;
  return table.rows.map((row) => ({
    asset: row.cells[0],
    period: row.periodAttr || row.cells[1],
    containedCuKt: parseNumericKt(row.cells[colIndex]),
    sourceColumnIndex: colIndex,
    sourceColumnHeader: table.headers[colIndex],
    tableRowNumber: row.rowNumber,
    basisText: row.cells[4] || '100% consolidated',
  }));
}
