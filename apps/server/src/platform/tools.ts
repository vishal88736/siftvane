import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { auth, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import type { JsonSchemaType, JsonSchemaValidator } from '@modelcontextprotocol/sdk/validation';
import { sanitizeText } from '../workspace/sanitize.js';

/**
 * Tools the owner adds on Profile. A webhook tool is one HTTPS endpoint the agent POSTs JSON to (Zapier, Make, n8n, Power
 * Automate, Slack, a CRM, the owner's own API). An MCP server contributes every tool it lists. The owner describes what each tool
 * is for; the agent's planner reads those descriptions and decides per email whether a tool is needed.
 */
export type ToolKind = 'webhook' | 'mcp';
export interface ToolField { name: string; description: string }
/** When a call waits for the owner: never, always, or when a numeric argument is above a limit (checked by code, not the model). */
export type ToolApproval = { mode: 'never' | 'always' | 'above'; field: string | null; limit: number | null };
export interface CustomTool {
  id: string;
  approval: ToolApproval;
  kind: ToolKind;
  name: string;
  description: string;
  url: string;
  fields: ToolField[];
  header_name: string | null;
  has_secret: boolean;
  enabled: boolean;
  updated_at: string;
  /** How Siftvane signs in to it: nothing, a key in a header, or the app's own sign-in (OAuth) — connected, or waiting for the owner. */
  auth: 'none' | 'header' | 'oauth' | 'oauth_pending';
  /** What the app published about itself in the MCP Registry (shown in the UI), when it was added from there. */
  app: { title: string; icon: string | null; website: string | null; directory_id: string } | null;
}
export interface ToolInput {
  id?: string; kind: ToolKind; name: string; description: string; url: string; fields?: ToolField[];
  header_name?: string | null; secret?: string; clear_secret?: boolean; enabled?: boolean;
  approval_mode?: ToolApproval['mode']; approval_field?: string | null; approval_limit?: number | null;
  app?: CustomTool['app'];
}
/** A tool's input structure as the app publishes it (JSON Schema subset: types, nested properties, items, required, enum). */
export type ToolSchema = { type?: string | string[]; description?: string; properties?: Record<string, ToolSchema>; required?: string[]; items?: ToolSchema;
  enum?: unknown[]; anyOf?: ToolSchema[]; oneOf?: ToolSchema[] };
/** One callable entry the planner sees: a webhook tool, or one tool of an MCP server. */
export interface CatalogEntry { key: string; description: string; inputs: Record<string, string>; toolId: string; mcpTool?: string; approval?: ToolApproval;
  schema?: ToolSchema; outputSchema?: ToolSchema;
  /** The app itself marks this tool as able to change or delete data (MCP annotations: not read-only, not declared non-destructive). */
  destructive?: boolean }

/**
 * What an MCP tool's own annotations say about its effect. Per the MCP spec a tool that is not read-only is assumed
 * destructive unless it says otherwise. A tool without annotations says nothing, and the owner's approval rule decides.
 */
export function destructiveTool(annotations: { readOnlyHint?: boolean; destructiveHint?: boolean } | undefined) {
  if (!annotations || (annotations.readOnlyHint === undefined && annotations.destructiveHint === undefined)) return false;
  return annotations.readOnlyHint !== true && annotations.destructiveHint !== false;
}

export const toolTemplate = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_ ]{0,79})((?:\.[a-zA-Z0-9_]{1,80}){0,8})\s*\}\}/g;

/** A bounded, sanitized copy of a published input schema: only the structural keywords, four levels deep, descriptions shortened. */
export function cleanSchema(value: unknown, depth = 0): ToolSchema | undefined {
  if (!value || typeof value !== 'object' || depth > 4) return undefined;
  const source = value as Record<string, unknown>;
  const out: ToolSchema = {};
  if (typeof source.type === 'string' || (Array.isArray(source.type) && source.type.every((entry) => typeof entry === 'string'))) out.type = source.type as string | string[];
  if (typeof source.description === 'string') out.description = sanitizeText(source.description.replace(/\s+/g, ' '), 160).value;
  if (Array.isArray(source.enum)) out.enum = source.enum.filter((entry) => ['string', 'number', 'boolean'].includes(typeof entry)).slice(0, 20);
  if (Array.isArray(source.required)) out.required = source.required.filter((entry): entry is string => typeof entry === 'string').slice(0, 40);
  if (source.properties && typeof source.properties === 'object') {
    out.properties = Object.fromEntries(Object.entries(source.properties as Record<string, unknown>).slice(0, 30)
      .flatMap(([key, entry]) => { const cleaned = cleanSchema(entry, depth + 1); return cleaned ? [[key.slice(0, 60), cleaned]] : []; }));
  }
  if (source.items) out.items = cleanSchema(Array.isArray(source.items) ? source.items[0] : source.items, depth + 1);
  for (const key of ['anyOf', 'oneOf'] as const) {
    if (Array.isArray(source[key])) out[key] = (source[key] as unknown[]).slice(0, 6).map((entry) => cleanSchema(entry, depth + 1)).filter((entry): entry is ToolSchema => Boolean(entry));
  }
  return out;
}

/** The schema as one compact line for the planner: {name*: type "what it is", list?: {..}[], kind?: "a"|"b"}; * marks required. */
export function schemaSignature(schema: ToolSchema | undefined, budget = 60, depth = 0): string {
  if (!schema) return 'value';
  if (schema.enum?.length) return schema.enum.map((entry) => JSON.stringify(entry)).join('|');
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants?.length && !schema.type) return variants.map((entry) => schemaSignature(entry, budget, depth + 1)).join(' or ');
  const type = Array.isArray(schema.type) ? schema.type.filter((entry) => entry !== 'null')[0] : schema.type;
  if ((type === 'object' || schema.properties) && schema.properties && depth < 3) {
    const required = new Set(schema.required ?? []);
    return '{' + Object.entries(schema.properties).map(([name, entry]) => {
      const about = entry.description && depth < 2 ? ` "${entry.description.slice(0, budget)}"` : '';
      return `${name}${required.has(name) ? '*' : '?'}: ${schemaSignature(entry, Math.max(20, budget / 2), depth + 1)}${about}`;
    }).join(', ') + '}';
  }
  if (type === 'array' || schema.items) return schemaSignature(schema.items, budget, depth + 1) + '[]';
  return type ?? 'value';
}

/** What is wrong with planned arguments against a tool's schema: missing required fields, wrong types, values outside an enum. */
export function schemaProblems(schema: ToolSchema | undefined, value: unknown, path = 'args', depth = 0,
  templates?: { sourceOutput?: ToolSchema }): string[] {
  if (!schema || depth > 5) return [];
  const types = (Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : []);
  if (templates && typeof value === 'string' && value.search(toolTemplate) !== -1) {
    if (templates.sourceOutput?.type === 'object' && /^\{\{\s*result\s*\}\}$/.test(value) && types.length && !types.includes('object')) {
      return [`${path} expects ${types.join(' or ')}. Select the needed field with {{result.field_name}}.`];
    }
    return [];
  }
  const problems: string[] = [];
  if (schema.enum?.length && !schema.enum.some((entry) => entry === value)) return [`${path} must be one of ${schema.enum.map((entry) => JSON.stringify(entry)).join(', ')}`];
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants?.length && !schema.type) return variants.some((entry) => !schemaProblems(entry, value, path, depth + 1, templates).length) ? [] : [`${path} does not match any allowed form`];
  const kind = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value === 'number' && Number.isInteger(value) ? 'integer' : typeof value;
  if (types.length && !types.some((type) => type === kind || (type === 'number' && kind === 'integer'))) return [`${path} must be ${types.join(' or ')}, not ${kind}`];
  if (kind === 'object' && schema.properties) {
    const object = value as Record<string, unknown>;
    for (const name of schema.required ?? []) if (object[name] === undefined || object[name] === '') problems.push(`${path}.${name} is required`);
    for (const [name, entry] of Object.entries(schema.properties)) if (object[name] !== undefined) problems.push(...schemaProblems(entry, object[name], `${path}.${name}`, depth + 1, templates));
  }
  if (kind === 'array' && schema.items) (value as unknown[]).forEach((entry, index) => problems.push(...schemaProblems(schema.items, entry, `${path}[${index}]`, depth + 1, templates)));
  return problems.slice(0, 8);
}

/** Why a call must wait for the owner, or null when it may run now. A limit on an unreadable number always waits. */
export function approvalNeeded(entry: CatalogEntry, args: Record<string, unknown>): string | null {
  // Below the owner's rule: a tool its own app marks as changing or deleting data (a repository commit, a merge, a delete)
  // always waits, whatever the rule, because an agent may be acting on what an untrusted email asked for.
  if (entry.destructive) return 'the app marks this tool as one that can change or delete data';
  const rule = entry.approval;
  if (!rule || rule.mode === 'never') return null;
  if (rule.mode === 'always') return 'you asked to approve every call of this tool';
  // A limit on a field applies to the tools that have that field (an app's "amount" limit does not hold up its "save contact" tool).
  if (rule.field && entry.schema?.properties && !(rule.field in entry.schema.properties)) return null;
  const raw = rule.field ? args[rule.field] : undefined;
  const value = typeof raw === 'number' ? raw : Number(String(raw ?? '').replace(/[^0-9.\-]/g, ''));
  if (!Number.isFinite(value) || String(raw ?? '').trim() === '') return `the ${rule.field} could not be read, and calls above ${rule.limit} need your approval`;
  return value > (rule.limit ?? 0) ? `${rule.field} ${value} is above your limit of ${rule.limit}` : null;
}
export interface ToolCallContext { email: Record<string, string>; rule: string | null; signal?: AbortSignal }
export interface ToolCallResult { ok: boolean; detail: string; output?: string }

type Fetcher = (input: string | URL, init?: RequestInit) => Promise<Response>;
type Row = { id: string; inbox_id: string; kind: ToolKind; name: string; description: string; url: string; fields_json: string;
  header_name: string | null; secret_data: string | null; secret_iv: string | null; secret_tag: string | null; enabled: number; updated_at: string;
  approval_mode: ToolApproval['mode'] | null; approval_field: string | null; approval_limit: number | null; app_json: string | null };
/** What an app's sign-in leaves with Siftvane: the client registration, the tokens, and the one pending authorization. */
type OAuthState = { client?: OAuthClientInformationMixed; tokens?: OAuthTokens; verifier?: string; state?: string; state_expires?: number;
  authorize_url?: string };
export class ToolNeedsSignIn extends Error {
  constructor(readonly authorizeUrl: string) { super('TOOL_SIGN_IN_REQUIRED'); }
}

export const toolSlug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);

/** HTTPS anywhere; plain HTTP only to this computer (a local n8n or MCP server). No credentials inside the URL. */
export function toolUrl(value: string) {
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new Error('TOOL_URL_INVALID'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || !(url.protocol === 'https:' || (url.protocol === 'http:' && local))) throw new Error('TOOL_URL_INVALID');
  return url.toString();
}

/** Strings from email content are sanitized and bounded before they leave Siftvane; the payload is capped at 16 KB. */
function cleanArgs(value: unknown, depth = 0): unknown {
  if (depth > 4) return undefined;
  if (typeof value === 'string') return sanitizeText(value, 2000).value;
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => cleanArgs(item, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).slice(0, 40).map(([key, item]) => [key.slice(0, 60), cleanArgs(item, depth + 1)]));
  }
  return undefined;
}

/** Keep callable JSON separate from human-readable protocol details and sanitize its values before reuse. */
function toolOutput(text: string, structured?: unknown) {
  let output = structured;
  if (output === undefined) {
    try { output = JSON.parse(text); } catch { return sanitizeText(text, 2000).value || undefined; }
  }
  const serialized = JSON.stringify(cleanArgs(output));
  return serialized && serialized.length <= 16_000 ? serialized : undefined;
}

export class ToolRegistry {
  private readonly mcpCache = new Map<string, { at: number; tools: Array<{ name: string; title: string; description: string; inputs: Record<string, string>; schema?: ToolSchema; outputSchema?: ToolSchema; destructive?: boolean }> }>();
  private readonly mcpValidators = new WeakMap<ToolSchema, JsonSchemaValidator<unknown>>();
  private readonly validator = new AjvJsonSchemaValidator();

  constructor(private readonly sqlite: DatabaseSync, private readonly secret: string, private readonly fetcher: Fetcher = fetch,
    /** Where an app's sign-in page sends the owner back to (the web app's /connect/callback). */
    private readonly redirectUrl: string | null = null) {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS custom_tools (
      id TEXT PRIMARY KEY, inbox_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('webhook','mcp')), name TEXT NOT NULL,
      description TEXT NOT NULL, url TEXT NOT NULL, fields_json TEXT NOT NULL DEFAULT '[]', header_name TEXT,
      secret_data TEXT, secret_iv TEXT, secret_tag TEXT, enabled INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL,
      UNIQUE (inbox_id, name))`);
    const columns = new Set((sqlite.prepare('PRAGMA table_info(custom_tools)').all() as Array<{ name: string }>).map((column) => column.name));
    sqlite.exec(`CREATE TABLE IF NOT EXISTS tool_oauth (tool_id TEXT PRIMARY KEY REFERENCES custom_tools(id) ON DELETE CASCADE, data TEXT NOT NULL,
      iv TEXT NOT NULL, tag TEXT NOT NULL, state TEXT UNIQUE)`);
    for (const [name, type] of [['approval_mode', "TEXT NOT NULL DEFAULT 'never'"], ['approval_field', 'TEXT'], ['approval_limit', 'REAL'], ['app_json', 'TEXT']]) {
      if (!columns.has(name)) sqlite.exec(`ALTER TABLE custom_tools ADD COLUMN ${name} ${type}`);
    }
  }

  private approval(row: Row): ToolApproval {
    return { mode: row.approval_mode ?? 'never', field: row.approval_field, limit: row.approval_limit };
  }

  private key() {
    if (!/^[0-9a-f]{64}$/i.test(this.secret)) throw new Error('TOOL_SECRET_STORAGE_UNAVAILABLE');
    return Buffer.from(this.secret, 'hex');
  }

  private seal(value: string, purpose = 'custom_tools:secret') {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key(), iv).setAAD(Buffer.from(purpose));
    const data = Buffer.concat([cipher.update(value), cipher.final()]);
    return { data: data.toString('base64url'), iv: iv.toString('base64url'), tag: cipher.getAuthTag().toString('base64url') };
  }

  private unseal(data: string, iv: string, tag: string, purpose: string) {
    const decipher = createDecipheriv('aes-256-gcm', this.key(), Buffer.from(iv, 'base64url')).setAAD(Buffer.from(purpose));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
  }

  private open(row: Row) {
    if (!row.secret_data || !row.secret_iv || !row.secret_tag) return undefined;
    return this.unseal(row.secret_data, row.secret_iv, row.secret_tag, 'custom_tools:secret');
  }

  private oauthState(toolId: string): OAuthState | null {
    const row = this.sqlite.prepare('SELECT data, iv, tag FROM tool_oauth WHERE tool_id=?').get(toolId) as { data: string; iv: string; tag: string } | undefined;
    return row ? JSON.parse(this.unseal(row.data, row.iv, row.tag, 'tool_oauth:' + toolId)) as OAuthState : null;
  }

  private saveOAuth(toolId: string, patch: Partial<OAuthState>) {
    const next = { ...this.oauthState(toolId) ?? {}, ...patch };
    const sealed = this.seal(JSON.stringify(next), 'tool_oauth:' + toolId);
    this.sqlite.prepare(`INSERT INTO tool_oauth VALUES (?,?,?,?,?) ON CONFLICT(tool_id) DO UPDATE SET data=excluded.data, iv=excluded.iv, tag=excluded.tag,
      state=excluded.state`).run(toolId, sealed.data, sealed.iv, sealed.tag, next.state ?? null);
  }

  /**
   * The MCP SDK's OAuth client for one tool: dynamic client registration, PKCE, the authorization redirect, token refresh. Everything
   * it keeps is sealed in tool_oauth. The authorization URL is not opened here: it is returned to the owner's browser.
   */
  private oauthProvider(row: Row): OAuthClientProvider {
    const redirect = this.redirectUrl;
    if (!redirect) throw new Error('TOOL_SIGN_IN_UNAVAILABLE');
    return {
      get redirectUrl() { return redirect; },
      get clientMetadata() {
        return { client_name: 'Siftvane', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
          token_endpoint_auth_method: 'none' };
      },
      state: () => {
        const state = randomBytes(24).toString('base64url');
        this.saveOAuth(row.id, { state, state_expires: Date.now() + 15 * 60_000 });
        return state;
      },
      clientInformation: () => this.oauthState(row.id)?.client,
      saveClientInformation: (client) => this.saveOAuth(row.id, { client }),
      tokens: () => this.oauthState(row.id)?.tokens,
      saveTokens: (tokens) => this.saveOAuth(row.id, { tokens, state: undefined, state_expires: undefined, authorize_url: undefined, verifier: undefined }),
      redirectToAuthorization: (url) => {
        if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('TOOL_SIGN_IN_URL_INVALID');
        this.saveOAuth(row.id, { authorize_url: url.toString() });
      },
      saveCodeVerifier: (verifier) => this.saveOAuth(row.id, { verifier }),
      codeVerifier: () => {
        const verifier = this.oauthState(row.id)?.verifier;
        if (!verifier) throw new Error('TOOL_SIGN_IN_EXPIRED');
        return verifier;
      },
      invalidateCredentials: (scope) => this.saveOAuth(row.id, scope === 'all' ? { client: undefined, tokens: undefined, verifier: undefined }
        : scope === 'client' ? { client: undefined } : scope === 'tokens' ? { tokens: undefined } : { verifier: undefined }),
    };
  }

  /** Starts (or restarts) an app's sign-in: returns the URL of the app's own sign-in page, or null when it needs no sign-in. */
  async signIn(inboxId: string, id: string) {
    const row = this.rows(inboxId).find((entry) => entry.id === id && entry.kind === 'mcp');
    if (!row) throw new Error('TOOL_NOT_AVAILABLE');
    this.saveOAuth(row.id, { authorize_url: undefined });
    const result = await auth(this.oauthProvider(row), { serverUrl: row.url, fetchFn: this.fetcher as never });
    if (result === 'AUTHORIZED') return null;
    const url = this.oauthState(row.id)?.authorize_url;
    if (!url) throw new Error('TOOL_SIGN_IN_UNAVAILABLE');
    return url;
  }

  /** Completes a sign-in from the code the app's page sent back. The state must match a sign-in started here in the last 15 minutes. */
  async finishSignIn(inboxId: string, state: string, code: string) {
    const match = this.sqlite.prepare('SELECT tool_id FROM tool_oauth WHERE state=?').get(state) as { tool_id: string } | undefined;
    const row = match ? this.rows(inboxId).find((entry) => entry.id === match.tool_id) : undefined;
    const pending = row ? this.oauthState(row.id) : null;
    if (!row || !pending?.state_expires || pending.state_expires < Date.now()) throw new Error('TOOL_SIGN_IN_EXPIRED');
    const result = await auth(this.oauthProvider(row), { serverUrl: row.url, authorizationCode: code, fetchFn: this.fetcher as never });
    if (result !== 'AUTHORIZED') throw new Error('TOOL_SIGN_IN_FAILED');
    this.mcpCache.delete(row.id);
    return this.view(row);
  }

  private rows(inboxId: string) {
    return this.sqlite.prepare('SELECT * FROM custom_tools WHERE inbox_id=? ORDER BY rowid').all(inboxId) as Row[];
  }

  private view(row: Row): CustomTool {
    const oauth = row.kind === 'mcp' ? this.oauthState(row.id) : null;
    return { id: row.id, approval: this.approval(row), kind: row.kind, name: row.name, description: row.description, url: row.url, fields: JSON.parse(row.fields_json) as ToolField[],
      header_name: row.header_name, has_secret: Boolean(row.secret_data), enabled: Boolean(row.enabled), updated_at: row.updated_at,
      auth: oauth?.tokens ? 'oauth' : oauth ? 'oauth_pending' : row.secret_data ? 'header' : 'none',
      app: row.app_json ? JSON.parse(row.app_json) as CustomTool['app'] : null };
  }

  list(inboxId: string) { return this.rows(inboxId).map((row) => this.view(row)); }

  save(inboxId: string, input: ToolInput) {
    const name = toolSlug(input.name);
    if (!name) throw new Error('TOOL_NAME_INVALID');
    const url = toolUrl(input.url);
    const description = input.description.replace(/\r\n?/g, '\n').trim().slice(0, 1500);
    if (!description) throw new Error('TOOL_DESCRIPTION_REQUIRED');
    const fields = (input.fields ?? []).map((field) => ({ name: toolSlug(field.name), description: field.description.trim().slice(0, 300) }))
      .filter((field) => field.name).slice(0, 25);
    const header = input.header_name?.trim() ? input.header_name.trim() : null;
    if (header && !/^[A-Za-z0-9-]{1,60}$/.test(header)) throw new Error('TOOL_HEADER_INVALID');
    const mode = input.approval_mode ?? 'never';
    const approvalField = mode === 'above' ? toolSlug(input.approval_field ?? '') : null;
    const approvalLimit = mode === 'above' ? Number(input.approval_limit) : null;
    if (mode === 'above' && (!approvalField || !Number.isFinite(approvalLimit))) throw new Error('TOOL_APPROVAL_INVALID');
    const existing = input.id ? this.rows(inboxId).find((row) => row.id === input.id) : undefined;
    const app = input.app === undefined ? existing?.app_json ?? null : input.app ? JSON.stringify({ title: input.app.title.slice(0, 80),
      icon: input.app.icon?.startsWith('https://') ? input.app.icon.slice(0, 500) : null,
      website: input.app.website?.startsWith('https://') ? input.app.website.slice(0, 500) : null, directory_id: input.app.directory_id.slice(0, 200) }) : null;
    if (input.id && !existing) throw new Error('TOOL_NOT_AVAILABLE');
    const sealed = input.secret?.trim() ? this.seal(input.secret.trim()) : input.clear_secret ? null : existing
      ? { data: existing.secret_data, iv: existing.secret_iv, tag: existing.secret_tag } : null;
    const id = existing?.id ?? randomUUID();
    try {
      this.sqlite.prepare(`INSERT INTO custom_tools (id,inbox_id,kind,name,description,url,fields_json,header_name,secret_data,secret_iv,secret_tag,enabled,updated_at,
        approval_mode,approval_field,approval_limit,app_json)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET app_json=excluded.app_json, kind=excluded.kind, name=excluded.name, description=excluded.description,
        url=excluded.url, fields_json=excluded.fields_json, header_name=excluded.header_name, secret_data=excluded.secret_data,
        secret_iv=excluded.secret_iv, secret_tag=excluded.secret_tag, enabled=excluded.enabled, updated_at=excluded.updated_at,
        approval_mode=excluded.approval_mode, approval_field=excluded.approval_field, approval_limit=excluded.approval_limit`)
        .run(id, inboxId, input.kind, name, description, url, JSON.stringify(fields), header, sealed?.data ?? null, sealed?.iv ?? null, sealed?.tag ?? null,
          input.enabled === false ? 0 : 1, new Date().toISOString(), mode, approvalField, approvalLimit, app);
    } catch (error) {
      if (error instanceof Error && /UNIQUE/.test(error.message)) throw new Error('TOOL_NAME_DUPLICATE');
      throw error;
    }
    this.mcpCache.delete(id);
    return this.view(this.rows(inboxId).find((row) => row.id === id)!);
  }

  remove(inboxId: string, id: string) {
    this.mcpCache.delete(id);
    if (!this.rows(inboxId).some((row) => row.id === id)) return false;
    this.sqlite.prepare('DELETE FROM tool_oauth WHERE tool_id=?').run(id);
    return Number(this.sqlite.prepare('DELETE FROM custom_tools WHERE inbox_id=? AND id=?').run(inboxId, id).changes) > 0;
  }

  private headers(row: Row) {
    const secret = this.open(row);
    return secret ? { [row.header_name || 'Authorization']: secret } : {};
  }

  private async mcp<T>(row: Row, work: (client: Client, signal: AbortSignal) => Promise<T>, signal?: AbortSignal) {
    const client = new Client({ name: 'siftvane-agent', version: '1.0.0' });
    // An app signed in with OAuth gets the SDK's provider (bearer token, refresh); a key-based one sends its header.
    const signedIn = this.oauthState(row.id);
    const transport = new StreamableHTTPClientTransport(new URL(row.url), {
      requestInit: { headers: this.headers(row), redirect: 'error' }, fetch: this.fetcher as never,
      ...(signedIn && this.redirectUrl ? { authProvider: this.oauthProvider(row) } : {}) });
    const timeout = AbortSignal.timeout(20_000);
    const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      await client.connect(transport, { signal: abort });
      return await work(client, abort);
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  private publishSchema(raw?: JsonSchemaType) {
    const schema = cleanSchema(raw);
    if (raw && schema) {
      // A published ID must not reuse another provider's compiled schema.
      const validator = typeof raw.$id === 'string' ? new AjvJsonSchemaValidator() : this.validator;
      try { this.mcpValidators.set(schema, validator.getValidator(raw)); }
      catch { /* Keep the bounded structural checks for schemas the SDK validator cannot compile. */ }
    }
    return schema;
  }

  private conforms(schema: ToolSchema | undefined, value: unknown) {
    if (!schema) return true;
    const validator = this.mcpValidators.get(schema);
    return validator ? validator(value).valid : !schemaProblems(schema, value).length;
  }

  /** The tools an MCP server lists (cached for 10 minutes): name, description and argument descriptions. */
  async mcpTools(inboxId: string, id: string, signal?: AbortSignal) {
    const row = this.rows(inboxId).find((entry) => entry.id === id && entry.kind === 'mcp');
    if (!row) throw new Error('TOOL_NOT_AVAILABLE');
    const cached = this.mcpCache.get(id);
    if (cached && Date.now() - cached.at < 600_000) return cached.tools;
    const listed = await this.mcp(row, async (client, signal) => {
      const tools = new Map<string, Awaited<ReturnType<Client['listTools']>>['tools'][number]>();
      const visited = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor === undefined ? undefined : { cursor }, { signal });
        for (const tool of page.tools) tools.set(tool.name, tool);
        cursor = page.nextCursor;
        if (cursor !== undefined) {
          if (visited.has(cursor) || visited.size >= 100) throw new Error('TOOL_CATALOG_PAGINATION_INVALID');
          visited.add(cursor);
        }
      } while (cursor !== undefined);
      return [...tools.values()];
    }, signal);
    const tools = listed.map((tool) => {
      const properties = (tool.inputSchema?.properties ?? {}) as Record<string, { description?: string; type?: string }>;
      return { name: tool.name, title: typeof tool.title === 'string' ? sanitizeText(tool.title, 80).value : '', schema: this.publishSchema(tool.inputSchema),
        destructive: destructiveTool(tool.annotations),
        outputSchema: this.publishSchema(tool.outputSchema), description: sanitizeText(tool.description ?? '', 400).value,
        inputs: Object.fromEntries(Object.entries(properties).slice(0, 20).map(([key, value]) =>
          [key, sanitizeText(`${value.type ?? 'value'}${value.description ? ': ' + value.description : ''}`, 160).value])) };
    });
    this.mcpCache.set(id, { at: Date.now(), tools });
    return tools;
  }

  /** Every enabled tool the planner may choose. A server that cannot be reached is left out (and reported) rather than guessed. */
  async catalog(inboxId: string, signal?: AbortSignal): Promise<{ entries: CatalogEntry[]; unavailable: string[] }> {
    const entries: CatalogEntry[] = [];
    const unavailable: string[] = [];
    for (const row of this.rows(inboxId).filter((entry) => entry.enabled)) {
      if (row.kind === 'webhook') {
        const fields = JSON.parse(row.fields_json) as ToolField[];
        entries.push({ key: 'tool.' + row.name, description: row.description, toolId: row.id, approval: this.approval(row),
          inputs: Object.fromEntries(fields.map((field) => [field.name, field.description || 'value'])),
          schema: { type: 'object', properties: Object.fromEntries(fields.map((field) => [field.name, { description: field.description || undefined }])) } });
        continue;
      }
      try {
        for (const tool of await this.mcpTools(inboxId, row.id, signal)) {
          entries.push({ key: `mcp.${row.name}.${tool.name}`, toolId: row.id, mcpTool: tool.name, inputs: tool.inputs, approval: this.approval(row), schema: tool.schema,
            destructive: tool.destructive,
            outputSchema: tool.outputSchema,
            description: `${tool.description}${row.description ? ` (server "${row.name}": ${row.description})` : ''}`.slice(0, 600) });
        }
      } catch {
        unavailable.push(row.name);
      }
    }
    return { entries, unavailable };
  }

  /** Calls one catalog entry. Success means a 2xx webhook response, or an MCP result that is not an error. */
  async call(inboxId: string, entry: CatalogEntry, args: unknown, context: ToolCallContext): Promise<ToolCallResult> {
    const row = this.rows(inboxId).find((item) => item.id === entry.toolId && item.enabled);
    if (!row) return { ok: false, detail: 'TOOL_NOT_AVAILABLE' };
    const cleaned = (cleanArgs(args) ?? {}) as Record<string, unknown>;
    if (!this.conforms(entry.schema, cleaned)) return { ok: false, detail: 'INVALID_TOOL_ARGUMENTS' };
    if (row.kind === 'webhook') {
      const body = JSON.stringify({ tool: row.name, arguments: cleaned, email: context.email, rule: context.rule, sent_by: 'Siftvane' });
      if (body.length > 16_000) return { ok: false, detail: 'TOOL_PAYLOAD_TOO_LARGE' };
      const timeout = AbortSignal.timeout(15_000);
      const response = await this.fetcher(row.url, { method: 'POST', redirect: 'error', body,
        headers: { 'Content-Type': 'application/json', ...this.headers(row) },
        signal: context.signal ? AbortSignal.any([context.signal, timeout]) : timeout }).catch(() => null);
      if (!response) return { ok: false, detail: 'TOOL_UNREACHABLE' };
      const bodyText = await response.text().catch(() => '');
      const text = sanitizeText(bodyText.replace(/\s+/g, ' '), 2000).value;
      return { ok: response.ok, detail: `HTTP ${response.status}${text ? ': ' + text : ''}`, output: response.ok ? toolOutput(bodyText) : undefined };
    }
    try {
      const result = await this.mcp(row, (client, signal) => client.callTool({ name: entry.mcpTool!, arguments: cleaned }, undefined, { signal }), context.signal);
      // What the app answered (text parts, or its structured result), long enough for a lookup to inform the reply.
      const content = Array.isArray(result.content) ? result.content as Array<{ type?: string; text?: string }> : [];
      const parts = content.filter((part) => part.type === 'text').map((part) => part.text ?? '').join(' ');
      if (!result.isError && entry.outputSchema && !this.conforms(entry.outputSchema, result.structuredContent)) {
        return { ok: false, detail: 'INVALID_TOOL_OUTPUT' };
      }
      const structured = result.structuredContent ? JSON.stringify(result.structuredContent) : '';
      const text = sanitizeText((parts || structured).replace(/\s+/g, ' '), 2000).value;
      return { ok: result.isError !== true, detail: text || (result.isError ? 'MCP tool reported an error' : 'done'),
        output: result.isError ? undefined : toolOutput(parts, result.structuredContent) };
    } catch (error) {
      return { ok: false, detail: error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : 'MCP_CALL_FAILED' };
    }
  }
}

/**
 * Every owner-connected tool as prompt lines, grouped under its app, so the planner knows all of them. Descriptions shrink with the
 * number of tools (about 24,000 characters in all) instead of tools being dropped.
 */
export function catalogLines(tools: CatalogEntry[]) {
  if (!tools.length) return [];
  const budget = Math.max(90, Math.min(400, Math.floor(24_000 / tools.length) - 40));
  const groups = new Map<string, CatalogEntry[]>();
  for (const tool of tools) groups.set(tool.toolId, [...groups.get(tool.toolId) ?? [], tool]);
  return [...groups.values()].flatMap((group) => {
    const app = group[0].mcpTool ? group[0].key.split('.')[1] : null;
    const server = app ? /\(server "[^"]+": (.*)\)$/.exec(group[0].description)?.[1] : null;
    return [...(app ? [`App "${app}"${server ? ` (${server.slice(0, 200)})` : ''}:`] : []),
      ...group.map((tool) => {
        const purpose = tool.description.replace(/ \(server "[^"]+": .*\)$/, '');
        // The app's own input structure (nested fields, lists, allowed values, * = required), so the planner can fill real tools correctly.
        const args = tool.schema ? schemaSignature(tool.schema, Math.max(20, Math.floor(budget / 4)))
          : JSON.stringify(Object.fromEntries(Object.entries(tool.inputs).map(([name, about]) => [name, about.slice(0, Math.max(20, budget / 6))])));
        const output = tool.outputSchema ? ` → ${schemaSignature(tool.outputSchema, 20)}` : '';
        return `- ${tool.key} ${args}${output}${tool.destructive ? ' [changes data: each call waits for the owner\'s approval]' : ''}: ${purpose.slice(0, budget)}`;
      })];
  });
}
