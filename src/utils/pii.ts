/// <reference lib="es2022.intl" />

export interface ReplacementSpan {
  start: number;
  end: number;
  replacement: string;
  priority: number;
}

export function normalizePiiSource(text: string): string {
  // Canonical reordering can be quadratic on long runs of out-of-order
  // marks. Half-width voiced marks also decompose to combining marks.
  const ordered = text.replace(/[\p{M}\uFF9E\uFF9F]{128,}/gu, (marks) => {
    const result: string[] = [];
    const run: string[] = [];
    for (const char of marks) {
      for (const mark of char.normalize('NFKD')) {
        // Only a starter (class zero) keeps these two marks of classes
        // 240 and 1 in descending order. Never sort across a starter.
        const probe = `\u0345${mark}\u0334`;
        if (probe.normalize('NFD') === probe) {
          result.push(run.sort(compareMarks).join(''), mark);
          run.length = 0;
        } else {
          run.push(mark);
        }
      }
    }
    result.push(run.sort(compareMarks).join(''));
    return result.join('');
  });
  return ordered.normalize('NFKC');

  // NFD on a pair of decomposed marks compares canonical combining
  // classes. Stable sorting preserves the original order for ties.
  function compareMarks(a: string, b: string) {
    if (a === b) return 0;
    if ((a + b).normalize('NFD') !== a + b) return 1;
    return (b + a).normalize('NFD') !== b + a ? -1 : 0;
  }
}

// Decomposition lengths add across code-point boundaries. There is no
// need to reorder a whole message to compute the offsets.
function decomposedLength(text: string) {
  if (text.length <= 128) return text.normalize('NFD').length;
  let length = 0;
  for (const [chunk] of text.matchAll(/.{1,128}/gsu)) length += chunk.normalize('NFD').length;
  return length;
}

export function normalizePii(text: string): string {
  return normalizePiiSource(text).replace(/\p{Default_Ignorable_Code_Point}/gu, '');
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
    const start = decomposedOffset + decomposedLength(normalized.slice(cursor, span.start));
    decomposedOffset = start + decomposedLength(normalized.slice(span.start, span.end));
    cursor = span.end;
    return { ...span, start, end: decomposedOffset };
  });

  const mapped: ReplacementSpan[] = [];
  let start = 0;
  let offset = 0;
  for (const { segment, index } of new Intl.Segmenter().segment(text)) {
    const end = offset + decomposedLength(normalizePii(segment));
    while (mapped.length < decomposed.length) {
      const span = decomposed[mapped.length];
      if (span.start >= end) break;
      if (span.start >= offset) start = index;
      if (span.end > end) break;
      // If an identifier crosses just one side of a paired isolate, mask
      // the other control as well. Preserve both when they wrap a label.
      let last = index + segment.length;
      if (
        text[last] === '\u2069' &&
        /[\u2066-\u2068][^\u2066-\u2069]*$/.test(text.slice(start, last))
      ) {
        last++;
      }
      if (
        /[\u2066-\u2068]/.test(text[start - 1]) &&
        /^[^\u2066-\u2069]*\u2069/.test(text.slice(start, last))
      ) {
        start--;
      }
      mapped.push({ ...span, start, end: last });
    }
    offset = end;
  }
  return offset === decomposedLength(normalized) ? mapped : undefined;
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

type Range = Pick<ReplacementSpan, 'start' | 'end'>;
type EmitMatch = (start: number, end: number, replacement: string, nested?: boolean) => void;

// A break inside the local part or domain may produce a crossing email.
// Both callers visit candidates from right to left. Keep the first isolated
// @ (or %40) at or after the candidate start without scanning its text.
export function isolatedLabelMatcher(text: string, emails: Range[]) {
  // Only alphabetic text outside an isolate can be treated as a label.
  // Record the start of each run once for all overlapping candidates.
  const letters = new Uint32Array(text.length + 1);
  for (let i = 0; i < text.length; i++) {
    letters[i + 1] = /[A-Za-z]/.test(text[i]) ? letters[i] : i + 1;
  }

  const markers: { start: number; end: number; address: Range }[] = [];
  const groups = new Map<number, Range>();
  let group: Range | undefined;
  for (const address of emails.sort((a, b) => a.start - b.start)) {
    // A crossing can stop inside another complete isolate. Associate each
    // address with the full group separated only by alphabetic labels.
    if (!group || letters[address.start] > group.end) {
      group = { start: letters[address.start], end: address.end };
    } else {
      group.end = Math.max(group.end, address.end);
    }
    groups.set(address.start, group);

    for (const mark of text.slice(address.start, address.end).matchAll(/@|%40/g)) {
      const start = address.start + mark.index;
      markers.push({ start, end: start + mark[0].length, address });
    }
  }
  markers.sort((a, b) => a.start - b.start);
  let next = markers.length;

  return (outer: Range, inner: Range | undefined, email: boolean): boolean => {
    const contains = inner && outer.start <= inner.start && outer.end >= inner.end;
    if (!email) {
      return !!contains && letters[inner.start] <= outer.start && letters[outer.end] <= inner.end;
    }
    let address = contains ? inner : undefined;
    if (!address) {
      while (next && markers[next - 1].start >= outer.start) next--;
      const marker = markers[next];
      if (!marker || marker.end > outer.end) return false;
      address = marker.address;
      // Keep the complete isolate itself, but drop a shorter reading
      // of its local part or domain even when there is no outside label.
      if (outer.start === address.start && outer.end === address.end) return false;
    }
    const covered = groups.get(address.start);
    return !!covered && covered.start <= outer.start && letters[outer.end] <= covered.end;
  };
}

// A longer detected literal elsewhere in the message can coincide with
// the label plus the isolated value. Recover the complete inner mapping
// before overlap selection, keeping matches that cross either edge.
function isolateMappings(
  text: string,
  normalized: string,
  spans: ReplacementSpan[],
  mappings: Record<string, string>,
  findMatches: (text: string) => ReplacementSpan[],
  alternatives: (text: string, emit: EmitMatch) => void
) {
  if (!/[\u2066-\u2068]/.test(text)) return spans;
  const raw = normalizePiiSource(text);
  const isolated = new Set<ReplacementSpan>();
  let cursor = 0;
  let end = 0;
  for (const match of raw.matchAll(/[\u2066-\u2068]([^\u2066-\u2069]+)\u2069/g)) {
    const start =
      end + raw.slice(cursor, match.index).replace(/\p{Default_Ignorable_Code_Point}/gu, '').length;
    const value = match[1].replace(/\p{Default_Ignorable_Code_Point}/gu, '');
    end = start + value.length;
    cursor = match.index + match[0].length;
    const replacement = mappings[value];
    if (value && typeof replacement === 'string') {
      isolated.add({ start, end, replacement, priority: 1 });
    }
  }
  if (!isolated.size) return spans;
  function filter(candidates: ReplacementSpan[], dropped?: ReplacementSpan[]) {
    const inside = new Map<string, ReplacementSpan>();
    const hasIsolatedLabel = isolatedLabelMatcher(
      normalized,
      [...isolated].filter((span) => span.replacement === '<EMAIL_ADDRESS>')
    );
    return [...isolated, ...candidates]
      .sort((a, b) => b.start - a.start || a.end - b.end)
      .filter((span) => {
        const email = span.replacement === '<EMAIL_ADDRESS>';
        const inner = inside.get(span.replacement);
        if (hasIsolatedLabel(span, inner, email)) {
          if (span.start !== inner?.start || span.end !== inner.end) dropped?.push(span);
          return false;
        }
        if (isolated.has(span)) inside.set(span.replacement, span);
        return true;
      });
  }
  const dropped: ReplacementSpan[] = [];
  const kept = filter(spans, dropped);
  if (!dropped.length) return kept;

  // Index each gap and each isolate by its end. A negative end marks
  // an isolate. A match crossing an edge cannot be recovered from a gap.
  const edges = new Int32Array(normalized.length);
  let previous = 0;
  for (const span of isolated) {
    edges.fill(span.start, previous, span.start);
    edges.fill(-span.end, span.start, span.end);
    previous = span.end;
  }
  edges.fill(normalized.length, previous);

  function crossings(start: number, end: number) {
    // Keep partial crossings even for the same entity. Avoid materializing
    // repeated matches wholly inside a protected value.
    alternatives(normalized.slice(start, end), (left, right, replacement) => {
      if (start + right <= Math.abs(edges[start + left])) return;
      kept.push({ start: start + left, end: start + right, replacement, priority: 1 });
    });
  }

  function replay(start: number, end: number) {
    crossings(start, end);
    let inside = start;
    for (let i = start; i < end; ) {
      const edge = edges[i];
      const next = Math.min(end, Math.abs(edge));
      if (edge > 0) {
        for (const match of findMatches(normalized.slice(i, next))) {
          match.start += i;
          match.end += i;
          kept.push(match);
        }
      } else {
        // A joined spelling can hide a shorter suffix ending at the same
        // position. Restart just inside the isolate to exclude that join.
        // Stop before the next isolate ends, so windows overlap at most twice.
        if (inside > start) crossings(inside, next - 1);
        inside = i + 1;
      }
      i = next;
    }
    if (inside > start && edges[end - 1] > 0) crossings(inside, end);
  }

  // The dropped spans are ordered right to left. Merge overlapping
  // joins so each interval is replayed only once.
  let { start, end: last } = dropped[dropped.length - 1];
  for (let i = dropped.length - 2; i >= 0; i--) {
    const span = dropped[i];
    if (span.start > last) {
      replay(start, last);
      start = span.start;
    }
    last = Math.max(last, span.end);
  }
  replay(start, last);
  // Reapply the same label rule to the recovered candidates.
  return filter(kept);
}

export function maskPii(text: string, normalized: string, spans: ReplacementSpan[]): string {
  if (!spans.length) return text;

  const accepted = selectSpans(normalized, spans);
  const mapped = sourceSpans(text, normalized, accepted);
  return renderMasks(mapped ? text : normalized, mapped ?? accepted);
}

function renderMasks(source: string, spans: ReplacementSpan[]) {
  const chunks: string[] = [];
  let cursor = 0;
  for (const span of spans) {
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

// Match client mappings even outside their original detection context.
export function piiMatcher(
  mappings: Record<string, string>
): (normalized: string, original?: string) => ReplacementSpan[] {
  return compilePiiMatcher(mappings).find;
}

// Keep folded encodings distinct from ordinary multiword entities without
// exposing extra data on the public detected_entities object.
export const foldedPii = new WeakMap<object, Record<string, string>>();

// Resolve offsets and paired direction controls on the same joined reading
// used for detection, before clipping each mask to the original text parts.
export function maskFoldedParts(
  parts: string[],
  mappings: Record<string, string>,
  findMatches: ReturnType<typeof piiMatcher>
) {
  const original = parts.join(' ');
  const readings = parts.map(normalizePii);
  const joined = readings.join(' ');
  const candidates = piiMatcher(mappings)(joined, original);
  // Keep independent per-part matches and the labels between them.
  for (const span of candidates) span.priority = 0;
  let start = 0;
  for (const [i, reading] of readings.entries()) {
    for (const span of findMatches(reading, parts[i])) {
      candidates.push({ ...span, start: start + span.start, end: start + span.end });
    }
    start += reading.length + 1;
  }

  const accepted = selectSpans(joined, candidates);
  const mapped = sourceSpans(original, joined, accepted);
  const spans = mapped ?? accepted;
  let offset = 0;
  let cursor = 0;
  return (mapped ? parts : readings).map((part) => {
    const local: ReplacementSpan[] = [];
    const end = offset + part.length;
    while (cursor < spans.length && spans[cursor].start < end) {
      const span = spans[cursor];
      if (span.end > offset && part.length) {
        local.push({
          ...span,
          start: Math.max(0, span.start - offset),
          end: Math.min(part.length, span.end - offset),
        });
      }
      if (span.end > end) break;
      cursor++;
    }
    offset = end + 1;
    return renderMasks(part, local);
  });
}

export type PiiCoverage = Range & { firstSpace: number; lastSpace: number };

// Clients join parts with spaces but mask each part separately. An outer
// mask can be split by a part boundary that leaves the inner value intact.
export function canSplitMask(outer: PiiCoverage, start: number, end: number) {
  return start > outer.firstSpace || end <= outer.lastSpace;
}

// Restore a covered literal only if another occurrence needs masking.
// Scan once per matcher pass without storing a span for every occurrence.
export function repeatedPiiLiterals(
  text: string,
  literals: ReadonlyMap<string, { starts: ReadonlySet<number> }>,
  spans: PiiCoverage[]
) {
  const mappings = Object.fromEntries(Array.from(literals.keys(), (value) => [value, value]));
  const repeated = new Set<string>();
  let index = 0;
  let previousEnd = 0;
  compilePiiMatcher(mappings, repeated).alternatives(text, (start, end, value) => {
    // Each direct search and the shared scan emit in end order. The first
    // span reaching that end has the earliest start, even for nested spans.
    if (end < previousEnd) index = 0;
    previousEnd = end;
    while (index < spans.length && spans[index].end < end) index++;
    const outer = spans[index];
    if (!outer || outer.start > start || canSplitMask(outer, start, end)) {
      if (!literals.get(value)?.starts.has(start)) repeated.add(value);
    }
  });
  return repeated;
}

// Build failure links once (Aho–Corasick) instead of rescanning the message
// for every distinct value. Use UTF-16 offsets throughout, as String.slice does.
function compilePiiMatcher(mappings: Record<string, string>, splitSuffixes?: Set<string>) {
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
  const matches = new Map<number, { length: number; replacement: string; other: number }>();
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
        // A shorter literal can survive a part boundary inside this key
        // even when the longest match crosses it. Walk its proper suffixes
        // once per distinct key, never once per occurrence in the message.
        if (splitSuffixes && suffix[child]) {
          const space = term.key.indexOf(' ');
          for (let state = suffix[child]; space >= 0 && state; state = suffix[state]) {
            const inner = matches.get(state);
            if (inner && term.key.length - inner.length > space)
              splitSuffixes.add(inner.replacement);
          }
        }
        // Jump past all shorter suffixes of the same entity in one step.
        const shorter = matches.get(suffix[child]);
        const other = shorter?.replacement === term.replacement ? shorter.other : suffix[child];
        matches.set(child, { length: term.key.length, replacement: term.replacement, other });
      } else {
        active[remaining++] = term;
      }
    }
    active.length = remaining;
  }

  function scan(text: string, emit: EmitMatch, includeOther = false) {
    for (const [key, replacement] of direct) {
      const alone = !includeOther && !terms.size && direct.length === 1;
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
      state = advance(state, text.charCodeAt(i));
      // Every shorter suffix ends at the same position. Defer it until
      // a crossing match displaces the longest eligible value.
      const hit = matches.has(state) ? state : suffix[state];
      if (!hit) continue;
      const match = matches.get(hit);
      if (match) emit(i + 1 - match.length, i + 1, match.replacement, !!suffix[hit]);
      if (includeOther && match?.other) {
        const other = matches.get(match.other);
        if (other) emit(i + 1 - other.length, i + 1, other.replacement);
      }
    }
  }

  const alternatives = (text: string, emit: EmitMatch) => scan(text, emit, true);

  // Keep a single longest match at either boundary. Shorter prefixes
  // and suffixes can win only when another match crosses the longer one.
  type Match = ReplacementSpan & { nested?: boolean };
  function longestMatches(text: string): Map<number, Match> {
    const starts = new Map<number, Match>();
    const ends = new Map<number, Match>();
    // Direct matches arrive longest first, before the shorter shared terms.
    // Index disjoint ranges once so a repeated interior value need not
    // allocate a span at every offset. A crossing can still trigger replay.
    const containers =
      direct.length && direct.length + terms.size > 1 ? new Uint32Array(text.length) : undefined;
    scan(text, (start, end, replacement, nested) => {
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

  function findMatches(text: string): ReplacementSpan[] {
    // The outer matches preserve the entire mask, including any exposed
    // tails. Only revisit a nested match within the gaps left by winners.
    const outer = longestMatches(text);
    const spans = Array.from(outer.values());
    if (!spans.some((span) => span.nested)) return spans;

    // Resolve ties together, longest first. A displaced match can hide
    // shorter alternatives, but only inside its still-uncovered portion.
    const buckets = new Map<number, Match[]>();
    let longest = 0;
    function enqueue(match: Match) {
      const length = match.end - match.start;
      longest = Math.max(longest, length);
      const bucket = buckets.get(length);
      if (bucket) bucket.push(match);
      else buckets.set(length, [match]);
    }
    for (const match of spans) enqueue(match);

    const winners: Match[] = [];
    const coverage = new Uint32Array(text.length);
    const revisited = new Set<number>();
    function revisit(start: number, end: number) {
      for (const match of longestMatches(text.slice(start, end)).values()) {
        match.start += start;
        match.end += start;
        const existing = outer.get(match.start);
        if (existing?.end === match.end) existing.nested ||= !!match.nested;
        else enqueue(match);
      }
    }

    for (let length = longest; length > 0 && buckets.size; length--) {
      const batch = buckets.get(length);
      if (!batch) continue;
      buckets.delete(length);
      batch.sort((a, b) => a.start - b.start);
      const displaced: Match[] = [];
      for (const span of batch) {
        // Any earlier winner is at least this long, so an overlap always
        // touches an endpoint. Store its index to skip it in constant time.
        if (coverage[span.start] || coverage[span.end - 1]) {
          if (span.nested) displaced.push(span);
          continue;
        }
        const index = winners.push(span);
        coverage.fill(index, span.start, span.end);
        if (outer.get(span.start)?.end !== span.end) spans.push(span);
      }

      // At a winner's edge, even a later, shorter loser can expose at
      // most length - 1 characters. Search that whole window once. Each
      // winner pays for at most its own length on each side, and winners
      // are disjoint. No other winner can fit entirely inside the window.
      for (const span of displaced) {
        const first = coverage[span.start];
        const last = coverage[span.end - 1];
        if (first && first === last) continue;
        const edge = first ? winners[first - 1].end : winners[last - 1].start;
        if (revisited.has(edge)) continue;
        revisited.add(edge);
        let start = first ? edge : Math.max(0, edge - length + 1);
        let end = first ? Math.min(text.length, edge + length - 1) : edge;
        if (coverage[start]) start = winners[coverage[start] - 1].end;
        if (coverage[end - 1]) end = winners[coverage[end - 1] - 1].start;
        if (start < end) revisit(start, end);
      }
    }
    return spans;
  }

  function find(normalized: string, original?: string) {
    const spans = findMatches(normalized);
    return original && spans.length
      ? isolateMappings(original, normalized, spans, mappings, findMatches, alternatives)
      : spans;
  }
  return { find, alternatives };
}
