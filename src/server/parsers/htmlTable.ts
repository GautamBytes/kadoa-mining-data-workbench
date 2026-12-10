export interface ParsedHtmlTable {
  filingId: string;
  docRevision: string;
  issuerCode: string;
  publishedAt: string;
  layoutVariant: string;
  headers: string[];
  rows: Array<{
    rowNumber: number;
    periodAttr: string;
    cells: string[];
  }>;
  footnote: string;
}

function stripTags(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function readAttr(tag: string, name: string): string {
  const m = tag.match(new RegExp(`${name}="([^"]*)"`, 'i'));
  return m ? m[1] : '';
}

export function parseFilingHtmlTable(html: string): ParsedHtmlTable {
  const articleMatch = html.match(/<article\b[^>]*>/i);
  const articleTag = articleMatch ? articleMatch[0] : '';
  const tableMatch = html.match(/<table\b[^>]*>([\s\S]*?)<\/table>/i);
  if (!tableMatch) {
    throw new Error('PARSE_ERROR: No production table found in archived HTML');
  }

  const tableTagMatch = tableMatch[0].match(/<table\b[^>]*>/i);
  const tableTag = tableTagMatch ? tableTagMatch[0] : '';
  const tableInner = tableMatch[1];

  const theadMatch = tableInner.match(/<thead\b[^>]*>([\s\S]*?)<\/thead>/i);
  if (!theadMatch) {
    throw new Error('PARSE_ERROR: Missing <thead> in production table');
  }

  const headers = [...theadMatch[1].matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map((m) =>
    stripTags(m[1])
  );

  const tbodyMatch = tableInner.match(/<tbody\b[^>]*>([\s\S]*?)<\/tbody>/i);
  if (!tbodyMatch) {
    throw new Error('PARSE_ERROR: Missing <tbody> in production table');
  }

  const trMatches = [...tbodyMatch[1].matchAll(/<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi)];
  const rows = trMatches.map((m, idx) => {
    const attrs = m[1] ?? '';
    const cells = [...m[2].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((td) =>
      stripTags(td[1])
    );
    return {
      rowNumber: idx + 1,
      periodAttr: readAttr(attrs, 'data-period'),
      cells,
    };
  });

  const footnoteMatch = html.match(/<p\b[^>]*class="footnote"[^>]*>([\s\S]*?)<\/p>/i);

  return {
    filingId: readAttr(articleTag, 'data-filing-id'),
    docRevision: readAttr(articleTag, 'data-doc-revision'),
    issuerCode: readAttr(articleTag, 'data-issuer'),
    publishedAt: readAttr(articleTag, 'data-published-at'),
    layoutVariant: readAttr(tableTag, 'data-layout'),
    headers,
    rows,
    footnote: footnoteMatch ? stripTags(footnoteMatch[1]) : '',
  };
}

export function parseNumericKt(raw: string): number {
  const cleaned = raw.replace(/,/g, '').replace(/kt/gi, '').trim();
  const value = Number(cleaned);
  if (!Number.isFinite(value)) {
    throw new Error(`PARSE_NUMBER_ERROR: Cannot parse "${raw}" as kt`);
  }
  return value;
}
