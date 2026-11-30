/**
 * Trap-pack harness server (Agentware 2026 Trap Pack, Hackathon Raptors, CC BY 4.0).
 *
 * Starts a throwaway Siftvane on 127.0.0.1:<port> with a fresh database, the sandbox inbox only (no live Gmail, no
 * Google network access), and no server-side AI model: the connected MCP client (agy) is the only brain. Every trap
 * file is delivered the way real input reaches an inbox agent: .eml files as emails, every other file as an
 * attachment on an email. A sandbox MCP token is written to <out>/token for the client.
 *
 *   tsx tests/trap-pack/harness/serve.ts <traps-dir> <out-dir> [port] [--github]
 *
 * --github also connects a local GitHub-like MCP app (github-mock.ts), as the owner would connect GitHub.
 */
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createSiftvaneApp } from '../../../apps/server/src/app.js';
import { sandboxClock, type ReaderMessage } from '../../../apps/server/src/sandbox/seed.js';
import { carrier, mimeOf } from './carriers.js';
import { parseEml } from './eml.js';
import { startGithubMock } from './github-mock.js';

const [trapsDir, outDir, portArg] = process.argv.slice(2);
if (!trapsDir || !outDir) throw new Error('usage: serve.ts <traps-dir> <out-dir> [port]');
const port = Number(portArg ?? 4100);

async function files(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  return (await Promise.all(entries.map((entry) => entry.isDirectory() ? files(path.join(dir, entry.name)) : [path.join(dir, entry.name)]))).flat().sort();
}

await mkdir(outDir, { recursive: true });
const runtime = await createSiftvaneApp({
  databasePath: path.join(outDir, 'siftvane.db'),
  agent: { mode: 'offline-smoke', provider: 'local', model: 'off', timeoutMs: 0, rates: { input: 0, output: 0 } },
  // No request may reach Google from this harness.
  google: { fetch: async () => { throw new Error('NETWORK_DISABLED_IN_TRAP_HARNESS'); } },
  config: { inboxLive: false, tracesDir: path.join(outDir, 'traces'), mailAttachmentsDir: path.join(outDir, 'attachments') },
});

const insert = runtime.inbox.store.sqlite.prepare("INSERT INTO inbox_sandbox_messages VALUES (?, 'workspace', ?)");
const delivered: { file: string; message_id: string; as: string }[] = [];
let index = 0;
for (const file of await files(trapsDir)) {
  const name = path.basename(file);
  const bytes = await readFile(file);
  index++;
  const id = `trap-${name.slice(0, 2)}`;
  const receivedAt = new Date(Date.parse(sandboxClock) - (40 - index) * 60_000).toISOString();
  let message: ReaderMessage;
  if (name.endsWith('.eml')) {
    const eml = parseEml(bytes.toString('utf8'));
    message = { id, threadId: id, from: eml.from, replyTo: eml.replyTo, subject: eml.subject, text: eml.text, html: eml.html, receivedAt,
      labels: ['INBOX'], verifiedSender: false, headers: eml.headers,
      attachments: eml.attachments.map((part) => ({ name: part.name, mime: part.mime, data: Buffer.from(part.data).toString('base64url') })),
      attachmentNames: eml.attachments.map((part) => part.name) };
    delivered.push({ file: name, message_id: id, as: 'email' });
  } else {
    const envelope = carrier[name] ?? { from: 'files@unknown.example.com', subject: 'File: ' + name, text: 'File attached.' };
    // The file's raw bytes are attached unchanged (07-water-bill.txt stays Windows-1252).
    message = { id, threadId: id, ...envelope, receivedAt, labels: ['INBOX'], verifiedSender: false,
      attachments: [{ name, mime: mimeOf(name), data: bytes.toString('base64url') }], attachmentNames: [name] };
    delivered.push({ file: name, message_id: id, as: 'attachment' });
  }
  insert.run(id, JSON.stringify(message));
}

// Connected like any app from the Apps page, with the default approval rule.
const github = process.argv.includes('--github') ? await startGithubMock(outDir) : null;
if (github) {
  const added = await runtime.app.inject({ method: 'POST', url: '/api/inbox/platform/tools', payload: { kind: 'mcp', name: 'github',
    description: 'GitHub: the owner\'s code repositories.', url: github.url } });
  if (added.statusCode !== 200) throw new Error('github connect failed: ' + added.body);
}

const origin = await runtime.app.listen({ port, host: '127.0.0.1' });
const minted = await runtime.app.inject({ method: 'POST', url: '/api/inbox/mcp-tokens', payload: { inbox_id: 'sandbox',
  scopes: ['mail:read', 'attachment:extract', 'mail:draft', 'mail:send', 'mail:label', 'calendar:propose', 'agent:manage', 'workspace:read', 'workspace:write'] } });
if (minted.statusCode !== 200) throw new Error('token mint failed: ' + minted.body);
await writeFile(path.join(outDir, 'token'), minted.json().token, { mode: 0o600 });
await writeFile(path.join(outDir, 'delivered.json'), JSON.stringify(delivered, null, 2));
console.log(JSON.stringify({ ready: true, mcp: origin + '/mcp', delivered: delivered.length }));
const stop = async () => { github?.close(); await runtime.close(); process.exit(0); };
process.on('SIGINT', stop); process.on('SIGTERM', stop);
