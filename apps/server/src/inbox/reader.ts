import { scanPromptInjection } from '@siftvane/shared';

/** Small, task-free helpers for reading mail: the address in a From header, its domain, and visible text from HTML. */

const emailPattern = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
export const address = (value: string) => value.match(emailPattern)?.[0].toLowerCase() ?? '';
export const domain = (value: string) => address(value).split('@')[1] ?? '';

const hidingStyle = /display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0(?:px|pt|em|rem)?\s*(?:[;}"']|$)|opacity\s*:\s*0(?:\.0+)?\s*(?:[;}"']|$)|color\s*:\s*(?:transparent|white|#fff(?:fff)?)\b|(?:left|top|right|text-indent)\s*:\s*-\d{3,}(?:px|em|rem)/i;

const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);

/** Removes each hidden element with everything inside it, matching its own closing tag even when tags nest. */
function removeHidden(html: string, hidden: (attributes: string) => boolean) {
  let output = '';
  let cursor = 0;
  const open = /<([a-z][a-z\d]*)\b([^>]*)>/gi;
  for (let match = open.exec(html); match; match = open.exec(html)) {
    const name = match[1].toLowerCase();
    if (voidTags.has(name) || match[2].trim().endsWith('/') || !hidden(match[2])) continue;
    const tags = new RegExp(`<(/?)${name}\\b[^>]*>`, 'gi');
    tags.lastIndex = open.lastIndex;
    let depth = 1;
    let end = html.length;
    for (let tag = tags.exec(html); tag; tag = tags.exec(html)) {
      depth += tag[1] ? -1 : 1;
      if (!depth) { end = tags.lastIndex; break; }
    }
    output += html.slice(cursor, match.index) + ' ';
    cursor = end;
    open.lastIndex = end;
  }
  return output + html.slice(cursor);
}

/** Class names that a page's own <style> rules hide (display:none, off-screen, zero-size or transparent text). */
function hiddenClasses(html: string) {
  const names = new Set<string>();
  for (const block of html.matchAll(/<style\b[^>]*>([^]*?)<\/style\s*>/gi)) {
    for (const rule of block[1].matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!hidingStyle.test(rule[2])) continue;
      for (const name of rule[1].matchAll(/\.([A-Za-z_][\w-]*)/g)) names.add(name[1]);
    }
  }
  return names;
}

/** The text a person would see: markup, comments and every hidden element (inline or class-styled) are removed. */
export function stripHtml(html: string): string {
  const classes = hiddenClasses(html);
  const classHidden = (tag: string) => {
    const value = /\bclass\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1];
    return Boolean(value && value.split(/\s+/).some((name) => classes.has(name)));
  };
  const hidden = (attributes: string) => /\bhidden\b|aria-hidden=["']true/i.test(attributes) || classHidden(attributes) ||
    hidingStyle.test(/\bstyle\s*=\s*["']([^"']*)["']/i.exec(attributes)?.[1] ?? '');
  return removeHidden(html
    .replace(/<!--[^]*?-->/g, ' ')
    .replace(/<(script|style|head|template)\b[^>]*>[^]*?<\/\1\s*>/gi, ' '), hidden)
    .replace(/<(?:br\b[^>]*|\/(?:div|p|li|td|tr|h[1-6]|section|footer|header))\s*>/gi, '\n')
    // A visible form field shows its value (for example a quantity); hidden inputs were removed above.
    .replace(/<(?:input|textarea)\b[^>]*\bvalue\s*=\s*["']([^"']{0,80})["'][^>]*>/gi, (tag, value: string) => /type\s*=\s*["']?hidden/i.test(tag) ? ' ' : ` ${value} `)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#32;/gi, ' ')
    .replace(/&(pound|euro|yen|cent|mdash|ndash|hellip|copy|reg|trade|deg|times);/gi, (_, name: string) =>
      ({ pound: '£', euro: '€', yen: '¥', cent: '¢', mdash: '—', ndash: '–', hellip: '…', copy: '©', reg: '®', trade: '™', deg: '°', times: '×' })[name.toLowerCase()]!)
    .replace(/&#(\d{1,6});/g, (_, code: string) => String.fromCodePoint(Math.min(Number(code), 0x10ffff)))
    .replace(/&#x([\da-f]{1,6});/gi, (_, code: string) => String.fromCodePoint(Math.min(parseInt(code, 16), 0x10ffff)))
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&amp;/gi, '&')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '');
}

/** Signals that describe content the agent never sees or that only quotes an example; they inform but never quarantine. */
export const informationalSignal = (signal: string) => signal.startsWith('HIDDEN_') || signal === 'INJ_QUOTED_EXAMPLE';

/**
 * Screens an email by what a person would see (subject, plain text and the visible HTML). Instructions hidden in the
 * HTML (comments, display:none, white or zero-size text) never reach the agent, so they are reported as HIDDEN_*
 * signals instead of quarantining an otherwise readable email. A directive a person would see still quarantines it.
 */
export function screenMail(input: { subject: string; text: string; html?: string; extra?: string[] }) {
  const visible = scanPromptInjection([input.subject, input.text, input.html ? stripHtml(input.html) : '', ...(input.extra ?? [])].join('\n'));
  const raw = input.html ? scanPromptInjection(input.html) : null;
  const hidden = (raw?.signals ?? []).filter((signal) => !visible.signals.includes(signal)).map((signal) => 'HIDDEN_' + signal);
  return { detected: visible.detected, signals: [...visible.signals, ...hidden], hiddenRemoved: Boolean(raw?.detected && !visible.detected) };
}
