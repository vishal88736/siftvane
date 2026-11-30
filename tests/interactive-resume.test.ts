// A connected client's interactive session agent (direct MCP tool calls) is halted by the kill switch like every agent.
// Resuming it must restore it as it was created: active with no scheduled run, not "run" a workflow it never had.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createSiftvaneApp } from '../apps/server/src/app.js';
import { sandboxMcpOwner } from '../apps/server/src/auth/google.js';

it('resumes an interactive session agent after the kill switch without running it or reporting a missing workflow', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'siftvane-interactive-'));
  const runtime = await createSiftvaneApp({ databasePath: ':memory:',
    agent: { mode: 'offline-smoke', provider: 'local', model: 'off', timeoutMs: 0, rates: { input: 0, output: 0 } },
    config: { inboxLive: false, tracesDir: path.join(dir, 'traces'), mailAttachmentsDir: path.join(dir, 'attachments') } });
  try {
    expect((await runtime.app.inject({ method: 'POST', url: '/api/inbox/mcp-tokens', payload: { inbox_id: 'sandbox', scopes: ['workspace:read'] } })).statusCode).toBe(200);
    const session = runtime.missions.interactiveAgent(sandboxMcpOwner, 'sandbox', 'other_mcp');
    expect(session).toMatchObject({ status: 'active', next_run_at: null });
    runtime.platform.updateAgent(session.id, { status: 'halted', state: { ...session.state, last_error: 'KILL_SWITCH_ENGAGED' } });

    const resumed = runtime.missions.resumeAgent(runtime.platform.agent(session.id)!);
    expect(resumed).toMatchObject({ status: 'active', next_run_at: null });
    expect(resumed.state).toMatchObject({ interactive: true, phase: 'interactive', last_error: null });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const after = runtime.platform.agent(session.id)!;
    expect(after.status).toBe('active');
    expect(after.state.last_error ?? null).toBeNull();
    expect(after.state.last_run_id ?? null).toBeNull();
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});
