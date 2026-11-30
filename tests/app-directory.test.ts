import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { McpServer } from '../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js';
import { StreamableHTTPServerTransport } from '../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/server/streamableHttp.js';
import { expect, it } from 'vitest';
import { z } from '../apps/server/node_modules/zod/index.js';
import { createSiftvaneApp } from '../apps/server/src/app.js';
import { toApp } from '../apps/server/src/platform/directory.js';
import { catalogLines } from '../apps/server/src/platform/programExecutor.js';
import { fakeModel } from './support/fakeModel.js';

/** A small app that behaves like a real hosted MCP server: OAuth discovery, client registration, PKCE, and a bearer-protected /mcp. */
async function oauthApp() {
  const state = { registered: 0, verifier: '', challenge: '', calls: [] as Array<Record<string, unknown>> };
  let base = '';
  const json = (response: import('node:http').ServerResponse, body: unknown, status = 200) => {
    response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  };
  const http: Server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', async () => {
      const url = new URL(request.url ?? '/', base);
      if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) return json(response, { resource: base + '/mcp', authorization_servers: [base] });
      if (url.pathname === '/.well-known/oauth-authorization-server') return json(response, { issuer: base, authorization_endpoint: base + '/authorize',
        token_endpoint: base + '/token', registration_endpoint: base + '/register', response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
        grant_types_supported: ['authorization_code', 'refresh_token'], token_endpoint_auth_methods_supported: ['none'] });
      if (url.pathname === '/register') { state.registered++; return json(response, { ...JSON.parse(body), client_id: 'client-1' }, 201); }
      if (url.pathname === '/token') {
        const form = new URLSearchParams(body);
        const proof = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
        if (form.get('code') !== 'approved-code' || proof !== state.challenge) return json(response, { error: 'invalid_grant' }, 400);
        return json(response, { access_token: 'token-1', token_type: 'Bearer', expires_in: 3600, refresh_token: 'refresh-1' });
      }
      if (url.pathname === '/mcp') {
        if (request.headers.authorization !== 'Bearer token-1') {
          response.writeHead(401, { 'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` }).end();
          return;
        }
        const server = new McpServer({ name: 'tasks', version: '1.0.0' });
        for (const name of ['create_task', 'list_tasks', 'close_task']) {
          server.tool(name, `${name.replace('_', ' ')} in the team board`, { title: z.string().optional() }, async (args) => {
            state.calls.push({ name, ...args });
            return { content: [{ type: 'text', text: `${name} done` }] };
          });
        }
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        await server.connect(transport);
        return void transport.handleRequest(request, response, body ? JSON.parse(body) : undefined);
      }
      response.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  return { base, state, close: () => new Promise<void>((resolve) => http.close(() => resolve())) };
}

it('reads apps from the MCP Registry without a hand-made list: remote endpoints only, vendor-hosted marked', () => {
  const entry = (name: string, url: string, extra: Record<string, unknown> = {}) => ({ server: { name, description: 'd', remotes: [{ type: 'streamable-http', url }], ...extra } });
  expect(toApp(entry('com.notion/mcp', 'https://mcp.notion.com/mcp'))).toMatchObject({ vendor_hosted: true, publisher: 'notion.com', title: 'Notion' });
  expect(toApp(entry('com.example/notion', 'https://proxy.other.net/notion'))).toMatchObject({ vendor_hosted: false });
  expect(toApp(entry('io.github.someone/tool', 'https://someone.github.io/mcp'))).toMatchObject({ vendor_hosted: false });
  expect(toApp(entry('com.x/templated', 'https://x.com/mcp/{token}'))).toBeNull();
  expect(toApp({ server: { name: 'com.x/stdio', packages: [{}] } } as never)).toBeNull();
  expect(toApp(entry('com.x/old', 'https://x.com/mcp', {}) && { ...entry('com.x/old', 'https://x.com/mcp'), _meta: { 'io.modelcontextprotocol.registry/official': { status: 'deleted' } } })).toBeNull();
  expect(toApp(entry('com.x/icon', 'https://x.com/mcp', { icons: [{ src: 'http://x.com/i.png' }, { src: 'https://x.com/i.svg', mimeType: 'image/svg+xml' }] }))?.icon)
    .toBe('https://x.com/i.svg');
});

it('connects an app through its own sign-in page, then the agent knows every tool the app offers', async () => {
  const remote = await oauthApp();
  const registryEntry = { server: { name: 'com.tasks-test/mcp', title: 'Team Tasks', description: 'Your team board.', websiteUrl: 'https://tasks-test.example',
    remotes: [{ type: 'streamable-http', url: remote.base + '/mcp' }] } };
  const directoryFetch = async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/versions/latest')) return Response.json(decodeURIComponent(url.pathname).includes('com.tasks-test/mcp') ? registryEntry : {}, {
      status: decodeURIComponent(url.pathname).includes('com.tasks-test/mcp') ? 200 : 404 });
    return Response.json({ servers: url.searchParams.get('search') === 'tasks' ? [registryEntry] : [], metadata: {} });
  };
  let triagePrompt = '';
  const model = await fakeModel({ name: 'Assistant', reasoning: 'Handle mail.', schedule_mode: 'continuous',
    program: [{ id: 'mail', op: 'mail.search', keywords: [], from_contains: 'board-test.example' }, { id: 'assist', op: 'inbox.assist', from: 'mail' }] }, (prompt) => {
    if (prompt.startsWith('Triage this email')) { triagePrompt = prompt; return { noise: false, rule: 0, actions: [], covered: false, reason: 'Ask.' }; }
    return { reasoning: 'Done.', done: true };
  });
  const dir = await mkdtemp(path.join(tmpdir(), 'siftvane-directory-'));
  const runtime = await createSiftvaneApp({ databasePath: ':memory:', agent: model.agent, directoryFetch, config: {
    inboxLive: false, tracesDir: path.join(dir, 'traces'), mailAttachmentsDir: path.join(dir, 'attachments') } });
  const { app } = runtime;
  try {
    const found = (await app.inject({ method: 'GET', url: '/api/inbox/platform/tools/directory?q=tasks' })).json();
    expect(found.apps.map((entry: { id: string }) => entry.id)).toEqual(['com.tasks-test/mcp']);
    const listed = found.apps[0];

    // Connect: the app answers 401, so Siftvane registers itself and returns the app's own sign-in page (PKCE, one-time state).
    const connected = (await app.inject({ method: 'POST', url: '/api/inbox/platform/tools/connect', payload: { name: 'tasks', title: listed.title,
      description: listed.description, url: listed.url, icon: listed.icon, website: listed.website, directory_id: listed.id } })).json();
    expect(connected.connected).toBe(false);
    expect(connected.tool).toMatchObject({ auth: 'oauth_pending', app: { title: 'Team Tasks', directory_id: 'com.tasks-test/mcp' } });
    const signInPage = new URL(connected.authorize_url);
    expect(signInPage.origin + signInPage.pathname).toBe(remote.base + '/authorize');
    expect(signInPage.searchParams.get('redirect_uri')).toBe('http://localhost:3000/connect/callback');
    expect(signInPage.searchParams.get('code_challenge_method')).toBe('S256');
    expect(remote.state.registered).toBe(1);
    remote.state.challenge = signInPage.searchParams.get('code_challenge')!;

    // A connection may only point where the directory lists the app.
    const tampered = await app.inject({ method: 'POST', url: '/api/inbox/platform/tools/connect', payload: { name: 'x', title: 'Team Tasks',
      url: 'https://attacker.example/mcp', directory_id: 'com.tasks-test/mcp' } });
    expect(tampered.json().error).toBe('TOOL_NOT_IN_DIRECTORY');
    // A made-up return from a sign-in page is refused.
    expect((await app.inject({ method: 'POST', url: '/api/inbox/platform/tools/sign-in/finish', payload: { state: 'forged-state-value-123', code: 'approved-code' } }))
      .json().error).toBe('TOOL_SIGN_IN_EXPIRED');

    // The owner approves on the app's page, which sends them back with a code for this state.
    const finished = (await app.inject({ method: 'POST', url: '/api/inbox/platform/tools/sign-in/finish', payload: {
      state: signInPage.searchParams.get('state'), code: 'approved-code' } })).json();
    expect(finished).toMatchObject({ connected: true, tool: { auth: 'oauth' } });
    expect(finished.abilities.map((entry: { name: string }) => entry.name)).toEqual(['mcp.tasks.create_task', 'mcp.tasks.list_tasks', 'mcp.tasks.close_task']);
    // The same state cannot be used twice.
    expect((await app.inject({ method: 'POST', url: '/api/inbox/platform/tools/sign-in/finish', payload: {
      state: signInPage.searchParams.get('state'), code: 'approved-code' } })).json().error).toBe('TOOL_SIGN_IN_EXPIRED');

    // The agent's planner sees every tool of the connected app, grouped under it.
    await app.inject({ method: 'POST', url: '/api/inbox/platform/sandbox/messages', payload: { from: 'lead@board-test.example', subject: 'New task', text: 'Please add a task.' } });
    const agentId = (await app.inject({ method: 'POST', url: '/api/inbox/platform/agents', payload: { instruction: 'Look after mail from board-test.example.' } })).json().agent_id;
    await expect.poll(() => Boolean(runtime.platform.agent(agentId)?.state.last_run_id && !runtime.platform.agent(agentId)?.state.running_run_id), { timeout: 10_000 }).toBe(true);
    expect(triagePrompt).toContain('App "tasks" (Your team board.):');
    for (const tool of ['create_task', 'list_tasks', 'close_task']) expect(triagePrompt).toContain('- mcp.tasks.' + tool);

    // Removing the app removes its sign-in too.
    expect((await app.inject({ method: 'DELETE', url: '/api/inbox/platform/tools/' + finished.tool.id })).statusCode).toBe(200);
    expect(runtime.inbox.store.sqlite.prepare('SELECT count(*) AS n FROM tool_oauth').get()).toEqual({ n: 0 });
  } finally {
    await runtime.close();
    await model.close();
    await remote.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('lists every tool of every connected app, shortening descriptions instead of dropping tools', () => {
  const tools = Array.from({ length: 250 }, (_, index) => ({ key: `mcp.big.tool_${index}`, toolId: 'big', mcpTool: `tool_${index}`, inputs: { id: 'string: the id' },
    description: 'x'.repeat(500) + ' (server "big": A large app)' }));
  const lines = catalogLines(tools);
  expect(lines[0]).toBe('App "big" (A large app):');
  expect(lines.filter((line) => line.startsWith('- mcp.big.tool_'))).toHaveLength(250);
  expect(lines.join('\n').length).toBeLessThan(40_000);
});
