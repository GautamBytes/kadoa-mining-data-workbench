import type { ExtractedCandidateRow } from '../../shared/types.js';
import { parseFilingHtmlTable, parseNumericKt } from './htmlTable.js';

export const REV1_CODE = `// rev1: Baseline Q2 positional parser (expects 4-column table)
export function parseAndrRev1(html: string): ExtractedCandidateRow[] {
  const table = parseFilingHtmlTable(html);
  if (table.headers.length !== 4 || table.headers[2] !== 'Contained Cu (kt)') {
    throw new Error(
      \`LAYOUT_DRIFT: Expected 4 columns with 'Contained Cu (kt)' at col 3, got \${table.headers.length} columns ('\${table.headers[2] ?? 'missing'}' at col 3)\`
    );
  }
  return table.rows.map((row) => ({
    asset: row.cells[0],
    period: row.periodAttr || row.cells[1],
    containedCuKt: parseNumericKt(row.cells[2]),
    sourceColumnIndex: 2,
    sourceColumnHeader: table.headers[2],
    tableRowNumber: row.rowNumber,
    basisText: '100% consolidated',
  }));
}`;

export function parseAndrRev1(html: string): ExtractedCandidateRow[] {
  const table = parseFilingHtmlTable(html);
  if (table.headers.length !== 4 || table.headers[2] !== 'Contained Cu (kt)') {
    throw new Error(
      `LAYOUT_DRIFT: Expected 4 columns with 'Contained Cu (kt)' at col 3, got ${table.headers.length} columns ('${table.headers[2] ?? 'missing'}' at col 3)`
    );
  }

  return table.rows.map((row) => ({
    asset: row.cells[0],
    period: row.periodAttr || row.cells[1],
    containedCuKt: parseNumericKt(row.cells[2]),
    sourceColumnIndex: 2,
    sourceColumnHeader: table.headers[2],
    tableRowNumber: row.rowNumber,
    basisText: '100% consolidated',
  }));
}
