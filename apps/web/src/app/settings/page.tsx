'use client';

import Link from 'next/link';
import { ArrowLeft, Plug, ShieldCheck, Wrench } from 'lucide-react';
import { useState } from 'react';
import { AgentInboxes } from '../../components/AgentInboxes';
import { BusinessProfile } from '../../components/BusinessProfile';
import { BehaviorProfile } from '../../components/BehaviorProfile';
import { KnowledgeBase } from '../../components/KnowledgeBase';
import { PersonalRules } from '../../components/PersonalRules';
import { AppsPointer } from '../../components/CustomTools';
import { Skills } from '../../components/Skills';
import { GoogleConnect } from '../../components/GoogleConnect';
import { InboxTokenList } from '../../components/InboxTokenList';
import { actionsGranted, authRequest, connectionStatus, GoogleAccountBar, useGoogleSession } from '../../components/GoogleSession';

const choices = [
  ['mail:read', 'Read mail and threads'], ['attachment:extract', 'Extract attachment text'],
  ['mail:draft', 'Request drafts'], ['mail:send', 'Request or send policy-allowed mail'],
  ['mail:label', 'Label matching mail in agent workflows'],
  ['calendar:propose', 'Read or propose calendar changes'],
  ['agent:manage', 'Create, switch, and inspect persistent agents'], ['workspace:read', 'Find and read Drive files, Docs, and Sheets (read-only)'],
  ['workspace:write', 'Write Drive folders/files, Docs, and Sheets'],
  ['photos:read', 'Search and extract receipt photos (read-only)'],
] as const;

function McpConnection({ endpoint }: { endpoint: string }) {
  const [copyStatus, setCopyStatus] = useState('');
  return <div className="setup">
    <p>Connect an AI client using Streamable HTTP. The model in that client chooses which Siftvane tools to call.</p>
    <div className="setup-code">
      <div className="setup-code-head"><span>Server URL</span>
        <button type="button" className="inbox-button" onClick={() => void navigator.clipboard.writeText(endpoint)
          .then(() => setCopyStatus('Server URL copied.')).catch(() => setCopyStatus('Select and copy the URL.'))}>Copy URL</button></div>
      <pre>{endpoint}</pre>
    </div>
    <p>Create a scoped MCP token for the inbox you want to connect. In your client, set the authorization header to <code>Bearer YOUR_TOKEN</code>.</p>
    {copyStatus && <p role="status">{copyStatus}</p>}
  </div>;
}

export default function SettingsPage() {
  const { session, refresh, accountError } = useGoogleSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [token, setToken] = useState<{ token: string; expires_at: string } | null>(null);
  const [newTokenFor, setNewTokenFor] = useState('');
  const [scopes, setScopes] = useState<string[]>(['mail:read']);
  const [domain, setDomain] = useState('');
  const [tokenRevision, setTokenRevision] = useState(0);
  async function update(operation: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await operation(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'Unable to update the account.'); }
    finally { setBusy(false); }
  }
  return <main className="inbox-main settings-page">
    <Link className="back-link" href="/#home"><ArrowLeft size={16} /> Home</Link>
    <header className="page-head"><h1>Profile</h1><p>Your Google account, email habits, personal rules, business profile, knowledge base, and MCP connection.</p></header>
    {(error || accountError) && <p className="inbox-error" role="alert">{error || accountError}</p>}
    <GoogleConnect session={session} refresh={refresh} />
    <BehaviorProfile />
    <PersonalRules />
    <AppsPointer />
    <BusinessProfile />
    <KnowledgeBase />
    <Skills />
    <details className="profile-advanced">
      <summary><span className="block-icon" aria-hidden="true"><Wrench size={18} /></span>
        <span className="block-title"><strong>Advanced</strong><small>Manage linked accounts and your MCP connection.</small></span></summary>
    <GoogleAccountBar session={session} />
    <section className="inbox-panel">
      <h2><Plug size={19} /> Google accounts</h2>
      {!session ? <p>Loading connections.</p> : !session.user ?
        <p>No Google account connected. {session.google_enabled ? 'Sign in to link one.' : <>Local Sandbox Mode works without credentials. To connect Gmail, configure <code>GOOGLE_CLIENT_ID</code> and <code>GOOGLE_CLIENT_SECRET</code> using the repository README.</>}</p> : <>
          {session.live_enabled && <div className="inbox-actions">
            <a className="inbox-button" data-tone="primary" href="/api/auth/google/connect?mode=readonly">Connect Gmail (Read-Only)</a>
            <a className="inbox-button" href="/api/auth/google/login?link=true">Link another Google account</a>
          </div>}
          {!session.inboxes.length && <p>No Google account connected.</p>}
          {session.inboxes.map((account) => <article key={account.id} className="inbox-item">
            <strong>{account.email}</strong><p>{connectionStatus(account)}</p>
            <details><summary>Granted Google scopes</summary><ul>{account.scopes.map((item) => <li key={item}><code>{item}</code></li>)}</ul></details>
            <div className="inbox-actions">
              {account.status === 'reauth_required' && <a className="inbox-button" href={'/api/auth/google/connect?mode=' +
                (actionsGranted(account) ? 'readwrite' : 'readonly') + '&inboxId=' + account.id}>Reconnect</a>}
              {!actionsGranted(account) && <a className="inbox-button" href={'/api/auth/google/connect?mode=readwrite&inboxId=' +
                account.id}>Upgrade to Read+Write</a>}
              {!account.scopes.includes('https://www.googleapis.com/auth/drive.file') && <a className="inbox-button" href={'/api/auth/google/connect?mode=workspace&inboxId=' +
                account.id} title="Requests drive.file and photoslibrary.readonly only. Full Drive access is never requested.">Add Drive, Docs, Sheets &amp; Photos (least privilege)</a>}
              {account.scopes.includes('https://www.googleapis.com/auth/drive.file') && !account.scopes.includes('https://www.googleapis.com/auth/spreadsheets') &&
                <a className="inbox-button" href={'/api/auth/google/connect?mode=workspace_edit&inboxId=' + account.id}
                  title="Adds documents and spreadsheets scopes so agents can edit existing files you choose.">Allow editing existing Docs &amp; Sheets</a>}
              {!account.scopes.includes('https://www.googleapis.com/auth/drive.readonly') && <a className="inbox-button" href={'/api/auth/google/connect?mode=drive_read&inboxId=' +
                account.id} title="Requests drive.readonly: agents can find and read your existing files, Docs, Sheets and PDFs. They can never change or delete them.">
                Let agents read my Drive (read-only)</a>}
              <button className="inbox-button" type="button" disabled={busy} onClick={() => {
                if (window.confirm('Disconnect ' + account.email + ' and revoke its Google and MCP access?')) void update(async () => {
                  const result = await authRequest<{ remote_revoked: boolean }>('google/disconnect/' + account.id, { revoke_mcp: true });
                  setToken(null);
                  setNewTokenFor('');
                  await refresh();
                  if (!result.remote_revoked) setError('Siftvane removed local access. Google did not confirm remote revocation.');
                });
              }}>Disconnect &amp; Revoke Token</button>
              <button className="inbox-button" type="button" disabled={busy || account.status !== 'active'}
                onClick={() => { setToken(null); setNewTokenFor(account.id); }}>Create scoped MCP token</button>
            </div>
            {newTokenFor === account.id && <form className="inbox-form-row" onSubmit={(event) => {
              event.preventDefault();
              void update(async () => {
                setToken(await authRequest('google/token/' + account.id, {
                  scopes: [...scopes, ...(domain.trim() ? ['otp:read:' + domain.trim().toLowerCase()] : [])],
                }));
                setTokenRevision((value) => value + 1);
              });
            }}>
              {choices.map(([value, label]) => <label key={value}><input type="checkbox" checked={scopes.includes(value)}
                onChange={(event) => setScopes(event.target.checked ? [...scopes, value] : scopes.filter((item) => item !== value))} /> {label}</label>)}
              <label>Optional verification sender domain<input value={domain} onChange={(event) => setDomain(event.target.value)} placeholder="github.com" /></label>
              <button className="inbox-button" data-tone="primary" disabled={busy || (!scopes.length && !domain.trim())}>Mint MCP token</button>
            </form>}
            <InboxTokenList inboxId={account.id} revision={tokenRevision} onRevoke={() => setToken(null)} />
          </article>)}
        </>}
    </section>
    <AgentInboxes />
    {session && (!session.live_enabled || session.user) && <section className="inbox-panel">
      <h2>Sandbox mailbox tokens</h2>
      <InboxTokenList inboxId="sandbox" revision={0} canMint choices={choices} />
    </section>}
    </details>
    <section className="inbox-panel" id="developer">
      <h2><ShieldCheck size={19} /> MCP connection</h2>
      {token && <div className="inbox-item">
        <label>Scoped MCP token (shown once)<input readOnly value={token.token} aria-label="Scoped MCP token" /></label>
        <p>Expires {new Date(token.expires_at).toLocaleString()}</p>
        <button type="button" className="inbox-button" onClick={() => void navigator.clipboard.writeText(token.token)
          .catch(() => setError('Select and copy the token from the screen.'))}>Copy token</button>
      </div>}
      {session?.mcp_url && <McpConnection endpoint={session.mcp_url} />}
    </section>
  </main>;
}
