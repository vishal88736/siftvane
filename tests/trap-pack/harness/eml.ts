/** Minimal RFC 822 / MIME reader for the trap-pack emails: headers, nested multiparts, base64 and quoted-printable. */
export interface ParsedEml {
  from: string; replyTo?: string; subject: string; text: string; html?: string;
  headers: Record<string, string>; attachments: { name: string; mime: string; data: Uint8Array }[];
}

function split(raw: string) {
  const normalized = raw.replace(/\r\n/g, '\n');
  const cut = normalized.indexOf('\n\n');
  const head = cut < 0 ? normalized : normalized.slice(0, cut);
  const body = cut < 0 ? '' : normalized.slice(cut + 2);
  const headers: Record<string, string> = {};
  for (const line of head.replace(/\n[ \t]+/g, ' ').split('\n')) {
    const colon = line.indexOf(':');
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { headers, body };
}

function decode(body: string, encoding = '') {
  if (/base64/i.test(encoding)) return Buffer.from(body.replace(/\s+/g, ''), 'base64');
  if (/quoted-printable/i.test(encoding)) {
    return Buffer.from(body.replace(/=\n/g, '').replace(/=([0-9A-F]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))), 'latin1');
  }
  return Buffer.from(body, 'utf8');
}

const address = (value = '') => (/<([^>]+)>/.exec(value)?.[1] ?? value).trim().toLowerCase();

export function parseEml(raw: string): ParsedEml {
  const top = split(raw);
  const result: ParsedEml = { from: address(top.headers.from), replyTo: top.headers['reply-to'] ? address(top.headers['reply-to']) : undefined,
    subject: top.headers.subject ?? '(No Subject)', text: '', headers: {}, attachments: [] };
  for (const name of ['list-unsubscribe', 'precedence', 'auto-submitted', 'reply-to']) if (top.headers[name]) result.headers[name] = top.headers[name];
  const walk = (headers: Record<string, string>, body: string) => {
    const type = headers['content-type'] ?? 'text/plain';
    const boundary = /boundary="?([^";]+)"?/i.exec(type)?.[1];
    if (/^multipart\//i.test(type) && boundary) {
      for (const part of body.split('--' + boundary).slice(1)) {
        if (part.startsWith('--')) break;
        const child = split(part.replace(/^\n/, ''));
        walk(child.headers, child.body);
      }
      return;
    }
    const data = decode(body, headers['content-transfer-encoding']);
    const filename = /filename="?([^";]+)"?/i.exec(headers['content-disposition'] ?? '')?.[1] ?? /name="?([^";]+)"?/i.exec(type)?.[1];
    const mime = type.split(';')[0].trim().toLowerCase();
    if (filename || /attachment/i.test(headers['content-disposition'] ?? '')) {
      result.attachments.push({ name: filename ?? 'attachment', mime, data });
    } else if (mime === 'text/html') result.html = (result.html ? result.html + '\n' : '') + data.toString('utf8');
    else if (mime === 'text/plain') result.text += (result.text ? '\n' : '') + data.toString('utf8');
  };
  walk(top.headers, top.body);
  result.text = result.text.trim();
  return result;
}
