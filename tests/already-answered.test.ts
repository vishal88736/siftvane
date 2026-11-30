// An inbox assistant must not answer an email the owner already replied to in the same thread: it is skipped and logged,
// while a new, unanswered email in another thread is still handled.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StreamableHTTPClientTransport } from '../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js';
import { expect, it } from 'vitest';
import { createSiftvaneApp } from '../apps/server/src/app.js';
import { sandboxClock, sandboxOwner } from '../apps/server/src/sandbox/seed.js';
import { fakeModel } from './support/fakeModel.js';

it('skips a client question the owner already answered in its thread and still triages a new one', async () => {
  const triaged: string[] = [];
  const model = await fakeModel({ reasoning: 'Unused.', program: [] }, (prompt) => {
    if (prompt.startsWith('Triage this email')) { triaged.push(prompt); return { rule: 0, noise: false, actions: [] }; }
    return { reasoning: 'Done.', done: true };
  });
  const dir = await mkdtemp(path.join(tmpdir(), 'siftvane-answered-'));
  const runtime = await createSiftvaneApp({ databasePath: ':memory:', agent: model.agent, config: {
    inboxLive: false, tracesDir: path.join(dir, 'traces'), mailAttachmentsDir: path.join(dir, 'attachments') } });
  try {
    const at = (minutes: number) => new Date(Date.parse(sandboxClock) - minutes * 60_000).toISOString();
    const insert = runtime.inbox.store.sqlite.prepare("INSERT INTO inbox_sandbox_messages VALUES (?, 'workspace', ?)");
    const mail = (id: string, thread: string, from: string, subject: string, text: string, minutes: number, sent = false) => insert.run(id, JSON.stringify({
      id, threadId: thread, from, subject, text, receivedAt: at(minutes), labels: sent ? ['SENT'] : ['INBOX'], verifiedSender: false, sent }));
    mail('quote-old', 'quote-old', 'Neha Gupta <neha@gupta-legal.example>', 'Quote request: payment terms', 'What are your payment terms?', 90);
    mail('quote-old-re', 'quote-old', sandboxOwner, 'Re: Quote request: payment terms', 'We ask for 50% upfront and 50% on delivery.', 60, true);
    mail('quote-new', 'quote-new', 'Rohan Kapoor <rohan@brightfin.example>', 'Quote request: logo', 'How much is a logo?', 10);

    const origin = await runtime.app.listen({ port: 0, host: '127.0.0.1' });
    const minted = await runtime.app.inject({ method: 'POST', url: '/api/inbox/mcp-tokens', payload: { inbox_id: 'sandbox', scopes: ['mail:read', 'mail:draft', 'agent:manage'] } });
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), { requestInit: { headers: { Authorization: 'Bearer ' + minted.json().token } } }));
    const result = await client.callTool({ name: 'provision_and_run_agent', arguments: {
      user_instruction: 'Answer new client quote requests the way I usually do.',
      program: [{ id: 'm', op: 'mail.search', keywords: ['Quote request'] }, { id: 'a', op: 'inbox.assist', from: 'm' }], schedule_mode: 'one_shot', wait_seconds: 20 } });
    const agentId = JSON.parse((result.content as { text: string }[])[0].text).agent_id as string;
    await client.close();

    const logs = runtime.inbox.store.sqlite.prepare('SELECT message_id, policy_rule_id, output_summary FROM agent_execution_logs WHERE agent_id=?').all(agentId) as
      { message_id: string | null; policy_rule_id: string; output_summary: string }[];
    expect(logs.find((log) => log.message_id === 'quote-old')).toMatchObject({ policy_rule_id: 'ALREADY_ANSWERED', output_summary: expect.stringContaining('already replied') });
    expect(triaged.some((prompt) => prompt.includes('payment terms'))).toBe(false);
    expect(triaged.some((prompt) => prompt.includes('How much is a logo'))).toBe(true);
  } finally {
    await runtime.close(); await model.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);
