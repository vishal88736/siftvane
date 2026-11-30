import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { GoogleAccounts, GoogleCapability } from '../auth/google.js';
import type { Snapshot } from '../inbox/contracts.js';
import type { InboxStore } from '../inbox/store.js';
import type { SandboxPhoto } from '../sandbox/seed.js';
import { canonicalJson } from '../inbox/trace.js';
import { pdfText } from '../inbox/attachments.js';
import type { WorkspaceRegistry } from './registry.js';
import {
  trimRow, verifiedState, type Cell, type ContentSource, type DocSection, type FileContent, type FoundFile, type PhotoItem, type SheetTab,
  type WorkspaceAdapter, type WorkspaceState, type WriteReceipt,
} from './types.js';

export const maxFileBytes = 750_000;
const md5 = (bytes: Buffer) => createHash('md5').update(bytes).digest('hex');

/** Resolves file bytes for a Drive upload. Staged paths must stay inside the quarantined staging root. */
export async function loadContent(source: ContentSource | undefined, stagingRoot: string): Promise<Buffer> {
  if (!source) throw new Error('WORKSPACE_CONTENT_MISSING');
  let bytes: Buffer;
  if ('inline_text' in source) bytes = Buffer.from(source.inline_text, 'utf8');
  else if ('inline_base64' in source) bytes = Buffer.from(source.inline_base64, 'base64url');
  else {
    const root = await realpath(stagingRoot).catch(() => { throw new Error('WORKSPACE_STAGING_UNAVAILABLE'); });
    const file = await realpath(source.staged_path).catch(() => { throw new Error('WORKSPACE_STAGED_FILE_MISSING'); });
    if (!file.startsWith(root + path.sep)) throw new Error('WORKSPACE_PATH_BLOCKED');
    bytes = await readFile(file);
  }
  if (bytes.length > maxFileBytes) throw new Error('WORKSPACE_FILE_TOO_LARGE');
  return bytes;
}

export function describeContent(bytes: Buffer) {
  return { bytes: bytes.length, md5: md5(bytes) };
}

const kindOfMime = (mime: string): FoundFile['kind'] => mime === 'application/vnd.google-apps.document' ? 'doc' :
  mime === 'application/vnd.google-apps.spreadsheet' ? 'sheet' : mime === 'application/vnd.google-apps.folder' ? 'folder' :
    mime === 'application/pdf' ? 'pdf' : /^(?:text\/|application\/json)/.test(mime) ? 'text' : 'file';
const kindMimes: Record<string, string[]> = {
  doc: ['application/vnd.google-apps.document'], sheet: ['application/vnd.google-apps.spreadsheet'], pdf: ['application/pdf'],
  folder: ['application/vnd.google-apps.folder'], text: ['text/plain', 'text/markdown', 'text/csv', 'application/json'],
};
/** Plain text of document sections, as an agent reads them. */
const sectionsText = (sections: DocSection[]) => sections.map((section) => (section.heading ? section.heading + '\n' : '') + section.text).join('\n\n');
/** Sheet tabs as readable text (header row, then rows), for summaries and extraction. */
export const tabsText = (tabs: SheetTab[]) => tabs.map((tab) => [tab.name + ':', tab.headers.join(' | '),
  ...tab.rows.slice(0, 200).map((row) => row.map((cell) => String(cell ?? '')).join(' | '))].join('\n')).join('\n\n');
/** How many query words a file mentions (name counts double); 0 means no match. No query matches everything. */
const queryScore = (query: string | undefined, name: string, body: string) => {
  const words = (query ?? '').toLowerCase().split(/\s+/).map((word) => word.replace(/s$/, '')).filter((word) => word.length > 2);
  if (!words.length) return 1;
  const title = name.toLowerCase();
  const text = body.toLowerCase();
  const exact = title.replace(/\.[a-z0-9]{2,4}$/, '') === (query ?? '').toLowerCase().trim() ? 100 : 0;
  return exact + words.reduce((score, word) => score + (title.includes(word) ? 2 : text.includes(word) ? 1 : 0), 0);
};

/* ----------------------------------------------------------------------------------------------
 * $0 SandboxWorkspaceAdapter — SQLite-backed Drive, Docs, Sheets and a seeded read-only Photos library.
 * -------------------------------------------------------------------------------------------- */
export class SandboxWorkspaceAdapter implements WorkspaceAdapter {
  readonly live = false;

  constructor(private readonly store: InboxStore, private readonly guard: () => void, private readonly stagingRoot: string,
    private readonly mode = 'sandbox') {
    store.sqlite.exec('CREATE TABLE IF NOT EXISTS workspace_sandbox_blobs (key TEXT PRIMARY KEY, mime TEXT NOT NULL, data BLOB NOT NULL)');
  }

  async read(key: string): Promise<Snapshot> {
    this.guard();
    return verifiedState(this.store.entity(this.mode as 'sandbox', 'workspace', key));
  }

  async write(key: string, before: Snapshot, after: WorkspaceState, signal: AbortSignal): Promise<WriteReceipt> {
    this.guard();
    signal.throwIfAborted();
    const bytes = after.type === 'drive_file' ? await loadContent(after.source, this.stagingRoot) : null;
    if (bytes && after.type === 'drive_file' && md5(bytes) !== after.md5) throw new Error('WORKSPACE_CONTENT_CHANGED');
    this.store.transaction(() => {
      const current = verifiedState(this.store.entity(this.mode as 'sandbox', 'workspace', key));
      if (canonicalJson(current) !== canonicalJson(before)) throw new Error('TARGET_VERSION_CHANGED');
      this.store.setEntity(this.mode as 'sandbox', 'workspace', key, verifiedState(after));
      if (bytes && after.type === 'drive_file') {
        this.store.sqlite.prepare('INSERT INTO workspace_sandbox_blobs VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET mime=excluded.mime, data=excluded.data')
          .run(key, after.mime, bytes);
      }
    });
    return { externalId: 'sbx_' + createHash('sha256').update(key).digest('hex').slice(0, 20), url: null };
  }

  async remove(key: string, signal: AbortSignal) {
    this.guard();
    signal.throwIfAborted();
    this.store.transaction(() => {
      this.store.setEntity(this.mode as 'sandbox', 'workspace', key, null);
      this.store.sqlite.prepare('DELETE FROM workspace_sandbox_blobs WHERE key=?').run(key);
    });
  }

  async fileContent(key: string, maxBytes: number) {
    this.guard();
    const blob = this.blob(key);
    return blob && blob.data.length <= maxBytes ? { mime: blob.mime, data: Buffer.from(blob.data) } : null;
  }

  private photos(): SandboxPhoto[] {
    return this.store.sqlite.prepare('SELECT body FROM sandbox_photos ORDER BY id').all()
      .map((row) => JSON.parse(String(row.body)) as SandboxPhoto);
  }

  private item(photo: SandboxPhoto): PhotoItem {
    return { id: photo.id, filename: photo.filename, mimeType: photo.mimeType, category: photo.category,
      creationTime: photo.creationTime, description: photo.description, productUrl: null };
  }

  async searchPhotos(filter: { category?: string; dateFrom?: string; dateTo?: string; limit: number }) {
    this.guard();
    return this.photos().filter((photo) => (!filter.category || photo.category === filter.category.toUpperCase()) &&
      (!filter.dateFrom || photo.creationTime.slice(0, 10) >= filter.dateFrom) &&
      (!filter.dateTo || photo.creationTime.slice(0, 10) <= filter.dateTo)).slice(0, filter.limit).map((photo) => this.item(photo));
  }

  async photoBytes(id: string, maxBytes: number) {
    this.guard();
    const photo = this.photos().find((entry) => entry.id === id);
    if (!photo) throw new Error('PHOTO_NOT_AVAILABLE');
    const data = Buffer.from(photo.data, 'base64url');
    if (data.length > maxBytes) throw new Error('PHOTO_TOO_LARGE');
    return { item: this.item(photo), data };
  }

  async preview(key: string) {
    const state = this.store.entity(this.mode as 'sandbox', 'workspace', key);
    if (!state) return null;
    if (state.type === 'drive_file') {
      const blob = this.store.sqlite.prepare('SELECT mime, data FROM workspace_sandbox_blobs WHERE key=?').get(key) as
        { mime: string; data: Uint8Array } | undefined;
      const textual = blob && /^(?:text\/|application\/json)/.test(blob.mime);
      return { ...state, text_preview: textual ? Buffer.from(blob.data).toString('utf8').slice(0, 4000) : null,
        pdf_text: null as string | null, blob_available: Boolean(blob) };
    }
    if (state.type === 'drive_folder') {
      const children = this.store.entities<Record<string, unknown>>(this.mode as 'sandbox', 'workspace')
        .filter((entry) => entry && (entry.parent === key || entry.folder === key))
        .map((entry) => ({ type: entry.type, name: entry.name ?? entry.title }));
      return { ...state, children };
    }
    return state;
  }

  private found(key: string, state: Record<string, unknown>): FoundFile {
    const mime = state.type === 'google_doc' ? 'application/vnd.google-apps.document' : state.type === 'google_sheet' ? 'application/vnd.google-apps.spreadsheet' :
      state.type === 'drive_folder' ? folderMime : String(state.mime ?? 'application/octet-stream');
    return { id: key, name: String(state.name ?? state.title ?? key), kind: kindOfMime(mime), mime, modified: typeof state.modified === 'string' ? state.modified : null, url: null };
  }

  async searchFiles(filter: { query?: string; kind?: FoundFile['kind'] | 'any'; limit: number; namespaces?: string[] }) {
    this.guard();
    const all = this.store.sqlite.prepare("SELECT id, body FROM inbox_entities WHERE mode=? AND kind='workspace' ORDER BY id").all(this.mode) as { id: string; body: string }[];
    const results: Array<FoundFile & { score: number }> = [];
    for (const row of all) {
      if (filter.namespaces && !filter.namespaces.some((prefix) => row.id.startsWith(prefix + '/'))) continue;
      const state = JSON.parse(row.body) as Record<string, unknown> | null;
      if (!state) continue;
      const file = this.found(row.id, state);
      if (filter.kind && filter.kind !== 'any' && file.kind !== filter.kind) continue;
      const body = state.type === 'google_doc' ? sectionsText(state.sections as DocSection[]) : state.type === 'google_sheet' ? tabsText(state.tabs as SheetTab[]) : '';
      const score = queryScore(filter.query, file.name, body);
      if (score) results.push({ ...file, score });
    }
    return results.sort((left, right) => right.score - left.score).slice(0, filter.limit).map(({ score: _score, ...file }) => file);
  }

  async readFile(id: string, maxBytes: number): Promise<FileContent | null> {
    this.guard();
    const state = this.store.entity(this.mode as 'sandbox', 'workspace', id) as Record<string, unknown> | null;
    if (!state) return null;
    const file = this.found(id, state);
    if (state.type === 'google_doc') return { file, text: sectionsText(state.sections as DocSection[]) };
    if (state.type === 'google_sheet') return { file, text: tabsText(state.tabs as SheetTab[]), tabs: state.tabs as SheetTab[] };
    if (state.type !== 'drive_file') return { file, text: '' };
    const blob = this.blob(id);
    if (!blob || blob.data.length > maxBytes) return { file, text: '' };
    const bytes = Buffer.from(blob.data);
    return { file, text: file.kind === 'pdf' ? await pdfText(bytes).catch(() => '') : file.kind === 'text' ? bytes.toString('utf8') : '' };
  }

  blob(key: string) {
    return this.store.sqlite.prepare('SELECT mime, data FROM workspace_sandbox_blobs WHERE key=?').get(key) as
      { mime: string; data: Uint8Array } | undefined;
  }
}

/* ----------------------------------------------------------------------------------------------
 * LiveGoogleWorkspaceAdapter — least-privilege Drive (drive.file), Docs, Sheets (RAW input), Photos (read-only).
 * Every request runs through GoogleAccounts.api: encrypted token vault, scope checks, quota, and kill-switch guard.
 * -------------------------------------------------------------------------------------------- */
type DriveFile = { id: string; name: string; mimeType: string; parents?: string[]; trashed?: boolean; size?: string; md5Checksum?: string };
type DocBody = {
  title: string;
  revisionId?: string;
  body: { content: Array<{ startIndex?: number; endIndex: number; paragraph?: { paragraphStyle?: { namedStyleType?: string }; elements: Array<{ textRun?: { content: string } }> } }> };
};

const folderMime = 'application/vnd.google-apps.folder';
const urls = {
  drive_folder: (id: string) => 'https://drive.google.com/drive/folders/' + id,
  drive_file: (id: string) => 'https://drive.google.com/file/d/' + id + '/view',
  google_sheet: (id: string) => 'https://docs.google.com/spreadsheets/d/' + id + '/edit',
  google_doc: (id: string) => 'https://docs.google.com/document/d/' + id + '/edit',
};

type PickedItem = { id: string; createTime?: string; type?: string; mediaFile?: { baseUrl: string; mimeType: string; filename: string } };
type PickerSession = { id: string; pickerUri: string; mediaItemsSet?: boolean; expireTime?: string };
const pickerBase = 'https://photospicker.googleapis.com/v1/';

export class LiveGoogleWorkspaceAdapter implements WorkspaceAdapter {
  readonly live = true;
  private picked = new Map<string, PickedItem>();

  constructor(private readonly accounts: GoogleAccounts, private readonly inboxId: string, private readonly registry: WorkspaceRegistry,
    private readonly guard: () => void, private readonly stagingRoot: string) {}

  private async call<T>(capability: GoogleCapability, url: string, init: RequestInit = {}, expectJson = true): Promise<T> {
    const response = await this.accounts.api(this.inboxId, capability, url, this.guard, init);
    if (response.status === 404) throw new Error('WORKSPACE_NOT_FOUND');
    if (!response.ok) throw new Error('GOOGLE_WORKSPACE_' + response.status);
    return (expectJson && response.status !== 204 ? await response.json() : undefined) as T;
  }

  private external(key: string | null) {
    return this.registry.externalId(this.inboxId, key);
  }

  async read(key: string): Promise<Snapshot> {
    this.guard();
    const row = this.registry.get(this.inboxId, key);
    let id = row && !row.removed_at ? row.external_id : null;
    if (!id && key.includes('/folder:')) id = await this.findFolder(key);
    if (!id) return null;
    try {
      const meta = await this.call<DriveFile>('drive:write', 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id) +
        '?fields=id,name,mimeType,parents,trashed,size,md5Checksum');
      if (meta.trashed) return null;
      const folder = this.registry.keyFor(this.inboxId, meta.parents?.[0]);
      if (meta.mimeType === folderMime) return { type: 'drive_folder', name: meta.name, parent: folder };
      if (meta.mimeType === 'application/vnd.google-apps.spreadsheet') return { type: 'google_sheet', title: meta.name, folder, tabs: await this.readTabs(id) };
      if (meta.mimeType === 'application/vnd.google-apps.document') {
        const doc = await this.call<DocBody>('docs:write', 'https://docs.googleapis.com/v1/documents/' + encodeURIComponent(id));
        return { type: 'google_doc', title: doc.title, folder, sections: parseSections(doc) };
      }
      return { type: 'drive_file', name: meta.name, folder, mime: meta.mimeType, bytes: Number(meta.size ?? 0), md5: meta.md5Checksum ?? '' };
    } catch (error) {
      if (error instanceof Error && error.message === 'WORKSPACE_NOT_FOUND') return null;
      throw error;
    }
  }

  /** Idempotent folder lookup by name + parent, limited by drive.file to folders Siftvane itself created. */
  private async findFolder(key: string) {
    const name = key.split('/').at(-1)!.replace(/^folder:/, '');
    const segments = key.split('/');
    const parentKey = segments.length > 2 ? segments.slice(0, -1).join('/') : null;
    const parent = parentKey ? this.external(parentKey) : 'root';
    if (!parent) return null;
    const query = `name = '${name.replace(/['\\]/g, '\\$&')}' and mimeType = '${folderMime}' and '${parent}' in parents and trashed = false`;
    const list = await this.call<{ files: DriveFile[] }>('drive:write', 'https://www.googleapis.com/drive/v3/files?' +
      new URLSearchParams({ q: query, fields: 'files(id,name)', pageSize: '2', spaces: 'drive' }));
    return list.files?.[0]?.id ?? null;
  }

  private async readTabs(id: string, capability: GoogleCapability = 'sheets:write'): Promise<SheetTab[]> {
    const meta = await this.call<{ sheets: { properties: { title: string } }[] }>(capability,
      'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(id) + '?fields=sheets.properties.title');
    const titles = meta.sheets.map((sheet) => sheet.properties.title);
    if (!titles.length) return [];
    const query = new URLSearchParams({ valueRenderOption: 'UNFORMATTED_VALUE', majorDimension: 'ROWS' });
    for (const title of titles) query.append('ranges', `'${title.replace(/'/g, "''")}'`);
    const values = await this.call<{ valueRanges: { values?: Cell[][] }[] }>(capability,
      'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(id) + '/values:batchGet?' + query);
    return titles.map((name, index) => {
      const [headers = [], ...rows] = values.valueRanges[index]?.values ?? [];
      return { name, headers: headers.map(String), rows: rows.map(trimRow) };
    });
  }

  private async move(id: string, folderKey: string | null, signal: AbortSignal) {
    const folder = this.external(folderKey);
    if (!folderKey) return;
    if (!folder) throw new Error('WORKSPACE_PARENT_MISSING');
    const meta = await this.call<DriveFile>('drive:write', 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id) + '?fields=parents', { signal });
    if (meta.parents?.includes(folder)) return;
    await this.call('drive:write', 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id) + '?' + new URLSearchParams({
      addParents: folder, removeParents: (meta.parents ?? []).join(','), fields: 'id',
    }), { method: 'PATCH', body: '{}', signal });
  }

  async write(key: string, before: Snapshot, after: WorkspaceState, signal: AbortSignal, onCreated?: (receipt: WriteReceipt) => void): Promise<WriteReceipt> {
    this.guard();
    const current = await this.read(key);
    if (canonicalJson(current) !== canonicalJson(before)) throw new Error('TARGET_VERSION_CHANGED');
    // A file the owner trashed or deleted reads as missing; its old id is not reused, so the write creates a new one.
    let id = current ? this.external(key) : null;
    if (after.type === 'drive_folder') {
      if (!id) id = await this.findFolder(key);
      if (!id) {
        const parent = after.parent ? this.external(after.parent) : null;
        if (after.parent && !parent) throw new Error('WORKSPACE_PARENT_MISSING');
        id = (await this.call<DriveFile>('drive:write', 'https://www.googleapis.com/drive/v3/files?fields=id', {
          method: 'POST', signal, body: JSON.stringify({ name: after.name, mimeType: folderMime, ...(parent ? { parents: [parent] } : {}) }),
        })).id;
      }
      return { externalId: id, url: urls.drive_folder(id) };
    }
    if (after.type === 'drive_file') {
      const bytes = await loadContent(after.source, this.stagingRoot);
      if (md5(bytes) !== after.md5) throw new Error('WORKSPACE_CONTENT_CHANGED');
      const parent = after.folder ? this.external(after.folder) : null;
      if (after.folder && !parent) throw new Error('WORKSPACE_PARENT_MISSING');
      const boundary = 'siftvane' + md5(Buffer.from(key)).slice(0, 16);
      const metadata = JSON.stringify({ name: after.name, mimeType: after.mime, ...(!id && parent ? { parents: [parent] } : {}) });
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: ${after.mime}\r\n\r\n`),
        bytes, Buffer.from(`\r\n--${boundary}--`),
      ]);
      const url = id ? 'https://www.googleapis.com/upload/drive/v3/files/' + encodeURIComponent(id) + '?uploadType=multipart&fields=id'
        : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id';
      id = (await this.call<DriveFile>('drive:write', url, {
        method: id ? 'PATCH' : 'POST', body, signal, headers: { 'Content-Type': 'multipart/related; boundary=' + boundary },
      })).id;
      return { externalId: id, url: urls.drive_file(id) };
    }
    if (after.type === 'google_sheet') {
      const gridSize = (tab: SheetTab) => ({
        rowCount: tab.rows.length + 1,
        columnCount: tab.rows.reduce((size, row) => Math.max(size, row.length), tab.headers.length),
      });
      const gridProperties = (tab: SheetTab) => {
        const size = gridSize(tab);
        return { rowCount: Math.max(1000, size.rowCount), columnCount: Math.max(26, size.columnCount) };
      };
      if (!id) {
        id = (await this.call<{ spreadsheetId: string }>('sheets:write', 'https://sheets.googleapis.com/v4/spreadsheets', {
          method: 'POST', signal, body: JSON.stringify({ properties: { title: after.title }, sheets: after.tabs.map((tab) => ({ properties: { title: tab.name, gridProperties: gridProperties(tab) } })) }),
        })).spreadsheetId;
        onCreated?.({ externalId: id, url: urls.google_sheet(id) });
        await this.move(id, after.folder, signal);
      }
      const existing = before?.type === 'google_sheet' ? (before.tabs as SheetTab[]) : [];
      if (before) {
        const book = await this.call<{ sheets?: { properties: { title: string; sheetId?: number;
          gridProperties?: { rowCount: number; columnCount: number } } }[] }>('sheets:write',
          'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(id) + '?fields=sheets.properties(title,sheetId,gridProperties)');
        const grids = new Map((book.sheets ?? []).map(({ properties }) => [properties.title, properties]));
        const requests: unknown[] = [];
        for (const tab of after.tabs) {
          const grid = grids.get(tab.name);
          if (!grid) {
            requests.push({ addSheet: { properties: { title: tab.name, gridProperties: gridProperties(tab) } } });
          } else if (grid.sheetId !== undefined && grid.gridProperties) {
            const { rowCount, columnCount } = gridSize(tab);
            for (const [dimension, length] of [
              ['ROWS', rowCount - grid.gridProperties.rowCount], ['COLUMNS', columnCount - grid.gridProperties.columnCount],
            ] as const) {
              if (length > 0) requests.push({ appendDimension: { sheetId: grid.sheetId, dimension, length } });
            }
          }
        }
        if (requests.length) {
          await this.call('sheets:write', 'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(id) + ':batchUpdate', {
            method: 'POST', signal, body: JSON.stringify({ requests }),
          });
        }
      }
      const updates: { range: string; majorDimension: 'ROWS'; values: (Cell | null)[][] }[] = [];
      for (const tab of after.tabs) {
        const previous = existing.find((item) => item.name === tab.name);
        const next = [tab.headers, ...tab.rows];
        const old = previous ? [previous.headers, ...previous.rows] : [];
        const sheet = `'${tab.name.replace(/'/g, "''")}'`;
        for (let index = 0; index < Math.max(next.length, old.length); index++) {
          const row = next[index] ?? [];
          const beforeRow = old[index] ?? [];
          const values = Array.from({ length: Math.max(row.length, beforeRow.length) }, (_, column) => {
            const value = row[column] ?? '';
            return value === (beforeRow[column] ?? '') ? null : value;
          });
          if (values.some((value) => value !== null)) {
            updates.push({ range: `${sheet}!A${index + 1}`, majorDimension: 'ROWS', values: [values] });
          }
        }
      }
      if (updates.length) {
        // Empty strings clear trailing cells in the same RAW update that writes their replacements.
        await this.call('sheets:write', 'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(id) + '/values:batchUpdate', {
          method: 'POST', signal, body: JSON.stringify({ valueInputOption: 'RAW', data: updates }),
        });
      }
      return { externalId: id, url: urls.google_sheet(id) };
    }
    if (!id) {
      id = (await this.call<{ documentId: string }>('docs:write', 'https://docs.googleapis.com/v1/documents', {
        method: 'POST', signal, body: JSON.stringify({ title: after.title }),
      })).documentId;
      onCreated?.({ externalId: id, url: urls.google_doc(id) });
      await this.move(id, after.folder, signal);
    }
    const doc = await this.call<DocBody>('docs:write', 'https://docs.googleapis.com/v1/documents/' + encodeURIComponent(id), { signal });
    if (before?.type === 'google_doc' && canonicalJson(parseSections(doc)) !== canonicalJson(before.sections)) {
      throw new Error('WORKSPACE_TARGET_CHANGED');
    }
    const requests = sectionRequests(doc, after.sections, after.section_edit);
    if (requests.length) await this.call('docs:write', 'https://docs.googleapis.com/v1/documents/' + encodeURIComponent(id) + ':batchUpdate', {
      method: 'POST', signal, body: JSON.stringify({ requests, ...(doc.revisionId ? { writeControl: { requiredRevisionId: doc.revisionId } } : {}) }),
    });
    return { externalId: id, url: urls.google_doc(id) };
  }

  async remove(key: string, signal: AbortSignal) {
    // drive.file only reaches files Siftvane created; the id comes from Siftvane's own artifact registry.
    const id = this.external(key);
    if (!id) return;
    await this.call('drive:write', 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id), { method: 'DELETE', signal }, false);
  }

  async fileContent(key: string, maxBytes: number) {
    const id = this.external(key);
    if (!id) return null;
    const meta = await this.call<DriveFile>('drive:write', 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id) + '?fields=mimeType,size');
    if (Number(meta.size ?? Infinity) > maxBytes) return null;
    const response = await this.accounts.api(this.inboxId, 'drive:write', 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id) + '?alt=media', this.guard);
    if (!response.ok) return null;
    const data = Buffer.from(await response.arrayBuffer());
    return data.length <= maxBytes ? { mime: meta.mimeType, data } : null;
  }

  async searchFiles(filter: { query?: string; kind?: FoundFile['kind'] | 'any'; limit: number }) {
    this.guard();
    const terms = ['trashed = false'];
    const words = (filter.query ?? '').replace(/['\\]/g, ' ').split(/\s+/).filter((word) => word.length > 1).slice(0, 6);
    // Any of the words (Drive ranks by relevance); a model's over-specific query still finds the file.
    if (words.length) terms.push('(' + words.map((word) => `name contains '${word}' or fullText contains '${word}'`).join(' or ') + ')');
    const mimes = filter.kind && filter.kind !== 'any' ? kindMimes[filter.kind] : undefined;
    if (mimes) terms.push('(' + mimes.map((mime) => `mimeType = '${mime}'`).join(' or ') + ')');
    const list = await this.call<{ files?: Array<DriveFile & { modifiedTime?: string; webViewLink?: string }> }>('drive:read',
      'https://www.googleapis.com/drive/v3/files?' + new URLSearchParams({ q: terms.join(' and '), pageSize: String(Math.min(filter.limit, 50)),
        fields: 'files(id,name,mimeType,modifiedTime,webViewLink)', spaces: 'drive', ...(words.length ? {} : { orderBy: 'modifiedTime desc' }) }));
    return (list.files ?? []).map((file) => ({ id: file.id, name: file.name, kind: kindOfMime(file.mimeType), mime: file.mimeType,
      modified: file.modifiedTime ?? null, url: file.webViewLink ?? null }));
  }

  async readFile(id: string, maxBytes: number): Promise<FileContent | null> {
    this.guard();
    const base = 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id);
    const meta = await this.call<DriveFile & { modifiedTime?: string; webViewLink?: string }>('drive:read', base + '?fields=id,name,mimeType,size,modifiedTime,webViewLink');
    const file: FoundFile = { id: meta.id, name: meta.name, kind: kindOfMime(meta.mimeType), mime: meta.mimeType, modified: meta.modifiedTime ?? null, url: meta.webViewLink ?? null };
    if (file.kind === 'sheet') { const tabs = await this.readTabs(id, 'drive:read'); return { file, text: tabsText(tabs), tabs }; }
    const exportable = file.kind === 'doc' || meta.mimeType === 'application/vnd.google-apps.presentation';
    if (!exportable && Number(meta.size ?? Infinity) > maxBytes) return { file, text: '' };
    if (!exportable && !['pdf', 'text'].includes(file.kind)) return { file, text: '' };
    const response = await this.accounts.api(this.inboxId, 'drive:read', base + (exportable ? '/export?mimeType=text/plain' : '?alt=media'), this.guard);
    if (!response.ok) throw new Error('GOOGLE_WORKSPACE_READ_' + response.status);
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length > maxBytes) return { file, text: '' };
    return { file, text: file.kind === 'pdf' ? await pdfText(data) : data.toString('utf8') };
  }

  private usesPicker() {
    const granted = JSON.parse(this.accounts.connection(this.inboxId)?.granted_scopes ?? '[]') as string[];
    return granted.includes('https://www.googleapis.com/auth/photospicker.mediaitems.readonly');
  }

  async startPhotoPicker() {
    const existing = this.registry.pickerSession(this.inboxId);
    if (existing) {
      const session = await this.call<PickerSession>('photos:read', pickerBase + 'sessions/' + encodeURIComponent(existing.session_id)).catch(() => null);
      if (session && !session.mediaItemsSet) return { session_id: existing.session_id, picker_uri: existing.picker_uri, expire_time: existing.expire_time };
    }
    const session = await this.call<PickerSession>('photos:read', pickerBase + 'sessions', { method: 'POST', body: '{}' });
    const pickerUri = new URL(session.pickerUri);
    if (pickerUri.protocol !== 'https:' || !/(?:^|\.)google\.com$/.test(pickerUri.hostname)) throw new Error('PHOTOS_PICKER_URI_INVALID');
    this.registry.savePickerSession(this.inboxId, session);
    return { session_id: session.id, picker_uri: session.pickerUri, expire_time: session.expireTime ?? null };
  }

  async photoPickerReady() {
    const current = this.registry.pickerSession(this.inboxId);
    if (!current) return false;
    const session = await this.call<PickerSession>('photos:read', pickerBase + 'sessions/' + encodeURIComponent(current.session_id));
    return Boolean(session.mediaItemsSet);
  }

  private async pickedItems() {
    const current = this.registry.pickerSession(this.inboxId);
    if (!current || !await this.photoPickerReady()) throw new Error('PHOTOS_PICKER_SELECTION_REQUIRED');
    const items: PickedItem[] = [];
    let token = '';
    do {
      const page = await this.call<{ mediaItems?: PickedItem[]; nextPageToken?: string }>('photos:read', pickerBase + 'mediaItems?' +
        new URLSearchParams({ sessionId: current.session_id, pageSize: '50', ...(token ? { pageToken: token } : {}) }));
      items.push(...(page.mediaItems ?? []).filter((item) => item.mediaFile && (item.type ?? 'PHOTO') === 'PHOTO'));
      token = page.nextPageToken ?? '';
    } while (token && items.length < 100);
    this.picked = new Map(items.map((item) => [item.id, item]));
    return items;
  }

  async searchPhotos(filter: { category?: string; dateFrom?: string; dateTo?: string; limit: number }) {
    if (this.usesPicker()) {
      return (await this.pickedItems()).filter((item) => (!filter.dateFrom || (item.createTime ?? '').slice(0, 10) >= filter.dateFrom) &&
        (!filter.dateTo || (item.createTime ?? '').slice(0, 10) <= filter.dateTo)).slice(0, filter.limit).map((item) => ({
        id: item.id, filename: item.mediaFile!.filename, mimeType: item.mediaFile!.mimeType, category: filter.category?.toUpperCase() ?? null,
        creationTime: item.createTime ?? '', description: '', productUrl: null,
      }));
    }
    const date = (value: string) => ({ year: Number(value.slice(0, 4)), month: Number(value.slice(5, 7)), day: Number(value.slice(8, 10)) });
    const filters: Record<string, unknown> = {};
    if (filter.category) filters.contentFilter = { includedContentCategories: [filter.category.toUpperCase()] };
    if (filter.dateFrom || filter.dateTo) {
      filters.dateFilter = { ranges: [{ startDate: date(filter.dateFrom ?? '1970-01-01'), endDate: date(filter.dateTo ?? '2100-12-31') }] };
    }
    const result = await this.call<{ mediaItems?: Array<{ id: string; filename: string; mimeType: string; description?: string; productUrl?: string;
      mediaMetadata?: { creationTime?: string } }> }>('photos:read', 'https://photoslibrary.googleapis.com/v1/mediaItems:search', {
      method: 'POST', body: JSON.stringify({ pageSize: Math.min(filter.limit, 25), ...(Object.keys(filters).length ? { filters } : {}) }),
    });
    return (result.mediaItems ?? []).slice(0, filter.limit).map((item) => ({
      id: item.id, filename: item.filename, mimeType: item.mimeType, category: filter.category?.toUpperCase() ?? null,
      creationTime: item.mediaMetadata?.creationTime ?? '', description: item.description ?? '', productUrl: item.productUrl ?? null,
    }));
  }

  private async download(url: URL, capability: GoogleCapability | null, maxBytes: number) {
    if (url.protocol !== 'https:' || !/(?:^|\.)googleusercontent\.com$/.test(url.hostname)) throw new Error('PHOTO_SOURCE_BLOCKED');
    this.guard();
    // Picker base URLs require the OAuth token; Library base URLs are pre-signed and get no token.
    const response = capability ? await this.accounts.api(this.inboxId, capability, url.toString(), this.guard)
      : await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(12_000) });
    if (!response.ok || !response.body) throw new Error('PHOTO_NOT_AVAILABLE');
    if (Number(response.headers.get('content-length') ?? 0) > maxBytes) throw new Error('PHOTO_TOO_LARGE');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > maxBytes) throw new Error('PHOTO_TOO_LARGE');
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  async photoBytes(id: string, maxBytes: number) {
    if (this.usesPicker()) {
      const item = this.picked.get(id) ?? (await this.pickedItems()).find((entry) => entry.id === id);
      if (!item?.mediaFile) throw new Error('PHOTO_NOT_AVAILABLE');
      const data = await this.download(new URL(item.mediaFile.baseUrl + '=d'), 'photos:read', maxBytes);
      return { item: { id: item.id, filename: item.mediaFile.filename, mimeType: item.mediaFile.mimeType, category: null,
        creationTime: item.createTime ?? '', description: '', productUrl: null }, data };
    }
    const item = await this.call<{ id: string; filename: string; mimeType: string; baseUrl: string; description?: string; productUrl?: string;
      mediaMetadata?: { creationTime?: string } }>('photos:read', 'https://photoslibrary.googleapis.com/v1/mediaItems/' + encodeURIComponent(id));
    const data = await this.download(new URL(item.baseUrl + '=d'), null, maxBytes);
    return { item: { id: item.id, filename: item.filename, mimeType: item.mimeType, category: null,
      creationTime: item.mediaMetadata?.creationTime ?? '', description: item.description ?? '', productUrl: item.productUrl ?? null },
    data };
  }
}

interface LocatedSection extends DocSection {
  headingStart: number;
  contentStart: number;
  end: number;
  endsInParagraph: boolean;
}

function docSections(doc: DocBody) {
  const sections: LocatedSection[] = [];
  let current: LocatedSection | undefined;
  let previousEnd = 1;
  for (const block of doc.body.content) {
    const start = block.startIndex ?? previousEnd;
    previousEnd = block.endIndex;
    const style = block.paragraph?.paragraphStyle?.namedStyleType;
    const text = block.paragraph?.elements.map((element) => element.textRun?.content ?? '').join('').replace(/\n$/, '') ?? '';
    if (style === 'HEADING_1' || style === 'HEADING_2') {
      current = undefined;
      if (style === 'HEADING_2') {
        current = { heading: text.trim(), text: '', headingStart: start, contentStart: block.endIndex, end: block.endIndex, endsInParagraph: false };
        sections.push(current);
      }
    } else if (current) {
      current.end = block.endIndex;
      current.endsInParagraph = Boolean(block.paragraph);
      if (block.paragraph) current.text += text + '\n';
    }
  }
  return sections.map((section) => ({ ...section, text: section.text.trim() }));
}

export function parseSections(doc: DocBody): DocSection[] {
  return docSections(doc).map(({ heading, text }) => ({ heading, text }));
}

function sectionRequests(doc: DocBody, desired: DocSection[], mode?: 'append' | 'replace_section') {
  const current = docSections(doc);
  const lastIndex = Math.max(1, (doc.body.content.at(-1)?.endIndex ?? 2) - 1);
  const requests: unknown[] = [];
  const insert = (index: number, text: string) => requests.push({ insertText: { location: { index }, text } });
  const remove = (startIndex: number, endIndex: number) => {
    if (endIndex > startIndex) requests.push({ deleteContentRange: { range: { startIndex, endIndex } } });
  };
  const style = (startIndex: number, endIndex: number, namedStyleType: 'HEADING_2' | 'NORMAL_TEXT') => {
    if (endIndex > startIndex) requests.push({ updateParagraphStyle: { range: { startIndex, endIndex },
      paragraphStyle: { namedStyleType }, fields: 'namedStyleType' } });
  };

  // Append new sections first at the highest index. Edit existing sections back-to-front below.
  const byHeading = new Map<string, DocSection[]>();
  for (const section of desired) {
    const matching = byHeading.get(section.heading) ?? [];
    matching.push(section);
    byHeading.set(section.heading, matching);
  }
  const pairs = current.map((section) => ({ section, next: byHeading.get(section.heading)?.shift() }));
  const unused = new Set([...byHeading.values()].flat());
  const additions = desired.filter((section) => unused.has(section));
  if (additions.length) {
    let text = lastIndex > 1 ? '\n' : '';
    const styles: Array<{ heading: number; headingLength: number; body: number; bodyLength: number }> = [];
    for (const section of additions) {
      const heading = lastIndex + text.length;
      text += section.heading + '\n';
      const body = lastIndex + text.length;
      text += section.text + '\n';
      styles.push({ heading, headingLength: section.heading.length, body, bodyLength: section.text.length });
    }
    insert(lastIndex, text.slice(0, -1));
    for (const span of styles) {
      style(span.heading, span.heading + span.headingLength, 'HEADING_2');
      style(span.body, span.body + span.bodyLength, 'NORMAL_TEXT');
    }
  }

  for (const { section, next } of pairs.reverse()) {
    if (next?.text === section.text) continue;
    if (!next) {
      remove(section.headingStart, Math.min(section.end, lastIndex));
      continue;
    }
    // Preserve the boundary newline of the target's last paragraph so Docs never merges it with the next heading.
    const hasBoundary = section.endsInParagraph || section.end > lastIndex;
    const end = Math.min(section.end - Number(section.endsInParagraph), lastIndex);
    const index = Math.min(section.contentStart, lastIndex);
    const prefix = section.contentStart > lastIndex ? '\n' : '';
    const suffix = hasBoundary ? '' : '\n';
    const grows = Boolean(section.text && next.text.startsWith(section.text + '\n\n'));
    if (mode === 'append' || (mode === undefined && grows)) {
      if (section.text && !grows) throw new Error('DOC_APPEND_CONTENT_CHANGED');
      const added = grows ? next.text.slice(section.text.length + 2) : next.text;
      const separator = grows ? (hasBoundary ? '\n\n' : '\n') : prefix;
      insert(end, separator + added + suffix);
      style(end + separator.length, end + separator.length + added.length, 'NORMAL_TEXT');
      continue;
    }
    remove(index, end);
    if (next.text) {
      insert(index, prefix + next.text + suffix);
      style(index + prefix.length, index + prefix.length + next.text.length, 'NORMAL_TEXT');
    }
  }
  return requests;
}
