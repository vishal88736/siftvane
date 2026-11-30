'use client';

import { ListChecks, Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ReadMore, useReadMore } from './ReadMore';
import { Section } from './Section';

type Rule = { id?: string; title: string; instruction: string; enabled: boolean };
type Loaded = { inbox_id: string; rules: Rule[]; notion: 'live' | 'sandbox' | null };

const examples: Rule[] = [
  { title: 'Client disputes', enabled: true, instruction: 'When a client raises a dispute about an order, first verify that it is a genuine dispute and that it is feasible ' +
    '(order number given, within 14 days of delivery). If both hold, record it in Notion and acknowledge it to the client. Otherwise ask me.' },
  { title: 'Sales and consultant meetings', enabled: true, instruction: 'Sales representatives and consultants may book 30-minute sessions only on Tuesday ' +
    'and Thursday between 15:00 and 17:00, with a Google Meet link. If those days are full, ask me before offering anything else.' },
  { title: 'Shipment exceptions', enabled: true, instruction: 'When a carrier or customer reports a delayed, damaged or lost shipment, log it in the sheet ' +
    '"Shipment exceptions" with the order id, carrier, issue and expected date, then reply with the next step from my business profile.' },
];

/** Standing instructions the owner writes for every agent. They are never overwritten when behavior.md is rebuilt. */
export function PersonalRules() {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [rules, setRules] = useState<Rule[]>([]);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const list = useReadMore(3);
  useEffect(() => {
    void fetch('/api/inbox/platform/personal-rules', { cache: 'no-store' })
      .then((response) => response.ok ? response.json() as Promise<Loaded> : Promise.reject(new Error()))
      .then((value) => { setLoaded(value); setRules(value.rules); })
      .catch(() => setStatus('Personal rules could not be loaded.'));
  }, []);
  const change = (index: number, patch: Partial<Rule>) => {
    setRules(rules.map((rule, position) => position === index ? { ...rule, ...patch } : rule));
    setStatus('');
  };
  const dirty = loaded !== null && JSON.stringify(rules) !== JSON.stringify(loaded.rules);
  const invalid = rules.some((rule) => !rule.title.trim() || !rule.instruction.trim());
  const save = async () => {
    setBusy(true);
    setStatus('');
    try {
      const response = await fetch('/api/inbox/platform/personal-rules', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rules: rules.map(({ id, title, instruction, enabled }) => ({ ...(id ? { id } : {}), title, instruction, enabled })) }),
      });
      if (!response.ok) throw new Error();
      const saved = await response.json() as Loaded;
      setLoaded(saved);
      setRules(saved.rules);
      setStatus('Saved. Agents apply these rules from their next run.');
    } catch {
      setStatus('Saving failed.');
    } finally {
      setBusy(false);
    }
  };
  return <Section icon={<ListChecks size={18} />} title="Personal rules" className="personal-rules"
    intro={<>Standing instructions for your agents, in plain language: what to verify, where to record it, when you are available, and when to ask you first.
      These rules are kept separately from your learned email habits, so rebuilding that profile never changes them.
      {loaded && <> Notion: {loaded.notion === 'live' ? 'connected' : loaded.notion === 'sandbox' ? 'practice workspace' : 'not connected (set NOTION_TOKEN and NOTION_DATABASE_ID)'}.</>}</>}>
    {!rules.length && loaded && <p className="block-status">No rules yet. Add one, or start from an example.</p>}
    <ol className="rule-list">
      {rules.slice(0, list.shown).map((rule, index) => <li key={rule.id ?? 'new-' + index} className="rule-item">
        {/* One line per rule; its editor opens on click. A rule that is new or incomplete starts open. */}
        <details open={!rule.id || !rule.title.trim() || !rule.instruction.trim() ? true : undefined}>
        <summary className="rule-summary">
          <strong>{rule.title || 'New rule'}</strong>
          <span className="inbox-tag" data-tone={rule.enabled ? 'green' : undefined}>{rule.enabled ? 'Active' : 'Off'}</span>
          <small>{rule.instruction}</small>
        </summary>
        <div className="rule-editor">
        <div className="inbox-two">
          <label>Rule name<input value={rule.title} maxLength={80} onChange={(event) => change(index, { title: event.target.value })} /></label>
          <label className="inline-field"><input type="checkbox" checked={rule.enabled} onChange={(event) => change(index, { enabled: event.target.checked })} /> Active</label>
        </div>
        <label>Instruction<textarea value={rule.instruction} rows={3} maxLength={1200}
          onChange={(event) => change(index, { instruction: event.target.value })} /></label>
        <button type="button" className="inbox-button" onClick={() => { setRules(rules.filter((_, position) => position !== index)); setStatus(''); }}>
          <Trash2 size={14} /> Remove</button>
        </div>
        </details>
      </li>)}
    </ol>
    <ReadMore shown={list.shown} initial={list.initial} total={rules.length} onMore={list.more} onLess={list.reset} noun={rules.length - list.shown === 1 ? 'rule' : 'rules'} />
    <div className="block-foot">
      <div className="inbox-actions">
        <button type="button" className="inbox-button" disabled={!loaded || rules.length >= 30}
          onClick={() => { setRules([...rules, { title: '', instruction: '', enabled: true }]); list.all(); }}><Plus size={14} /> Add rule</button>
        {!rules.length && <button type="button" className="inbox-button" disabled={!loaded}
          onClick={() => { setRules(examples); list.all(); }}>Use examples</button>}
      </div>
      <button type="button" className="inbox-button" data-tone="primary" disabled={busy || !dirty || invalid} onClick={() => void save()}>Save rules</button>
    </div>
    {status && <p className="block-status" role="status">{status}</p>}
  </Section>;
}
