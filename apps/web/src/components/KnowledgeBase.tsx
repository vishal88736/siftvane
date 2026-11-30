'use client';

import { BookOpen, RefreshCw, Search, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { ReadMore, useReadMore } from './ReadMore';
import { Section } from './Section';

type Entry = { id: string; source: 'history' | 'owner' | 'agent'; sender: string; subject: string; asked: string; reply: string; created_at: string; score?: number;
  workflow?: Array<{ tool: string; summary: string }> };
type Loaded = { inbox_id: string; counts: { history: number; owner: number; agent: number; total: number }; entries: Entry[] };

/** The emails the owner answered, and the answers they gave agents, which agents retrieve when similar mail arrives. */
export function KnowledgeBase() {
  const [data, setData] = useState<Loaded | null>(null);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const list = useReadMore(5, 10);
  const load = useCallback(async (q = '') => {
    const response = await fetch('/api/inbox/platform/knowledge' + (q ? '?q=' + encodeURIComponent(q) : ''), { cache: 'no-store' });
    if (!response.ok) throw new Error();
    setData(await response.json() as Loaded);
  }, []);
  useEffect(() => { void load().catch(() => setStatus('The knowledge base could not be loaded.')); }, [load]);
  const act = async (work: () => Promise<string>) => {
    setBusy(true);
    setStatus('');
    try { setStatus(await work()); }
    catch { setStatus('That did not work. Check that the mailbox is connected and try again.'); }
    finally { setBusy(false); }
  };
  const learn = () => act(async () => {
    const response = await fetch('/api/inbox/platform/knowledge/learn', { method: 'POST' });
    if (!response.ok) throw new Error();
    const result = await response.json() as { added: number; answered: number };
    await load(query);
    return `Read ${result.answered} answered email(s); ${result.added} new entr${result.added === 1 ? 'y' : 'ies'} added.`;
  });
  const remove = (id: string) => act(async () => {
    const response = await fetch('/api/inbox/platform/knowledge/' + id, { method: 'DELETE' });
    if (!response.ok) throw new Error();
    await load(query);
    return 'Entry removed. Agents will no longer use it.';
  });
  return <Section icon={<BookOpen size={18} />} title="Knowledge base" className="knowledge-base"
    intro={<>Emails you answered and the answers you gave agents. When a new email arrives, agents find the closest past cases and answer the way you did;
      when nothing similar exists, they ask you, and your answer is added here.</>}>
    {data && <p className="block-status">{data.counts.total} entr{data.counts.total === 1 ? 'y' : 'ies'}: {data.counts.history} from sent mail,
      {' '}{data.counts.owner} from your answers to agents, {data.counts.agent} workflows your agents carried out.</p>}
    <form className="inbox-actions" onSubmit={(event) => { event.preventDefault(); void act(async () => { await load(query); list.reset(); return ''; }); }}>
      <label className="inline-field"><Search size={14} aria-hidden="true" />
        <input value={query} maxLength={300} placeholder="Find similar cases, e.g. refund for damaged order" aria-label="Search the knowledge base"
          onChange={(event) => setQuery(event.target.value)} /></label>
      <button type="submit" className="inbox-button" disabled={busy}>Search</button>
      <button type="button" className="inbox-button" disabled={busy} onClick={() => void learn()}><RefreshCw size={14} /> Learn from my sent mail</button>
    </form>
    {data && !data.entries.length && <p className="block-status">{query ? 'No similar cases found.' : 'Nothing learned yet. Use "Learn from my sent mail", or answer an agent’s question.'}</p>}
    <ul className="knowledge-list">
      {data?.entries.slice(0, Math.min(list.shown, 50)).map((entry) => <li key={entry.id}>
        <details>
          <summary><strong>{entry.subject || '(no subject)'}</strong> · {entry.sender}
            {' '}<small>{entry.source === 'owner' ? 'Your answer to an agent' : entry.source === 'agent' ? 'Workflow an agent carried out' : 'Sent mail'}
              {entry.score !== undefined ? ` · match ${entry.score.toFixed(1)}` : ''}</small>
            {entry.workflow?.length ? <span className="workflow-chips">{entry.workflow.map((step, index) => <span key={index} className="inbox-tag" title={step.summary}>{step.tool}</span>)}</span> : null}</summary>
          <p><strong>They asked:</strong> {entry.asked.slice(0, 600)}</p>
          <p><strong>{entry.source === 'owner' ? 'You told the agent:' : entry.source === 'agent' ? 'What was done:' : 'You replied:'}</strong> {entry.reply.slice(0, 800)}</p>
          {entry.workflow?.length ? <ol className="workflow-steps">{entry.workflow.map((step, index) => <li key={index}><strong>{step.tool}</strong>: {step.summary}</li>)}</ol> : null}
          <button type="button" className="inbox-button" disabled={busy} onClick={() => void remove(entry.id)}><Trash2 size={14} /> Remove</button>
        </details>
      </li>)}
    </ul>
    {data && <ReadMore shown={Math.min(list.shown, 50)} initial={list.initial} total={Math.min(data.entries.length, 50)} onMore={list.more} onLess={list.reset}
      noun={data.entries.length - list.shown === 1 ? 'entry' : 'entries'} />}
    {status && <p className="block-status" role="status">{status}</p>}
  </Section>;
}
