/// <reference lib="es2022.intl" />

export interface ReplacementSpan {
  start: number;
  end: number;
  replacement: string;
  priority: number;
}

export function normalizePii(text: string): string {
  return text.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '');
}

// Keep the original text outside masks, including emoji joiners, variation selectors
// and compatibility characters. A match inside an expanded character covers it all.
function sourceSpans(
  text: string,
  normalized: string,
  spans: ReplacementSpan[]
): ReplacementSpan[] | undefined {
  if (text === normalized) return spans;

  const mapped: ReplacementSpan[] = [];
  let start = 0;
  let offset = 0;
  for (const { segment, index } of new Intl.Segmenter().segment(text)) {
    const chunk = normalizePii(segment);
    // Compatibility composition across graphemes can change the normalization.
    // In that case scrub the exact text we scanned, never use uncertain offsets.
    if (!normalized.startsWith(chunk, offset)) return;
    const end = offset + chunk.length;
    while (mapped.length < spans.length) {
      const span = spans[mapped.length];
      if (span.start >= end) break;
      if (span.start >= offset) start = index;
      if (span.end > end) break;
      mapped.push({ ...span, start, end: index + segment.length });
    }
    offset = end;
  }
  return offset === normalized.length ? mapped : undefined;
}

function selectSpans(length: number, spans: ReplacementSpan[]): ReplacementSpan[] {
  if (spans.length < 2) return spans;

  spans.sort(
    (a, b) => b.priority - a.priority || b.end - b.start - (a.end - a.start) || a.start - b.start
  );

  // Each detector pattern yields non-overlapping matches. Checking the covered
  // code units costs at most one pass per pattern, even for many coincident hits.
  const selected = 2;
  const tail = 1;
  const coverage = new Uint8Array(length);
  const accepted: ReplacementSpan[] = [];
  for (const span of spans) {
    const range = coverage.subarray(span.start, span.end);
    if (!range.includes(selected)) {
      accepted.push(span);
      range.fill(selected);
    } else {
      // A lower-priority match can extend beyond the winner. Hide its tails
      // without changing which placeholders win subsequent conflicts.
      for (let i = span.start; i < span.end; i++) coverage[i] ||= tail;
    }
  }

  accepted.sort((a, b) => a.start - b.start);
  let cursor = 0;
  for (const span of accepted) {
    while (span.start > cursor && coverage[span.start - 1] === tail) span.start--;
    while (coverage[span.end] === tail) span.end++;
    cursor = span.end;
  }

  return accepted;
}

export function maskPii(text: string, normalized: string, spans: ReplacementSpan[]): string {
  if (!spans.length) return text;

  const accepted = selectSpans(normalized.length, spans);
  const mapped = sourceSpans(text, normalized, accepted);
  const source = mapped ? text : normalized;
  const chunks: string[] = [];
  let cursor = 0;
  for (const span of mapped ?? accepted) {
    chunks.push(source.slice(cursor, span.start), span.replacement);
    cursor = span.end;
  }
  chunks.push(source.slice(cursor));
  return chunks.join('');
}
