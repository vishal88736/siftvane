/** Reject template placeholders and drafts with only a greeting or signature. */
export function hasReplyContent(value: unknown): value is string {
  if (typeof value !== 'string' || /\{\{[^}]+\}\}|\[[a-z][a-z ]{0,40}\]/i.test(value)) return false;
  const lines = value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (/^(?:hi|hello|dear|hey)(?:\s+[^,.!?]{1,50})?[,!]?$/i.test(lines[0] ?? '')) lines.shift();
  const closing = lines.findIndex((line) => /^(?:best(?: regards| wishes)?|(?:kind |warm )?regards|sincerely|cheers|respectfully|yours(?: truly| sincerely)?)[,.!]?$/i.test(line));
  return (closing === -1 ? lines : lines.slice(0, closing)).some((line) => /[\p{L}\p{N}]/u.test(line));
}
