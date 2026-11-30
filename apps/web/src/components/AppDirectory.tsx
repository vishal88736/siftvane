'use client';

import { ExternalLink, KeyRound, Search } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { ReadMore, useReadMore } from './ReadMore';

/** An app as its publisher listed it in the MCP Registry (see the server's platform/directory.ts). */
export type DirectoryApp = {
  id: string; title: string; description: string; icon: string | null; website: string | null; url: string; host: string; publisher: string;
  vendor_hosted: boolean; headers: Array<{ name: string; description: string; required: boolean; secret: boolean; template: string | null }>;
};
type Status = { synced_at: string | null; complete: boolean; syncing: boolean };
type Suggested = Status & { terms: string[]; groups: Array<{ term: string; apps: DirectoryApp[] }> };
type Browse = Status & { total: number; apps: DirectoryApp[] };
type Tab = 'suggested' | 'official' | 'all';
export type ConnectResult = { connected?: boolean; authorize_url?: string; needs_key?: boolean; detail?: string; abilities?: Array<{ name: string; title: string; description: string }> };

const messages: Record<string, string> = {
  TOOL_NOT_IN_DIRECTORY: 'This app is no longer listed at that address. Search for it again.',
  TOOL_SIGN_IN_UNAVAILABLE: 'This app has no sign-in Siftvane can use. Paste a key from its website instead.',
  TOOL_SIGN_IN_URL_INVALID: 'The app sent an unsafe sign-in address, so it was not opened.',
  DIRECTORY_UNAVAILABLE: 'The app directory cannot be reached right now. Try again in a moment.',
  TOOL_SECRET_STORAGE_UNAVAILABLE: 'The server cannot store keys: set SIFTVANE_TOKEN_ENCRYPTION_KEY.', SIGN_IN_REQUIRED: 'Sign in with Google first.',
};
export const explain = (code?: string) => messages[code ?? ''] ?? 'That did not work. Try again.';
const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'app';

/** The app's own icon; its initial on a hairline tile when it published none or the image fails. */
export function AppIcon({ title, src }: { title: string; src: string | null }) {
  const [failed, setFailed] = useState(false);
  return <span className="app-icon" aria-hidden="true">
    {src && !failed ? <img src={src} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} /> : <span>{title.slice(0, 1)}</span>}
  </span>;
}

/**
 * Apps to connect, straight from the MCP Registry: the apps their vendors host themselves first, then a search across every listed app.
 * Connect sends the owner to the app's own sign-in page (OAuth), or asks for the key its website issues.
 */
export function AppDirectory({ connected, taken, onConnected }: {
  connected: Set<string>; taken: Set<string>; onConnected: (message: string) => Promise<void>;
}) {
  const [tab, setTab] = useState<Tab>('suggested');
  const [suggested, setSuggested] = useState<Suggested | null>(null);
  const [browse, setBrowse] = useState<Browse | null>(null);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<DirectoryApp[] | null>(null);
  const [keyFor, setKeyFor] = useState<DirectoryApp | null>(null);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const list = useReadMore(12, 12);
  const get = async <T,>(params: string) => {
    const response = await fetch('/api/inbox/platform/tools/directory' + params, { cache: 'no-store' });
    const body = await response.json().catch(() => ({})) as T & { error?: string };
    if (!response.ok) throw new Error(explain(body.error));
    return body;
  };
  const loadSuggested = useCallback(async () => {
    const body = await get<Suggested>('?scope=suggested');
    setSuggested(body);
    return body;
  }, []);
  // The first walk of the registry takes a few minutes; until it is complete the page refreshes itself.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = () => void loadSuggested().then((body) => { if (body.syncing || !body.complete) timer = setTimeout(poll, 15_000); })
      .catch((failure: Error) => setStatus(failure.message));
    poll();
    return () => clearTimeout(timer);
  }, [loadSuggested]);
  const loadBrowse = async (scope: Exclude<Tab, 'suggested'>, append = false) => {
    setBusy('browse');
    try {
      const body = await get<Browse>(`?scope=${scope}&offset=${append ? browse?.apps.length ?? 0 : 0}`);
      setBrowse((current) => append && current ? { ...body, apps: [...current.apps, ...body.apps] } : body);
    } catch (failure) {
      setStatus(failure instanceof Error ? failure.message : explain());
    } finally {
      setBusy(null);
    }
  };
  const choose = (next: Tab) => {
    setTab(next);
    setResults(null);
    setQuery('');
    list.reset();
    if (next !== 'suggested') void loadBrowse(next);
  };
  const search = async (event?: React.FormEvent, term = query) => {
    event?.preventDefault();
    list.reset();
    if (!term.trim()) { setResults(null); return; }
    if (term !== query) setQuery(term);
    setBusy('search');
    setStatus('');
    try {
      const body = await get<{ apps?: DirectoryApp[] }>('?q=' + encodeURIComponent(term.trim()));
      setResults(body.apps ?? []);
    } catch (failure) {
      setStatus(failure instanceof Error ? failure.message : explain());
    } finally {
      setBusy(null);
    }
  };
  const connect = async (app: DirectoryApp, secret?: string) => {
    setBusy(app.id);
    setStatus('');
    try {
      let name = slug(app.title);
      for (let n = 2; taken.has(name) && !connected.has(app.id); n++) name = `${slug(app.title).slice(0, 36)}_${n}`;
      const keyHeader = app.headers.find((header) => header.secret) ?? app.headers[0];
      const response = await fetch('/api/inbox/platform/tools/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, title: app.title, description: app.description, url: app.url, icon: app.icon, website: app.website, directory_id: app.id,
          ...(secret ? { secret, header_name: keyHeader?.name ?? 'Authorization' } : {}) }) });
      const body = await response.json().catch(() => ({})) as ConnectResult & { error?: string };
      if (!response.ok) throw new Error(explain(body.error));
      if (body.authorize_url) {
        // The app's own sign-in page; it sends the owner back to /connect/callback.
        window.location.assign(body.authorize_url);
        return;
      }
      if (body.needs_key) { setKeyFor(app); setStatus(`${app.title} needs a key from its website.`); return; }
      if (!body.connected) throw new Error(`${app.title} did not answer${body.detail ? ` (${body.detail})` : ''}. Check the key and try again.`);
      setKeyFor(null);
      setKey('');
      await onConnected(`${app.title} is connected. Your agent can now use ${body.abilities?.length ?? 0} of its tools.`);
    } catch (failure) {
      setStatus(failure instanceof Error ? failure.message : explain());
    } finally {
      setBusy(null);
    }
  };
  const start = (app: DirectoryApp) => app.headers.some((header) => header.secret && header.required) ? setKeyFor(app) : void connect(app);
  const card = (app: DirectoryApp) => <li key={app.id} className="app-card">
        <div className="app-card-head">
          <AppIcon title={app.title} src={app.icon} />
          <div>
            <strong>{app.title}</strong>
            <small>{app.vendor_hosted ? <span className="inbox-tag" data-tone="green">Official</span> : null} {app.publisher}</small>
          </div>
        </div>
        {app.description && <p>{app.description}</p>}
        <div className="app-card-foot">
          {app.website ? <a className="inbox-text-link" href={app.website} target="_blank" rel="noopener noreferrer">Website</a> : <span />}
          {connected.has(app.id) ? <span className="inbox-tag" data-tone="green">Connected</span>
            : <button type="button" className="inbox-button" data-tone="primary" disabled={busy !== null} onClick={() => start(app)}>
              {busy === app.id ? 'Connecting…' : 'Connect'}</button>}
        </div>
      </li>;
  const indexing = suggested && (suggested.syncing || !suggested.complete);
  return <div className="app-directory">
    <div className="app-directory-head">
      <div className="app-tabs" role="tablist" aria-label="Apps">
        {([['suggested', 'Suggested for you'], ['official', 'Official apps'], ['all', 'All apps']] as const).map(([id, label]) =>
          <button key={id} type="button" role="tab" aria-selected={tab === id && !results} className="app-tab" onClick={() => choose(id)}>{label}</button>)}
      </div>
      <form className="inbox-actions" onSubmit={(event) => void search(event)} role="search">
        <label className="inline-field"><Search size={14} aria-hidden="true" />
          <input value={query} maxLength={80} placeholder="Search apps, e.g. Notion, Stripe, CRM" aria-label="Search apps"
            onChange={(event) => { setQuery(event.target.value); if (!event.target.value) setResults(null); }} /></label>
        <button type="submit" className="inbox-button" disabled={busy === 'search'}>Search</button>
      </form>
    </div>
    <p className="block-note">Apps listed in the public MCP Registry by their publishers. <strong>Official</strong> means the app runs on its own
      publisher&apos;s domain. Connecting opens the app&apos;s own sign-in page.{indexing ? ' Reading the directory for the first time; search already works.' : ''}</p>
    {keyFor && <div className="app-key">
      <AppIcon title={keyFor.title} src={keyFor.icon} />
      <div className="app-key-body">
        <strong>Connect {keyFor.title} with a key</strong>
        <p className="block-note">{keyFor.headers.find((header) => header.secret)?.description || `Create a key in your ${keyFor.title} account and paste it here.`}
          {keyFor.headers.find((header) => header.secret)?.template ? <> Format: <code>{keyFor.headers.find((header) => header.secret)!.template}</code></> : null}</p>
        <div className="inbox-actions">
          {keyFor.website && <a className="inbox-button" href={keyFor.website} target="_blank" rel="noopener noreferrer"><ExternalLink size={14} /> Get a key</a>}
          <input type="password" value={key} maxLength={4000} placeholder="Paste the key" aria-label={`${keyFor.title} key`} onChange={(event) => setKey(event.target.value)} />
          <button type="button" className="inbox-button" data-tone="primary" disabled={!key.trim() || busy === keyFor.id} onClick={() => void connect(keyFor, key.trim())}>
            <KeyRound size={14} /> Connect</button>
          <button type="button" className="inbox-button" onClick={() => { setKeyFor(null); setKey(''); }}>Cancel</button>
        </div>
      </div>
    </div>}
    {results ? <>
      <h3 className="app-group-head">Results for &ldquo;{query}&rdquo;</h3>
      {!results.length && <p className="block-status">No app matches &ldquo;{query}&rdquo;. Try another name, or add it as a webhook on this page.</p>}
      <ul className="app-grid">{results.slice(0, list.shown).map(card)}</ul>
      <ReadMore shown={list.shown} initial={list.initial} total={results.length} onMore={list.more} onLess={list.reset} noun="apps" />
    </> : tab === 'suggested' ? <>
      {suggested && !suggested.groups.length && <p className="block-status">{suggested.terms.length || indexing
        ? 'No suggestions yet. They appear once the directory is read.' : 'Fill in your business profile and rules on Profile, and suggestions appear here. Meanwhile, browse Official apps or search.'}</p>}
      {suggested?.groups.map((group) => <section key={group.term} className="app-group">
        <h3 className="app-group-head">{group.term}</h3>
        <ul className="app-grid">{group.apps.map(card)}</ul>
      </section>)}
    </> : <>
      {browse && <p className="block-note">{browse.total.toLocaleString()} {tab === 'official' ? 'official ' : ''}apps listed.</p>}
      <ul className="app-grid">{browse?.apps.map(card)}</ul>
      {browse && browse.apps.length < browse.total && <div className="read-more"><button type="button" className="inbox-button" disabled={busy === 'browse'}
        onClick={() => void loadBrowse(tab, true)}>Read more ({(browse.total - browse.apps.length).toLocaleString()} more apps)</button></div>}
    </>}
    {status && <p className="block-status" role="status">{status}</p>}
  </div>;
}
