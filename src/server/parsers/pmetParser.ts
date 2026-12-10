import { parseFilingHtmlTable, parseNumericKt } from './htmlTable.js';

export interface ParsedPmetRow {
  asset: string;
  period: string;
  attributableContainedCuKt: number;
  sourceColumnHeader: string;
  tableRowNumber: number;
  basisText: string;
}

export function parsePmetFiling(html: string): ParsedPmetRow[] {
  const table = parseFilingHtmlTable(html);
  const colIndex = table.headers.findIndex((h) =>
    h.trim().toLowerCase().includes('attributable contained cu')
  );
  if (colIndex === -1) {
    throw new Error("PMET_HEADER_MISSING: Could not locate 'Attributable Contained Cu (kt)'");
  }

  return table.rows.map((row) => ({
    asset: row.cells[0],
    period: row.periodAttr || row.cells[1],
    attributableContainedCuKt: parseNumericKt(row.cells[colIndex]),
    sourceColumnHeader: table.headers[colIndex],
    tableRowNumber: row.rowNumber,
    basisText: row.cells[3] || '40% equity share',
  }));
}
