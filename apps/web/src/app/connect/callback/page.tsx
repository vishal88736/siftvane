'use client';

import { useEffect, useState } from 'react';

/**
 * Where an app's sign-in page sends the owner back. The code is handed to the server over the same-origin API (the server checks the
 * state against the sign-in it started), then the owner returns to Profile.
 */
export default function ConnectCallback() {
  const [message, setMessage] = useState('Finishing the connection…');
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const state = params.get('state');
    const code = params.get('code');
    if (params.get('error') || !state || !code) {
      setMessage(`The app did not complete the sign-in${params.get('error_description') ? `: ${params.get('error_description')}` : '.'} You can try again from Apps.`);
      return;
    }
    void fetch('/api/inbox/platform/tools/sign-in/finish', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ state, code }) })
      .then(async (response) => {
        const body = await response.json().catch(() => ({})) as { tool?: { name: string; app?: { title: string } | null }; error?: string };
        if (!response.ok || !body.tool) throw new Error(body.error === 'TOOL_SIGN_IN_EXPIRED' ? 'The sign-in link expired. Start again from Apps.' : 'The sign-in could not be completed.');
        window.location.replace('/?connected=' + encodeURIComponent(body.tool.app?.title ?? body.tool.name) + '#apps');
      })
      .catch((failure: Error) => setMessage(failure.message));
  }, []);
  return <main className="connect-callback"><p role="status">{message}</p><a className="inbox-text-link" href="/#apps">Back to Apps</a></main>;
}
