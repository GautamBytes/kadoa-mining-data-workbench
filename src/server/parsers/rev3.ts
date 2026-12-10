import type { ExtractedCandidateRow } from '../../shared/types.js';
import { parseFilingHtmlTable, parseNumericKt } from './htmlTable.js';

export const REV3_CODE = `// rev3: Corrected repair — resolves 'Contained Cu (kt)' dynamically by semantic header match
export function parseAndrRev3(html: string): ExtractedCandidateRow[] {
  const table = parseFilingHtmlTable(html);
  const colIndex = table.headers.findIndex(
    (h) => h.trim().toLowerCase() === 'contained cu (kt)'
  );
  if (colIndex === -1) {
    throw new Error("SEMANTIC_HEADER_MISSING: Could not find 'Contained Cu (kt)' column");
  }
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

export function parseAndrRev3(html: string): ExtractedCandidateRow[] {
  const table = parseFilingHtmlTable(html);
  const colIndex = table.headers.findIndex(
    (h) => h.trim().toLowerCase() === 'contained cu (kt)'
  );
  if (colIndex === -1) {
    throw new Error("SEMANTIC_HEADER_MISSING: Could not find 'Contained Cu (kt)' column");
  }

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
