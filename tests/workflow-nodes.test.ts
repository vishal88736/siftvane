// Every workflow operation, provisioned through the MCP provision_and_run_agent tool on both routes: a program composed
// by the MCP client, and a plain-language instruction planned by the server's AI. Each node must reach its tool, and a
// node that cannot finish must stop the agent with a readable error.
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StreamableHTTPClientTransport } from '../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js';
import { McpServer } from '../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js';
import { StreamableHTTPServerTransport } from '../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/server/streamableHttp.js';
import { expect, it } from 'vitest';
import { z } from '../apps/server/node_modules/zod/index.js';
import { createSiftvaneApp } from '../apps/server/src/app.js';
import { sandboxMcpOwner } from '../apps/server/src/auth/google.js';
import { fakeModel } from './support/fakeModel.js';

const scopes = ['mail:read', 'attachment:extract', 'mail:draft', 'mail:send', 'mail:label', 'calendar:propose', 'agent:manage',
  'workspace:read', 'workspace:write', 'photos:read'];
const payload = (result: { content: unknown }) => {
  const text = (result.content as { text: string }[])[0].text;
  try { return JSON.parse(text); } catch { return { raw: text }; }
};

type Case = { op: string; program: Record<string, unknown>[]; status?: string; tool?: string; error?: string };
const cases: Case[] = [
  { op: 'mail.search', program: [{ id: 'm', op: 'mail.search', keywords: ['invoice'] }], tool: 'mail_search' },
  { op: 'mail.read_thread', program: [{ id: 'm', op: 'mail.search', keywords: ['rehearsal'] }, { id: 't', op: 'mail.read_thread', from: 'm' }], tool: 'read_thread' },
  { op: 'calendar.check_availability', program: [{ id: 'c', op: 'calendar.check_availability', start: '2026-12-08T09:00:00Z', end: '2026-12-08T18:00:00Z' }], tool: 'check_availability' },
  { op: 'calendar.create_event', program: [{ id: 'c', op: 'calendar.create_event', title: 'Smoke test event', start: '2026-12-10T15:00:00Z', end: '2026-12-10T15:30:00Z' }], status: 'input_required', tool: 'calendar.create_event' },
  { op: 'calendar.update_event', program: [{ id: 'c', op: 'calendar.update_event', event_id: 'workflow', title: 'Workflow review (moved)', start: '2026-12-09T11:00:00Z', end: '2026-12-09T11:30:00Z' }], status: 'input_required', tool: 'calendar.update_event' },
  { op: 'calendar.delete_event', program: [{ id: 'c', op: 'calendar.delete_event', event_id: 'wrapup' }], status: 'input_required', tool: 'calendar.delete_event' },
  { op: 'branch', program: [{ id: 'm', op: 'mail.search', keywords: ['invoice'] }, { id: 'b', op: 'branch', from: 'm', condition: 'amount is over 100', when: 'match' }], tool: 'branch' },
  { op: 'photos.extract', program: [{ id: 'p', op: 'photos.extract', category: 'RECEIPTS' }], tool: 'photos_extract' },
  { op: 'filter', program: [{ id: 'm', op: 'mail.search', keywords: ['invoice'] }, { id: 'f', op: 'filter', from: 'm', field: 'subject', contains: 'revised' }], tool: 'filter' },
  { op: 'summarize', program: [{ id: 'm', op: 'mail.search', keywords: ['invoice'] }, { id: 's', op: 'summarize', from: 'm' }], tool: 'summarize' },
  { op: 'extract', program: [{ id: 'm', op: 'mail.search', keywords: ['invoice'] }, { id: 'e', op: 'extract', from: 'm', fields: ['Vendor', 'Amount'] }], tool: 'extract' },
  { op: 'classify', program: [{ id: 'm', op: 'mail.search', keywords: ['invoice'] }, { id: 'k', op: 'classify', from: 'm', condition: 'is a bill' }], tool: 'classify' },
  { op: 'drive.find', program: [{ id: 'd', op: 'drive.find', query: 'Marketing', kind: 'doc' }], tool: 'find_drive_files' },
  { op: 'drive.read', program: [{ id: 'd', op: 'drive.find', query: 'Marketing', kind: 'doc' }, { id: 'r', op: 'drive.read', from: 'd' }], tool: 'read_file' },
  { op: 'sheets.read', program: [{ id: 's', op: 'sheets.read', title: 'Vendor Contacts' }], tool: 'read_file' },
  { op: 'drive.folder', program: [{ id: 'f', op: 'drive.folder', path: ['Smoke', 'Folder'] }], tool: 'ensure_drive_folder' },
  { op: 'drive.save_attachments', program: [{ id: 'm', op: 'mail.search', keywords: ['invoice'], include_attachments: true },
    { id: 'f', op: 'drive.folder', path: ['Smoke', 'Attachments'] }, { id: 'a', op: 'drive.save_attachments', from: 'm', folder: ['Smoke', 'Attachments'] }], tool: 'upload_or_update_drive_file' },
  { op: 'drive.save_text', program: [{ id: 'f', op: 'drive.folder', path: ['Smoke', 'Text'] }, { id: 't', op: 'drive.save_text', folder: ['Smoke', 'Text'], name: 'notes.txt', content: 'Smoke {{date}}' }], tool: 'upload_or_update_drive_file' },
  { op: 'sheets.append', program: [{ id: 'm', op: 'mail.search', keywords: ['invoice'] }, { id: 's', op: 'sheets.append', from: 'm', title: 'Smoke Log', columns: ['Date', 'From', 'Subject'] }], tool: 'append_sheet_rows' },
  { op: 'sheets.upsert', program: [{ id: 'm', op: 'mail.search', keywords: ['invoice'] }, { id: 's', op: 'sheets.upsert', from: 'm', title: 'Smoke Upsert', key_column: 'Subject', columns: ['Subject', 'From'] }], tool: 'upsert_sheet_rows' },
  { op: 'docs.write', program: [{ id: 'd', op: 'docs.write', title: 'Smoke Doc', heading: 'Today', content: 'Hello {{date}}' }], tool: 'append_or_update_doc_section' },
  { op: 'calendar.reminders', program: [{ id: 'm', op: 'mail.search', keywords: ['deadline'] }, { id: 'e', op: 'extract', from: 'm', fields: ['Deadline'] },
    { id: 'r', op: 'calendar.reminders', from: 'e', date_field: 'Deadline', title: 'Deadline reminder' }], tool: 'add_reminder' },
  { op: 'calendar.schedule_meetings', program: [{ id: 'm', op: 'mail.search', subject_contains: 'Meeting request' }, { id: 's', op: 'calendar.schedule_meetings', from: 'm' }], status: 'paused', tool: 'schedule_meeting', error: 'MAIL_NOT_FINISHED' },
  { op: 'inbox.assist', program: [{ id: 'm', op: 'mail.search', keywords: ['rehearsal'] }, { id: 'a', op: 'inbox.assist', from: 'm' }], status: 'paused', tool: 'triage', error: 'MAIL_NOT_FINISHED' },
  { op: 'mail.label', program: [{ id: 'm', op: 'mail.search', keywords: ['newsletter'] }, { id: 'l', op: 'mail.label', from: 'm', label: 'SIFTVANE_SMOKE' }], tool: 'label_message' },
  { op: 'mail.draft_replies', program: [{ id: 'm', op: 'mail.search', keywords: ['rehearsal'] }, { id: 'r', op: 'mail.draft_replies', from: 'm', subject: 'Re: rehearsal', body: 'Thanks, confirmed.' }], status: 'input_required', tool: 'draft_reply' },
  { op: 'mail.send', program: [{ id: 's', op: 'mail.send', to: ['sam@team.example'], subject: 'Smoke test', body: 'Hello {{date}}' }], tool: 'send_email' },
  { op: 'app.call', program: [{ id: 'c', op: 'app.call', tool: 'mcp.chat.post_message', args: { channel: '#smoke', text: 'Smoke test' } }], tool: 'tool_call' },
];

const field = (content: string, name: string) => new RegExp('^' + name + ':\\s*(.+)$', 'im').exec(content)?.[1]?.trim() ?? '';

it('every workflow node reaches its tool from an MCP client program and from plain language, and failures are reported', async () => {
  const appCalls: unknown[] = [];
  const chat: Server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', async () => {
      const server = new McpServer({ name: 'chat', version: '1.0.0' });
      server.registerTool('post_message', { description: 'Post to a team chat channel', inputSchema: { channel: z.string(), text: z.string() } },
        async (args) => { appCalls.push(args); return { content: [{ type: 'text', text: 'Posted.' }] }; });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport);
      void transport.handleRequest(request, response, body ? JSON.parse(body) : undefined);
    });
  });
  await new Promise<void>((resolve) => chat.listen(0, '127.0.0.1', resolve));
  const model = await fakeModel(cases.map((entry) => ({ reasoning: 'Smoke.', name: 'NL ' + entry.op, schedule_mode: 'one_shot', program: entry.program })), (prompt) => {
    const items = prompt.split('\n').filter((line) => line.startsWith('{"index"')).map((line) => JSON.parse(line) as { index: number; content: string });
    if (prompt.startsWith('Extract these fields')) {
      const names = JSON.parse(/Extract these fields from each item: (\[.*?\])\./.exec(prompt)![1]) as string[];
      return { items: items.map((item) => ({ index: item.index, values: Object.fromEntries(names.map((name) => [name, field(item.content, name)])) })) };
    }
    if (prompt.startsWith('For each item decide')) return { matches: items.map((item) => item.index) };
    if (prompt.startsWith('Write a clear, useful summary')) return { summary: `Summary of ${items.length} items.` };
    return { reasoning: 'Done.', done: true, reply: 'Thanks, confirmed.', body: 'Thanks, confirmed.' };
  });
  const dir = await mkdtemp(path.join(tmpdir(), 'siftvane-node-smoke-'));
  const runtime = await createSiftvaneApp({ databasePath: ':memory:', agent: model.agent, config: {
    inboxLive: false, tracesDir: path.join(dir, 'traces'), mailAttachmentsDir: path.join(dir, 'attachments') } });
  const report: Record<string, unknown>[] = [];
  try {
    await runtime.app.inject({ method: 'POST', url: '/api/inbox/platform/tools', payload: { kind: 'mcp', name: 'chat', description: 'Team chat.',
      url: `http://127.0.0.1:${(chat.address() as { port: number }).port}/chat` } });
    const origin = await runtime.app.listen({ port: 0, host: '127.0.0.1' });
    const minted = await runtime.app.inject({ method: 'POST', url: '/api/inbox/mcp-tokens', payload: { inbox_id: 'sandbox', scopes } });
    const client = new Client({ name: 'antigravity', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), { requestInit: { headers: { Authorization: 'Bearer ' + minted.json().token } } }));
    const instruction = (op: string) => `Smoke test for the ${op} operation` + (op === 'mail.send' ? ', email sam@team.example.' : '.');
    for (const route of ['A-client-program', 'B-natural-language'] as const) for (const entry of cases) {
      const before = appCalls.length;
      const result = await client.callTool({ name: 'provision_and_run_agent', arguments: {
        user_instruction: instruction(entry.op), ...(route === 'A-client-program' ? { program: entry.program } : {}), schedule_mode: 'one_shot', wait_seconds: 20 } });
      const body = payload(result);
      const agent = body.agent_id ? runtime.platform.agent(body.agent_id) : undefined;
      const logs = body.agent_id ? runtime.platform.logs(sandboxMcpOwner, { agentId: body.agent_id, limit: 100 }).reverse()
        .map((log) => ({ service: log.service, action: log.action_name, verdict: log.policy_verdict, rule: log.policy_rule_id, verified: log.verified,
          out: String(log.output_summary ?? '').slice(0, 150) })) : [];
      report.push({ route, op: entry.op, status: body.status, last_error: body.last_error, error: body.error ?? body.raw,
        planned: (agent?.workflow_plan.params.program ?? []).map((step: { op: string }) => step.op).join(' > '),
        error_message: body.error_message,
        pending: Array.isArray(body.pending_approvals) ? body.pending_approvals.length : body.pending_approvals,
        observed: agent?.state.observed ?? agent?.state.notes, appCalls: appCalls.length - before, logs });
    }
    await client.close();
  } finally {
    await runtime.close(); await model.close(); chat.close();
    await rm(dir, { recursive: true, force: true });
  }
  for (const row of report) {
    const entry = cases.find((item) => item.op === row.op)!;
    const label = `${row.route} ${row.op}`;
    expect({ label, status: row.status, last_error: row.last_error ?? null }).toEqual({ label, status: entry.status ?? 'completed', last_error: entry.error ?? null });
    expect((row.logs as { action: string }[]).map((log) => log.action), label).toContain(entry.tool);
    if (entry.error) expect(row.error_message, label).toMatch(/one-time run/);
    if (row.op === 'app.call') expect(row.appCalls, label).toBe(1);
  }
  expect(report).toHaveLength(cases.length * 2);
}, 600_000);
