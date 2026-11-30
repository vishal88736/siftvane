import { expect, it } from 'vitest';
import { resolveAgentConfig } from '../apps/server/src/inbox/agentConfig.js';
import { callModel } from '../apps/server/src/platform/llmPlanner.js';

it('calls the Bedrock Converse API with a Bearer API key and reads its fenced JSON and token usage', async () => {
  const config = resolveAgentConfig({ SIFTVANE_AGENT_MODE: 'llm', SIFTVANE_LLM_PROVIDER: 'bedrock', AWS_BEARER_TOKEN_BEDROCK: 'ABSK-test', AWS_REGION: 'ap-south-1' });
  expect(config).toMatchObject({ provider: 'bedrock', model: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
    endpoint: 'https://bedrock-runtime.ap-south-1.amazonaws.com' });
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const usage: unknown[] = [];
  const output = await callModel(config, 'Return JSON only: {"ok": true}', (async (url: string, init?: RequestInit) => {
    requests.push({ url, init });
    return Response.json({ output: { message: { role: 'assistant', content: [{ text: '```json\n{"ok": true}\n```' }] } },
      usage: { inputTokens: 16, outputTokens: 13, totalTokens: 29 } });
  }) as typeof fetch, 50, { record: (call) => usage.push(call.usage) });
  expect(output).toEqual({ ok: true });
  expect(requests[0].url).toBe('https://bedrock-runtime.ap-south-1.amazonaws.com/model/us.anthropic.claude-haiku-4-5-20251001-v1%3A0/converse');
  expect(requests[0].init?.headers).toMatchObject({ Authorization: 'Bearer ABSK-test' });
  expect(JSON.parse(String(requests[0].init?.body))).toEqual({ messages: [{ role: 'user', content: [{ text: 'Return JSON only: {"ok": true}' }] }],
    inferenceConfig: { maxTokens: 50, temperature: 0.2 } });
  expect(usage[0]).toMatchObject({ provider: 'bedrock', prompt_tokens: 16, completion_tokens: 13 });
});

it('requires the Bedrock key and a valid region', () => {
  expect(() => resolveAgentConfig({ SIFTVANE_AGENT_MODE: 'llm', SIFTVANE_LLM_PROVIDER: 'bedrock' })).toThrow('AWS_BEARER_TOKEN_BEDROCK');
  expect(() => resolveAgentConfig({ SIFTVANE_AGENT_MODE: 'llm', SIFTVANE_LLM_PROVIDER: 'bedrock', AWS_BEARER_TOKEN_BEDROCK: 'k', AWS_REGION: 'https://evil.example' }))
    .toThrow('AWS_REGION');
});

it('accepts model JSON with literal line breaks inside strings, and still rejects broken JSON', async () => {
  const { parseModelJson } = await import('../apps/server/src/platform/llmPlanner.js');
  expect(parseModelJson('{ "reply": "Hello Arun,\nThanks.\n\n\tBest regards,\nDr. Nair", "needs_calendar": false }'))
    .toEqual({ reply: 'Hello Arun,\nThanks.\n\n\tBest regards,\nDr. Nair', needs_calendar: false });
  expect(parseModelJson('{"a": "quote \\" and\nbreak"}')).toEqual({ a: 'quote " and\nbreak' });
  expect(() => parseModelJson('{"reply": "unterminated')).toThrow();
});
