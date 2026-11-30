'use client';

import { Download, GraduationCap, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { Section } from './Section';

type Skill = { id: string; slug: string; title: string; description: string; markdown: string; entry_ids: string[]; updated_at: string };
type Loaded = { workflows: number; skills: Skill[] };
const errors: Record<string, string> = {
  NO_WORKFLOWS_TO_EXPORT: 'There are no recorded workflows yet. Answer an agent\'s question with steps, and they become a workflow.',
  AI_MODEL_UNAVAILABLE: 'Writing skills needs the AI model, which is not reachable right now.',
  AI_PLAN_UNUSABLE: 'The AI could not turn the workflows into skills this time. Try again.', SIGN_IN_REQUIRED: 'Sign in with Google first.',
};

/** Recorded workflows as SKILL.md files: one per kind of situation, for other agents (Claude Code, MCP clients) to learn from. */
export function Skills() {
  const [data, setData] = useState<Loaded | null>(null);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const response = await fetch('/api/inbox/platform/skills', { cache: 'no-store' });
    if (!response.ok) throw new Error();
    setData(await response.json() as Loaded);
  }, []);
  useEffect(() => { void load().catch(() => setStatus('Skills could not be loaded.')); }, [load]);
  const act = async (url: string, done: (body: Record<string, unknown>) => string) => {
    setBusy(true);
    setStatus('');
    try {
      const response = await fetch(url, { method: 'POST' });
      const body = await response.json().catch(() => ({})) as Record<string, unknown>;
      if (!response.ok) throw new Error(errors[String(body.error ?? '')] ?? 'The request failed.');
      await load();
      setStatus(done(body));
    } catch (failure) {
      setStatus(failure instanceof Error ? failure.message : 'The request failed.');
    } finally {
      setBusy(false);
    }
  };
  return <Section icon={<GraduationCap size={18} />} title="Skills" className="agent-skills"
    intro={<>Your recorded workflows written up as skills (SKILL.md): when each applies, its steps and where every value comes from, the reply,
      and when to ask you. Other agents can learn them: download the files, save them to the project's skills folder, or read them over MCP
      (<code>list_skills</code>, <code>get_skill</code>).</>}>
    {data && <p className="block-status">{data.workflows} recorded workflow(s); {data.skills.length} skill(s){data.skills[0] ? `, generated ${new Date(data.skills[0].updated_at).toLocaleString()}` : ''}.</p>}
    <div className="inbox-actions">
      <button type="button" className="inbox-button" data-tone="primary" disabled={busy || !data?.workflows}
        onClick={() => void act('/api/inbox/platform/skills/build', (body) => `Generated ${(body.skills as unknown[]).length} skill(s).`)}>
        <RefreshCw size={14} className={busy ? 'spin' : undefined} /> {data?.skills.length ? 'Regenerate skills' : 'Generate skills'}</button>
      <button type="button" className="inbox-button" disabled={busy || !data?.skills.length}
        onClick={() => void act('/api/inbox/platform/skills/export', (body) => `Saved ${(body.files as unknown[]).length} file(s) to ${String(body.dir)}.`)}>
        Save to skills folder</button>
    </div>
    <ul className="knowledge-list">{data?.skills.map((skill) => <li key={skill.id}>
      <details>
        <summary><strong>{skill.title}</strong> <small>{skill.slug} · from {skill.entry_ids.length} email(s)</small></summary>
        <p>{skill.description}</p>
        <pre className="skill-markdown">{skill.markdown}</pre>
        <a className="inbox-button" href={`/api/inbox/platform/skills/${skill.id}/download`} download={`${skill.slug}-SKILL.md`}><Download size={14} /> Download SKILL.md</a>
      </details>
    </li>)}</ul>
    {status && <p className="block-status" role="status">{status}</p>}
  </Section>;
}
