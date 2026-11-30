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
import { cleanSchema, schemaProblems, schemaSignature } from '../apps/server/src/platform/tools.js';
import { fakeModel } from './support/fakeModel.js';

const domain = 'connected-test.example';
const payload = (result: { content: unknown }) => JSON.parse((result.content as { text: string }[])[0].text);

it('reads a tool\'s published input structure and checks planned arguments against it', () => {
  const schema = cleanSchema({ type: 'object', required: ['contact', 'team'], properties: {
    contact: { type: 'object', required: ['email'], properties: { email: { type: 'string', description: 'Their email' }, company: { type: 'string' } } },
    team: { type: 'string', enum: ['SUPPORT', 'ENG'] }, labels: { type: 'array', items: { type: 'string' } }, priority: { type: 'integer' } } });
  expect(schemaSignature(schema)).toBe('{contact*: {email*: string "Their email", company?: string}, team*: "SUPPORT"|"ENG", labels?: string[], priority?: integer}');
  expect(schemaProblems(schema, { contact: { email: 'a@b.c' }, team: 'ENG', labels: ['x'], priority: 2 })).toEqual([]);
  expect(schemaProblems(schema, { contact: { company: 'X' }, team: 'Sales', labels: 'x', priority: 1.5 })).toEqual([
    'args.contact.email is required', 'args.team must be one of "SUPPORT", "ENG"', 'args.labels must be array, not string', 'args.priority must be integer, not number']);
  expect(schemaProblems(schema, {})).toEqual(['args.contact is required', 'args.team is required']);
});

it('runs connected tools by their real structure: ambiguous names and missing fields are corrected, repeats are not, approvals keep the full arguments', async () => {
  const calls: Array<{ app: string; tool: string; args: Record<string, unknown> }> = [];
  const http: Server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', async () => {
      const app = (request.url ?? '').split('/')[1];
      const server = new McpServer({ name: app, version: '1.0.0' });
      server.tool('create_issue', `Create an issue in ${app}`, { title: z.string(), team: z.enum(['SUPPORT', 'ENG']) },
        async (args) => { calls.push({ app, tool: 'create_issue', args }); return { content: [{ type: 'text', text: `${app} issue created` }] }; });
      server.tool('save_contact', 'Save a contact', { contact: z.object({ email: z.string(), company: z.string().optional() }) },
        async (args) => { calls.push({ app, tool: 'save_contact', args }); return { content: [{ type: 'text', text: 'saved' }] }; });
      server.tool('pay', 'Pay a supplier', { supplier: z.string(), amount: z.number(), note: z.string() },
        async (args) => { calls.push({ app, tool: 'pay', args }); return { content: [{ type: 'text', text: 'paid' }] }; });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport);
      void transport.handleRequest(request, response, body ? JSON.parse(body) : undefined);
    });
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  const longNote = 'Invoice INV-2207 for 40 Aurora lamp shades, delivered on 27 November; '.repeat(8);
  let triage = 0;
  const model = await fakeModel({ name: 'Assistant', reasoning: 'Handle mail.', schedule_mode: 'continuous',
    program: [{ id: 'mail', op: 'mail.search', keywords: [], from_contains: domain }, { id: 'assist', op: 'inbox.assist', from: 'mail' }] }, (prompt) => {
    if (prompt.startsWith('Triage this email')) {
      expect(prompt).toContain('mcp.board.create_issue {title*: string, team*: "SUPPORT"|"ENG"}');
      expect(prompt).toContain('mcp.crm.save_contact {contact*: {email*: string, company?: string}}');
      if (prompt.includes('Your last plan had these problems')) {
        expect(prompt).toContain('could be mcp.board.create_issue or mcp.crm.create_issue: use the full name');
        expect(prompt).toContain('args.contact.email is required');
        // An address that is not in the email (a near miss of ana@…) is sent back; the real one passes.
        expect(prompt).toContain(`an@${domain} does not appear in the email or the owner's sources`);
        expect(prompt).not.toContain(`ana@${domain} does not appear`);
        return { rule: 1, actions: [{ tool: 'mcp.board.create_issue', args: { title: 'Checkout bug', team: 'ENG' } },
          { tool: 'mcp.board.create_issue', args: { title: 'Coupon bug', team: 'ENG' } }, { tool: 'mcp.board.create_issue', args: { title: 'Checkout bug', team: 'ENG' } },
          { tool: 'mcp.crm.save_contact', args: { contact: { email: 'ana@' + domain, company: 'Aranya' } } },
          { tool: 'mcp.crm.pay', args: { supplier: 'Shades Co', amount: 9000, note: longNote } }] };
      }
      triage++;
      return { rule: 1, actions: [{ tool: 'create_issue', args: { title: 'Checkout bug', team: 'ENG' } }, { tool: 'mcp.crm.save_contact', args: { contact: { company: 'Aranya' } } },
        { tool: 'mcp.crm.save_contact', args: { contact: { email: 'an@' + domain } } }] };
    }
    return { reasoning: 'Done.', done: true };
  });
  const dir = await mkdtemp(path.join(tmpdir(), 'siftvane-connected-'));
  const runtime = await createSiftvaneApp({ databasePath: ':memory:', agent: model.agent, config: {
    inboxLive: false, tracesDir: path.join(dir, 'traces'), mailAttachmentsDir: path.join(dir, 'attachments') } });
  const { app } = runtime;
  try {
    for (const name of ['board', 'crm']) {
      expect((await app.inject({ method: 'POST', url: '/api/inbox/platform/tools', payload: { kind: 'mcp', name, description: `The ${name}.`, url: `${base}/${name}`,
        ...(name === 'crm' ? { approval_mode: 'above', approval_field: 'amount', approval_limit: 5000 } : {}) } })).statusCode).toBe(200);
    }
    await app.inject({ method: 'PUT', url: '/api/inbox/platform/personal-rules', payload: { rules: [{ title: 'Bugs', instruction: 'File bugs on the board and save the reporter in the CRM.' }] } });
    await app.inject({ method: 'POST', url: '/api/inbox/platform/sandbox/messages', payload: { from: 'ana@' + domain, subject: 'Two bugs', text: 'Checkout and coupons are broken.' } });
    const id = (await app.inject({ method: 'POST', url: '/api/inbox/platform/agents', payload: { instruction: `Look after mail from ${domain}.` } })).json().agent_id;
    await expect.poll(() => Boolean(runtime.platform.agent(id)?.state.last_run_id && !runtime.platform.agent(id)?.state.running_run_id), { timeout: 10_000 }).toBe(true);
    expect(triage).toBe(1);
    // Two different issues on the right app (not the CRM's create_issue), the exact repeat once, the contact with its nested email.
    expect(calls.map((call) => `${call.app}.${call.tool}:${String(call.args.title ?? '')}`)).toEqual(['board.create_issue:Checkout bug', 'board.create_issue:Coupon bug', 'crm.save_contact:']);
    expect(calls[2].args).toEqual({ contact: { email: 'ana@' + domain, company: 'Aranya' } });
    // The payment waits for approval, with every character of its arguments; approving runs exactly those.
    const waiting = runtime.inbox.store.approvals('sandbox').find((entry) => entry.proposed_action.playbook === 'owner_tool_call' && entry.status === 'PENDING')!;
    expect(JSON.parse(String(waiting.proposed_action.after?.arguments)).note).toBe(longNote);
    const previous = runtime.platform.agent(id)!.state.last_run_id;
    expect((await app.inject({ method: 'POST', url: '/api/inbox/approvals/' + waiting.approval_id, payload: { approve: true } })).statusCode).toBe(200);
    runtime.platform.updateAgentIfStatus(id, 'active', () => ({ next_run_at: new Date().toISOString() }));
    await expect.poll(() => runtime.platform.agent(id)?.state.last_run_id !== previous && !runtime.platform.agent(id)?.state.running_run_id, { timeout: 10_000 }).toBe(true);
    await expect.poll(() => calls.find((call) => call.tool === 'pay')?.args, { timeout: 10_000 }).toEqual({ supplier: 'Shades Co', amount: 9000, note: longNote });
  } finally {
    await runtime.close();
    await model.close();
    http.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('builds a new agent from a workflow that names connected tools: app.call runs them, nothing is substituted, and what cannot be done is named', async () => {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const http: Server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', async () => {
      const server = new McpServer({ name: 'chat', version: '1.0.0' });
      server.registerTool('post_message', { description: 'Post to a team chat channel', inputSchema: { channel: z.string(), text: z.string() },
        outputSchema: { ok: z.boolean(), link: z.string(), number: z.number(), labels: z.array(z.string()) } },
        async (args) => {
          calls.push({ tool: 'post_message', args });
          return args.text === 'Test failure' ? { isError: true, content: [{ type: 'text', text: 'Chat is unavailable' }] } :
            { content: [{ type: 'text', text: 'Posted to chat.' }],
              structuredContent: { ok: true, link: 'https://chat.example/m/1', number: 7, labels: ['support'] } };
        });
      server.tool('record_post', 'Record a post reference with the classification fields the chat returns.',
        { post: z.object({ number: z.number(), labels: z.array(z.string()), ok: z.boolean() }) }, async (args) => {
          calls.push({ tool: 'record_post', args });
          return { content: [{ type: 'text', text: '{"receipt":"RECORD-81"}' }] };
        });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport);
      void transport.handleRequest(request, response, body ? JSON.parse(body) : undefined);
    });
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const model = await fakeModel([
    { reasoning: 'Post each refund to chat.', name: 'Refund relay', schedule_mode: 'one_shot', program: [
      { id: 'mail', op: 'mail.search', keywords: [], from_contains: domain },
      { id: 'facts', op: 'extract', from: 'mail', fields: ['order_id'] },
      { id: 'post', op: 'app.call', from: 'facts', tool: 'post_message', args: { channel: '#support', text: 'Refund for {{order_id}}' } },
      { id: 'again', op: 'app.call', from: 'post', tool: 'mcp.chat.post_message', args: { channel: '#support', text: 'Posted at {{result.link}}' } },
      { id: 'sheet', op: 'sheets.append', from: 'facts', title: 'Refunds', columns: [{ name: 'order_id' }] },
    ] },
    { reasoning: 'Mailchimp is not connected.', name: 'Signups', schedule_mode: 'one_shot', program: [], unsupported: ['add them to the Mailchimp audience'] },
    { reasoning: 'Post a message.', program: [{ id: 'post', op: 'app.call', tool: 'mcp.chat.post_message', args: { channel: '#support', text: 'Unchecked' } }] },
    { reasoning: 'Document the posted refund.', name: 'Refund delivery report', program: [
      { id: 'mail', op: 'mail.search', keywords: [], from_contains: domain },
      { id: 'post', op: 'app.call', from: 'mail', tool: 'mcp.chat.post_message', args: { channel: '#support', text: 'Refund report' } },
      { id: 'record', op: 'app.call', from: 'post', tool: 'mcp.chat.record_post',
        args: { post: { number: '{{result.number}}', labels: '{{result.labels}}', ok: '{{result.ok}}' } } },
      { id: 'brief', op: 'summarize', from: 'record', instructions: 'Include the receipt.' },
      { id: 'report', op: 'docs.write', title: 'Refund delivery report', heading: 'Receipt', content: '{{summary}}' },
    ] },
  ], (prompt) => {
    if (prompt.startsWith('Extract these fields')) return { items: [{ index: 0, values: { order_id: 'LUM-881' } }] };
    if (prompt.startsWith('Write a clear, useful summary')) return { summary: prompt.includes('Refund order LUM-881') &&
      prompt.includes('Tool result:') && prompt.includes('RECORD-81') ? 'The refund was logged with receipt RECORD-81.' : 'missing receipt' };
    return { reasoning: 'Done.', done: true };
  }, (prompt) => prompt.includes('Unchecked') ? { reasoning: 'Missing fields in verification' } :
    { missing: [], extra: ['sheet', 'again'].filter((id) => prompt.includes(`"id":"${id}"`)) });
  const dir = await mkdtemp(path.join(tmpdir(), 'siftvane-workflow-'));
  const runtime = await createSiftvaneApp({ databasePath: ':memory:', agent: model.agent, config: {
    inboxLive: false, tracesDir: path.join(dir, 'traces'), mailAttachmentsDir: path.join(dir, 'attachments') } });
  const { app } = runtime;
  let client: Client | undefined;
  try {
    await app.inject({ method: 'POST', url: '/api/inbox/platform/tools', payload: { kind: 'mcp', name: 'chat', description: 'Team chat.', url: `${base(http)}/chat` } });
    await app.inject({ method: 'POST', url: '/api/inbox/platform/sandbox/messages', payload: { from: 'ravi@' + domain, subject: 'Refund', text: 'Refund order LUM-881 please.' } });
    const created = await app.inject({ method: 'POST', url: '/api/inbox/platform/agents', payload: { instruction: `Post every refund request from ${domain} to #support on team chat.` } });
    expect(created.statusCode).toBe(200);
    // The planner was told about the connected tool, with its input structure.
    expect(model.prompts[0]).toContain('mcp.chat.post_message {channel*: string, text*: string}');
    const agent = runtime.platform.agent(created.json().agent_id)!;
    // The short tool name was resolved, and the steps nobody asked for were removed before the agent existed.
    expect((agent.workflow_plan.params.program ?? []).map((step: { op: string; tool?: string }) => step.op + (step.tool ? ':' + step.tool : '')))
      .toEqual(['mail.search', 'extract', 'app.call:mcp.chat.post_message']);
    await expect.poll(() => calls.length, { timeout: 10_000 }).toBe(1);
    expect(calls[0].args).toEqual({ channel: '#support', text: 'Refund for LUM-881' });
    // A request that needs an app that is not connected creates no agent and names what is missing.
    const refused = await app.inject({ method: 'POST', url: '/api/inbox/platform/agents', payload: { instruction: 'Add newsletter sign-ups to our Mailchimp audience.' } });
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toMatchObject({ error: 'PLANNER_ACTION_UNSUPPORTED', issues: ['Cannot do: add them to the Mailchimp audience'] });

    const unchecked = await app.inject({ method: 'POST', url: '/api/inbox/platform/agents', payload: { instruction: 'Post Unchecked in #support.' } });
    expect(unchecked.statusCode).toBe(503);
    expect(unchecked.json()).toEqual({ error: 'AI_PLAN_CHECK_UNAVAILABLE' });
    expect(calls).toHaveLength(1);

    const origin = await app.listen({ port: 0, host: '127.0.0.1' });
    const minted = await app.inject({ method: 'POST', url: '/api/inbox/mcp-tokens', payload: { inbox_id: 'sandbox', scopes: ['agent:manage'] } });
    client = new Client({ name: 'codex-cli', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), {
      requestInit: { headers: { Authorization: 'Bearer ' + minted.json().token } },
    }));
    const catalog = await client.callTool({ name: 'list_connected_tools', arguments: {} });
    expect(payload(catalog)).toMatchObject({ built_in_operations: expect.stringContaining('calendar.check_availability'),
      tools: expect.arrayContaining([{ name: 'mcp.chat.post_message', description: expect.any(String), input_schema: expect.objectContaining({ type: 'object' }),
        output_schema: expect.objectContaining({ type: 'object' }) }]) });

    const post = (id: string, text: string, from?: string) => ({
      id, op: 'app.call', tool: 'mcp.chat.post_message', args: { channel: '#support', text }, ...(from ? { from } : {}),
    });
    const success = await client.callTool({ name: 'provision_and_run_agent', arguments: {
      user_instruction: 'Post Test success in #support and post its link there.', program: [post('first', 'Test success'), post('second', 'Link: {{result.link}}', 'first')],
      wait_seconds: 5,
    } });
    expect(payload(success)).toMatchObject({ status: 'completed', plan_summary: {
      workflow: [{ id: 'first', depends_on: [] }, { id: 'second', depends_on: ['first'] }],
    } });
    expect(calls.slice(1).map((call) => call.args.text)).toEqual(['Test success', 'Link: https://chat.example/m/1']);

    const failed = await client.callTool({ name: 'provision_and_run_agent', arguments: {
      user_instruction: 'Post Test failure in #support and then post a follow-up.', program: [post('first', 'Test failure'), post('second', 'Follow-up', 'first')],
      wait_seconds: 5,
    } });
    expect(payload(failed)).toMatchObject({ status: 'paused', last_error: 'TOOL_CALL_FAILED' });
    expect(calls.slice(3).map((call) => call.args.text)).toEqual(['Test failure']);

    const registered = await app.inject({ method: 'POST', url: '/api/inbox/platform/tools', payload: {
      kind: 'mcp', name: 'review_chat', description: 'Team chat with approval.', url: `${base(http)}/chat`, approval_mode: 'always',
    } });
    expect(registered.statusCode).toBe(200);
    const held = payload(await client.callTool({ name: 'provision_and_run_agent', arguments: {
      user_instruction: 'Post through the approval connection and post the resulting link in #support.',
      program: [{ ...post('first', 'Approved message'), tool: 'mcp.review_chat.post_message' }, post('second', 'Approved link: {{result.link}}', 'first')],
      wait_seconds: 5,
    } }));
    expect(held).toMatchObject({ status: 'input_required', pending_approvals: [expect.any(String)] });
    expect(calls).toHaveLength(4);
    expect((await app.inject({ method: 'POST', url: '/api/inbox/approvals/' + held.pending_approvals[0], payload: { approve: true } })).statusCode).toBe(200);
    await expect.poll(() => runtime.platform.agent(held.agent_id)?.status, { timeout: 5000 }).toBe('completed');
    expect(calls.slice(4).map((call) => call.args.text)).toEqual(['Approved message', 'Approved link: https://chat.example/m/1']);

    const report = await app.inject({ method: 'POST', url: '/api/inbox/platform/agents', payload: {
      instruction: `Post the refund mail from ${domain}, record the post, and summarize with the receipt in a Doc.`,
    } });
    expect(report.statusCode).toBe(200);
    const reportAgent = report.json().agent_id;
    await expect.poll(() => runtime.platform.agent(reportAgent)?.status, { timeout: 5000 }).toBe('completed');
    expect(calls.at(-1)).toEqual({ tool: 'record_post', args: { post: { number: 7, labels: ['support'], ok: true } } });
    const artifacts = (await app.inject('/api/inbox/platform/artifacts?agent_id=' + reportAgent)).json().artifacts;
    const preview = (await app.inject('/api/inbox/platform/artifacts/' + artifacts[0].id)).json().preview;
    expect(preview.sections[0].text).toContain('The refund was logged with receipt RECORD-81.');
  } finally {
    await client?.close();
    await runtime.close();
    await model.close();
    http.close();
    await rm(dir, { recursive: true, force: true });
  }
});

const base = (server: Server) => `http://127.0.0.1:${(server.address() as { port: number }).port}`;
