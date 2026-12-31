/**
 * Markdown → WhatsApp.
 *
 * The agent answers in Markdown; WhatsApp has its own, smaller inline syntax
 * and it is not Markdown. Sending raw model output puts literal asterisks in
 * the chat — `**Total:** $42` arrives as `**Total:** $42` — which the platform's
 * own documentation calls the single most common way an agent reply looks
 * broken.
 *
 *   WhatsApp        Markdown it replaces
 *   *bold*          **bold** / __bold__
 *   _italic_        *italic*
 *   ~strike~        ~~strike~~
 *   ```block```     fenced code with a language tag
 *   `inline`        `inline`
 *
 * Headings, links, tables and horizontal rules have no WhatsApp equivalent at
 * all, so they are *reduced* rather than translated: a heading becomes bold, a
 * link becomes its text plus the URL in brackets (WhatsApp auto-links bare
 * URLs, so the reader still gets a tappable one).
 *
 * The conversion is intentionally conservative. WhatsApp has no escape
 * character, so anything that is not confidently Markdown is left exactly as
 * written — mangling an answer to make it prettier is a worse failure than a
 * stray asterisk. Identifiers are the sharp edge: `__snake_case__` and
 * `a__b__c` are names, not emphasis, and survive untouched.
 */

interface Protected {
  text: string;
  blocks: string[];
  /** Placeholder prefix guaranteed absent from the source, so user text that
   *  happens to contain control-char patterns can never collide with it. */
  sentinel: string;
}

function makeSentinel(source: string, tag: string): string {
  let n = 0;
  let candidate = `\u0000wa-${tag}-${n}\u0000`;
  while (source.includes(candidate)) {
    n += 1;
    candidate = `\u0000wa-${tag}-${n}\u0000`;
  }
  return candidate;
}

const FENCE_OPEN = /^(\s{0,3})(`{3,}|~{3,})[^\n]*$/;
const FENCE_CLOSE = /^\s{0,3}(`{3,}|~{3,})\s*$/;

/**
 * Pull fenced code out of the way.
 *
 * Code is the one place where `*` and `_` must survive verbatim: a Python
 * `**kwargs` or a shell `$*` would be mangled by the inline rules. Fences
 * may be backtick or tilde, longer than three (so a block can itself contain
 * a ``` fence), indented, or unclosed — an unclosed fence protects the rest
 * of the message and is closed on the way out rather than leaking raw
 * Markdown into the chat.
 */
function protectCode(input: string): Protected {
  const sentinel = makeSentinel(input, 'code');
  const blocks: string[] = [];
  const out: string[] = [];
  const lines = input.split('\n');

  const stash = (bodyLines: string[]): string => {
    const body = bodyLines.join('\n').replace(/\s+$/, '');
    const index = blocks.push(`\`\`\`\n${body}\n\`\`\``) - 1;
    return `${sentinel}${index}${sentinel}`;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    const open = FENCE_OPEN.exec(line);
    // A backtick fence's info string may not itself contain backticks; a
    // line like ```code``` is an inline span, handled later, not a fence.
    if (!open || ((open[2] as string).startsWith('`') && line.includes('`', line.indexOf(open[2] as string) + (open[2] as string).length))) {
      out.push(line);
      continue;
    }
    const fence = open[2] as string;
    const body: string[] = [];
    let closed = false;
    i += 1;
    for (; i < lines.length; i += 1) {
      const close = FENCE_CLOSE.exec(lines[i] as string);
      if (
        close &&
        (close[1] as string)[0] === fence[0] &&
        (close[1] as string).length >= fence.length
      ) {
        closed = true;
        break;
      }
      body.push(lines[i] as string);
    }
    if (!closed) i = lines.length; // unclosed: body already holds the rest
    out.push(stash(body));
  }

  return { text: out.join('\n'), blocks, sentinel };
}

function restoreCode(input: string, blocks: string[], sentinel: string): string {
  const escaped = sentinel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return input.replace(
    new RegExp(`${escaped}(\\d+)${escaped}`, 'g'),
    (_match, index: string) => blocks[Number(index)] ?? '',
  );
}

/**
 * Inline code spans are protected the same way, per line. Double-backtick
 * spans (which may contain single backticks) are recognised too; they are
 * collapsed to single backticks when the content allows it.
 */
function mapOutsideInlineCode(text: string, transform: (chunk: string) => string): string {
  return text
    .split(/(``[^`\n]*(?:`[^`\n]*)*``|`[^`\n]+`)/g)
    .map((part) => {
      if (part.startsWith('``') && part.endsWith('``') && part.length > 4) {
        const inner = part.slice(2, -2).trim();
        return inner.includes('`') ? part : `\`${inner}\``;
      }
      if (part.startsWith('`') && part.endsWith('`') && part.length > 2) return part;
      return transform(part);
    })
    .join('');
}

function convertInline(line: string): string {
  return mapOutsideInlineCode(line, (chunk) => {
    // Finished conversions are held aside while the remaining rules run. This
    // is not tidiness: `**bold**` becomes `*bold*`, which the italic rule would
    // then happily rewrite a second time into `_bold_` — silently turning bold
    // into italic. Ordering the passes is not enough (the patterns overlap on
    // `a **b** c`), so the output of each pass is removed from their reach.
    // The sentinel is chosen absent from this chunk, so literal control-char
    // patterns in the answer cannot be mistaken for a held conversion.
    const sentinel = makeSentinel(chunk, 'hold');
    const held: string[] = [];
    const hold = (value: string): string => `${sentinel}${held.push(value) - 1}${sentinel}`;

    let out = chunk;

    // Backslash-escaped Markdown punctuation is literal text; WhatsApp has
    // no escape character, so emit the character itself, held aside.
    out = out.replace(/\\([\\`*_~[\]()#>+\-.!|])/g, (_m, ch: string) => hold(ch));

    // Images and links: keep the text, show the URL — WhatsApp auto-links
    // bare URLs. The URL is held aside so emphasis rules cannot mangle its
    // underscores/asterisks; the label still gets converted below.
    // Images first, or the `!` would be left dangling before the label.
    const linkTarget = String.raw`<?((?:https?:\/\/|mailto:)[^\s()<>]+(?:\([^\s()]*\)[^\s()<>]*)*)>?(?:\s+["'][^"']*["'])?`;
    out = out.replace(
      new RegExp(String.raw`!\[([^\]]*)\]\(${linkTarget}\)`, 'g'),
      (_m, label: string, url: string) => {
        const target = url.replace(/^mailto:/i, '');
        return label && label !== target ? `${label} (${hold(target)})` : hold(target);
      },
    );
    out = out.replace(
      new RegExp(String.raw`\[([^\]]+)\]\(${linkTarget}\)`, 'g'),
      (_m, label: string, url: string) => {
        const target = url.replace(/^mailto:/i, '');
        return label && label !== target ? `${label} (${hold(target)})` : hold(target);
      },
    );
    // Autolinks: <https://…> / <name@example.com> become the bare address.
    out = out.replace(/<((?:https?:\/\/)[^\s<>]+)>/g, (_m, url: string) => hold(url));
    out = out.replace(
      /<([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})>/g,
      (_m, addr: string) => hold(addr),
    );

    // Bold: **x** and __x__ both become *x*. The __ form requires word
    // boundaries and a body without underscores, so identifiers such as
    // __snake_case__ and intraword a__b__c are left exactly as written.
    out = out.replace(/\*\*(\S(?:[^*\n]*\S)?)\*\*/g, (_m, body: string) => hold(`*${body}*`));
    out = out.replace(
      /(?<![\w])__(\S[^_\n]*\S|\S)__(?![\w])/g,
      (_m, body: string) => hold(`*${body}*`),
    );

    // Strikethrough: ~~x~~ becomes ~x~.
    out = out.replace(/~~(\S(?:[^~\n]*\S)?)~~/g, (_m, body: string) => hold(`~${body}~`));

    // Single-asterisk italic (Markdown) becomes single-underscore (WhatsApp).
    // Requiring non-whitespace just inside the asterisks is what stops a stray
    // `2 * 3` from arriving as italics.
    out = out.replace(/(^|[\s(])\*(\S(?:[^*\n]*\S)?)\*(?=[\s).,!?:;]|$)/g, '$1_$2_');

    const escaped = sentinel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return out.replace(
      new RegExp(`${escaped}(\\d+)${escaped}`, 'g'),
      (_m, index: string) => held[Number(index)] ?? '',
    );
  });
}

function convertLine(line: string): string {
  const trimmed = line.trim();

  // Block quotes already match WhatsApp's `> ` syntax; keep the marker and
  // convert the body (headings/emphasis inside a quote included).
  const quote = /^(\s*(?:>\s?)+)(.*)$/.exec(line);
  if (quote && trimmed.startsWith('>')) {
    const body = (quote[2] as string).trim();
    return body ? `${(quote[1] as string).trimEnd()} ${convertLine(body)}` : '>';
  }

  // Headings have no equivalent: bold the (converted) text, drop the hashes
  // and any closing hash run. Already-bold heading text is not re-wrapped.
  const heading = /^(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/.exec(trimmed);
  if (heading) {
    const body = convertInline(heading[2] as string);
    return /^\*[^*]+\*$/.test(body) ? body : `*${body}*`;
  }

  // Horizontal rules likewise: a short divider reads better than `---`.
  if (/^([-*_])(\s*\1){2,}$/.test(trimmed)) return '———';

  // Task list items get a checkbox WhatsApp can render.
  const task = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line);
  if (task) {
    const box = (task[2] as string).toLowerCase() === 'x' ? '☑' : '☐';
    return `${task[1]}${box} ${convertInline(task[3] as string)}`;
  }

  // Lists keep their marker, converting the emphasis inside them.
  const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
  if (bullet) return `${bullet[1]}- ${convertInline(bullet[2] as string)}`;

  const ordered = /^(\s*\d+[.)])\s+(.*)$/.exec(line);
  if (ordered) return `${ordered[1]} ${convertInline(ordered[2] as string)}`;

  return convertInline(line);
}

/** Split a table row on unescaped pipes, keeping empty cells in place. */
function tableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\||\|$/g, '');
  return trimmed
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replace(/\\\|/g, '|'));
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) return false;
  const cells = tableCells(trimmed);
  return cells.length > 0 && cells.every((cell) => /^:?-{1,}:?$/.test(cell));
}

/**
 * Tables: WhatsApp has no table rendering. A row becomes "a · b · c" and the
 * `|---|---|` separator disappears, so the information survives instead of
 * arriving as pipes and dashes. Empty cells keep their column (joined as an
 * empty segment) instead of shifting every later cell left. Rows are only
 * recognised around a separator line or with outer pipes, so prose that
 * merely contains a `|` is left alone.
 */
function flattenTables(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];

  const renderRow = (line: string): string => {
    const cells = tableCells(line);
    return cells.every((cell) => cell === '') ? '' : cells.join(' · ');
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    const next = lines[i + 1];

    if (line.includes('|') && next !== undefined && isTableSeparator(next)) {
      out.push(renderRow(line));
      i += 1; // drop the separator
      while (i + 1 < lines.length && (lines[i + 1] as string).includes('|')) {
        i += 1;
        out.push(renderRow(lines[i] as string));
      }
      continue;
    }
    if (isTableSeparator(line) && line.includes('|')) continue; // stray separator
    const trimmed = line.trim();
    if (trimmed.startsWith('|') && trimmed.endsWith('|') && trimmed.length > 1) {
      out.push(renderRow(line));
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

/**
 * Reference-style links: `[text][id]` with a `[id]: url` definition line.
 * Definitions are consumed; an undefined reference is left as written.
 */
function resolveReferenceLinks(text: string): string {
  const definitions = new Map<string, string>();
  const kept: string[] = [];
  for (const line of text.split('\n')) {
    const def = /^\s{0,3}\[([^\]]+)\]:\s*<?((?:https?:\/\/|mailto:)[^\s<>]+)>?(?:\s+["'][^"']*["'])?\s*$/.exec(
      line,
    );
    if (def) {
      definitions.set((def[1] as string).toLowerCase(), (def[2] as string).replace(/^mailto:/i, ''));
    } else {
      kept.push(line);
    }
  }
  if (definitions.size === 0) return text;
  return kept
    .join('\n')
    .replace(/(!?)\[([^\]]+)\]\[([^\]]*)\]/g, (match, bang: string, label: string, id: string) => {
      const url = definitions.get((id || label).toLowerCase());
      if (!url) return match;
      // Rewrite to inline-link form so the inline pass holds the URL aside
      // from the emphasis rules like any other link.
      return `${bang}[${label}](${url})`;
    });
}

/** Convert one Markdown answer into a WhatsApp-safe message. */
export function toWhatsAppText(markdown: string): string {
  const source = String(markdown ?? '').replace(/\r\n?/g, '\n');
  if (!source.trim()) return '';

  const { text, blocks, sentinel } = protectCode(source);
  const withoutTables = flattenTables(resolveReferenceLinks(text));
  const converted = withoutTables.split('\n').map(convertLine).join('\n');
  return restoreCode(converted, blocks, sentinel).replace(/\n{3,}/g, '\n\n').trim();
}
