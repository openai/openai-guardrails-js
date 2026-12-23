/**
 * URL detection and filtering guardrail.
 *
 * This guardrail provides robust URL validation with configuration
 * to prevent credential injection, typosquatting, and scheme-based attacks.
 */

import { z } from 'zod';
import { defaultSpecRegistry } from '../registry';
import type { CheckFn } from '../types';

const DEFAULT_PORTS: Record<string, number> = {
  http: 80,
  https: 443,
};

// Bound the total work of checking overlapping interpretations of a token.
const MAX_OVERLAPPING_URLS = 16;
const SCHEME_PREFIX_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:https?|ftp):[\\/]{2})/i;
// Use the same token boundaries for standalone, adjacent and control-bearing
// schemes. Punctuation such as a brace can start a URL's userinfo.
const URL_DELIMITERS = '\\s<>"';
const URL_PREFIX_RE = new RegExp(
  String.raw`(?<![a-z0-9+.-])[0-9+.-]*([a-z][a-z0-9+.-]*://|(?:https?|ftp):[\\/]{2}|(?<![0-9/])//(?=/*[^/${URL_DELIMITERS}])|data:|javascript:|vbscript:|mailto:)(?=[^${URL_DELIMITERS}])`,
  'gi'
);
const HOSTLESS_SCHEMES = new Set(['data', 'javascript', 'vbscript', 'mailto']);
const ASCII_URL_CONTROL_RE = /[\t\n\r]/;
// WHATWG removes TAB/LF/CR before parsing. Recognize these scheme prefixes
// before whitespace tokenization can discard part of the scheme. Match only
// the prefix: joining the following text could absorb ordinary prose or email.
const CONTROL_TOLERANT_SCHEME_RE = new RegExp(
  `(?<![a-z0-9+.-])[0-9+.-]*(${['http', 'https', 'ftp', ...HOSTLESS_SCHEMES]
    .map(
      (scheme) =>
        [...scheme, ':'].join('[\\t\\n\\r]*') +
        `(?=${HOSTLESS_SCHEMES.has(scheme) ? '' : '[\\\\/]{2}'}[^${URL_DELIMITERS}])`
    )
    .join('|')})`,
  'gi'
);
// A new link after punctuation can be wrapped in parentheses or quotes.
// Keep control-bearing prefixes visible to the separate ambiguity check.
const ADJACENT_SCHEME_SOURCE = `(?:${URL_PREFIX_RE.source}|${CONTROL_TOLERANT_SCHEME_RE.source})`;
// Start only at encoded ASCII whitespace. Include further whitespace and
// punctuation (literal or percent-encoded ASCII) up to the next word.
// Leave slashes for scheme-relative links and raw field delimiters intact.
const MAIL_SPACE_RE =
  /%(?:20|0[9a-d])(?:%(?:0[9a-d]|2[\da-e]|3[a-f]|40|5[b-f]|60|7[b-e])|(?![%/&<>"])[\p{P}\p{S}])*/giu;
const MAIL_QUOTES: Record<string, string> = {
  '"': '"',
  "'": "'",
  '<': '>',
  '(': ')',
  '[': ']',
  '{': '}',
  '`': '`',
};
const MAIL_PREFIX_RE = new RegExp(`^${ADJACENT_SCHEME_SOURCE}`, 'i');
type MailPrefix = { prefix?: string; end: number };
const BARE_IP_SOURCE = /(?:\d{1,3}\.){3}\d+/.source;
const BARE_IP_RE = new RegExp(`^${BARE_IP_SOURCE}$`);
const BARE_HOST_SOURCE = String.raw`(?:[a-z0-9][a-z0-9.-]*\.[a-z]{2,}|${BARE_IP_SOURCE})`;
const BARE_HOST_RE = new RegExp(`^${BARE_HOST_SOURCE}`, 'i');
// These characters can occur in a path. Resume looking for independent
// schemes here without truncating the token sent to the URL parser.
const URL_RESUME_RE = /[\\[\]{}|^`]/;
const BARE_SEPARATOR_RE = /[,;，、；。！？—'()[\]{}|^`]/;
const PATH_PART_END_RE = /[,\s<>"\\/:?#]/;
const BRACKETED_NAME_BOUNDARY_RE = new RegExp(
  `${PATH_PART_END_RE.source}|${BARE_SEPARATOR_RE.source}`
);
// This runs only on a scanned host, including its internationalized labels.
// A separator with more host text after it can also end a standalone IP.
const IP_BEFORE_HOST_RE = new RegExp(
  `(?:^|${BARE_SEPARATOR_RE.source})(${BARE_IP_SOURCE})(?=${BARE_SEPARATOR_RE.source}.)`,
  'g'
);
// A backslash can introduce another scheme, but a dotted name following
// one may be a filename in the current path.
const WRAPPED_HOST_PREFIX = `(?<![?#=&])${BARE_SEPARATOR_RE.source}`;
const WRAPPED_SCHEME_SOURCE = `(?:${WRAPPED_HOST_PREFIX}|\\\\)(?=${ADJACENT_SCHEME_SOURCE})`;
const URL_BOUNDARY_SOURCE =
  `(?<adjacent>[,;，、；。！？—](?=['(]*(?:${ADJACENT_SCHEME_SOURCE}|(?<bare>${BARE_HOST_SOURCE})))|` +
  `${WRAPPED_SCHEME_SOURCE}|${WRAPPED_HOST_PREFIX}(?=(?<wrappedBare>${BARE_HOST_SOURCE})))|` +
  `(?<delimiter>[${URL_DELIMITERS}])|${URL_RESUME_RE.source}|['()?#]`;
// A Markdown label can end before a bare destination with a port,
// query or fragment. Other wrapped names need a path of their own.
const BARE_PATH_END_RE = new RegExp(
  /[\s<>"{}|^`,;，、；。！？—]/.source +
    `|(?<=\\])\\((?=${BARE_HOST_SOURCE})` +
    `|${WRAPPED_SCHEME_SOURCE}|${WRAPPED_HOST_PREFIX}(?=${BARE_HOST_SOURCE}[\\\\/])`,
  'i'
);
const MAIL_PATH_END_RE = new RegExp(`&|${BARE_PATH_END_RE.source}`, 'i');

function normalizeAllowedSchemes(value: unknown): Set<string> {
  if (value === undefined || value === null) {
    return new Set(['https']);
  }

  let rawValues: unknown[];
  if (typeof value === 'string') {
    rawValues = [value];
  } else if (value instanceof Set) {
    rawValues = Array.from(value.values());
  } else if (Array.isArray(value)) {
    rawValues = value;
  } else {
    throw new Error('allowed_schemes must be a string, Set, or Array');
  }

  const normalized = new Set<string>();
  for (const entry of rawValues) {
    if (typeof entry !== 'string') {
      throw new Error('allowed_schemes entries must be strings');
    }
    let cleaned = entry.trim().toLowerCase();
    if (!cleaned) {
      continue;
    }
    if (cleaned.endsWith('://')) {
      cleaned = cleaned.slice(0, -3);
    }
    cleaned = cleaned.replace(/:+$/, '');
    if (cleaned) {
      normalized.add(cleaned);
    }
  }

  if (normalized.size === 0) {
    throw new Error('allowed_schemes must include at least one scheme');
  }

  return normalized;
}

/**
 * Configuration schema for URL filtering.
 */
export const UrlsConfig = z.object({
  /** Allowed URLs, domains, or IP addresses */
  url_allow_list: z.array(z.string()).default([]),
  /** Allowed URL schemes/protocols (default: HTTPS only for security) */
  allowed_schemes: z
    .preprocess((val) => normalizeAllowedSchemes(val), z.set(z.string()))
    .default(new Set(['https'])),
  /** Block URLs with userinfo (user:pass@domain) to prevent credential injection */
  block_userinfo: z.boolean().default(true),
  /** Allow subdomains of allowed domains (e.g. api.example.com if example.com is allowed) */
  allow_subdomains: z.boolean().default(false),
});

export type UrlsConfig = z.infer<typeof UrlsConfig>;

/**
 * Context requirements for the URLs guardrail.
 */
export const UrlsContext = z.any();

export type UrlsContext = z.infer<typeof UrlsContext>;

/**
 * Convert IPv4 address string to 32-bit integer for CIDR calculations.
 */
function ipToInt(ip: string): number | null {
  // WHATWG canonicalizes numeric IPv4 hosts. DNS labels such as "1e0"
  // can coerce to numbers, and bitwise operations coerce NaN to zero.
  if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(ip)) {
    return null;
  }
  const parts = ip.split('.').map(Number);
  if (parts.some((part) => part > 255)) {
    return null;
  }
  return (parts[0] << 24) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function precedingNonSpace(text: string, start: number): number {
  while (start > 0 && /\s/.test(text[start - 1])) start--;
  return start - 1;
}

// A quoted attribute can contain spaces and angle brackets. Look up the
// matching quote only for a value introduced by '='. Searches for the same
// quote cannot cross another opening quote, bounding the work per pass.
function quotedAttributeEnd(text: string, start: number): number | undefined {
  const opening = precedingNonSpace(text, start);
  const quote = text[opening];
  if ((quote !== '"' && quote !== "'") || text[precedingNonSpace(text, opening)] !== '=') {
    return undefined;
  }
  const closing = text.indexOf(quote, start);
  return closing < 0 ? undefined : closing;
}

// Track markup boundaries once for all three scans. Exclude autolinks
// and closed elements when looking for surrounding markup. Paired tags
// delimit text, while complete comments and void elements can stand alone.
function htmlBoundaries(text: string) {
  const boundaries = new Map<number, number>();
  const elements: { name: string; start: number; end: number; children: number[] }[] = [];
  const structured = /^\s*[[{]/.test(text);
  const voidTag = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i;
  const optionalEnd =
    /^(?:head|body|li|dt|dd|p|rt|rp|optgroup|option|colgroup|thead|tbody|tfoot|tr|td|th)$/;
  const fieldEnd = /"(?=\s*[:,}\]])/y;
  function endsField(index: number) {
    if (!structured || text[index] !== '"') return false;
    fieldEnd.lastIndex = index;
    if (!fieldEnd.test(text)) return false;
    let start = index;
    while (text[start - 1] === '\\') start--;
    return (index - start) % 2 === 0;
  }
  // Decide whether standalone markup ends a URL using only text between
  // tags. Slashes in <br/> and </strong> are not path continuations.
  // A tag can end a link on its own only when the markup is complete
  // and the token does not continue into another path segment.
  const complete = new Set<number>();
  function closeElements(parent: number) {
    for (let index = parent; index < elements.length; index++) {
      const element = elements[index];
      complete.add(element.start);
      boundaries.set(element.end, element.start);
      for (const child of element.children) boundaries.set(child, element.end);
    }
    elements.length = parent;
  }
  function endFragment() {
    let index = elements.length;
    while (index && optionalEnd.test(elements[index - 1].name)) index--;
    closeElements(index);
    elements.length = 0;
  }
  const paragraphBreak =
    /^(?:address|article|aside|blockquote|details|div|dl|fieldset|figcaption|figure|footer|form|h[1-6]|header|hgroup|hr|main|menu|nav|ol|p|pre|search|section|table|ul)$/;
  const terminated: number[] = [];
  const pending: number[] = [];
  let afterTag = 0;
  function finishStandalone() {
    for (const start of pending) terminated.push(start);
    pending.length = 0;
  }
  function checkContinuation(until: number) {
    if (!pending.length) return;
    const next = text.slice(afterTag, until);
    // Prose such as <strong>A/B testing</strong> can contain slashes.
    // Keep testing the text after the closing tag, and never discard
    // leading separators or a parent path segment inside the element.
    const prose =
      elements.length > 0 &&
      elements[elements.length - 1].start >= pending[0] &&
      !/^[\\/]|[\\/](?:\.|%2e){2}(?=[\\/?#]|$)/i.test(next.split(/[\s"]/, 1)[0]);
    const separator = (prose ? /[\s"\\]/ : /[\s"\\/]/).exec(next);
    // A following Markdown destination or wrapped URL owns its slashes.
    const label = /^!?\[.*?\]\(/.exec(next);
    let offset = label?.[0].length ?? 0;
    while (next[offset] === '<' || BARE_SEPARATOR_RE.test(next[offset])) offset++;
    // A later word or JSON field cannot continue this destination.
    const link = next.slice(offset).split(/[\s"]/, 1)[0];
    if (!separator && until < text.length) return;
    if (
      !separator ||
      !/[\\/]/.test(separator[0]) ||
      (structured && separator[0] === '\\' && /^[nrtf"]/.test(next.slice(separator.index + 1))) ||
      (label &&
        (link.lastIndexOf(')') > Math.max(link.lastIndexOf('/'), link.lastIndexOf('\\')) ||
          /^\s+(?:["'(]|\\")/.test(next.slice(offset + link.length)))) ||
      MAIL_PREFIX_RE.test(link) ||
      BARE_HOST_RE.test(link)
    ) {
      finishStandalone();
    } else {
      pending.length = 0;
    }
  }
  const tags = /<!--|<(\/?)([a-z][\w-]*)(?=\s|\/?>)|"|<([^<>"\s]+)>/gi;
  const delimiter = /[<>"']/g;
  for (let match = tags.exec(text); match; match = tags.exec(text)) {
    // Markup in a separate JSON value cannot surround the candidate.
    if (match[0] === '"') {
      if (endsField(match.index)) endFragment();
      continue;
    }
    // Treat a complete adjacent autolink like other standalone markup.
    // Its own URL is still checked independently by the ordinary scans.
    const autolink = match[3];
    if (autolink) {
      if (MAIL_PREFIX_RE.test(autolink) || BARE_HOST_RE.test(autolink)) {
        checkContinuation(match.index);
        afterTag = tags.lastIndex;
        pending.push(match.index);
        complete.add(match.index);
      }
      continue;
    }
    // Quotes can contain either angle bracket. Advance through the tag
    // once, including on a malformed attribute or a new opening bracket.
    const comment = match[0] === '<!--';
    delimiter.lastIndex = tags.lastIndex;
    let end: number | undefined;
    let quote: string | undefined;
    for (let part = delimiter.exec(text); part; part = delimiter.exec(text)) {
      // An unfinished tag or attribute cannot span JSON keys or values.
      if (endsField(part.index) || (!comment && !quote && part[0] === '<')) {
        tags.lastIndex = part.index;
        break;
      }
      tags.lastIndex = delimiter.lastIndex;
      if (comment) {
        if (!text.startsWith('-->', part.index - 2)) continue;
        end = part.index;
        break;
      }
      if (quote) {
        if (quote === part[0]) quote = undefined;
      } else if (part[0] === '>') {
        end = part.index;
        break;
      } else {
        quote = part[0];
      }
    }
    if (end === undefined) continue;
    const previous = elements[elements.length - 1];
    previous?.children.push(match.index);
    const name = match[2]?.toLowerCase();
    const isVoid = !match[1] && voidTag.test(name);
    checkContinuation(match.index);
    afterTag = end + 1;
    if (!match[1]) pending.push(match.index);
    if (comment || isVoid) complete.add(match.index);
    // A token cannot continue through whitespace or a quote in markup.
    if (pending.length && /[\s"]/.test(text.slice(match.index, end))) finishStandalone();
    if (comment) continue;
    // A new block can end a paragraph without an explicit closing tag.
    // Its opening is also a child boundary for the surrounding element.
    if (!match[1] && previous?.name === 'p' && paragraphBreak.test(name)) {
      closeElements(elements.length - 1);
      elements[elements.length - 1]?.children.push(match.index);
    }
    if (match[1]) {
      // A container can close children with optional end tags, such
      // as <ul><li>one<li>two</ul>. Consume each stack entry once,
      // but only trust the boundaries of a matched container.
      let parent = elements.length - 1;
      while (
        parent >= 0 &&
        elements[parent].name !== name &&
        optionalEnd.test(elements[parent].name)
      )
        parent--;
      if (elements[parent]?.name !== name) {
        elements.length = parent + 1;
        continue;
      }
      closeElements(parent);
      continue;
    }
    // Void elements have no closing tag. Other standalone tags need a
    // URL attribute so prose like "x<y then url=..." cannot end a link.
    if (
      isVoid ||
      (/^(?:a|audio|video|button|form|iframe|object|script|blockquote|q|del|ins|body|table|td|th|image|use)$/i.test(
        name
      ) &&
        /\s(?:href|src|action|formaction|poster|cite|data|background|longdesc|xlink:href)\s*=\s*[^\s<>"']+$/i.test(
          text.slice(match.index, end)
        ))
    ) {
      boundaries.set(end, match.index);
    }
    // A slash before '>' may be part of an unquoted URL attribute.
    const selfClosing =
      text[end - 1] === '/' &&
      (end - 1 === match.index + match[0].length || /[\s'"]/.test(text[end - 2]));
    if (selfClosing) complete.add(match.index);
    else if (!isVoid) elements.push({ name, start: match.index, end, children: [] });
  }
  checkContinuation(text.length);
  endFragment();
  // Standalone boundaries take priority over surrounding elements, even
  // for a quoted URL at the beginning of an HTML fragment or JSON value.
  for (const start of terminated) {
    if (complete.has(start)) boundaries.set(start, -1);
  }
  return boundaries;
}

// Angle brackets delimit links in prose but are also legal input to the
// WHATWG path parser. Check the uninterrupted path as well. Only call this
// under the same overlap budget as other full-token interpretations.
function scanAnglePath(
  text: string,
  start: number,
  host: number,
  end: number,
  boundaries: Map<number, number>,
  inLabel: boolean,
  kind: 'url' | 'mailField',
  mailLinks: ReadonlyMap<number, MailPrefix>
) {
  if (text[end] !== '<' && text[end] !== '>') return undefined;
  if (!/[\\/]/.test(text.slice(host, end))) return undefined;
  // A closing angle wrapper and the start of another Markdown label
  // separate links. Complete Markdown destinations have their own bounds.
  if (
    text[end] === '>' &&
    (text[start - 1] === '<' || (text.slice(start - 2, start) === '](' && text[end + 1] === '['))
  )
    return undefined;
  // Reuse the same matching wrappers for the complete path. When a
  // nested mail URL has its own wrapper, keep ampersands in the full
  // path even if the shorter mail-field interpretation ends earlier.
  return scanUrlBody(text, start, host, {
    kind,
    inLabel,
    angleBoundaries: boundaries,
    mailLinks,
  });
}

// A Markdown destination can cross text delimiters such as '>' or '"'.
// Pair parentheses once, even for many nested or unclosed ]( prefixes.
// ASCII whitespace separates the URL from its title. Unicode spaces
// inside a URL are encoded by Markdown renderers and remain part of it.
function markdownDestinationEnds(text: string): Map<number, number> {
  const ends = new Map<number, number>();
  if (!text.includes('](')) return ends;
  // In ](<...>) the angle brackets delimit the URL. Spaces and unmatched
  // parentheses inside them are content. Stop at the next unescaped angle
  // bracket so even failed matches cannot scan across another opener.
  for (const match of text.matchAll(
    /\]\([ \t\r\n]*<((?:[^<>\\\r\n]|\\[^\r\n])*)>(?=[ \t\r\n)])/g
  )) {
    const end = match.index + match[0].length - 1;
    ends.set(end - match[1].length, end);
  }
  // Store a URL start for ]( and a placeholder for ordinary parentheses.
  const stack: (number | undefined)[] = [];
  let delimiter = -1;
  for (const match of text.matchAll(/\]\([ \t\r\n]*|\\[()\\]|[()\s<>"]/g)) {
    const token = match[0];
    if (token.startsWith('](')) {
      // Leading whitespace is allowed only at the start of a destination.
      if (token.length > 2) stack.length = 0;
      stack.push(match.index + token.length);
    } else if (stack.length && token[0] !== '\\') {
      if (token === '(') {
        stack.push(undefined);
      } else if (/[<>"]/.test(token) || token.charCodeAt(0) > 0x7f) {
        delimiter = match.index;
      } else {
        const start = stack.pop();
        // Bare matches can also stop short at the host before a port or query.
        if (start !== undefined && (start < delimiter || BARE_HOST_RE.test(text.slice(start)))) {
          ends.set(start, match.index);
        }
        if (token !== ')') stack.length = 0;
      }
    }
  }
  return ends;
}

// Unlike a single quoted URL, a srcset contains separate URLs followed by
// optional descriptors. Share their boundaries across the scheme and bare
// host scans. Only trailing commas separate a URL from the next candidate.
function imageCandidateEnds(text: string) {
  const candidates = new Map<number, number>();
  const sources = new Map<number, number>();
  // A fallback image src can use the same filename. Its value still
  // follows the normal single-attribute checks, without descriptors.
  // Skip quoted values in one pass so an angle bracket in alt text
  // cannot end the tag before its src.
  const source = /<img(?=[\s/])|[\s/]src\s*=\s*(["'])[\t\n\f\r ]*|[<>"']/gi;
  let inImage = false;
  for (let match = source.exec(text); match; match = source.exec(text)) {
    const [token, quote] = match;
    if (token.startsWith('<') || token === '>') {
      inImage = token.length > 1;
      continue;
    }
    if (!inImage) continue;
    const start = source.lastIndex;
    let end = text.indexOf(quote ?? token, start);
    if (end < 0) continue;
    source.lastIndex = end + 1;
    if (!quote) continue;
    inImage = false;
    while (end > start && /[\t\n\f\r ]/.test(text[end - 1])) end--;
    if (end > start) sources.set(start, end);
  }

  const attribute = /(?:^|[\s/])(?:image)?srcset\s*=\s*(["'])/gi;
  for (let match = attribute.exec(text); match; match = attribute.exec(text)) {
    let cursor = attribute.lastIndex;
    const closing = text.indexOf(match[1], cursor);
    if (closing < 0) continue;
    // A stray opener in a comment or another attribute may have paired
    // with the real opening quote. Keep scanning after each opener.
    while (cursor < closing) {
      while (cursor < closing && /[,\t\n\f\r ]/.test(text[cursor])) cursor++;
      const start = cursor;
      while (cursor < closing && !/[\t\n\f\r ]/.test(text[cursor])) cursor++;
      let end = cursor;
      while (end > start && text[end - 1] === ',') end--;
      if (start < end) candidates.set(start, end);
      // If no separator was attached to the URL, skip its descriptor.
      if (end === cursor) {
        while (cursor < closing && text[cursor] !== ',') cursor++;
      }
    }
  }
  return { candidates, sources };
}

/**
 * Detect URLs in text using robust regex patterns.
 */
function detectUrls(text: string): { detectedUrls: string[]; overLimit: Set<string> } {
  // Pattern for cleaning trailing punctuation (] must be escaped)
  const PUNCTUATION_CLEANUP = /[.,;:!?)\\]]+$/;

  const detectedUrls: string[] = [];
  const overLimit = new Set<string>();
  const containedNames = new Set<number>();
  const images = imageCandidateEnds(text);
  const markdownEnds = markdownDestinationEnds(text);
  const boundaries = htmlBoundaries(text);

  // Match explicit and scheme-relative URLs before scanning bare hosts.
  // Keep bracketed IPv6 and backslashes for WHATWG parsing. Hostless
  // schemes can also start with an arbitrary bracketed payload.
  // Consume non-letter prefixes at token boundaries without retrying every
  // suffix of a long scheme-like token. The capture retains only the prefix.
  const schemePattern = new RegExp(`${URL_PREFIX_RE.source}|%`, 'gi');
  const mailLinks = new Map<number, MailPrefix>();
  const mailOpeners = new Map<number, string>();
  function outerMailCloser(opening: string) {
    for (const character of opening) {
      if (MAIL_QUOTES[character]) return MAIL_QUOTES[character];
    }
    return undefined;
  }
  // Remove only matching wrappers when checking an individual link. The
  // original combined path is still validated separately.
  function mailTarget(start: number, value: string) {
    const opening = mailOpeners.get(start);
    if (!opening) return value;
    // Keep the combined token, but also check the matching wrapper
    // before a new mail field or encoded whitespace followed by prose.
    const close = outerMailCloser(opening);
    if (close) {
      let depth = 0;
      for (const match of value.matchAll(/%[\da-f]{2}|[()'[\]{}>`]/gi)) {
        // A path can contain balanced delimiters before encoded spaces.
        // Compare delimiter characters only, retaining the original URL.
        const raw = match[0];
        const char =
          raw.length === 1 ? raw : String.fromCharCode(Number.parseInt(raw.slice(1), 16));
        if (char !== close) {
          if (MAIL_QUOTES[char] === close) depth++;
          continue;
        }
        if (depth > 0) {
          depth--;
          continue;
        }
        const end = match.index + raw.length;
        if (/^(?:&[^&=?#\s<>"]+=|%(?:20|0[9a-d]))/i.test(value.slice(end))) {
          detectedUrls.push(unwrapMailTarget(start, value.slice(0, end), opening));
          break;
        }
        // A symmetric quote inside a word can open a nested pair.
        if (MAIL_QUOTES[char] === close) depth++;
      }
    }
    return unwrapMailTarget(start, value, opening);
  }
  function unwrapMailTarget(start: number, value: string, opening: string) {
    let end = value.length;
    let outside = text[start + end];
    // A mail autolink's closing bracket cannot close an encoded inner wrapper.
    if (outside === '>' && boundaries.get(start + end) === -1) outside = '';
    for (let index = 0; index < opening.length; index++) {
      const close = MAIL_QUOTES[opening[index]];
      if (!close) continue;
      if (outside === close) {
        outside = '';
        continue;
      }
      if (value[end - 1] === close) {
        end--;
      } else if (
        value.slice(end - 3, end).toLowerCase() === `%${close.charCodeAt(0).toString(16)}`
      ) {
        end -= 3;
      } else {
        break;
      }
    }
    return value.slice(0, end);
  }
  const mailbox = /[\p{L}\p{M}\p{N}.!$%&'*+_~=-]+@[\p{L}\p{M}\p{N}._-]+/u;
  const mailRecipients = new RegExp(
    String.raw`^(?:${mailbox.source}(?:,${mailbox.source})*|[\p{L}\p{M}\p{N}._+-]+)`,
    'u'
  );
  // Encoded domains and IP literals need not match the reporting grammar.
  // Find the raw query marker before a fragment, path or token boundary.
  const mailQueryBoundary = /[?#\\/\s<>"]/g;
  // A link after punctuation might own the rest of its path, including
  // ampersands. Resume mail-field detection at the next raw &name= even
  // when the full link extends beyond it.
  const mailFields: { queryStart: number; start: number; end: number }[] = [];
  function recordMailLinks(queryStart: number, tail: string) {
    let wrapper: string | undefined;
    // Encoded ASCII whitespace can separate links in a mail field. Look
    // for a prefix from its actual start so the hex digits cannot become
    // part of a scheme or hostname or hide a scheme-relative URL.
    for (const space of tail.matchAll(MAIL_SPACE_RE)) {
      const index = queryStart + space.index;
      const after = index + space[0].length;
      const rest = text.slice(after);
      const next = MAIL_PREFIX_RE.exec(rest);
      if (next) {
        mailLinks.set(index, { prefix: next[1] ?? next[2], end: after + next[0].length });
      } else if (BARE_HOST_RE.test(rest) || /[<>"]/.test(text[after])) {
        mailLinks.set(index, { end: after });
      } else {
        continue;
      }
      // Decode only the recognized separator, never the URL itself.
      wrapper = space[0].length > 3 ? decodeURIComponent(space[0]) : undefined;
      if (wrapper) mailOpeners.set(after, wrapper);
    }
    return wrapper;
  }
  let queryEnd = 0;
  // A raw '>' also closes an autolink. The opening '<' inside a
  // mail field is always encoded, so look for its encoded closing pair.
  // A new mailto starts its own query. A separate link following
  // an angle also cannot supply a missing mail wrapper.
  const mailEnd = new RegExp(
    `([\\s"]|mailto:|(?:[<>]|${BARE_SEPARATOR_RE.source})(?=${ADJACENT_SCHEME_SOURCE}|${BARE_HOST_SOURCE}))|` +
      /(?:%[\da-f]{2}|[)'\]}`])(?=[>&]|%(?:20|0[9a-d]))/.source,
    'gi'
  );
  const segmentBreak = /[\s<>"]|mailto:/gi;
  // Each wrapper type scans forward independently so an unmatched
  // delimiter in the path cannot end a differently quoted destination.
  const mailEnds = new Map<string, RegExpExecArray | null>();
  function recordMailFields(start: number, queryStart: number, inLabel: boolean) {
    const body = scanUrlBody(text, start, queryStart, { kind: 'mailQuery', inLabel });
    queryEnd = body.tokenEnd;
    const fields = /&[^&=?#\s<>"]+=/g;
    const tail = text.slice(queryStart, queryEnd);
    let segment = tail;
    let wrapper = recordMailLinks(queryStart, segment);
    while (/[<>]/.test(text[queryEnd])) {
      // An angle inside a quoted target can precede the actual mail
      // autolink terminator. Share the bounded search for a matching
      // wrapper before the next mail field or closing angle.
      let end = queryEnd;
      const close = wrapper && outerMailCloser(wrapper);
      if (close) {
        const encoded = `%${close.charCodeAt(0).toString(16)}`;
        if (!segment.endsWith(close) && segment.slice(-3).toLowerCase() !== encoded) {
          let nextMailEnd = mailEnds.get(close);
          if (nextMailEnd === undefined || (nextMailEnd && nextMailEnd.index < end)) {
            mailEnd.lastIndex = end;
            do {
              nextMailEnd = mailEnd.exec(text);
            } while (
              nextMailEnd &&
              !nextMailEnd[1] &&
              ![close, encoded].includes(nextMailEnd[0].toLowerCase())
            );
            mailEnds.set(close, nextMailEnd);
          }
          if (nextMailEnd && !nextMailEnd[1]) {
            end = nextMailEnd.index + nextMailEnd[0].length;
          }
        }
      }
      // The original query scan stopped at an internal angle. Keep any
      // subsequent encoded link separators visible to both URL scans.
      if (end > queryEnd && (text[end] === '%' || /^&[^&=?#\s<>"]+=/.test(text.slice(end)))) {
        segmentBreak.lastIndex = end;
        const stop = segmentBreak.exec(text)?.index ?? text.length;
        segment = text.slice(end, stop);
        wrapper = recordMailLinks(end, segment);
        queryEnd = stop;
        continue;
      }
      if (text[start - 1] === '<' && text[end] === '>') boundaries.set(end, -1);
      break;
    }
    let from = queryStart;
    for (const adjacent of body.adjacentEnds) {
      if (adjacent < from) continue;
      mailFields.push({ queryStart, start: from, end: adjacent });
      fields.lastIndex = adjacent - queryStart;
      const next = fields.exec(tail);
      if (!next) return;
      from = queryStart + next.index;
    }
    // Only the original segment was parsed for mail fields. Later links
    // still need ordinary URL scanning through ambiguous ampersands.
    mailFields.push({ queryStart, start: from, end: body.tokenEnd });
  }
  // Each ordered pass through the text advances its own cursor.
  function mailCursor() {
    let index = 0;
    return (start: number): { kind: 'url' | 'mailField'; resume?: number; nextQuery?: number } => {
      while (index < mailFields.length && mailFields[index].end <= start) index++;
      const range = mailFields[index];
      if (!range) return { kind: 'url' };
      if (start < range.queryStart) return { kind: 'url', nextQuery: range.queryStart };
      return start < range.start ? { kind: 'url', resume: range.start } : { kind: 'mailField' };
    };
  }
  const schemeMail = mailCursor();
  // Track label openings outside each candidate, including labels such as
  // "[See https://example.test]". Each character is visited at most once.
  function labelCursor() {
    let depth = 0;
    let cursor = 0;
    return (start: number) => {
      for (; cursor < start; cursor++) {
        if (text[cursor] === '[') depth++;
        else if (text[cursor] === ']' && depth > 0) depth--;
      }
      return depth > 0;
    };
  }
  const schemeLabel = labelCursor();
  // Bound simultaneous full destinations independently in each scan.
  // Keep the reported URL as the rejection key, even if a mail wrapper
  // or an attribute changed it from the original span.
  type Overlap = { end: number; target: string; rejected?: boolean };
  function canCheckFull(active: Overlap[], start: number): boolean {
    for (let index = active.length - 1; index >= 0; index--) {
      if (active[index].end <= start) active.splice(index, 1);
    }
    if (active.length < MAX_OVERLAPPING_URLS) return true;
    if (!active[0].rejected) {
      overLimit.add(active[0].target);
      active[0].rejected = true;
    }
    return false;
  }
  const overlapping: Overlap[] = [];
  const schemeRanges: {
    start: number;
    schemeEnd: number;
    end: number;
    tokenEnd: number;
    reportEnd: number;
  }[] = [];
  for (let candidate = schemePattern.exec(text); candidate; candidate = schemePattern.exec(text)) {
    let prefix = candidate[1];
    if (candidate[0] === '%') {
      const next = mailLinks.get(candidate.index);
      if (!next?.prefix) continue;
      prefix = next.prefix;
      if (ASCII_URL_CONTROL_RE.test(prefix)) {
        detectedUrls.push(prefix);
        continue;
      }
      schemePattern.lastIndex = next.end;
    }
    // Exclude only the captured URL, leaving discarded prefixes available
    // for independent domain/IP validation.
    let end = schemePattern.lastIndex;
    let tokenEnd = end;
    let reportEnd = end;
    const start = end - prefix.length;
    const schemeEnd = prefix.startsWith('//') ? start : start + prefix.indexOf(':');
    const inLabel = schemeLabel(start);
    // Every scheme can overlap enclosing links, including a final mailto
    // whose recipients are read separately below.
    const checkFull = canCheckFull(overlapping, start);
    if (prefix.toLowerCase() === 'mailto:') {
      // Advance even on a miss so adjacent mailto: prefixes never repeat
      // the same search for a query.
      if (start >= queryEnd) {
        mailQueryBoundary.lastIndex = end;
        queryEnd = mailQueryBoundary.exec(text)?.index ?? text.length;
        if (text[queryEnd] === '?') recordMailFields(start, queryEnd, inLabel);
      }
    } else {
      // A nested URL can have its own ambiguous authority or path. Keep
      // checking complete destinations until the overlap limit, then block
      // the enclosing token and continue looking for individual links.
      const context = schemeMail(start);
      const body = scanUrlBody(text, start, end, {
        ...context,
        inLabel,
        checkFull,
        containedNames,
        images,
        mailLinks,
      });
      const { split } = body;
      const imageEnd = images.candidates.get(start);
      tokenEnd = Math.min(body.tokenEnd, imageEnd ?? text.length);
      const destinationEnd =
        imageEnd ??
        images.sources.get(start) ??
        quotedAttributeEnd(text, start) ??
        body.destinationEnd;
      if (destinationEnd !== undefined && destinationEnd < tokenEnd) {
        // A Markdown destination or quoted HTML attribute can end before
        // the rest of the token resolves to a different path.
        detectedUrls.push(text.slice(start, destinationEnd));
      }
      // A full destination can overlap later links whenever it extends
      // past the point where scanning resumes, regardless of its source.
      const markdownEnd = checkFull ? markdownEnds.get(start) : undefined;
      const continued =
        checkFull &&
        destinationEnd === undefined &&
        markdownEnd === undefined &&
        !HOSTLESS_SCHEMES.has(prefix.slice(0, -1).toLowerCase())
          ? scanAnglePath(
              text,
              start,
              end,
              tokenEnd,
              boundaries,
              inLabel,
              mailOpeners.has(start) ? 'url' : context.kind,
              mailLinks
            )
          : undefined;
      if (continued && continued.tokenEnd > tokenEnd)
        detectedUrls.push(mailTarget(start, text.slice(start, tokenEnd)));
      reportEnd = Math.max(continued?.tokenEnd ?? tokenEnd, destinationEnd ?? 0, markdownEnd ?? 0);
      end = split ?? tokenEnd;
      if (checkFull && reportEnd > end) {
        // A later mail field can change the host or canonical path. Check
        // the field's own destination as well as the full ambiguous link.
        if (context.resume !== undefined && context.resume < tokenEnd) {
          detectedUrls.push(mailTarget(start, text.slice(start, context.resume)));
        }
        const adjacentEnd = body.adjacentEnds[0] ?? continued?.adjacentEnds[0];
        const full = text.slice(start, reportEnd);
        overlapping.push({
          end: reportEnd,
          target: adjacentEnd === undefined ? mailTarget(start, full) : full,
        });
        if (adjacentEnd !== undefined) {
          detectedUrls.push(full);
          reportEnd = adjacentEnd;
          // A separator past an angle bracket extends the reported path,
          // never its ownership of independent bare hosts.
          tokenEnd = Math.min(tokenEnd, adjacentEnd);
        }
      }
      if (context.resume !== undefined) tokenEnd = Math.min(tokenEnd, context.resume);
      schemePattern.lastIndex = end;
    }
    schemeRanges.push({ start, schemeEnd, end, tokenEnd, reportEnd });
  }

  // Read mail recipients only up to the next scheme. A comma continues a
  // recipient list only before another mailbox. Keep query text in the
  // reported link, but leave it visible to the domain and control scans.
  for (const [index, range] of schemeRanges.entries()) {
    let end = range.reportEnd;
    if (end === range.schemeEnd + 1) {
      const tail = text.slice(end, schemeRanges[index + 1]?.start);
      const recipients = tail.match(mailRecipients)?.[0] ?? '';
      range.end += recipients.length;
      const query = tail.slice(recipients.length).match(/^\?[^\s<>"{}|\\^`[\]]*/)?.[0] ?? '';
      end = range.end + query.length;
    }
    const match = mailTarget(range.start, text.slice(range.start, end));
    if (match) {
      detectedUrls.push(match);
    }
  }

  const urlRanges: { start: number; end: number }[] = [...schemeRanges];

  // Preserve offsets while keeping the last hex digits of an encoded
  // separator out of the next bare hostname. Validate the original text.
  const bareText = mailLinks.size
    ? text.replace(MAIL_SPACE_RE, (space, index) =>
        mailLinks.has(index) ? ' '.repeat(space.length) : space
      )
    : text;

  // Scan bare domains and IPs only outside explicit URL tokens. Matches and
  // ranges are ordered, so each pass advances through the ranges just once.
  const barePatterns = [
    // Consume a failed hostname in one match instead of
    // retrying the same suffix at each hyphen or dot.
    /\b[a-z0-9](?:[a-z0-9.-]*\.[a-z]{2,}|(?<miss>[a-z0-9.-]*))/gi,
    new RegExp(`\\b(?<ip>${BARE_IP_SOURCE})`, 'g'),
  ];
  type ExtendedPath = { end: number; adjacentEnds: number[] };
  for (const pattern of barePatterns) {
    const bareOverlaps: Overlap[] = [];
    let rangeIndex = 0;
    const bareMail = mailCursor();
    const bareLabel = labelCursor();
    let continuationEnd = 0;
    let bareContinuationEnd = 0;
    let coveredEnd = 0;
    // A path outside a mail link can span the full token. Its cached end
    // cannot be reused for a bare URL inside a single mail field.
    const extendedPaths: { url?: ExtendedPath; mailField?: ExtendedPath } = {};
    for (let candidate = pattern.exec(bareText); candidate; candidate = pattern.exec(bareText)) {
      if (candidate.groups?.miss !== undefined) {
        continue;
      }
      while (rangeIndex < schemeRanges.length && schemeRanges[rangeIndex].end <= candidate.index) {
        continuationEnd = schemeRanges[rangeIndex].tokenEnd;
        rangeIndex++;
      }
      const range = schemeRanges[rangeIndex];
      if (range && range.start <= candidate.index) {
        continue;
      }
      // Scheme and control scans resume inside a URL, but a filename such
      // as images/logo.png is still part of its path. Keep bare targets
      // after a link separator visible, including inside overlapping paths.
      // A contained name belongs only to its own URL. A later mail query must
      // remain visible even when the full enclosing token includes it.
      const preceding = text[candidate.index - 1];
      const afterMailSpace = bareText[candidate.index - 1] !== preceding;
      if (
        !afterMailSpace &&
        (candidate.index < continuationEnd ||
          (candidate.index < bareContinuationEnd && preceding !== '\\')) &&
        (!BARE_SEPARATOR_RE.test(preceding) || containedNames.has(candidate.index))
      ) {
        continue;
      }
      let token = candidate[0];
      let end = pattern.lastIndex;
      if (candidate.groups?.ip) {
        // Only bare IPs need to consume continuing DNS labels. An IP inside
        // a mail recipient must leave the next address visible after Unicode
        // punctuation. Advance past each suffix once, including IDNA labels.
        const suffix =
          bareText.slice(end).match(/^(?:[\w.%-]|(?!\s)\P{ASCII})*(?::\d+)?/u)?.[0] ?? '';
        pattern.lastIndex += suffix.length;
        const trailing =
          (pattern.lastIndex === text.length || /\s/.test(bareText[pattern.lastIndex])) &&
          /^[，、；。！？]+$/.test(suffix);
        if (!trailing) {
          token += suffix;
          end = pattern.lastIndex;
          // Unicode punctuation may belong to a DNS name or separate bare
          // hosts. Check each preceding IP as well as the complete name.
          for (const adjacent of token.matchAll(IP_BEFORE_HOST_RE)) {
            detectedUrls.push(adjacent[1]);
          }
        }
      }
      // A prefixed dotted scheme can look like a bare domain. Exclude that
      // fragment, but retain an independent IP preceding an adjacent scheme.
      if (range && range.start < end && end <= range.schemeEnd) {
        if (!candidate.groups?.ip) {
          continue;
        }
        token = candidate.groups.ip;
        end = candidate.index + token.length;
      }
      // Only consume paths for standalone hosts. A domain-like path segment
      // inside an explicit URL must not swallow the next independent link.
      const { kind, resume, nextQuery } = bareMail(candidate.index);
      const inMailQuery = kind === 'mailField';
      const hostEnd = end;
      if (text[end] === '/') {
        const pathEnd = bareText
          .slice(end, resume)
          .search(inMailQuery ? MAIL_PATH_END_RE : BARE_PATH_END_RE);
        end = pathEnd === -1 ? (resume ?? text.length) : end + pathEnd;
        pattern.lastIndex = end;
        token += text.slice(hostEnd, end);
        // Preserve the enclosing bare link for path<https://... without a
        // closing angle bracket. Keep the scanner at the delimiter.
        if (
          text[end] === '<' &&
          range?.start === end + 1 &&
          (range.tokenEnd === text.length || /\s/.test(text[range.tokenEnd]))
        ) {
          token = text.slice(candidate.index, range.tokenEnd);
        }
      }
      // mailTarget removes the matching bracket without consuming a
      // preceding path character, such as the second dot in /..].
      let match = mailOpeners.has(candidate.index) ? token : token.replace(PUNCTUATION_CLEANUP, '');
      let extendedPath: ExtendedPath | undefined;
      let combined = false;
      // Resolve the same complete path as an explicit URL. Find its end
      // once and bound the number of overlapping suffixes we validate.
      if (
        text[end] === '\\' ||
        (end > hostEnd &&
          (end === resume || mailLinks.has(end) || BARE_SEPARATOR_RE.test(text[end])))
      ) {
        extendedPath = extendedPaths[kind];
        if (!extendedPath || end >= extendedPath.end) {
          const body = scanUrlBody(text, candidate.index, hostEnd, {
            kind,
            containedNames,
            images,
            mailLinks,
          });
          extendedPath = {
            end: body.tokenEnd,
            adjacentEnds: body.adjacentEnds,
          };
          extendedPaths[kind] = extendedPath;
        }
        // The next scheme controls its own containment, including mail queries.
        bareContinuationEnd = Math.min(
          extendedPath.end,
          range?.start ?? text.length,
          resume ?? text.length
        );
      }
      // An ordinary last link can still overlap all the preceding paths.
      const checkFull = canCheckFull(bareOverlaps, candidate.index);
      if (checkFull && extendedPath) {
        match = text.slice(candidate.index, extendedPath.end);
        if (resume !== undefined && resume < extendedPath.end) {
          detectedUrls.push(mailTarget(candidate.index, text.slice(candidate.index, resume)));
        }
        const adjacentEnd = extendedPath.adjacentEnds.find((index) => index > hostEnd);
        if (adjacentEnd !== undefined) {
          combined = true;
          detectedUrls.push(mailTarget(candidate.index, text.slice(candidate.index, adjacentEnd)));
        }
      }
      if (match) {
        const imageEnd = images.candidates.get(candidate.index);
        const destinationEnd =
          imageEnd ??
          images.sources.get(candidate.index) ??
          quotedAttributeEnd(text, candidate.index) ??
          (checkFull ? markdownEnds.get(candidate.index) : undefined);
        if (destinationEnd !== undefined) {
          const value = text.slice(candidate.index, destinationEnd);
          if (imageEnd === undefined && value.length + 1 < match.length) {
            detectedUrls.push(value);
          } else {
            match = value;
          }
        }
        const target = combined ? match : mailTarget(candidate.index, match);
        detectedUrls.push(target);
        const reportEnd = Math.max(extendedPath?.end ?? 0, candidate.index + match.length);
        const continued =
          checkFull && destinationEnd === undefined
            ? scanAnglePath(
                text,
                candidate.index,
                hostEnd,
                extendedPath?.end ?? end,
                boundaries,
                bareLabel(candidate.index),
                mailOpeners.has(candidate.index) ? 'url' : kind,
                mailLinks
              )
            : undefined;
        if (continued && continued.tokenEnd > reportEnd) {
          const first = continued.adjacentEnds[0];
          if (first > reportEnd)
            detectedUrls.push(mailTarget(candidate.index, text.slice(candidate.index, first)));
          const full = text.slice(candidate.index, continued.tokenEnd);
          const destination = first === undefined ? mailTarget(candidate.index, full) : full;
          detectedUrls.push(destination);
          bareOverlaps.push({ end: continued.tokenEnd, target: destination });
        } else if (checkFull && reportEnd > pattern.lastIndex) {
          bareOverlaps.push({ end: reportEnd, target });
        }
        if (candidate.index >= coveredEnd) {
          // Extend containment only, leaving extraction and validation unchanged.
          // Scan each token's query/fragment or port tail once per bare pattern,
          // even when the same token contains further domain-like matches.
          const tailPattern = inMailQuery
            ? /^(?:[?#]|:\d+(?=[/?#]))[^\s<>"{}|^`&]*/
            : /^(?:[?#]|:\d+(?=[/?#]))[^\s<>"{}|^`]*/;
          // A bare name in a partially recognized recipient cannot own
          // the mail query or hide control-bearing schemes in its fields.
          const tail = bareText.slice(end, resume ?? nextQuery).match(tailPattern);
          coveredEnd = end + (tail?.[0].length ?? 0);
          urlRanges.push({ start: candidate.index, end: coveredEnd });
        }
      }
    }
  }

  if (ASCII_URL_CONTROL_RE.test(text)) {
    urlRanges.sort((left, right) => left.start - right.start);
    let rangeIndex = 0;
    for (const candidate of text.matchAll(CONTROL_TOLERANT_SCHEME_RE)) {
      const prefix = candidate[1];
      const start = candidate.index + candidate[0].length - prefix.length;
      while (rangeIndex < urlRanges.length && urlRanges[rangeIndex].end <= start) {
        rangeIndex++;
      }
      // A prefix starting inside an existing URL belongs to that URL, even
      // when its control character extends beyond the whitespace token boundary.
      // Compare the entire match: a leading numeric/dotted prefix can itself
      // resemble a bare domain, but does not make this scheme nested URL content.
      const range = urlRanges[rangeIndex];
      if (range && range.start < candidate.index) {
        continue;
      }
      if (ASCII_URL_CONTROL_RE.test(prefix)) {
        detectedUrls.push(prefix);
      }
    }
  }

  return { detectedUrls: [...new Set(detectedUrls)], overLimit };
}

// Only close delimiters opened outside the URL. Balanced brackets in an
// IPv6 host or path, and parentheses in a Markdown destination, are content.
function scanUrlBody(
  text: string,
  start: number,
  contentStart: number,
  options: {
    kind: 'url' | 'mailQuery' | 'mailField';
    resume?: number;
    inLabel?: boolean;
    angleBoundaries?: ReadonlyMap<number, number>;
    checkFull?: boolean;
    containedNames?: Set<number>;
    images?: ReturnType<typeof imageCandidateEnds>;
    mailLinks?: ReadonlyMap<number, MailPrefix>;
  }
): {
  split: number | undefined;
  tokenEnd: number;
  destinationEnd: number | undefined;
  adjacentEnds: number[];
} {
  const { kind, resume, inLabel = false, checkFull = true, containedNames, images } = options;
  const imageEnd = images?.candidates.get(start) ?? images?.sources.get(start);
  const encodedBreak = options.mailLinks?.size ? '%|' : '';
  const fieldBreak = kind === 'mailField' || resume !== undefined ? '&|' : '';
  const boundary = new RegExp(`${encodedBreak}${fieldBreak}${URL_BOUNDARY_SOURCE}`, 'gi');
  // Skip only the bracketed IP, including any embedded dotted IPv4.
  // Potential userinfo before it can contain independent links.
  const ipLiteral = /^(?:[^\s<>"{}|^`/\\?#[\]]*@)?(\[[a-f0-9:.]+\])/i;
  const hostless = text[contentStart - 1] === ':' && kind !== 'mailQuery';
  const authority = hostless ? null : ipLiteral.exec(text.slice(contentStart));
  const literalEnd = contentStart + (authority?.[0].length ?? 0);
  const literalStart = authority ? literalEnd - authority[1].length : undefined;
  boundary.lastIndex = contentStart;
  const opening = precedingNonSpace(text, start);
  const opener = text[opening];
  // A label outside a quoted or angle-delimited destination cannot close
  // that destination. Otherwise a closing wrapper must also end the token
  // or introduce another link, never discard a continuing path.
  const label = inLabel && !/["'<`(=]/.test(opener);
  const afterWrapper =
    /^(?:[\s<>"()[\]]|[,;.!?，、；。！？—](?=$|\s|!?\[)|:?(?:[a-z][a-z0-9+.-]*:|\/\/))/i;
  // A matching delimiter can also be part of a path or authority. Only
  // close it at the end of a token or before another link in a list.
  const afterDelimiter = new RegExp(
    /[)\],;.!?，、；。！？—]*(?:$|[\s<>"])|\/>/.source +
      `|[,;，、；。！？—](?='?${URL_PREFIX_RE.source})`,
    'iy'
  );
  let brackets = 0;
  let inQuery = false;
  const field = /\[[\w.-]*\]/y;
  let fieldsEnd = 0;
  let authorityCursor = contentStart;
  let pathCursor = contentStart;
  let inSlashPath = false;
  let labelStart: number | undefined;
  let parentheses = 0;
  let split: number | undefined;
  const adjacentEnds: number[] = [];
  let destinationEnd: number | undefined;
  let tokenEnd = text.length;
  for (let match = boundary.exec(text); match; match = boundary.exec(text)) {
    if (match[0] === '%' && !options.mailLinks?.has(match.index)) continue;
    if (match.index === literalStart) {
      boundary.lastIndex = literalEnd;
      continue;
    }
    if (match[0] === '?' || match[0] === '#') {
      inQuery = match[0] === '?';
      continue;
    }
    if (match[0] === '[') {
      if (brackets === 0) {
        labelStart = text[match.index - 1] === '!' ? match.index - 1 : match.index;
      }
      brackets++;
      if (inQuery) {
        // Read a chain such as [user.name][eq] once, even if it has no '='.
        // Only the first bracket after '=' belongs to the value.
        if (match.index >= fieldsEnd) {
          field.lastIndex = match.index;
          while (field.test(text)) fieldsEnd = field.lastIndex;
        }
        if (match.index < fieldsEnd && (text[fieldsEnd] === '=' || text[match.index - 1] === '=')) {
          if (text[match.index + 1] !== ']') containedNames?.add(match.index + 1);
          continue;
        }
      }
    }
    if (match[0] === ']') brackets--;
    if (match[0] === '(') parentheses++;
    if (match[0] === ')') parentheses--;
    const closesWrapper =
      (match[0] === ']' && label && brackets < 0) ||
      (match[0] === ')' && opener === '(' && parentheses < 0);
    const closesDelimiter =
      (match[0] === opener && /['`|^]/.test(opener)) || (match[0] === '}' && opener === '{');
    if (match[0] === ')' && parentheses < 0 && opener === '(' && text[opening - 1] === ']') {
      destinationEnd ??= match.index;
    }
    afterDelimiter.lastIndex = match.index + 1;
    if (options.angleBoundaries && (match[0] === '<' || match[0] === '>')) {
      const markup = options.angleBoundaries.get(match.index);
      if (markup === undefined || markup >= start) continue;
      if (markup >= 0) {
        if (text[start - 1] === '"') continue;
        // An unquoted attribute can contain a URL after a proxy path.
        // Only use the closing angle of a confirmed surrounding tag.
        if (
          match[0] === '>' &&
          opener !== '=' &&
          !/\s[^\s=<>"']+\s*=\s*[^\s<>"']+$/.test(text.slice(markup, start))
        )
          continue;
      }
    }
    if (
      match.groups?.delimiter ||
      (kind === 'mailField' && match[0] === '&') ||
      (closesDelimiter && afterDelimiter.test(text)) ||
      (closesWrapper &&
        (match.index + 1 === text.length || afterWrapper.test(text.slice(match.index + 1))))
    ) {
      tokenEnd = match.index;
      break;
    }
    const name = match.groups?.wrappedBare ?? match.groups?.bare;
    // Keep a dotted name attached to its path segment. Preserve numeric
    // IPs, Markdown labels and destinations with a path or port of their own.
    const imageComma = match[0] === ',' && imageEnd !== undefined;
    let pathName = false;
    if (
      (match[0] === '[' || imageComma) &&
      name &&
      !BARE_IP_RE.test(name) &&
      kind === 'url' &&
      !hostless &&
      adjacentEnds.length === 0
    ) {
      // The bare host match may stop partway through a filename, e.g.
      // clip.mp4. Stop at another bracket or link separator as well as
      // URL delimiters so consecutive names are scanned only once.
      let bracketed = false;
      if (
        match[0] === '[' &&
        text[match.index - 1] !== '!' &&
        !BRACKETED_NAME_BOUNDARY_RE.test(text[match.index - 1]) &&
        text.startsWith('//', contentStart - 2)
      ) {
        let end = match.index + name.length + 1;
        while (end < text.length && !BRACKETED_NAME_BOUNDARY_RE.test(text[end])) end++;
        bracketed = text[end] === ']' && text[end + 1] !== '(';
      }
      // Read each comma-delimited part up to a URL boundary. Filenames
      // can include Unicode and punctuation on either side of the comma.
      let imageSuffix = false;
      if (
        imageComma &&
        !PATH_PART_END_RE.test(text[match.index - 1]) &&
        text.startsWith(name, match.index + 1)
      ) {
        let end = match.index + 1;
        while (end < imageEnd && !PATH_PART_END_RE.test(text[end])) end++;
        imageSuffix = end === imageEnd || (end < imageEnd && /[,?#]/.test(text[end]));
      }
      // Advance once through the path and stop at a query, fragment or backslash.
      while (pathCursor < match.index && !/[\\?#]/.test(text[pathCursor])) {
        if (text[pathCursor] === '/') inSlashPath = true;
        pathCursor++;
      }
      pathName = (bracketed || imageSuffix) && inSlashPath && pathCursor === match.index;
      if (pathName) containedNames?.add(match.index + 1);
    }
    // A word-internal apostrophe can precede a dotted filename suffix.
    // The authority can end at a path, query or fragment.
    if (match[0] === "'" && name && /^[a-z]/i.test(name) && /[a-z]/i.test(text[match.index - 1])) {
      while (authorityCursor < match.index && !/[\\/?#]/.test(text[authorityCursor])) {
        authorityCursor++;
      }
      const tail = text.slice(match.index + 1 + name.length);
      // A port, a path, or a closing quote after the name or its query
      // still identifies a separate destination.
      if (authorityCursor < match.index && !/^(?:[\\/:]|(?:[?#][^\s<>"']*)?')/.test(tail)) {
        containedNames?.add(match.index + 1);
        continue;
      }
    }
    // Bare domains in hostless payloads such as data:text/plain,example.com
    // are content rather than separate links.
    const adjacent =
      (match[0] === '%' || match.groups?.adjacent) &&
      !pathName &&
      match.index > contentStart &&
      !((match.groups?.bare || match.groups?.wrappedBare) && hostless);
    if (match.index === resume || URL_RESUME_RE.test(match[0]) || adjacent) {
      // A path can resume prefix scanning before its first adjacent link.
      // Keep the link boundaries separately so overlapping bare paths can
      // each use their own first separator without rescanning the token.
      // An appended link or image starts at its label or image marker.
      if (adjacent) {
        inQuery = false;
        const afterLabel = match[0] === '(' && text[match.index - 1] === ']' && brackets === 0;
        const end = afterLabel && labelStart !== undefined ? labelStart : match.index;
        if (end > contentStart) adjacentEnds.push(end);
      }
      split ??= match.index;
      if (!checkFull) {
        return { split, tokenEnd: split, destinationEnd, adjacentEnds };
      }
    }
  }
  if (
    text[contentStart] === '[' &&
    /^\[[a-f0-9:.]+\](?::\d+)?[.,;!]$/i.test(text.slice(contentStart, tokenEnd))
  ) {
    tokenEnd--;
  }
  return { split, tokenEnd, destinationEnd, adjacentEnds };
}

/**
 * Validate URL security properties using WHATWG URL parsing.
 *
 * Ensures scheme compliance, hostname presence (for host-based schemes), and
 * blocks userinfo when configured. Returns structured errors for guardrail
 * reporting while keeping the parsed URL when valid.
 */
function validateUrlSecurity(
  urlString: string,
  config: UrlsConfig
): { parsedUrl: URL | null; reason: string; hadScheme: boolean } {
  if (ASCII_URL_CONTROL_RE.test(urlString)) {
    return {
      parsedUrl: null,
      reason: 'Ambiguous URL scheme containing ASCII control characters',
      hadScheme: true,
    };
  }

  try {
    let parsedUrl: URL;
    let originalScheme: string;
    let hadScheme: boolean;

    // Parse URL - preserve original scheme for validation
    if (SCHEME_PREFIX_RE.test(urlString)) {
      // Standard URL with double-slash scheme (http://, https://, ftp://, etc.)
      parsedUrl = new URL(urlString);
      originalScheme = parsedUrl.protocol.replace(/:$/, '');
      hadScheme = true;
    } else if (
      urlString.includes(':') &&
      urlString.split(':', 1)[0].match(/^(data|javascript|vbscript|mailto)$/i)
    ) {
      // Special single-colon schemes
      parsedUrl = new URL(urlString);
      originalScheme = parsedUrl.protocol.replace(/:$/, '');
      hadScheme = true;
    } else {
      // Add http scheme for parsing, but remember this is a default
      parsedUrl = new URL(urlString.startsWith('//') ? `http:${urlString}` : `http://${urlString}`);
      originalScheme = 'http'; // Default scheme for scheme-less URLs
      hadScheme = false;
    }

    // Basic validation: must have scheme and hostname (except for special schemes)
    if (!parsedUrl.protocol) {
      return { parsedUrl: null, reason: 'Invalid URL format', hadScheme: false };
    }

    // Special schemes like data: and javascript: don't need hostname
    const parsedScheme = parsedUrl.protocol.replace(/:$/, '').toLowerCase();
    if (!HOSTLESS_SCHEMES.has(parsedScheme) && !parsedUrl.hostname) {
      return { parsedUrl: null, reason: 'Invalid URL format', hadScheme };
    }

    // Security validations - use original scheme
    // Only check allowed_schemes if the URL explicitly had a scheme
    const normalizedScheme = originalScheme.toLowerCase();

    if (hadScheme && !config.allowed_schemes.has(normalizedScheme)) {
      return { parsedUrl: null, reason: `Blocked scheme: ${normalizedScheme}`, hadScheme };
    }

    if (config.block_userinfo && (parsedUrl.username || parsedUrl.password)) {
      return {
        parsedUrl: null,
        reason: 'Contains userinfo (potential credential injection)',
        hadScheme,
      };
    }

    // Everything else (IPs, localhost, private IPs) goes through allow list logic
    return { parsedUrl, reason: '', hadScheme };
  } catch (error) {
    // Provide specific error information for debugging
    const errorName = error instanceof Error ? error.name : 'Error';
    const errorMessage = error instanceof Error ? error.message : String(error);
    return {
      parsedUrl: null,
      reason: `URL parsing error: ${errorName}: ${errorMessage}`,
      hadScheme: false,
    };
  }
}

function trimTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path[end - 1] === '/') {
    end--;
  }
  return path.slice(0, end);
}

function safeGetPort(parsed: URL, scheme: string): number | null {
  if (parsed.port) {
    const portNumber = Number(parsed.port);
    if (Number.isInteger(portNumber) && portNumber >= 0 && portNumber <= 65535) {
      return portNumber;
    }
    return null;
  }

  if (scheme) {
    const defaultPort = DEFAULT_PORTS[scheme as keyof typeof DEFAULT_PORTS];
    if (typeof defaultPort === 'number') {
      return defaultPort;
    }
  }

  return null;
}

/**
 * Check if port matching should block the URL.
 *
 * Only enforces port matching when the allow list entry explicitly specifies
 * a non-default port. Explicit default ports (e.g., :443 for https) are
 * treated as equivalent to no port being specified.
 *
 * @param urlPort - The URL's port number (or default for its scheme)
 * @param urlParsed - The parsed URL object
 * @param allowedPort - The allow list entry's port number (or default for its scheme)
 * @param allowedParsed - The parsed allow list entry URL object
 * @param urlScheme - The URL's scheme
 * @param allowedScheme - The allow list entry's scheme
 * @returns true if the port doesn't match and should be blocked, false otherwise
 */
function shouldBlockDueToPortMismatch(
  urlPort: number | null,
  urlParsed: URL,
  allowedPort: number | null,
  allowedParsed: URL,
  urlScheme: string,
  allowedScheme: string
): boolean {
  // Only enforce port matching when allow list entry explicitly specifies a non-default port
  const allowedHasNonDefaultPort =
    allowedParsed.port &&
    allowedPort !== DEFAULT_PORTS[allowedScheme as keyof typeof DEFAULT_PORTS];

  if (!allowedHasNonDefaultPort) {
    return false; // No port restriction when allow list has no non-default port
  }

  // Allow list has explicit non-default port, so URL must match exactly
  const urlHasNonDefaultPort =
    urlParsed.port && urlPort !== DEFAULT_PORTS[urlScheme as keyof typeof DEFAULT_PORTS];

  return !urlHasNonDefaultPort || allowedPort !== urlPort;
}

/**
 * Check if URL is allowed based on the allow list configuration.
 *
 * @param parsedUrl - The parsed URL to check
 * @param allowList - List of allowed URL patterns
 * @param allowSubdomains - Whether to allow subdomains
 * @param hadScheme - Whether the original URL had an explicit scheme
 */
function isUrlAllowed(
  parsedUrl: URL,
  allowList: string[],
  allowSubdomains: boolean,
  hadScheme: boolean
): boolean {
  if (allowList.length === 0) {
    return false;
  }

  const urlHost = parsedUrl.hostname?.toLowerCase();
  if (!urlHost) {
    return false;
  }

  const urlDomain = urlHost.replace(/^www\./, '');
  const schemeLower = parsedUrl.protocol ? parsedUrl.protocol.replace(/:$/, '').toLowerCase() : '';
  const urlPort = safeGetPort(parsedUrl, schemeLower);
  const hostIndicatesPort =
    Boolean(parsedUrl.host) && parsedUrl.host.includes(':') && !parsedUrl.host.startsWith('[');
  if (urlPort === null && hostIndicatesPort) {
    return false;
  }

  const urlPath = parsedUrl.pathname || '/';
  const urlQuery = parsedUrl.search ? parsedUrl.search.slice(1) : '';
  const urlFragment = parsedUrl.hash ? parsedUrl.hash.slice(1) : '';
  const urlIpInt = ipToInt(urlHost);

  for (const allowedEntry of allowList) {
    // Preserve case-sensitive resource components; normalize host and scheme after parsing.
    const normalizedEntry = allowedEntry.trim();
    if (!normalizedEntry) {
      continue;
    }

    // Handle CIDR notation before URL parsing
    // CIDR blocks like "10.0.0.0/8" should not be parsed as URLs
    const cidrMatch = normalizedEntry.match(/^(\d+\.\d+\.\d+\.\d+)\/(\d+)$/);
    if (cidrMatch) {
      // Only match against IP URLs
      if (urlIpInt === null) {
        continue;
      }

      const [, network, prefixStr] = cidrMatch;
      const prefix = Number(prefixStr);

      if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
        console.warn(`Warning: Invalid CIDR prefix in allow list: "${normalizedEntry}"`);
        continue;
      }

      // Validate /0 must use 0.0.0.0 for clarity
      // Any other network address with /0 is ambiguous and likely a configuration error
      if (prefix === 0 && network !== '0.0.0.0') {
        console.warn(
          `Warning: CIDR /0 prefix must use 0.0.0.0, not "${network}". Entry: "${normalizedEntry}"`
        );
        continue;
      }

      const networkInt = ipToInt(network);
      if (networkInt === null) {
        console.warn(`Warning: Invalid CIDR network address in allow list: "${normalizedEntry}"`);
        continue;
      }
      const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
      if ((networkInt & mask) === (urlIpInt & mask)) {
        return true;
      }

      continue; // Skip URL parsing for CIDR entries
    }

    const hasExplicitScheme = SCHEME_PREFIX_RE.test(normalizedEntry);

    let parsedAllowed: URL;
    try {
      parsedAllowed = hasExplicitScheme
        ? new URL(normalizedEntry)
        : new URL(`http://${normalizedEntry}`);
    } catch (error) {
      console.warn(
        `Warning: Invalid URL in allow list: "${normalizedEntry}" - ${error instanceof Error ? error.message : error}`
      );
      continue;
    }

    const allowedHost = (parsedAllowed.hostname || '').toLowerCase();
    if (!allowedHost) {
      continue;
    }

    const allowedScheme = hasExplicitScheme
      ? parsedAllowed.protocol.replace(/:$/, '').toLowerCase()
      : '';
    const allowedPort = safeGetPort(parsedAllowed, allowedScheme);
    const allowIndicatesPort =
      Boolean(parsedAllowed.host) &&
      parsedAllowed.host.includes(':') &&
      !parsedAllowed.host.startsWith('[');
    if (allowedPort === null && allowIndicatesPort) {
      continue;
    }

    const allowedPath = parsedAllowed.pathname || '';
    const allowedQuery = parsedAllowed.search ? parsedAllowed.search.slice(1) : '';
    const allowedFragment = parsedAllowed.hash ? parsedAllowed.hash.slice(1) : '';

    const allowedIpInt = ipToInt(allowedHost);
    const allowedDomain = allowedHost.replace(/^www\./, '');

    // Port matching: only enforce when allow list entry explicitly specifies a non-default port
    if (
      shouldBlockDueToPortMismatch(
        urlPort,
        parsedUrl,
        allowedPort,
        parsedAllowed,
        schemeLower,
        allowedScheme
      )
    ) {
      continue;
    }

    const hostMatches =
      allowedIpInt !== null
        ? urlIpInt === allowedIpInt
        : urlDomain === allowedDomain ||
          (allowSubdomains && urlDomain.endsWith(`.${allowedDomain}`));
    if (!hostMatches) {
      continue;
    }

    // Scheme matching: only enforce when BOTH allow list entry AND URL have explicit schemes
    if (hasExplicitScheme && hadScheme && allowedScheme !== schemeLower) {
      continue;
    }

    // Path matching: only enforce when allow list entry explicitly specifies a non-root path
    // Note: Empty string ('') and root ('/') are both treated as "no path restriction"
    if (allowedPath && allowedPath !== '/') {
      // Normalize trailing slashes to avoid double-slash issues when checking subpaths
      // e.g., if allowedPath is "/api/", we normalize to "/api" before adding "/"
      // so we check "/api/" not "/api//" when matching "/api/users"
      const normalizedAllowedPath = trimTrailingSlashes(allowedPath);
      const normalizedUrlPath = trimTrailingSlashes(urlPath);

      if (
        normalizedUrlPath !== normalizedAllowedPath &&
        !normalizedUrlPath.startsWith(`${normalizedAllowedPath}/`)
      ) {
        continue;
      }
    }

    if (allowedQuery && allowedQuery !== urlQuery) {
      continue;
    }

    if (allowedFragment && allowedFragment !== urlFragment) {
      continue;
    }

    return true;
  }

  return false;
}

/**
 * Main URL filtering function.
 */
export const urls: CheckFn<UrlsContext, string, UrlsConfig> = async (_ctx, data, config) => {
  const actualConfig = UrlsConfig.parse(config || {});

  // Detect URLs in the text
  const { detectedUrls, overLimit } = detectUrls(data);

  const allowed: string[] = [];
  const blocked: string[] = [];
  const blockedReasons: string[] = [];

  for (const urlString of detectedUrls) {
    if (overLimit.has(urlString)) {
      blocked.push(urlString);
      blockedReasons.push(
        `${urlString}: More than ${MAX_OVERLAPPING_URLS} overlapping URL interpretations`
      );
      continue;
    }

    // Validate URL with security checks
    const { parsedUrl, reason, hadScheme } = validateUrlSecurity(urlString, actualConfig);

    if (parsedUrl === null) {
      blocked.push(urlString);
      blockedReasons.push(`${urlString}: ${reason}`);
      continue;
    }

    // Check against allow list
    // Special schemes (data:, javascript:, mailto:) don't have meaningful hosts
    // so they only need scheme validation, not host-based allow list checking
    const parsedScheme = parsedUrl.protocol.replace(/:$/, '').toLowerCase();
    if (HOSTLESS_SCHEMES.has(parsedScheme)) {
      // For hostless schemes, only scheme permission matters (no allow list needed)
      // They were already validated for scheme permission in validateUrlSecurity
      allowed.push(urlString);
    } else if (
      isUrlAllowed(parsedUrl, actualConfig.url_allow_list, actualConfig.allow_subdomains, hadScheme)
    ) {
      allowed.push(urlString);
    } else {
      blocked.push(urlString);
      blockedReasons.push(`${urlString}: Not in allow list`);
    }
  }

  const tripwireTriggered = blocked.length > 0;

  return {
    tripwireTriggered: tripwireTriggered,
    info: {
      guardrail_name: 'URL Filter',
      config: {
        allowed_schemes: Array.from(actualConfig.allowed_schemes),
        block_userinfo: actualConfig.block_userinfo,
        allow_subdomains: actualConfig.allow_subdomains,
        url_allow_list: actualConfig.url_allow_list,
      },
      detected: detectedUrls,
      allowed: allowed,
      blocked: blocked,
      blocked_reasons: blockedReasons,
    },
  };
};

// Register the URL filter
defaultSpecRegistry.register(
  'URL Filter',
  urls,
  'URL filtering using regex + standard URL parsing with direct configuration.',
  'text/plain',
  UrlsConfig,
  UrlsContext
);
