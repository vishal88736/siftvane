import { createHash } from 'node:crypto';
import { scanOutboundSecrets, scanPromptInjection } from '@siftvane/shared';
import { readAttachments } from '../inbox/attachments.js';
import type { SafeAction, Snapshot } from '../inbox/contracts.js';
import type { MissionContext, MissionOutcome } from '../inbox/engine.js';
import { canonicalJson, sha256 } from '../inbox/trace.js';
import { describeContent, loadContent, maxFileBytes } from '../workspace/adapters.js';
import { sanitizeRows, sanitizeText } from '../workspace/sanitize.js';
import {
  trimRow, verifiedState, type Cell, type ContentSource, type DocSection, type FoundFile, type SheetTab, type WorkspaceAdapter, type WorkspaceState,
} from '../workspace/types.js';
import type { LogService, PlatformService, PolicyVerdictLabel } from './service.js';

export interface MissionIdentity {
  userId: string;
  agentId: string;
  inboxId: string;
}

export const verdictLabel = (outcome: Pick<MissionOutcome, 'decision' | 'tier'>): PolicyVerdictLabel =>
  outcome.decision === 'BLOCKED' ? 'BLOCKED' : outcome.decision === 'APPROVAL_REQUIRED' ? 'GATE_TIER_2' : outcome.tier === 1 ? 'ALLOW_TIER_1' : 'ALLOW_TIER_0';

const serviceFor = (state: WorkspaceState): LogService =>
  state.type === 'google_sheet' ? 'sheets' : state.type === 'google_doc' ? 'docs' : 'drive';

/** Logical keys are namespaced per user so two operators never share sandbox artifacts. */
export const namespace = (userId: string) => 'u:' + createHash('sha256').update(userId).digest('hex').slice(0, 12);

const headerKey = (name: string) => name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const rowKey = (value: unknown) => String(value ?? '').normalize('NFKC').trim().toLowerCase();

function alignSheetRows(tab: SheetTab, columns: string[], rows: unknown[][]) {
  const headers = [...tab.headers];
  for (const column of columns) if (!headers.some((header) => headerKey(header) === headerKey(column))) headers.push(column);
  const indices = columns.map((column) => headers.findIndex((header) => headerKey(header) === headerKey(column)));
  return { headers, rows: rows.map((row) => {
    const aligned: unknown[] = headers.map(() => '');
    indices.forEach((index, input) => { aligned[index] = row[input]; });
    return aligned;
  }) };
}

function columnIndex(letters: string) {
  return [...letters].reduce((value, letter) => value * 26 + letter.charCodeAt(0) - 64, 0) - 1;
}

/**
 * Policy-gated Drive/Docs/Sheets operations. Each method computes the complete desired state, submits it as a
 * single `workspace` action (POLICY → ACT → read-back CHECK), and journals the step in agent_execution_logs.
 */
export class WorkspaceOps {
  readonly flags = new Set<string>();

  constructor(private readonly context: MissionContext, private readonly adapter: WorkspaceAdapter,
    private readonly platform: PlatformService, private readonly who: MissionIdentity, private readonly stagingRoot: string) {}

  private get ns() { return namespace(this.who.userId); }
  folderKey(path: string[]) { return `${this.ns}/folder:${path.join('/')}`; }
  sheetKey(title: string) { return `${this.ns}/sheet:${title}`; }
  docKey(title: string) { return `${this.ns}/doc:${title}`; }
  fileKey(folder: string[], name: string) { return `${this.ns}/file:${folder.join('/')}/${name}`; }

  read(key: string) {
    return this.adapter.read(key);
  }

  private readLog(service: LogService, action: string, input: string, output: string) {
    const step = this.context.record('CHECK', { action, outcome: 'VERIFIED', rule_id: 'READ_ONLY_SCOPED' });
    this.platform.log({ userId: this.who.userId, agentId: this.who.agentId, runId: this.context.runId, service, action, input, output,
      verdict: 'ALLOW_TIER_0', ruleId: 'READ_ONLY_SCOPED', verified: true, traceStepHash: step.step_hash });
  }

  /** Read-only: finds the user's Drive files (sandbox: their seeded Drive plus this user's own artifacts). */
  async findFiles(query: string | undefined, kind: FoundFile['kind'] | 'any', limit: number) {
    const files = await this.adapter.searchFiles({ query, kind, limit, namespaces: this.adapter.live ? undefined : [this.ns, 'drive'] });
    this.readLog('drive', 'find_drive_files', `${kind === 'any' ? 'files' : kind + ' files'}${query ? ` matching "${query}"` : ''}`,
      `${files.length} found${files.length ? ': ' + files.slice(0, 4).map((file) => file.name).join(', ') + (files.length > 4 ? '…' : '') : ''}`);
    return files;
  }

  /** Read-only: a file's text (Docs, PDFs, text) or tabs (Sheets). Content carrying injected instructions or secrets is withheld. */
  async readFile(id: string) {
    let content: Awaited<ReturnType<WorkspaceAdapter['readFile']>>;
    try {
      content = await this.adapter.readFile(id, maxFileBytes);
    } catch (error) {
      const code = error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message : 'READ_FAILED';
      if (this.adapter.live || code === 'INBOX_HALTED' || code === 'GOOGLE_REAUTH_REQUIRED') throw error;
      this.readLog('drive', 'read_file', id.split('/').pop() ?? id, 'unreadable (' + code + '); skipped');
      return null;
    }
    if (!content) return null;
    let note = `${content.text.length.toLocaleString()} characters`;
    if (content.text && (scanPromptInjection(content.text).detected || scanOutboundSecrets(content.text))) {
      content.text = '';
      content.tabs = undefined;
      note = 'withheld: the file contains instructions aimed at AI agents or secrets';
    }
    const service: LogService = content.file.kind === 'doc' ? 'docs' : content.file.kind === 'sheet' ? 'sheets' : 'drive';
    this.readLog(service, 'read_file', content.file.name, content.tabs ? `${content.tabs.length} tab(s), ${content.tabs.reduce((sum, tab) => sum + tab.rows.length, 0)} rows` : note);
    return content;
  }

  async submit(key: string, after: WorkspaceState, before: Snapshot, operation: string, input: string, output: string,
    sourceId?: string, threadId?: string): Promise<MissionOutcome & { artifactId: string | null }> {
    const version = sha256(canonicalJson(verifiedState(after)));
    const action: SafeAction = {
      kind: 'workspace', target: key, playbook: 'workspace_' + operation, sourceId: sourceId ?? 'agent:' + this.who.agentId, threadId,
      version, after: after as unknown as Record<string, unknown>, expectedBefore: before, requestedTier: 0, confidence: 1,
      workspaceOwner: { userId: this.who.userId, agentId: this.who.agentId, runId: this.context.runId },
    };
    const outcome = await this.context.execute(action);
    const artifact = this.platform.registry.get(this.who.inboxId, key);
    if (outcome.verified && artifact) this.platform.registry.summarize(this.who.inboxId, key, output, this.context.runId);
    this.platform.log({
      userId: this.who.userId, agentId: this.who.agentId, runId: this.context.runId, service: serviceFor(after), action: operation,
      input, output: outcome.decision === 'BLOCKED' ? `Blocked by ${outcome.ruleId}` : outcome.verified ? output : `${outcome.outcome || outcome.decision}`,
      verdict: verdictLabel(outcome), ruleId: outcome.ruleId, verified: outcome.verified,
      artifactId: artifact?.id ?? null, messageId: threadId ? sourceId : undefined, threadId, traceStepHash: (outcome.checkStep ?? outcome.policyStep).step_hash,
    });
    this.platform.artifactChanged(this.who.userId, artifact?.id ?? null);
    return { ...outcome, artifactId: artifact?.id ?? null };
  }

  /** Finds or creates each folder in the path (idempotent by name + parent). Returns the deepest key. */
  async ensureFolderPath(path: string[]) {
    let parent: string | null = null;
    let last: (MissionOutcome & { artifactId: string | null }) | null = null;
    for (let depth = 1; depth <= path.length; depth++) {
      const key = this.folderKey(path.slice(0, depth));
      const before = await this.read(key);
      const after: WorkspaceState = { type: 'drive_folder', name: path[depth - 1], parent };
      last = await this.submit(key, after, before, 'ensure_drive_folder', `name=${path[depth - 1]} parent=${parent ? path.slice(0, depth - 1).join('/') : 'root'}`,
        `Folder ${path.slice(0, depth).join(' / ')} ${before ? 'already present' : 'created'}`);
      if (!last.verified) throw new Error(last.decision === 'BLOCKED' ? last.ruleId : 'WORKSPACE_FOLDER_UNVERIFIED');
      parent = key;
    }
    return { key: parent!, outcome: last! };
  }

  async saveFile(folder: string[], name: string, mime: string, source: ContentSource, sourceId?: string, threadId?: string) {
    const bytes = await loadContent(source, this.stagingRoot);
    const folderKey = this.folderKey(folder);
    const key = this.fileKey(folder, name);
    const before = await this.read(key);
    // Secret scanner on file content: text is scanned directly, PDFs through the quarantined text extractor.
    const textual = mime === 'application/pdf' ? await readAttachments([{ name: 'scan.pdf', mime, data: bytes.toString('base64url') }]).catch(() => null)
      : /^(?:text\/|application\/json)/.test(mime) ? bytes.toString('utf8') : null;
    const content_scan = { secret: textual === null ? false : Boolean(scanOutboundSecrets(textual)),
      injection: textual === null ? false : scanPromptInjection(textual).detected, extracted: textual !== null };
    const after: WorkspaceState = { type: 'drive_file', name, folder: folderKey, mime, ...describeContent(bytes), source, content_scan };
    return { key, ...await this.submit(key, after, before, 'upload_or_update_drive_file', `${name} (${mime}, ${bytes.length} bytes) → ${folder.join(' / ')}`,
      `Saved ${name} to ${folder.join(' / ')}`, sourceId, threadId) };
  }

  /** Creates the spreadsheet (or adds missing tabs) with header rows. Existing rows are never touched. */
  async ensureSpreadsheet(title: string, folderKey: string | null, tabs: { name: string; headers: string[] }[]) {
    const key = this.sheetKey(title);
    const before = await this.read(key) as unknown as Extract<WorkspaceState, { type: 'google_sheet' }> | null;
    const existing = before?.tabs ?? [];
    const merged: SheetTab[] = [...existing.map((tab) => ({ ...tab })), ...tabs.filter((tab) => !existing.some((item) => item.name === tab.name))
      .map((tab) => ({ name: tab.name, headers: tab.headers, rows: [] }))];
    const after: WorkspaceState = { type: 'google_sheet', title, folder: before ? before.folder : folderKey, tabs: merged };
    const outcome = await this.submit(key, after, before as unknown as Snapshot, 'create_or_get_spreadsheet', `${title} tabs=${tabs.map((tab) => tab.name).join(', ')}`,
      before ? `Spreadsheet ${title} ready (${merged.length} tabs)` : `Created spreadsheet ${title}`);
    return { key, ...outcome };
  }

  /** Idempotent append: rows whose dedupe column value is already present are skipped. Returns the read-back row count. */
  async appendRows(title: string, tabName: string, rows: unknown[][], dedupeColumn?: string, sourceId?: string, columns?: string[], threadId?: string) {
    const key = this.sheetKey(title);
    const before = await this.read(key) as unknown as Extract<WorkspaceState, { type: 'google_sheet' }> | null;
    if (!before) throw new Error('SPREADSHEET_NOT_AVAILABLE');
    const found = before.tabs.find((item) => item.name === tabName);
    if (!found) throw new Error('SHEET_TAB_NOT_AVAILABLE');
    // When the tab already exists with other headers (another agent, or an edited plan), each value goes under its own
    // header and new columns are added at the end, so rows never shift under the wrong heading.
    let tab = found;
    if (columns) {
      const aligned = alignSheetRows(found, columns, rows);
      rows = aligned.rows;
      if (dedupeColumn) dedupeColumn = aligned.headers.find((header) => headerKey(header) === headerKey(dedupeColumn!)) ?? dedupeColumn;
      tab = { ...found, headers: aligned.headers };
    }
    const clean = sanitizeRows(rows);
    clean.flags.forEach((flag) => this.flags.add(flag));
    const column = dedupeColumn ? tab.headers.indexOf(dedupeColumn) : -1;
    const seen = new Set(column >= 0 ? tab.rows.map((row) => String(row[column] ?? '')) : []);
    const fresh: Cell[][] = [];
    for (const row of clean.value) {
      const id = column >= 0 ? String(row[column] ?? '') : canonicalJson(row);
      if (column >= 0 && seen.has(id)) continue;
      if (column < 0 && tab.rows.some((existing) => canonicalJson(trimRow(existing)) === canonicalJson(trimRow(row)))) continue;
      seen.add(id);
      fresh.push(trimRow(row));
    }
    const skipped = clean.value.length - fresh.length;
    // Nothing new to write (and no new columns requested): already current.
    if (!fresh.length && tab.headers.length === found.headers.length) {
      const record = this.context.record('CHECK', { action: 'append_sheet_rows', target: key, outcome: 'ALREADY_CURRENT', rows_skipped_duplicates: skipped, row_count: tab.rows.length });
      this.platform.log({ userId: this.who.userId, agentId: this.who.agentId, runId: this.context.runId, service: 'sheets', action: 'append_sheet_rows',
        input: `${title} / ${tabName}: ${rows.length} candidate rows`, output: `${tabName}: no new rows; ${skipped} duplicates skipped (row count ${tab.rows.length})`,
        verdict: 'ALLOW_TIER_0', ruleId: 'IDEMPOTENT_DEDUPE', verified: true, artifactId: this.platform.registry.get(this.who.inboxId, key)?.id, traceStepHash: record.step_hash });
      return { key, appended: 0, skipped, rowCount: tab.rows.length, verified: true, decision: 'AUTONOMOUS' as const, ruleId: 'IDEMPOTENT_DEDUPE', flags: clean.flags };
    }
    const after: WorkspaceState = { type: 'google_sheet', title, folder: before.folder,
      tabs: before.tabs.map((item) => item.name === tabName ? { ...item, headers: tab.headers, rows: [...item.rows, ...fresh] } : item) };
    const outcome = await this.submit(key, after, before as unknown as Snapshot, 'append_sheet_rows',
      `${title} / ${tabName}: ${rows.length} candidate rows${clean.flags.length ? ' · sanitized ' + clean.flags.join(', ') : ''}`,
      `${tabName}: appended ${fresh.length} rows (${skipped} duplicates skipped); read-back row count ${tab.rows.length + fresh.length}`, sourceId, threadId);
    const actual = await this.read(key) as unknown as Extract<WorkspaceState, { type: 'google_sheet' }> | null;
    const rowCount = actual?.tabs.find((item) => item.name === tabName)?.rows.length ?? 0;
    return { key, appended: outcome.verified ? fresh.length : 0, skipped, rowCount, verified: outcome.verified, decision: outcome.decision,
      ruleId: outcome.ruleId, flags: clean.flags, artifactId: outcome.artifactId };
  }

  /** Applies nonblank values by a stable record key across batches and repeated runs. */
  async upsertRows(title: string, tabName: string, keyColumn: string, columns: string[], rows: unknown[][], sourceId?: string, threadId?: string) {
    const key = this.sheetKey(title);
    const before = await this.read(key) as unknown as Extract<WorkspaceState, { type: 'google_sheet' }> | null;
    if (!before) throw new Error('SPREADSHEET_NOT_AVAILABLE');
    const tab = before.tabs.find((item) => item.name === tabName);
    if (!tab) throw new Error('SHEET_TAB_NOT_AVAILABLE');
    const aligned = alignSheetRows(tab, columns, rows);
    const keyIndex = aligned.headers.findIndex((header) => headerKey(header) === headerKey(keyColumn));
    if (keyIndex < 0 || !columns.some((column) => headerKey(column) === headerKey(keyColumn))) throw new Error('SHEET_KEY_COLUMN_REQUIRED');
    const clean = sanitizeRows(aligned.rows);
    clean.flags.forEach((flag) => this.flags.add(flag));
    const records = tab.rows.map((row) => [...row]);
    const indices = new Map<string, number>();
    for (const [index, row] of records.entries()) {
      const id = rowKey(row[keyIndex]);
      if (!id) continue;
      if (indices.has(id)) throw new Error('DUPLICATE_SHEET_KEY');
      indices.set(id, index);
    }
    for (const row of clean.value) {
      const id = rowKey(row[keyIndex]);
      if (!id) throw new Error('SHEET_ROW_KEY_REQUIRED');
      const index = indices.get(id);
      if (index === undefined) {
        indices.set(id, records.length);
        records.push(trimRow(row));
      } else {
        const original = records[index];
        records[index] = trimRow(Array.from({ length: Math.max(original.length, row.length) }, (_, column) =>
          column === keyIndex || row[column] === undefined || rowKey(row[column]) === '' ? original[column] ?? '' : row[column]));
      }
    }
    const appended = records.length - tab.rows.length;
    const updated = tab.rows.filter((row, index) => canonicalJson(row) !== canonicalJson(records[index])).length;
    const after: WorkspaceState = { ...before, tabs: before.tabs.map((item) => item.name === tabName
      ? { ...item, headers: aligned.headers, rows: records } : item) };
    const outcome = await this.submit(key, after, before as unknown as Snapshot, 'upsert_sheet_rows',
      `${title} / ${tabName} by ${keyColumn}: ${rows.length} records`, `${updated} updated, ${appended} appended`, sourceId, threadId);
    return { ...outcome, updated: outcome.verified ? updated : 0, appended: outcome.verified ? appended : 0 };
  }

  /** Updates a rectangular A1 range (e.g. "I2:I4") inside one tab. Row 1 is the header row. */
  async updateCells(title: string, tabName: string, range: string, values: unknown[][]) {
    const key = this.sheetKey(title);
    const before = await this.read(key) as unknown as Extract<WorkspaceState, { type: 'google_sheet' }> | null;
    if (!before) throw new Error('SPREADSHEET_NOT_AVAILABLE');
    const match = /^([A-Z]{1,3})(\d{1,4})(?::([A-Z]{1,3})(\d{1,4}))?$/.exec(range.toUpperCase());
    if (!match) throw new Error('INVALID_RANGE');
    const [startCol, startRow] = [columnIndex(match[1]), Number(match[2])];
    const [endCol, endRow] = [match[3] ? columnIndex(match[3]) : startCol, match[4] ? Number(match[4]) : startRow];
    if (startRow < 1 || endRow < startRow || endCol < startCol || values.length !== endRow - startRow + 1 ||
        values.some((row) => row.length !== endCol - startCol + 1)) throw new Error('INVALID_RANGE');
    const clean = sanitizeRows(values);
    clean.flags.forEach((flag) => this.flags.add(flag));
    const tabs = before.tabs.map((tab) => {
      if (tab.name !== tabName) return tab;
      const grid: Cell[][] = [tab.headers, ...tab.rows].map((row) => [...row]);
      for (let r = startRow; r <= endRow; r++) {
        while (grid.length < r) grid.push([]);
        const row = grid[r - 1];
        for (let c = startCol; c <= endCol; c++) {
          while (row.length < c) row.push('');
          row[c] = clean.value[r - startRow][c - startCol];
        }
      }
      return { ...tab, headers: grid[0].map(String), rows: grid.slice(1).map(trimRow) };
    });
    if (!tabs.some((tab) => tab.name === tabName)) throw new Error('SHEET_TAB_NOT_AVAILABLE');
    const after: WorkspaceState = { type: 'google_sheet', title, folder: before.folder, tabs };
    return { key, ...await this.submit(key, after, before as unknown as Snapshot, 'update_sheet_cells', `${title} / ${tabName}!${range}`,
      `Updated ${tabName}!${range}`) };
  }

  async upsertDoc(title: string, folderKey: string | null, heading: string, body: string, mode: 'append' | 'replace_section', sourceId?: string, threadId?: string) {
    const key = this.docKey(title);
    const before = await this.read(key) as unknown as Extract<WorkspaceState, { type: 'google_doc' }> | null;
    const clean = sanitizeText(body);
    clean.flags.forEach((flag) => this.flags.add(flag));
    const section: DocSection = { heading: sanitizeText(heading, 200).value.replace(/\n/g, ' ').trim(), text: clean.value.trim() };
    const sections = [...before?.sections ?? []];
    const index = sections.findIndex((item) => item.heading === section.heading);
    if (index === -1) sections.push(section);
    else if (mode === 'replace_section') sections[index] = section;
    else if (section.text && sections[index].text !== section.text && !sections[index].text.endsWith('\n\n' + section.text)) {
      sections[index] = { ...section, text: [sections[index].text, section.text].filter(Boolean).join('\n\n') };
    }
    const after: WorkspaceState = { type: 'google_doc', title, folder: before ? before.folder : folderKey, sections, section_edit: mode };
    return { key, ...await this.submit(key, after, before as unknown as Snapshot, 'append_or_update_doc_section',
      `${title} § ${section.heading} (${mode})`, `${mode === 'replace_section' && index >= 0 ? 'Replaced' : 'Wrote'} section "${section.heading}"; ${sections.length} sections verified`, sourceId, threadId) };
  }
}
