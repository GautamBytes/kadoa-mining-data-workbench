import type { ExtractedCandidateRow, ParserRevisionId } from '../../shared/types.js';
import { parseAndrRev1, REV1_CODE } from './rev1.js';
import { parseAndrRev2, REV2_CODE } from './rev2.js';
import { parseAndrRev3, REV3_CODE } from './rev3.js';

export interface ParserRevisionSpec {
  revisionId: ParserRevisionId;
  label: string;
  description: string;
  code: string;
  diffFromRev1: string;
  run: (html: string) => ExtractedCandidateRow[];
}

const REV2_DIFF = `--- rev1.ts (baseline)
+++ rev2.ts (bad auto-repair candidate)
@@ -2,9 +2,9 @@
-  if (table.headers.length !== 4 || table.headers[2] !== 'Contained Cu (kt)') {
-    throw new Error('LAYOUT_DRIFT: Expected 4 columns...');
+  if (table.headers.length < 4) {
+    throw new Error('LAYOUT_ERROR: Expected at least 4 columns');
   }
+  const colIndex = 2; // BUG: reads Payable Cu (kt) after column insert
   return table.rows.map((row) => ({
     ...
-    containedCuKt: parseNumericKt(row.cells[2]),
-    sourceColumnHeader: table.headers[2],
+    containedCuKt: parseNumericKt(row.cells[colIndex]),
+    sourceColumnHeader: table.headers[colIndex],
   }));`;

const REV3_DIFF = `--- rev1.ts (baseline)
+++ rev3.ts (header-anchored repair)
@@ -2,9 +2,11 @@
-  if (table.headers.length !== 4 || table.headers[2] !== 'Contained Cu (kt)') {
-    throw new Error('LAYOUT_DRIFT: Expected 4 columns...');
+  const colIndex = table.headers.findIndex(
+    (h) => h.trim().toLowerCase() === 'contained cu (kt)'
+  );
+  if (colIndex === -1) {
+    throw new Error("SEMANTIC_HEADER_MISSING: Could not find 'Contained Cu (kt)'");
   }
   return table.rows.map((row) => ({
     ...
-    containedCuKt: parseNumericKt(row.cells[2]),
-    sourceColumnHeader: table.headers[2],
+    containedCuKt: parseNumericKt(row.cells[colIndex]),
+    sourceColumnHeader: table.headers[colIndex],
   }));`;

export const PARSER_REVISIONS: Record<ParserRevisionId, ParserRevisionSpec> = {
  rev1: {
    revisionId: 'rev1',
    label: 'rev1 · Baseline (Q2 positional)',
    description: 'Production baseline deployed for Q2 2026. Expects 4 columns with Contained Cu (kt) at col 3.',
    code: REV1_CODE,
    diffFromRev1: 'Baseline production revision (no diff).',
    run: parseAndrRev1,
  },
  rev2: {
    revisionId: 'rev2',
    label: 'rev2 · Bad Repair Candidate (positional drift)',
    description: 'Auto-repair relaxes column-count check but keeps cells[2], silently reading Payable Cu (178.0 kt).',
    code: REV2_CODE,
    diffFromRev1: REV2_DIFF,
    run: parseAndrRev2,
  },
  rev3: {
    revisionId: 'rev3',
    label: 'rev3 · Corrected Candidate (header-anchored)',
    description: 'Resolves Contained Cu (kt) dynamically by normalized header name across both Q2 and Q3 layouts.',
    code: REV3_CODE,
    diffFromRev1: REV3_DIFF,
    run: parseAndrRev3,
  },
};

export const PARSER_REVISION_LIST: ParserRevisionSpec[] = [
  PARSER_REVISIONS.rev1,
  PARSER_REVISIONS.rev2,
  PARSER_REVISIONS.rev3,
];
