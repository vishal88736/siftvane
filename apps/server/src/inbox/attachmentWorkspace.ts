import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { decodeText, type ReaderAttachment } from './attachments.js';
import { stripHtml } from './reader.js';
import { screenRecords } from './recordScreen.js';

const allowedExtensions: Record<string, string> = {
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'text/calendar': '.ics',
  'text/html': '.html',
  'text/markdown': '.md',
  'application/json': '.json',
};

export function safeAttachmentBytes(part: ReaderAttachment) {
  const extension = allowedExtensions[part.mime];
  if (!extension || !/^[A-Za-z0-9][A-Za-z0-9_. -]{0,120}$/.test(part.name) ||
      part.name.includes('..') || path.extname(part.name).toLowerCase() !== extension) {
    throw new Error('ATTACHMENT_TYPE_OR_NAME_BLOCKED');
  }
  if (part.data.length > 1_000_004 || !/^[A-Za-z0-9_-]+={0,2}$/.test(part.data)) throw new Error('ATTACHMENT_INVALID');
  const bytes = Buffer.from(part.data, 'base64url');
  if (bytes.length > 750_000 || (extension === '.pdf' && !bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) ||
      (extension !== '.pdf' && bytes.includes(0))) throw new Error('ATTACHMENT_INVALID');
  return bytes;
}

export async function stageWorkspaceAttachment(root: string, messageId: string, part: ReaderAttachment, guard: () => void) {
  if (!/^[\w-]{1,160}$/.test(messageId)) throw new Error('ATTACHMENT_PATH_BLOCKED');
  const checked = safeAttachmentBytes(part);
  // An HTML page is staged as the text a person would see, the same text it was screened as: hidden markup never lands on disk.
  const html = part.mime === 'text/html';
  const read = html ? Buffer.from(stripHtml(decodeText(checked)).replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim(), 'utf8') : checked;
  // Data and text files are staged as they were screened: records withheld from the agent are withheld on disk too.
  const records = html ? null : screenRecords(decodeText(checked), part.mime, part.name);
  const bytes = records ? Buffer.from(records.text, 'utf8') : read;
  const name = html ? part.name.replace(/\.html?$/i, '') + '.visible.txt' : part.name;
  guard();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const base = await realpath(root);
  const parent = path.join(base, messageId);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const entry = await lstat(parent);
  if (!entry.isDirectory() || entry.isSymbolicLink() || await realpath(parent) !== parent) throw new Error('ATTACHMENT_PATH_BLOCKED');
  const directory = await mkdtemp(path.join(parent, 'staged-'));
  const filename = path.join(directory, name);
  try {
    guard();
    await writeFile(filename, bytes, { flag: 'wx', mode: 0o600 });
    guard();
    return { path: filename, filename: name, bytes: bytes.length, mime: html ? 'text/plain' : part.mime, trust_level: 'untrusted_external' as const,
      ...(html ? { note: 'Staged as the visible text of the page; hidden markup was removed.' } : {}),
      ...(records ? { note: `Staged with ${records.withheld.length} untrusted record(s) withheld.`, withheld_records: records.withheld } : {}) };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
