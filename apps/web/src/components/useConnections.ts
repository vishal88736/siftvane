'use client';

import { useEffect, useState } from 'react';

/** What the mailbox is connected to, as the server defines it (see GET /api/inbox/platform/connections). */
export type Connections = {
  google: Array<{ id: string; label: string }>;
  log_services: Array<{ id: string; label: string }>;
  apps: Array<{ name: string; kind: 'webhook' | 'mcp'; title: string; icon: string | null; enabled: boolean; signed_in: boolean }>;
  notion: 'live' | 'sandbox' | null;
  mcp_scopes: Array<{ scope: string; description: string; offered: boolean }>;
};

/** Loads the connections list; reloads when `revision` changes (an app was connected or removed). */
export function useConnections(revision = 0) {
  const [connections, setConnections] = useState<Connections | null>(null);
  useEffect(() => {
    let live = true;
    void fetch('/api/inbox/platform/connections', { cache: 'no-store' })
      .then((response) => response.ok ? response.json() as Promise<Connections> : null)
      .then((value) => { if (live && value) setConnections(value); })
      .catch(() => undefined);
    return () => { live = false; };
  }, [revision]);
  return connections;
}

/** The connected app a tool-call log entry belongs to ("mcp.<app>.<tool> · …" or "tool.<app> · …"), or null. */
export function appOfLog(entry: { action_name: string; input_summary: string }, apps: Connections['apps'] = []) {
  if (entry.action_name !== 'tool_call') return null;
  const name = /^(?:mcp\.([a-z0-9_]+)\.|tool\.([a-z0-9_]+)\b)/.exec(entry.input_summary);
  const key = name?.[1] ?? name?.[2];
  return key ? apps.find((app) => app.name === key) ?? { name: key, title: key, icon: null } : null;
}
