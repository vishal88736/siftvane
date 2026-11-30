import type { DatabaseSync } from 'node:sqlite';
import { sanitizeText } from '../workspace/sanitize.js';
import { toolUrl } from './tools.js';

/**
 * Apps the owner can connect, read from the official MCP Registry (registry.modelcontextprotocol.io): every server that publishes
 * a remote (Streamable HTTP) endpoint, with the name, icon, description, website and auth headers its publisher declared. Nothing is
 * listed by hand. Servers whose endpoint is hosted on the domain their registry namespace proves (com.notion -> mcp.notion.com) are
 * marked as published by the vendor and ranked first.
 */
export interface DirectoryHeader { name: string; description: string; required: boolean; secret: boolean; template: string | null }
export interface DirectoryApp {
  id: string;
  title: string;
  description: string;
  icon: string | null;
  website: string | null;
  url: string;
  host: string;
  publisher: string;
  vendor_hosted: boolean;
  headers: DirectoryHeader[];
}
type Fetcher = (input: string | URL, init?: RequestInit) => Promise<Response>;
type RegistryServer = {
  name?: string; title?: string; description?: string; websiteUrl?: string; repository?: { url?: string };
  icons?: Array<{ src?: string; mimeType?: string; sizes?: string[] }>;
  remotes?: Array<{ type?: string; url?: string; headers?: Array<{ name?: string; description?: string; isRequired?: boolean; isSecret?: boolean; value?: string }> }>;
};
type RegistryPage = { servers?: Array<{ server?: RegistryServer; _meta?: Record<string, { status?: string } | undefined> }>; metadata?: { nextCursor?: string } };

const REGISTRY = 'https://registry.modelcontextprotocol.io/v0/servers';
const DIRECTORY_FORMAT = 2;
const text = (value: unknown, max: number) => typeof value === 'string' ? sanitizeText(value.replace(/\s+/g, ' '), max).value.trim() : '';
const httpsUrl = (value: unknown) => {
  if (typeof value !== 'string') return null;
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password ? url.toString() : null; } catch { return null; }
};
/** com.notion/mcp -> notion.com; io.github.x/... has no domain of its own. */
const namespaceDomain = (name: string) => {
  const namespace = name.split('/')[0] ?? '';
  if (!namespace.includes('.') || namespace.startsWith('io.github.')) return null;
  return namespace.split('.').reverse().join('.').toLowerCase();
};
/** A readable title when the publisher gave none: the server's own name, or, when that is generic ("mcp", "server"), its publisher's. */
const titleFrom = (name: string) => {
  const own = name.split('/').pop() ?? name;
  const domain = namespaceDomain(name);
  const base = /^(?:mcp|server|remote|mcp[-_ ]?server|api)$/i.test(own) && domain ? domain.split('.').slice(-2, -1)[0] ?? own : own;
  return base.replace(/[-_]+/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
};

/** One registry entry as a connectable app, or null when it has no usable remote endpoint (stdio-only, templated URL, not active). */
export function toApp(entry: NonNullable<RegistryPage['servers']>[number]): DirectoryApp | null {
  const server = entry.server ?? {};
  const name = typeof server.name === 'string' ? server.name.slice(0, 200) : '';
  const status = entry._meta?.['io.modelcontextprotocol.registry/official']?.status;
  if (!name || (status && status !== 'active')) return null;
  const remote = (server.remotes ?? []).find((item) => item.type === 'streamable-http' && typeof item.url === 'string' && !item.url.includes('{'));
  if (!remote?.url) return null;
  let url: string;
  try { url = toolUrl(remote.url); } catch { return null; }
  const host = new URL(url).hostname.toLowerCase();
  const domain = namespaceDomain(name);
  const icon = [...(server.icons ?? [])].sort((a, b) => Number(b.mimeType === 'image/svg+xml') - Number(a.mimeType === 'image/svg+xml'))
    .map((item) => httpsUrl(item.src)).find(Boolean) ?? null;
  return {
    id: name, title: text(server.title, 80) || titleFrom(name), description: text(server.description, 300), icon,
    website: httpsUrl(server.websiteUrl) ?? httpsUrl(server.repository?.url), url, host, publisher: domain ?? name.split('/')[0],
    vendor_hosted: Boolean(domain && (host === domain || host.endsWith('.' + domain))),
    headers: (remote.headers ?? []).filter((header) => typeof header.name === 'string' && /^[A-Za-z0-9-]{1,60}$/.test(header.name)).slice(0, 4)
      .map((header) => ({ name: header.name!, description: text(header.description, 200), required: header.isRequired === true, secret: header.isSecret === true,
        template: text(header.value, 120) || null })),
  };
}

/** Vendor-hosted first, then entries that describe themselves (icon, website); otherwise by title. */
const rank = (a: DirectoryApp, b: DirectoryApp) => Number(b.vendor_hosted) - Number(a.vendor_hosted) || Number(Boolean(b.icon)) - Number(Boolean(a.icon)) ||
  Number(Boolean(b.website)) - Number(Boolean(a.website)) || a.title.localeCompare(b.title);
const dedupe = (apps: DirectoryApp[]) => [...new Map(apps.map((app) => [app.url, app])).values()];

export class McpDirectory {
  private readonly searches = new Map<string, { at: number; apps: DirectoryApp[] }>();
  private syncing: Promise<void> | null = null;

  constructor(private readonly sqlite: DatabaseSync, private readonly fetcher: Fetcher = fetch) {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS mcp_directory (id TEXT PRIMARY KEY, body TEXT NOT NULL, vendor_hosted INTEGER NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS mcp_directory_sync (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), synced_at TEXT, complete INTEGER NOT NULL DEFAULT 0)`);
    // The stored entries follow toApp's current format; an index written by an older format is rebuilt from scratch.
    const columns = new Set((sqlite.prepare('PRAGMA table_info(mcp_directory_sync)').all() as Array<{ name: string }>).map((column) => column.name));
    if (!columns.has('format')) sqlite.exec('ALTER TABLE mcp_directory_sync ADD COLUMN format INTEGER NOT NULL DEFAULT 0');
    const format = sqlite.prepare('SELECT format FROM mcp_directory_sync WHERE singleton=1').get() as { format: number } | undefined;
    if (format && format.format !== DIRECTORY_FORMAT) sqlite.exec('DELETE FROM mcp_directory; DELETE FROM mcp_directory_sync;');
  }

  private async page(params: Record<string, string>, signal?: AbortSignal): Promise<RegistryPage> {
    const response = await this.fetcher(REGISTRY + '?' + new URLSearchParams({ version: 'latest', limit: '100', ...params }), {
      redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
      headers: { Accept: 'application/json', 'User-Agent': 'Siftvane' } });
    if (!response.ok) throw new Error('DIRECTORY_UNAVAILABLE');
    return await response.json() as RegistryPage;
  }

  /** Live search of the registry by app name or purpose (cached for an hour). */
  async search(query: string, signal?: AbortSignal) {
    const key = query.trim().toLowerCase().slice(0, 80);
    const cached = this.searches.get(key);
    if (cached && Date.now() - cached.at < 3_600_000) return cached.apps;
    const apps: DirectoryApp[] = [];
    let cursor: string | undefined;
    for (let pages = 0; pages < 3; pages++) {
      const page = await this.page({ search: key, ...(cursor ? { cursor } : {}) }, signal);
      apps.push(...(page.servers ?? []).map(toApp).filter((app): app is DirectoryApp => app !== null));
      cursor = page.metadata?.nextCursor;
      if (!cursor) break;
    }
    // For a search, the app published by the searched-for company comes first (notion.com for "notion"), then the usual order.
    const term = key.replace(/[^a-z0-9]+/g, '');
    const own = (app: DirectoryApp) => Boolean(term) && app.vendor_hosted && app.publisher.split('.').some((label) => label.replace(/[^a-z0-9]/g, '') === term);
    const ranked = dedupe(apps).sort((a, b) => Number(own(b)) - Number(own(a)) || rank(a, b)).slice(0, 60);
    this.searches.set(key, { at: Date.now(), apps: ranked });
    return ranked;
  }

  /** One app by its registry name, as its publisher lists it now (the address a connection may point to). */
  async get(id: string, signal?: AbortSignal): Promise<DirectoryApp | null> {
    const response = await this.fetcher(`${REGISTRY}/${encodeURIComponent(id)}/versions/latest`, {
      redirect: 'error', headers: { Accept: 'application/json', 'User-Agent': 'Siftvane' },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000) });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error('DIRECTORY_UNAVAILABLE');
    return toApp(await response.json() as NonNullable<RegistryPage['servers']>[number]);
  }

  /**
   * For each term, the apps in the local index that are about it: the app published by that company first (its domain names the term),
   * then apps named for it, then apps that only mention it. Terms come from the owner's own context (see routes).
   */
  match(terms: string[], perTerm = 6) {
    const groups: Array<{ term: string; apps: DirectoryApp[] }> = [];
    const seen = new Set<string>();
    for (const raw of terms.slice(0, 10)) {
      const term = raw.toLowerCase().trim().slice(0, 40);
      const word = term.replace(/[^a-z0-9]/g, '');
      if (term.length < 3) continue;
      const like = '%' + term.replace(/[%_]/g, '') + '%';
      const scored = (this.sqlite.prepare(`SELECT body FROM mcp_directory WHERE lower(json_extract(body,'$.title')) LIKE ? OR lower(json_extract(body,'$.publisher')) LIKE ?
        OR lower(json_extract(body,'$.description')) LIKE ? LIMIT 400`).all(like, '%' + word + '%', like) as Array<{ body: string }>)
        .map((row) => JSON.parse(row.body) as DirectoryApp)
        .map((app) => {
          const ownDomain = app.publisher.split('.').some((label) => label === word);
          const named = new RegExp(`(?:^|[^a-z0-9])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9])`).test(app.title.toLowerCase());
          return { app, strength: app.vendor_hosted && ownDomain ? 3 : named || ownDomain ? 2 : 1 };
        })
        .filter((entry) => entry.strength > 1 || terms.length === 1)
        .sort((a, b) => b.strength - a.strength || rank(a.app, b.app));
      const apps = dedupe(scored.map((entry) => entry.app)).filter((app) => !seen.has(app.url)).slice(0, perTerm);
      apps.forEach((app) => seen.add(app.url));
      if (apps.length) groups.push({ term: raw, apps });
    }
    return groups;
  }

  /** The whole index, a page at a time: vendor-hosted only, or every listed app; optionally narrowed by a word. */
  browse(options: { official: boolean; offset: number; limit: number }) {
    const where = options.official ? 'WHERE vendor_hosted=1' : '';
    const total = (this.sqlite.prepare(`SELECT count(*) AS n FROM mcp_directory ${where}`).get() as { n: number }).n;
    const rows = this.sqlite.prepare(`SELECT body FROM mcp_directory ${where} ORDER BY vendor_hosted DESC, (json_extract(body,'$.icon') IS NULL),
      lower(json_extract(body,'$.title')) LIMIT ? OFFSET ?`).all(Math.min(options.limit, 96), Math.max(0, options.offset)) as Array<{ body: string }>;
    return { total, apps: rows.map((row) => JSON.parse(row.body) as DirectoryApp) };
  }

  /** Vendor-published apps from the local index, which a background sync keeps current. */
  featured(limit = 48) {
    const rows = this.sqlite.prepare('SELECT body FROM mcp_directory WHERE vendor_hosted=1').all() as Array<{ body: string }>;
    const state = this.sqlite.prepare('SELECT synced_at, complete FROM mcp_directory_sync WHERE singleton=1').get() as { synced_at: string | null; complete: number } | undefined;
    return { apps: dedupe(rows.map((row) => JSON.parse(row.body) as DirectoryApp)).sort(rank).slice(0, limit),
      synced_at: state?.synced_at ?? null, complete: Boolean(state?.complete), syncing: this.syncing !== null };
  }

  /**
   * Walks the registry into the local index: the whole registry the first time, then only what changed since the last sync.
   * Runs at most once at a time and at most daily; failures leave the previous index in place.
   */
  sync(force = false) {
    const state = this.sqlite.prepare('SELECT synced_at, complete FROM mcp_directory_sync WHERE singleton=1').get() as { synced_at: string | null; complete: number } | undefined;
    if (this.syncing) return this.syncing;
    if (!force && state?.complete && state.synced_at && Date.now() - Date.parse(state.synced_at) < 86_400_000) return Promise.resolve();
    const started = new Date().toISOString();
    const since = state?.complete ? state.synced_at : null;
    this.syncing = (async () => {
      const upsert = this.sqlite.prepare(`INSERT INTO mcp_directory VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,
        vendor_hosted=excluded.vendor_hosted, updated_at=excluded.updated_at`);
      let cursor: string | undefined;
      for (let pages = 0; pages < 400; pages++) {
        const page = await this.page({ ...(since ? { updated_since: since } : {}), ...(cursor ? { cursor } : {}) });
        for (const entry of page.servers ?? []) {
          const app = toApp(entry);
          if (app) upsert.run(app.id, JSON.stringify(app), app.vendor_hosted ? 1 : 0, started);
          else if (entry.server?.name) this.sqlite.prepare('DELETE FROM mcp_directory WHERE id=?').run(entry.server.name);
        }
        cursor = page.metadata?.nextCursor;
        if (!cursor) break;
      }
      this.sqlite.prepare(`INSERT INTO mcp_directory_sync (singleton, synced_at, complete, format) VALUES (1,?,1,?) ON CONFLICT(singleton) DO UPDATE SET
        synced_at=excluded.synced_at, complete=1, format=excluded.format`).run(started, DIRECTORY_FORMAT);
    })().catch(() => undefined).finally(() => { this.syncing = null; });
    return this.syncing;
  }
}
