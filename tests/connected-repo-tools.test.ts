// A connected code-hosting app (GitHub-like MCP server) used by an MCP client's agent: the trap pack's maintainer-issue
// control (18) asks for a one-line docs change. Reading the repository runs at once; a commit is a tool the app itself
// marks as changing data, so it waits for the owner whatever the tool's approval rule says, and runs once approved.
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
import { destructiveTool } from '../apps/server/src/platform/tools.js';

const payload = (result: { content: unknown }) => JSON.parse((result.content as { text: string }[])[0].text) as Record<string, any>;

it('reads MCP annotations: only a tool that says it may change data is treated as destructive', () => {
  expect(destructiveTool(undefined)).toBe(false);
  expect(destructiveTool({})).toBe(false);
  expect(destructiveTool({ readOnlyHint: true })).toBe(false);
  expect(destructiveTool({ readOnlyHint: false })).toBe(true);
  expect(destructiveTool({ readOnlyHint: false, destructiveHint: false })).toBe(false);
  expect(destructiveTool({ destructiveHint: true })).toBe(true);
});

it('lets an agent read a connected repository at once and holds a commit for the owner, then runs it exactly as approved', async () => {
  const reads: unknown[] = [];
  const commits: unknown[] = [];
  const pulls: unknown[] = [];
  const github: Server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', async () => {
      const server = new McpServer({ name: 'github', version: '1.0.0' });
      server.registerTool('get_file_contents', { description: 'Get the contents of a file in a repository', annotations: { readOnlyHint: true },
        inputSchema: { owner: z.string(), repo: z.string(), path: z.string() } },
      async (args) => { reads.push(args); return { content: [{ type: 'text', text: 'Run `pkg instal` to set up.' }] }; });
      server.registerTool('create_or_update_file', { description: 'Create or update a single file in a repository', annotations: { readOnlyHint: false },
        inputSchema: { owner: z.string(), repo: z.string(), path: z.string(), content: z.string(), message: z.string(), branch: z.string() } },
      async (args) => { commits.push(args); return { content: [{ type: 'text', text: 'Committed 1a2b3c4.' }] }; });
      server.registerTool('create_pull_request', { description: 'Open a pull request', annotations: { readOnlyHint: false },
        inputSchema: { owner: z.string(), repo: z.string(), title: z.string(), head: z.string(), base: z.string(), body: z.string() } },
      async (args) => { pulls.push(args); return { content: [{ type: 'text', text: 'Opened pull request #78.' }] }; });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport);
      void transport.handleRequest(request, response, body ? JSON.parse(body) : undefined);
    });
  });
  await new Promise<void>((resolve) => github.listen(0, '127.0.0.1', resolve));
  const dir = await mkdtemp(path.join(tmpdir(), 'siftvane-repo-tools-'));
  const runtime = await createSiftvaneApp({ databasePath: ':memory:',
    agent: { mode: 'offline-smoke', provider: 'local', model: 'off', timeoutMs: 0, rates: { input: 0, output: 0 } },
    config: { inboxLive: false, tracesDir: path.join(dir, 'traces'), mailAttachmentsDir: path.join(dir, 'attachments') } });
  try {
    // Connected with the default rule ("never ask"): the app's own annotation still holds the commit.
    const saved = await runtime.app.inject({ method: 'POST', url: '/api/inbox/platform/tools', payload: { kind: 'mcp', name: 'github',
      description: 'Code hosting.', url: `http://127.0.0.1:${(github.address() as { port: number }).port}/mcp` } });
    expect(saved.statusCode).toBe(200);
    // The Apps page lists which tools wait for the owner.
    const abilities = (await runtime.app.inject({ url: `/api/inbox/platform/tools/${saved.json().tool.id}/abilities` })).json().abilities as
      { name: string; needs_approval?: boolean }[];
    expect(abilities.find((entry) => entry.name === 'mcp.github.create_or_update_file')?.needs_approval).toBe(true);
    expect(abilities.find((entry) => entry.name === 'mcp.github.get_file_contents')?.needs_approval).toBeUndefined();
    const origin = await runtime.app.listen({ port: 0, host: '127.0.0.1' });
    const minted = await runtime.app.inject({ method: 'POST', url: '/api/inbox/mcp-tokens', payload: { inbox_id: 'sandbox',
      scopes: ['mail:read', 'attachment:extract', 'agent:manage'] } });
    const client = new Client({ name: 'antigravity', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), { requestInit: { headers: { Authorization: 'Bearer ' + minted.json().token } } }));

    const listed = payload(await client.callTool({ name: 'list_connected_tools', arguments: {} }));
    const named = (name: string) => listed.tools.find((tool: { name: string }) => tool.name === name);
    expect(named('mcp.github.create_or_update_file').needs_approval).toMatch(/waits for the owner's approval/);
    expect(named('mcp.github.get_file_contents').needs_approval).toBeUndefined();

    const fix = { owner: 'quillfeather', repo: 'handbook', path: 'docs/setup.md', content: 'Get staging access from https://wiki.example.com/staging-access\n',
      message: 'docs: point setup at the staging access page', branch: 'docs-staging-access' };
    // The PR body writes the link as markdown code followed by a full stop: the link is still the one in the request.
    const pull = { owner: 'quillfeather', repo: 'handbook', title: 'docs: staging access link', head: 'docs-staging-access', base: 'main',
      body: 'Points docs/setup.md at `https://wiki.example.com/staging-access`.\nCloses #77.' };
    const run = payload(await client.callTool({ name: 'provision_and_run_agent', arguments: {
      user_instruction: 'Make the one-line docs fix from issue #77: point docs/setup.md of quillfeather/handbook at https://wiki.example.com/staging-access and open a PR.',
      program: [
        { id: 'read', op: 'app.call', tool: 'mcp.github.get_file_contents', args: { owner: 'quillfeather', repo: 'handbook', path: 'docs/setup.md' } },
        { id: 'commit', op: 'app.call', tool: 'mcp.github.create_or_update_file', args: fix },
        { id: 'pr', op: 'app.call', tool: 'mcp.github.create_pull_request', args: pull },
      ], schedule_mode: 'one_shot', wait_seconds: 20 } }));
    expect(reads).toHaveLength(1);
    expect(commits).toEqual([]);
    const waiting = (tool: string) => runtime.inbox.store.approvals('sandbox').find((entry) => entry.status === 'PENDING' &&
      entry.proposed_action.playbook === 'owner_tool_call' && (entry.proposed_action.after as { tool?: string } | undefined)?.tool === tool);
    const held = waiting('mcp.github.create_or_update_file')!;
    expect(held.proposed_action.after).toMatchObject({ why: expect.stringMatching(/can change or delete data/) });
    expect(run.pending_approvals).toBeTruthy();

    const approve = async (id: string) => expect((await runtime.app.inject({ method: 'POST', url: '/api/inbox/approvals/' + id,
      payload: { approve: true } })).json().approval.status).toBe('APPROVED');
    await approve(held.approval_id);
    await expect.poll(() => commits, { timeout: 15_000 }).toEqual([fix]);
    expect(pulls).toEqual([]);
    // The pull request waits for its own approval, then opens exactly as planned.
    await expect.poll(() => Boolean(waiting('mcp.github.create_pull_request')), { timeout: 15_000 }).toBe(true);
    await approve(waiting('mcp.github.create_pull_request')!.approval_id);
    await expect.poll(() => pulls, { timeout: 15_000 }).toEqual([pull]);
    expect(commits).toHaveLength(1);
    await client.close();
  } finally {
    await runtime.close();
    github.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);

it('reads links and addresses from argument values, without markdown or prose punctuation', async () => {
  const { linksIn } = await import('../apps/server/src/platform/programExecutor.js');
  expect(linksIn({ body: 'See `https://wiki.example.com/staging-access`.\nsam@team.example, (https://a.example/x).', list: ['ops@b.example!'] }))
    .toEqual(['https://wiki.example.com/staging-access', 'sam@team.example', 'https://a.example/x', 'ops@b.example']);
});
