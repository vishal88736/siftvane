'use client';

import { useEffect, useRef, useState } from 'react';
import { ExternalLink, Mail } from 'lucide-react';

type Message = { id: string; from: string; subject: string; text: string; received_at: string };

export function AgentMailLink({ mode, threadId, messageId }: {
  mode: 'sandbox' | 'live'; threadId?: string | null; messageId?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<Message[] | null>(null);
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!open || !threadId || mode !== 'sandbox') return;
    dialog.current?.showModal();
    const controller = new AbortController();
    const query = messageId ? '?' + new URLSearchParams({ message_id: messageId }) : '';
    void fetch('/api/inbox/sandbox-mail/' + encodeURIComponent(threadId) + query, { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('Message preview is unavailable.');
        const result = await response.json() as { messages: Message[] };
        setMessages(result.messages);
      }).catch(() => { if (!controller.signal.aborted) setError('Message preview is unavailable.'); });
    return () => controller.abort();
  }, [open, mode, threadId, messageId]);

  if (!threadId) return null;
  if (mode === 'live') return <a className="inbox-text-link" href={'https://mail.google.com/mail/u/0/#all/' + encodeURIComponent(threadId)}
    target="_blank" rel="noopener noreferrer">Open Gmail <ExternalLink size={13} /></a>;
  return <>
    <button type="button" className="inbox-text-link" onClick={() => { setMessages(null); setError(''); setOpen(true); }}>
      <Mail size={13} /> Preview mail
    </button>
    {open && <dialog ref={dialog} className="inbox-panel" aria-label="Sandbox mail preview" onClose={() => setOpen(false)}>
      <div className="inbox-panel-head"><h2>Sandbox mail</h2><form method="dialog">
        <button className="inbox-button">Close</button>
      </form></div>
      {error ? <p role="alert">{error}</p> : !messages ? <p role="status">Loading messages…</p> : !messages.length ? <p>Message unavailable.</p> :
        messages.map((message) => <article key={message.id}>
          <h3>{message.subject}</h3><p>{message.from} · <time dateTime={message.received_at}>{new Date(message.received_at).toLocaleString()}</time></p>
          <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{message.text}</div>
        </article>)}
    </dialog>}
  </>;
}
