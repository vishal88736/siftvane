// A reply may truthfully say what the agent just did. Rows a workflow recorded in a sheet (and reminders it added) are completed
// actions for each email, given to the reply fact check; without them a true "I've recorded your request" was rejected.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StreamableHTTPClientTransport } from '../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js';
import { expect, it } from 'vitest';
import { createSiftvaneApp } from '../apps/server/src/app.js';
import { fakeModel } from './support/fakeModel.js';

it('lets a reply mention a row the workflow recorded for that email, and queues it for approval', async () => {
  const checks: string[] = [];
  const model = await fakeModel({ reasoning: 'Unused.', program: [] }, (prompt) => {
    if (prompt.startsWith('Fact-check a draft reply')) {
      checks.push(prompt);
      return { statements: [
        { text: 'Thanks for your note', kind: 'courtesy', supported: true },
        { text: 'I have recorded your request in our tracker', kind: 'action', supported: /recorded this email in the Google Sheet \\"Requests\\"/.test(prompt) },
        { text: 'The request is acknowledged', kind: 'answer', supported: true },
      ] };
    }
    if (/reply/i.test(prompt.slice(0, 400))) return { reply: 'Hi Sam,\n\nThanks for your note. I have recorded your request in our tracker.\n\nBest,\nAlex' };
    return { reasoning: 'Done.', done: true };
  });
  const dir = await mkdtemp(path.join(tmpdir(), 'siftvane-reply-actions-'));
  const runtime = await createSiftvaneApp({ databasePath: ':memory:', agent: model.agent, config: {
    inboxLive: false, tracesDir: path.join(dir, 'traces'), mailAttachmentsDir: path.join(dir, 'attachments') } });
  try {
    const origin = await runtime.app.listen({ port: 0, host: '127.0.0.1' });
    const minted = await runtime.app.inject({ method: 'POST', url: '/api/inbox/mcp-tokens', payload: { inbox_id: 'sandbox',
      scopes: ['mail:read', 'mail:draft', 'agent:manage', 'workspace:read', 'workspace:write'] } });
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), { requestInit: { headers: { Authorization: 'Bearer ' + minted.json().token } } }));
    const result = await client.callTool({ name: 'provision_and_run_agent', arguments: {
      user_instruction: 'Record the demo rehearsal request in a Google Sheet called Requests and reply to confirm it is recorded.',
      program: [
        { id: 'm', op: 'mail.search', keywords: ['rehearsal'], from_contains: 'sam@team.example' },
        { id: 's', op: 'sheets.append', from: 'm', title: 'Requests', columns: ['From', 'Subject'] },
        { id: 'r', op: 'mail.draft_replies', from: 'm', subject: 'Re: Demo rehearsal', body: 'Confirm that the request is recorded.' },
      ], schedule_mode: 'one_shot', wait_seconds: 20 } });
    expect(JSON.parse((result.content as { text: string }[])[0].text).agent_id).toBeTruthy();
    await client.close();
    expect(checks.length).toBeGreaterThan(0);
    expect(checks[0]).toMatch(/ACTIONS ALREADY COMPLETED FOR THIS EMAIL: "recorded this email in the Google Sheet \\"Requests\\"/);
    const replies = runtime.inbox.store.approvals('sandbox').filter((entry) => entry.proposed_action.effectiveContact === 'sam@team.example');
    expect(replies.length).toBeGreaterThan(0);
    expect(String((replies[0].proposed_action.after as { text?: string }).text)).toContain('recorded your request');
  } finally {
    await runtime.close(); await model.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);
