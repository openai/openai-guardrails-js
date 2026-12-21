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

  // NFKC can compose adjacent graphemes (e.g. Hangul compatibility jamo).
  // Compare offsets in decomposed form, whose lengths add across boundaries.
  let cursor = 0;
  let decomposedOffset = 0;
  const decomposed = spans.map((span) => {
    const start = decomposedOffset + normalized.slice(cursor, span.start).normalize('NFD').length;
    decomposedOffset = start + normalized.slice(span.start, span.end).normalize('NFD').length;
    cursor = span.end;
    return { ...span, start, end: decomposedOffset };
  });

  const mapped: ReplacementSpan[] = [];
  let start = 0;
  let offset = 0;
  for (const { segment, index } of new Intl.Segmenter().segment(text)) {
    const end = offset + normalizePii(segment).normalize('NFD').length;
    while (mapped.length < decomposed.length) {
      const span = decomposed[mapped.length];
      if (span.start >= end) break;
      if (span.start >= offset) start = index;
      if (span.end > end) break;
      mapped.push({ ...span, start, end: index + segment.length });
    }
    offset = end;
  }
  return offset === normalized.normalize('NFD').length ? mapped : undefined;
}

function selectSpans(text: string, spans: ReplacementSpan[]): ReplacementSpan[] {
  if (spans.length < 2) return spans;

  spans.sort(
    (a, b) => b.priority - a.priority || b.end - b.start - (a.end - a.start) || a.start - b.start
  );

  const selected = 2;
  const tail = 1;
  const coverage = new Uint8Array(text.length);
  const accepted: ReplacementSpan[] = [];
  for (const span of spans) {
    // Equal-priority matches are processed longest first. A crossing
    // touches an endpoint even when the intersection is near the far end.
    if (coverage[span.start] === selected || coverage[span.end - 1] === selected) continue;
    const range = coverage.subarray(span.start, span.end);
    if (!range.includes(selected)) {
      accepted.push(span);
      range.fill(selected);
    }
  }

  // Hide tails of displaced matches without affecting which masks win.
  // A literal may overlap itself many times. Visit the union only once.
  if (accepted.length !== spans.length) {
    spans.sort((a, b) => a.start - b.start);
    let covered = 0;
    for (const span of spans) {
      for (let i = Math.max(span.start, covered); i < span.end; i++) coverage[i] ||= tail;
      covered = Math.max(covered, span.end);
    }
  }

  accepted.sort((a, b) => a.start - b.start);
  let cursor = 0;
  for (const span of accepted) {
    while (span.start > cursor && coverage[span.start - 1] === tail) span.start--;
    let end = span.end;
    while (coverage[end] === tail) end++;
    // A displaced match can straddle the whitespace between two masks.
    if (end > span.end && (coverage[end] !== selected || /\S/.test(text.slice(span.end, end)))) {
      span.end = end;
    }
    cursor = end;
  }

  return accepted;
}

// A longer detected literal elsewhere in the message can coincide with
// the label plus the isolated value. Recover the complete inner mapping
// before overlap selection, keeping every other entity's candidates.
function isolateMappings(text: string, spans: ReplacementSpan[], mappings: Record<string, string>) {
  if (!/[\u2066-\u2068]/.test(text)) return spans;
  const raw = text.normalize('NFKC');
  const isolated = new Set<ReplacementSpan>();
  let cursor = 0;
  let end = 0;
  for (const match of raw.matchAll(/[\u2066-\u2068]([^\u2066-\u2069]+)\u2069/g)) {
    const start = end + normalizePii(raw.slice(cursor, match.index)).length;
    const value = normalizePii(match[1]);
    end = start + value.length;
    cursor = match.index + match[0].length;
    const replacement = mappings[value];
    if (value && typeof replacement === 'string') {
      isolated.add({ start, end, replacement, priority: 1 });
    }
  }
  if (!isolated.size) return spans;
  const inside = new Map<string, number>();
  return [...isolated, ...spans]
    .sort((a, b) => b.start - a.start || a.end - b.end)
    .filter((span) => {
      if ((inside.get(span.replacement) ?? Infinity) <= span.end) return false;
      if (isolated.has(span)) inside.set(span.replacement, span.end);
      return true;
    });
}

export function maskPii(
  text: string,
  normalized: string,
  spans: ReplacementSpan[],
  mappings?: Record<string, string>
): string {
  if (!spans.length) return text;

  const accepted = selectSpans(
    normalized,
    mappings ? isolateMappings(text, spans, mappings) : spans
  );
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

// Use Knuth–Morris–Pratt for direct searches. Even a nonperiodic key can
// force a full comparison at almost every offset on a repetitive near miss.
function* literalPositions(text: string, key: string): Generator<number> {
  if (key.length > text.length) return;
  if (key.length === text.length) {
    if (key === text) yield 0;
    return;
  }

  const prefix = new Uint32Array(key.length);
  function advance(length: number, char: string): number {
    while (length && key[length] !== char) length = prefix[length - 1];
    return length + Number(key[length] === char);
  }
  for (let i = 1; i < key.length; i++) prefix[i] = advance(prefix[i - 1], key[i]);

  let length = 0;
  for (let i = 0; i < text.length; i++) {
    // Skip to a possible start when there is no partially matched prefix.
    if (!length && text[i] !== key[0]) {
      i = text.indexOf(key[0], i + 1);
      if (i === -1) return;
    }
    length = advance(length, text[i]);
    if (length === key.length) {
      yield i + 1 - length;
      // An overlapping occurrence can win if this one loses to another mask.
      length = prefix[length - 1];
    }
  }
}

// Match client mappings even outside their original detection context. Build
// failure links once (Aho–Corasick) instead of rescanning the message for
// every distinct value. Use UTF-16 offsets throughout, as String.slice does.
export function piiMatcher(mappings: Record<string, string>): (text: string) => ReplacementSpan[] {
  const terms = new Map<string, string>();
  for (const [value, replacement] of Object.entries(mappings)) {
    const key = normalizePii(value);
    if (key && !terms.has(key)) terms.set(key, replacement);
  }
  // Reserve direct searches for long outliers. Each must represent at
  // least an eighth of all keys by length, bounding the number of scans
  // even when many long keys start with a common character.
  let totalLength = 0;
  for (const key of terms.keys()) totalLength += key.length;
  const threshold = terms.size === 1 ? 0 : Math.max(8_192, totalLength / 8);
  const direct = Array.from(terms)
    .filter(([key]) => key.length >= threshold)
    .sort(([a], [b]) => b.length - a.length);
  for (const [key] of direct) terms.delete(key);

  // Adjacent sorted keys share their common prefix. Count the distinct
  // states to size the tables without reserving space per occurrence.
  let capacity = 1; // State zero is the root.
  let previous = '';
  for (const key of Array.from(terms.keys()).sort()) {
    let shared = 0;
    while (shared < previous.length && previous[shared] === key[shared]) shared++;
    capacity += key.length - shared;
    previous = key;
  }

  // Most states along a long address have a single child. Only additional
  // branches need a map entry keyed by state and UTF-16 code unit.
  const labels = new Uint16Array(capacity);
  const children = new Uint32Array(capacity);
  const branches = new Map<number, number>();
  const fallback = new Uint32Array(capacity);
  const suffix = new Uint32Array(capacity);
  const matches = new Map<number, { length: number; replacement: string }>();
  function transition(state: number, code: number): number {
    return labels[state] === code ? children[state] : (branches.get(state * 65536 + code) ?? 0);
  }
  function advance(state: number, code: number): number {
    let next = transition(state, code);
    while (state && !next) {
      state = fallback[state];
      next = transition(state, code);
    }
    return next;
  }

  // Process one depth at a time so every shorter suffix is already known.
  const active = Array.from(terms, ([key, replacement]) => ({ key, replacement, state: 0 }));
  let nextState = 1;
  for (let depth = 0; active.length; depth++) {
    let remaining = 0;
    for (const term of active) {
      const code = term.key.charCodeAt(depth);
      let child = transition(term.state, code);
      if (!child) {
        child = nextState++;
        if (!children[term.state]) {
          labels[term.state] = code;
          children[term.state] = child;
        } else {
          branches.set(term.state * 65536 + code, child);
        }
        const fail = term.state ? advance(fallback[term.state], code) : 0;
        fallback[child] = fail;
        suffix[child] = matches.has(fail) ? fail : suffix[fail];
      }
      term.state = child;
      if (depth + 1 === term.key.length) {
        matches.set(child, { length: term.key.length, replacement: term.replacement });
      } else {
        active[remaining++] = term;
      }
    }
    active.length = remaining;
  }

  function scan(
    text: string,
    gaps: Uint8Array | undefined,
    emit: (start: number, end: number, replacement: string, nested?: boolean) => void
  ) {
    for (const [key, replacement] of direct) {
      const alone = !terms.size && direct.length === 1;
      let end = 0;
      let tail = -1;
      for (const start of literalPositions(text, key)) {
        // Without a competing value the earliest occurrence always wins.
        // The furthest overlapping occurrence covers all displaced tails.
        if (alone && start < end) {
          tail = start;
          continue;
        }
        if (tail >= 0 && start > end) emit(tail, tail + key.length, replacement);
        tail = -1;
        end = start + key.length;
        emit(start, end, replacement);
      }
      if (tail >= 0) emit(tail, tail + key.length, replacement);
    }
    if (!terms.size) return;
    let state = 0;
    for (let i = 0; i < text.length; i++) {
      // On replay, a value crossing a settled position cannot win.
      if (gaps && gaps[i] !== pending) {
        state = 0;
        continue;
      }
      state = advance(state, text.charCodeAt(i));
      // Every shorter suffix ends at the same position. Defer it until
      // a crossing match displaces the longest eligible value.
      const hit = matches.has(state) ? state : suffix[state];
      if (!hit) continue;
      const match = matches.get(hit);
      if (match) emit(i + 1 - match.length, i + 1, match.replacement, !!suffix[hit]);
    }
  }

  // Keep a single longest match at either boundary. Shorter prefixes
  // and suffixes can win only when another match crosses the longer one.
  type Match = ReplacementSpan & { nested?: boolean };
  const selected = 1;
  const pending = 2;
  function longestMatches(text: string, gaps?: Uint8Array): Map<number, Match> {
    const starts = new Map<number, Match>();
    const ends = new Map<number, Match>();
    // Direct matches arrive longest first, before the shorter shared terms.
    // Index disjoint ranges once so a repeated interior value need not
    // allocate a span at every offset. A crossing can still trigger replay.
    const containers =
      direct.length && direct.length + terms.size > 1 ? new Uint32Array(text.length) : undefined;
    scan(text, gaps, (start, end, replacement, nested) => {
      if (gaps && (gaps[start] !== pending || gaps[end - 1] !== pending)) return;
      if (containers && containers[start] >= end) {
        const outer = ends.get(containers[start]);
        if (outer) {
          outer.nested = true;
          return;
        }
      }
      const suffix = ends.get(end);
      if (suffix && suffix.start <= start) {
        suffix.nested = true;
        return;
      }
      const prefix = starts.get(start);
      if (prefix && prefix.end >= end) {
        prefix.nested = true;
        return;
      }

      if (prefix) ends.delete(prefix.end);
      if (suffix) starts.delete(suffix.start);
      const longest = prefix ?? suffix;
      if (longest) {
        longest.nested = true;
        longest.start = start;
        longest.end = end;
        longest.replacement = replacement;
      }
      const match = longest ?? { start, end, replacement, priority: 1 };
      if (nested) match.nested = true;
      starts.set(start, match);
      ends.set(end, match);
      if (containers && end - start >= threshold && !containers[start] && !containers[end - 1]) {
        containers.fill(end, start, end);
      }
    });
    return starts;
  }

  return (text) => {
    // The outer matches preserve the entire mask, including any exposed
    // tails. Only revisit a nested match within the gaps left by winners.
    const outer = longestMatches(text);
    const spans = Array.from(outer.values());
    if (!spans.some((span) => span.nested)) return spans;

    let candidates = spans;
    while (candidates.length) {
      candidates.sort((a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start);
      const coverage = new Uint8Array(text.length);
      let revisit = false;
      // Hidden alternatives are strictly shorter. Settle all matches of
      // the same length together so a chain of crossings needs one pass.
      for (let i = 0; i < candidates.length; ) {
        const length = candidates[i].end - candidates[i].start;
        const displaced: Match[] = [];
        // Equal-length spans are sorted by start. Visit each portion of
        // a periodic run only once for pending and displaced alternatives.
        let pendingEnd = 0;
        do {
          const span = candidates[i++];
          const left = coverage[span.start];
          const right = coverage[span.end - 1];
          // Earlier matches are at least as long, so an overlap always
          // touches at least one endpoint.
          if (!left && !right) {
            coverage.fill(selected, span.start, span.end);
            if (outer.get(span.start)?.end !== span.end) spans.push(span);
          } else if (left !== selected && right !== selected) {
            // This entire match might still win. A later tie crossing it
            // must wait for the same unresolved alternative.
            coverage.fill(pending, Math.max(pendingEnd, span.start), span.end);
            pendingEnd = span.end;
          } else if (span.nested) {
            displaced.push(span);
          }
        } while (i < candidates.length && candidates[i].end - candidates[i].start === length);

        let displacedEnd = 0;
        for (const span of displaced) {
          // Defer choices crossing a gap until its nested alternatives
          // are known. Never reconsider a position with a settled winner.
          for (let j = Math.max(displacedEnd, span.start); j < span.end; j++) {
            if (!coverage[j]) {
              coverage[j] = pending;
              revisit = true;
            }
          }
          displacedEnd = span.end;
        }
      }
      if (!revisit) break;
      candidates = Array.from(longestMatches(text, coverage).values());
    }
    return spans;
  };
}
