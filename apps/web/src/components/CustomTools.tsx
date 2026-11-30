'use client';

import { ArrowRight, LayoutGrid, LogIn, Plus, Trash2, Wrench } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { AppDirectory, AppIcon, explain } from './AppDirectory';
import { Section } from './Section';

type Field = { name: string; description: string };
type Approval = { mode: 'never' | 'always' | 'above'; field: string | null; limit: number | null };
type Tool = { id: string; kind: 'webhook' | 'mcp'; name: string; description: string; url: string; fields: Field[]; header_name: string | null;
  has_secret: boolean; enabled: boolean; approval: Approval; auth: 'none' | 'header' | 'oauth' | 'oauth_pending';
  app: { title: string; icon: string | null; website: string | null; directory_id: string } | null };
type Ability = { name: string; title: string; description: string; needs_approval?: boolean };
type BuiltIn = { name: string; args: string; description: string };
type Draft = { id?: string; kind: 'webhook' | 'mcp'; name: string; description: string; url: string; fields: Field[]; header_name: string; secret: string;
  clear_secret: boolean; enabled: boolean; has_secret: boolean; approval_mode: Approval['mode']; approval_field: string; approval_limit: string };

const empty = (kind: 'webhook' | 'mcp'): Draft => ({ kind, name: '', description: '', url: '', fields: kind === 'webhook' ? [{ name: '', description: '' }] : [],
  header_name: 'Authorization', secret: '', clear_secret: false, enabled: true, has_secret: false, approval_mode: 'never', approval_field: '', approval_limit: '' });
const errors: Record<string, string> = {
  TOOL_URL_INVALID: 'Use an https:// address (http:// only for localhost), without a username or password in it.',
  TOOL_NAME_DUPLICATE: 'You already have a tool with this name.', TOOL_NAME_INVALID: 'Give the tool a name.',
  TOOL_HEADER_INVALID: 'The header name may only contain letters, digits and hyphens.', TOOL_APPROVAL_INVALID: 'Name the field and the amount above which calls need your approval.', TOOL_SECRET_STORAGE_UNAVAILABLE: 'The server cannot store secrets: set SIFTVANE_TOKEN_ENCRYPTION_KEY.',
  SIGN_IN_REQUIRED: 'Sign in with Google first.',
};

/**
 * The tools agents can use. Built-in tools always exist; the owner adds webhook tools (Zapier, Make, n8n, Power Automate, a CRM, their own
 * API) and MCP servers. The agent reads each description and decides per email, from the personal rules and remembered workflows, whether to use it.
 */
export function CustomTools() {
  const [tools, setTools] = useState<Tool[] | null>(null);
  const [builtIn, setBuiltIn] = useState<BuiltIn[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const response = await fetch('/api/inbox/platform/tools', { cache: 'no-store' });
    if (!response.ok) throw new Error();
    const data = await response.json() as { tools: Tool[]; built_in: BuiltIn[] };
    setTools(data.tools);
    setBuiltIn(data.built_in);
  }, []);
  useEffect(() => { void load().catch(() => setStatus('Tools could not be loaded.')); }, [load]);
  // Back from an app's sign-in page (/connect/callback adds ?connected=<app>).
  useEffect(() => {
    const done = new URLSearchParams(window.location.search).get('connected');
    if (done) setStatus(`${done} is connected. Your agent now knows every tool it offers.`);
  }, []);
  const [abilities, setAbilities] = useState<Record<string, Ability[] | string>>({});
  const loadAbilities = async (tool: Tool) => {
    if (abilities[tool.id]) return;
    const response = await fetch(`/api/inbox/platform/tools/${tool.id}/abilities`, { cache: 'no-store' });
    const body = await response.json().catch(() => ({})) as { connected?: boolean; abilities?: Ability[]; detail?: string };
    setAbilities((current) => ({ ...current, [tool.id]: body.connected ? body.abilities ?? [] : `Not reachable right now${body.detail ? ` (${body.detail})` : ''}.` }));
  };
  const signIn = (tool: Tool) => act(async () => {
    const result = await call(`/api/inbox/platform/tools/${tool.id}/sign-in`, 'POST') as { authorize_url?: string };
    if (result.authorize_url) { window.location.assign(result.authorize_url); return 'Opening the sign-in page…'; }
    await load();
    return 'Already signed in.';
  });
  const connectedApps = useMemo(() => new Set((tools ?? []).flatMap((tool) => tool.app && tool.auth !== 'oauth_pending' ? [tool.app.directory_id] : [])), [tools]);
  const names = useMemo(() => new Set((tools ?? []).map((tool) => tool.name)), [tools]);
  const call = async (url: string, method: string, body?: unknown) => {
    const response = await fetch(url, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    const data = await response.json().catch(() => ({})) as { error?: string };
    if (!response.ok) throw new Error(errors[data.error ?? ''] ?? explain(data.error));
    return data;
  };
  const act = async (work: () => Promise<string>) => {
    setBusy(true);
    setStatus('');
    try { setStatus(await work()); } catch (failure) { setStatus(failure instanceof Error ? failure.message : 'The request failed.'); } finally { setBusy(false); }
  };
  const save = () => act(async () => {
    const value = draft!;
    await call('/api/inbox/platform/tools', 'POST', { ...(value.id ? { id: value.id } : {}), kind: value.kind, name: value.name, description: value.description,
      url: value.url, fields: value.fields.filter((field) => field.name.trim()), header_name: value.header_name.trim() || null,
      ...(value.secret ? { secret: value.secret } : {}), clear_secret: value.clear_secret, enabled: value.enabled, approval_mode: value.approval_mode,
      approval_field: value.approval_mode === 'above' ? value.approval_field : null, approval_limit: value.approval_mode === 'above' ? Number(value.approval_limit) : null });
    setDraft(null);
    await load();
    return 'Saved. Agents can use it from their next run.';
  });
  const test = (tool: Tool) => act(async () => {
    const result = await call(`/api/inbox/platform/tools/${tool.id}/test`, 'POST') as { ok?: boolean; detail?: string };
    return (result.ok ? 'Works. ' : 'Failed. ') + (result.detail ?? '');
  });
  const remove = (tool: Tool) => act(async () => {
    if (!window.confirm(`Remove the tool "${tool.name}"? Agents will stop using it.`)) return '';
    await call(`/api/inbox/platform/tools/${tool.id}`, 'DELETE');
    await load();
    return 'Removed.';
  });
  const set = (patch: Partial<Draft>) => setDraft((current) => current && { ...current, ...patch });
  return <Section icon={<Wrench size={18} />} title="Your tools" className="custom-tools" id="tools"
    intro={<>Tools your agents can use. For each email the agent decides, from your personal rules and the workflows it remembers, which tools it needs.
      Connect an app from the directory, or add your own webhook (Zapier, Make, n8n, Power Automate for Excel, your own API) or MCP server.</>}>
    <AppDirectory connected={connectedApps} taken={names} onConnected={async (message) => { await load(); setStatus(message); }} />
    <details className="tool-builtins"><summary>Built-in tools ({builtIn.length})</summary>
      <ul>{builtIn.map((tool) => <li key={tool.name}><strong>{tool.name}</strong>: {tool.description}</li>)}</ul></details>
    <h3 className="tool-list-head">Connected tools</h3>
    {tools && !tools.length && !draft && <p className="block-status">Nothing connected yet.</p>}
    <ul className="tool-list">{tools?.map((tool) => <li key={tool.id} className="rule-item">
      <div className="tool-row-head">{tool.app && <AppIcon title={tool.app.title} src={tool.app.icon} />}
        <strong>{tool.app?.title ?? `${tool.kind === 'mcp' ? 'MCP server' : 'Webhook'}: ${tool.name}`}</strong>
        <span className="inbox-tag" data-tone={tool.auth === 'oauth_pending' ? 'amber' : tool.enabled ? 'green' : undefined}>
          {tool.auth === 'oauth_pending' ? 'Sign-in needed' : !tool.enabled ? 'Off' : tool.auth === 'oauth' ? 'Signed in' : tool.auth === 'header' ? 'Key stored' : 'Active'}</span></div>
      <div>
        <p>{tool.description}</p><small>{tool.url}{tool.has_secret ? ' · secret stored' : ''}{tool.approval.mode === 'always' ? ' · always asks you'
          : tool.approval.mode === 'above' ? ` · asks you when ${tool.approval.field} > ${tool.approval.limit}`
          : tool.kind === 'mcp' ? ' · runs automatically, except tools the app marks as changing data' : ' · runs automatically'}{tool.fields.length ? ' · fields: ' + tool.fields.map((field) => field.name).join(', ') : ''}</small></div>
      <details className="tool-abilities" onToggle={(event) => { if ((event.target as HTMLDetailsElement).open) void loadAbilities(tool); }}>
        <summary>What the agent can do with it</summary>
        {abilities[tool.id] === undefined ? <p className="block-note">Asking the app…</p>
          : typeof abilities[tool.id] === 'string' ? <p className="block-note">{abilities[tool.id] as string}</p>
          : <ul>{(abilities[tool.id] as Ability[]).map((entry) => <li key={entry.name}><code>{entry.name}</code>{entry.needs_approval &&
            <> <span className="inbox-tag" data-tone="amber" title="The app marks this tool as changing data, so every call waits for your approval.">waits for your approval</span></>}
            {entry.description ? ` ${entry.description}` : ''}</li>)}</ul>}
      </details>
      <div className="inbox-actions">
        {tool.auth === 'oauth_pending' && <button type="button" className="inbox-button" data-tone="primary" disabled={busy} onClick={() => void signIn(tool)}>
          <LogIn size={14} /> Sign in to {tool.app?.title ?? tool.name}</button>}
        <button type="button" className="inbox-button" disabled={busy} onClick={() => void test(tool)}>{tool.kind === 'mcp' ? 'Test connection' : 'Send test'}</button>
        <button type="button" className="inbox-button" disabled={busy} onClick={() => setDraft({ ...empty(tool.kind), ...tool, header_name: tool.header_name ?? '', secret: '',
          fields: tool.fields.length ? tool.fields : [], approval_mode: tool.approval.mode, approval_field: tool.approval.field ?? '',
          approval_limit: tool.approval.limit === null ? '' : String(tool.approval.limit) })}>Edit</button>
        <button type="button" className="inbox-button" disabled={busy} onClick={() => void remove(tool)}><Trash2 size={14} /> Remove</button>
      </div></li>)}</ul>
    {draft ? <div className="rule-item">
      <div className="inbox-two">
        <label>Type<select value={draft.kind} onChange={(event) => set({ kind: event.target.value as Draft['kind'] })} disabled={Boolean(draft.id)}>
          <option value="webhook">Webhook (HTTP POST)</option><option value="mcp">MCP server</option></select></label>
        <label>Name<input value={draft.name} maxLength={60} placeholder={draft.kind === 'mcp' ? 'crm' : 'complaints_excel'}
          onChange={(event) => set({ name: event.target.value })} /></label>
      </div>
      <label>What it does and when to use it<textarea rows={3} maxLength={1500} value={draft.description}
        placeholder="Adds a row to my Excel complaints log (Power Automate). Use it for every customer complaint." onChange={(event) => set({ description: event.target.value })} /></label>
      <label>{draft.kind === 'mcp' ? 'MCP server URL' : 'Webhook URL'}<input value={draft.url} maxLength={500} placeholder="https://…"
        onChange={(event) => set({ url: event.target.value })} /></label>
      <div className="inbox-two">
        <label>Secret header (optional)<input value={draft.header_name} maxLength={60} placeholder="Authorization" onChange={(event) => set({ header_name: event.target.value })} /></label>
        <label>Secret value{draft.has_secret ? ' (stored; leave empty to keep)' : ''}<input type="password" value={draft.secret} maxLength={2000} placeholder="Bearer …"
          onChange={(event) => set({ secret: event.target.value, clear_secret: false })} /></label>
      </div>
      {draft.kind === 'webhook' && <fieldset className="tool-fields"><legend>Fields the agent fills from the email</legend>
        {draft.fields.map((field, index) => <div className="inbox-two" key={index}>
          <input value={field.name} maxLength={60} placeholder="customer_name" aria-label="Field name"
            onChange={(event) => set({ fields: draft.fields.map((entry, position) => position === index ? { ...entry, name: event.target.value } : entry) })} />
          <input value={field.description} maxLength={300} placeholder="Who complained" aria-label="Field description"
            onChange={(event) => set({ fields: draft.fields.map((entry, position) => position === index ? { ...entry, description: event.target.value } : entry) })} />
        </div>)}
        <button type="button" className="inbox-button" onClick={() => set({ fields: [...draft.fields, { name: '', description: '' }] })}><Plus size={14} /> Add field</button>
      </fieldset>}
      <div className="inbox-two">
        <label>Approval<select value={draft.approval_mode} onChange={(event) => set({ approval_mode: event.target.value as Approval['mode'] })}>
          <option value="never">Run automatically</option><option value="always">Always ask me first</option>
          <option value="above">Ask me when a field is above an amount</option></select></label>
        {draft.approval_mode === 'above' && <div className="inbox-two">
          <label>Field<input value={draft.approval_field} maxLength={60} placeholder="amount_inr" onChange={(event) => set({ approval_field: event.target.value })} /></label>
          <label>Above<input type="number" value={draft.approval_limit} placeholder="2000" onChange={(event) => set({ approval_limit: event.target.value })} /></label>
        </div>}
      </div>
      <label className="inline-field"><input type="checkbox" checked={draft.enabled} onChange={(event) => set({ enabled: event.target.checked })} /> Active</label>
      <div className="block-foot">
        <button type="button" className="inbox-button" onClick={() => setDraft(null)}>Cancel</button>
        <button type="button" className="inbox-button" data-tone="primary" disabled={busy || !draft.name.trim() || !draft.description.trim() || !draft.url.trim()}
          onClick={() => void save()}>Save tool</button>
      </div>
    </div> : <div className="inbox-actions">
      <button type="button" className="inbox-button" disabled={!tools} onClick={() => setDraft(empty('webhook'))}><Plus size={14} /> Add webhook tool</button>
      <button type="button" className="inbox-button" disabled={!tools} onClick={() => setDraft(empty('mcp'))}><Plus size={14} /> Add MCP server by address</button>
    </div>}
    {status && <p className="block-status" role="status">{status}</p>}
  </Section>;
}

/** On Profile: where the apps and tools now live (the Apps page in the sidebar). */
export function AppsPointer() {
  return <Section icon={<LayoutGrid size={18} />} title="Apps and tools" className="apps-pointer"
    intro={<>Connected apps, your own webhooks and MCP servers now live on the Apps page, with every app you can connect.</>}
    actions={<a className="inbox-button" href="/#apps">Open Apps <ArrowRight size={14} /></a>} />;
}
