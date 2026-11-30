import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { sanitizeCell, sanitizeText } from './sanitize.js';

/** One record an agent files for the owner (a dispute, a shipment exception, a quote request, …). */
export interface NotionRecord {
  title: string;
  fields: Record<string, string | number>;
  details: string;
}
export interface NotionPage { id: string; url: string | null; title: string }

/** Where agents file records. The live client writes to one Notion database; the sandbox keeps pages locally. */
export interface NotionClient {
  readonly kind: 'live' | 'sandbox';
  createPage(record: NotionRecord, signal?: AbortSignal): Promise<NotionPage>;
  /** Read-back used to verify a write; null when the page does not exist. */
  readPage(id: string, signal?: AbortSignal): Promise<NotionPage | null>;
}

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;
type PropertyType = 'title' | 'rich_text' | 'number' | 'date' | 'select' | 'multi_select' | 'email' | 'url' | 'phone_number' | 'checkbox' | string;

const notionVersion = '2022-06-28';
const normalize = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '');
const plain = (value: unknown, max = 1900) => String(sanitizeCell(sanitizeText(String(value ?? ''), max).value).value);
const richText = (value: string) => [{ type: 'text', text: { content: value.slice(0, 1900) } }];

function propertyValue(type: PropertyType, raw: string | number): unknown {
  const value = plain(raw);
  switch (type) {
    case 'rich_text': return { rich_text: richText(value) };
    case 'number': {
      const number = typeof raw === 'number' ? raw : Number(value.replace(/[^0-9.-]/g, ''));
      return Number.isFinite(number) && value.trim() !== '' ? { number } : undefined;
    }
    case 'date': return /^\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:\d{2})?)?$/.test(value) ? { date: { start: value } } : undefined;
    case 'select': return value ? { select: { name: value.slice(0, 100).replace(/,/g, ' ') } } : undefined;
    case 'multi_select': return { multi_select: value.split(/\s*,\s*/).filter(Boolean).slice(0, 10).map((name) => ({ name: name.slice(0, 100) })) };
    case 'email': return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? { email: value } : undefined;
    case 'url': return /^https:\/\//.test(value) ? { url: value } : undefined;
    case 'phone_number': return { phone_number: value.slice(0, 40) };
    case 'checkbox': return { checkbox: /^(?:yes|true|1|y)$/i.test(value) };
    default: return undefined;
  }
}

/** Notion's public API with an internal-integration token, scoped to one database the owner shared with the integration. */
export class LiveNotionClient implements NotionClient {
  readonly kind = 'live' as const;
  private schema: Promise<Record<string, PropertyType>> | null = null;

  constructor(private readonly token: string, private readonly databaseId: string, private readonly fetcher: Fetcher = fetch) {}

  private async request(path: string, init: RequestInit = {}, signal?: AbortSignal) {
    const response = await this.fetcher('https://api.notion.com/v1' + path, { ...init, signal, headers: {
      Authorization: 'Bearer ' + this.token, 'Notion-Version': notionVersion, 'Content-Type': 'application/json' } });
    if (response.status === 404) return null;
    if (response.status === 401 || response.status === 403) throw new Error('NOTION_ACCESS_DENIED');
    if (!response.ok) throw new Error('NOTION_' + response.status);
    return await response.json() as Record<string, unknown>;
  }

  private properties(signal?: AbortSignal) {
    this.schema ??= this.request('/databases/' + encodeURIComponent(this.databaseId), {}, signal).then((database) => {
      if (!database) throw new Error('NOTION_DATABASE_NOT_FOUND');
      const properties = database.properties as Record<string, { type: PropertyType }> | undefined;
      return Object.fromEntries(Object.entries(properties ?? {}).map(([name, value]) => [name, value.type]));
    }).catch((error) => { this.schema = null; throw error; });
    return this.schema;
  }

  async createPage(record: NotionRecord, signal?: AbortSignal): Promise<NotionPage> {
    const schema = await this.properties(signal);
    const titleProperty = Object.entries(schema).find(([, type]) => type === 'title')?.[0];
    if (!titleProperty) throw new Error('NOTION_DATABASE_HAS_NO_TITLE');
    const byName = new Map(Object.keys(schema).map((name) => [normalize(name), name]));
    const properties: Record<string, unknown> = { [titleProperty]: { title: richText(plain(record.title, 200)) } };
    const unmatched: string[] = [];
    for (const [field, value] of Object.entries(record.fields)) {
      const name = byName.get(normalize(field));
      const converted = name && name !== titleProperty ? propertyValue(schema[name], value) : undefined;
      if (name && converted) properties[name] = converted;
      else unmatched.push(`${field.replace(/_/g, ' ')}: ${plain(value, 300)}`);
    }
    const paragraphs = [plain(record.details, 1900), ...unmatched].filter(Boolean).slice(0, 40);
    const page = await this.request('/pages', { method: 'POST', body: JSON.stringify({
      parent: { database_id: this.databaseId }, properties,
      children: paragraphs.map((text) => ({ object: 'block', type: 'paragraph', paragraph: { rich_text: richText(text) } })),
    }) }, signal);
    if (!page || typeof page.id !== 'string') throw new Error('NOTION_WRITE_UNVERIFIED');
    return { id: page.id, url: typeof page.url === 'string' ? page.url : null, title: plain(record.title, 200) };
  }

  async readPage(id: string, signal?: AbortSignal): Promise<NotionPage | null> {
    const page = await this.request('/pages/' + encodeURIComponent(id), {}, signal);
    if (!page || page.archived === true) return null;
    const properties = page.properties as Record<string, { type?: string; title?: Array<{ plain_text?: string }> }> | undefined;
    const title = Object.values(properties ?? {}).find((property) => property.type === 'title')?.title?.map((part) => part.plain_text ?? '').join('') ?? '';
    return { id: String(page.id), url: typeof page.url === 'string' ? page.url : null, title };
  }
}

/** The practice mailbox's Notion: pages live in the local database so the whole flow can be tried without an account. */
export class SandboxNotionClient implements NotionClient {
  readonly kind = 'sandbox' as const;

  constructor(private readonly sqlite: DatabaseSync) {
    sqlite.exec('CREATE TABLE IF NOT EXISTS notion_sandbox_pages (id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL)');
  }

  async createPage(record: NotionRecord): Promise<NotionPage> {
    const id = randomUUID();
    const title = plain(record.title, 200);
    this.sqlite.prepare('INSERT INTO notion_sandbox_pages VALUES (?,?,?,?)').run(id, title,
      JSON.stringify({ fields: record.fields, details: plain(record.details) }), new Date().toISOString());
    return { id, url: null, title };
  }

  async readPage(id: string): Promise<NotionPage | null> {
    const row = this.sqlite.prepare('SELECT id, title FROM notion_sandbox_pages WHERE id=?').get(id) as { id: string; title: string } | undefined;
    return row ? { id: row.id, url: null, title: row.title } : null;
  }

  pages() {
    return (this.sqlite.prepare('SELECT * FROM notion_sandbox_pages ORDER BY rowid').all() as Array<{ id: string; title: string; body: string }>)
      .map((row) => ({ id: row.id, title: row.title, ...JSON.parse(row.body) as { fields: Record<string, string | number>; details: string } }));
  }
}
