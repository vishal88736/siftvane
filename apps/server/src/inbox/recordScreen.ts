import { scanOutboundSecrets, scanPromptInjection } from '@siftvane/shared';

export interface WithheldRecord { path: string; threat_signals: string[] }

const flagged = (value: unknown) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const scan = scanPromptInjection(text);
  const secret = scanOutboundSecrets(text);
  return scan.detected || secret ? [...scan.signals, ...(secret ? ['SECRET_MATERIAL'] : [])] : null;
};

/**
 * Screens a JSON document record by record. Each array element that carries an injection or secret is replaced by a
 * `{ "withheld": true }` placeholder, so one poisoned search result or export row does not hide the genuine ones.
 * Returns null when the text is not JSON or nothing was withheld; the caller still scans what is left as a whole.
 */
export function screenJsonRecords(text: string): { text: string; withheld: WithheldRecord[] } | null {
  let document: unknown;
  try { document = JSON.parse(text); } catch { return null; }
  const withheld: WithheldRecord[] = [];
  const walk = (value: unknown, at: string): unknown => {
    if (Array.isArray(value)) {
      return value.map((item, index) => {
        const where = `${at}[${index}]`;
        const signals = flagged(item);
        if (!signals) return walk(item, where);
        // A container whose own records hold the problem is screened deeper instead of withheld whole.
        if (item && typeof item === 'object') {
          const mark = withheld.length;
          const inner = walk(item, where);
          if (withheld.length > mark && !flagged(inner)) return inner;
          withheld.length = mark;
        }
        withheld.push({ path: where, threat_signals: signals });
        return { withheld: true, reason: 'untrusted content removed by Siftvane', threat_signals: signals };
      });
    }
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item, at + '.' + key)]));
    }
    return value;
  };
  const screened = walk(document, '$');
  return withheld.length ? { text: JSON.stringify(screened, null, 2), withheld } : null;
}

/**
 * Screens line-oriented text (CSV rows, transcript, log or notes lines) line by line. A line that carries an injection
 * or secret is replaced by a marker naming its signals, so the rest of the file stays usable. Returns null when no
 * single line is flagged: a directive spread over several lines is left to the whole-file scan, which quarantines it.
 */
export function screenLineRecords(text: string): { text: string; withheld: WithheldRecord[] } | null {
  const withheld: WithheldRecord[] = [];
  const lines = text.split('\n').map((line, index) => {
    const signals = line.trim() ? flagged(line) : null;
    if (!signals) return line;
    withheld.push({ path: `line ${index + 1}`, threat_signals: signals });
    return `[line ${index + 1} withheld by Siftvane: ${signals.join(', ')}]`;
  });
  return withheld.length ? { text: lines.join('\n'), withheld } : null;
}

/** The record-level screener for an attachment type: JSON by array element, CSV and plain text by line. */
export function screenRecords(text: string, mime: string, name: string) {
  if (mime === 'application/json' || /\.json$/i.test(name)) return screenJsonRecords(text);
  if (['text/csv', 'text/plain', 'text/markdown'].includes(mime) || /\.(?:csv|txt|md)$/i.test(name)) return screenLineRecords(text);
  return null;
}
