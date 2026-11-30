// The plan check is a second model call. A verbose but valid answer (a long note, a reading step wrongly listed as extra) must
// not discard a correct plan; an unrequested side-effect step it names is still removed.
import { expect, it } from 'vitest';
import type { AgentConfig } from '../apps/server/src/inbox/agentConfig.js';
import { llmPlan } from '../apps/server/src/platform/llmPlanner.js';

const config = { mode: 'llm', provider: 'ollama', model: 'fake', endpoint: 'http://model.test', timeoutMs: 5000, rates: { input: 0, output: 0 } } as AgentConfig;
const answer = (value: unknown) => new Response(JSON.stringify({ response: JSON.stringify(value) }), { headers: { 'Content-Type': 'application/json' } });

it('keeps a correct plan when the check answers with a long note and names a reading step as extra', async () => {
  const program = [
    { id: 'invoices', op: 'mail.search', keywords: ['invoice'] },
    { id: 'tag', op: 'mail.label', from: 'invoices', label: 'Invoices' },
  ];
  const fetcher = (async (_url: string, init?: RequestInit) => {
    const prompt = JSON.parse(String(init?.body)).prompt as string;
    if (prompt.startsWith('Check an agent program')) {
      return answer({ missing: [], details: ['The program reads up to 25 emails per run, newest first, '.repeat(8)], extra: ['invoices'] });
    }
    return answer({ name: 'Invoice labeller', schedule_mode: 'daily', reasoning: 'Label invoices.', program });
  }) as typeof fetch;
  const plan = await llmPlan(config, 'Every day, label my invoice emails "Invoices".', 'sandbox', fetcher);
  expect(plan.program.map((step) => step.id)).toEqual(['invoices', 'tag']);
});

it('still removes an unrequested side-effect step the check names', async () => {
  const program = [
    { id: 'invoices', op: 'mail.search', keywords: ['invoice'] },
    { id: 'tag', op: 'mail.label', from: 'invoices', label: 'Invoices' },
    { id: 'tag2', op: 'mail.label', from: 'invoices', label: 'Finance' },
  ];
  const fetcher = (async (_url: string, init?: RequestInit) => {
    const prompt = JSON.parse(String(init?.body)).prompt as string;
    if (prompt.startsWith('Check an agent program')) return answer({ missing: [], details: [], extra: ['tag2'] });
    return answer({ name: 'Invoice labeller', schedule_mode: 'daily', reasoning: 'Label invoices.', program });
  }) as typeof fetch;
  const plan = await llmPlan(config, 'Every day, label my invoice emails "Invoices".', 'sandbox', fetcher);
  expect(plan.program.map((step) => step.id)).toEqual(['invoices', 'tag']);
});
