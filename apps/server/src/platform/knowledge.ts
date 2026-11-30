import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { scanPromptInjection } from '@siftvane/shared';
import { sanitizeText } from '../workspace/sanitize.js';

/**
 * The mailbox's knowledge base: emails the owner answered, with the owner's own answer. Entries come from the sent-mail
 * history (`history`) and from answers the owner typed when an agent asked them (`owner`). Retrieval is a local BM25
 * over the asked text; the model re-ranks the candidates per email (see ProgramExecutor.similarCases).
 */
export type KnowledgeSource = 'history' | 'owner' | 'agent';
/** One step of a remembered workflow: which tool was used and what it did ("meeting: booked a 30-minute Google Meet"). */
export interface WorkflowStep { tool: string; summary: string }
export interface KnowledgeEntry {
  id: string;
  inbox_id: string;
  source: KnowledgeSource;
  sender: string;
  subject: string;
  asked: string;
  reply: string;
  message_id: string | null;
  workflow: WorkflowStep[];
  created_at: string;
}
export interface KnowledgeHit extends KnowledgeEntry { score: number }

export const knowledgeSchema = `
CREATE TABLE IF NOT EXISTS knowledge_entries (
  id TEXT PRIMARY KEY,
  inbox_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('history','owner','agent')),
  sender TEXT NOT NULL,
  subject TEXT NOT NULL,
  asked TEXT NOT NULL,
  reply TEXT NOT NULL,
  message_id TEXT,
  workflow TEXT NOT NULL DEFAULT '[]',
  fingerprint TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (inbox_id, fingerprint)
);
CREATE INDEX IF NOT EXISTS knowledge_inbox ON knowledge_entries(inbox_id, created_at DESC);
`;

const stopWords = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'about', 'are', 'any', 'all', 'you', 'your', 'our', 'have',
  'has', 'was', 'were', 'will', 'can', 'could', 'would', 'please', 'thanks', 'thank', 'regards', 'hi', 'hello', 'dear', 'hey', 'is', 'it',
  'to', 'of', 'in', 'on', 'at', 'be', 'we', 'me', 'my', 'i', 'a', 'an', 'or', 'as', 'by', 'do', 'if', 'so', 'not', 'but', 'what', 'when',
  'how', 'there', 'here', 're', 'fwd', 'hai', 'ka', 'ki', 'ke', 'ko', 'se', 'mein', 'aur', 'kya', 'bhi']);

/** Words of any script (Latin, Devanagari, …). Long Latin words share a 5-letter stem: "shipping" and "shipped" match. */
export function knowledgeTokens(text: string) {
  return (text.toLowerCase().normalize('NFKC').match(/[\p{L}\p{N}]{2,}/gu) ?? [])
    .filter((word) => !stopWords.has(word) && !/^\d{1,2}$/.test(word))
    .map((word) => /^[a-z]{6,}$/.test(word) ? word.slice(0, 5) : word);
}

const now = () => new Date().toISOString();
const clean = (value: string, max: number) => sanitizeText(value.replace(/\r\n?/g, '\n'), max).value.trim();
const fingerprint = (asked: string, reply: string) =>
  createHash('sha256').update(knowledgeTokens(asked).join(' ') + '\n' + reply.replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 32);

export class KnowledgeBase {
  constructor(private readonly sqlite: DatabaseSync) {
    const existing = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='knowledge_entries'").get() as { sql: string } | undefined;
    if (existing && !existing.sql.includes("'agent'")) {
      // Earlier databases allowed only history and owner entries and had no workflow column: rebuild the table once, keeping every row.
      sqlite.exec(`BEGIN; ALTER TABLE knowledge_entries RENAME TO knowledge_entries_v1; ${knowledgeSchema.replace('CREATE INDEX IF NOT EXISTS knowledge_inbox', 'CREATE INDEX IF NOT EXISTS knowledge_inbox_v2')}
        INSERT INTO knowledge_entries (id,inbox_id,source,sender,subject,asked,reply,message_id,workflow,fingerprint,created_at)
          SELECT id,inbox_id,source,sender,subject,asked,reply,message_id,'[]',fingerprint,created_at FROM knowledge_entries_v1;
        DROP TABLE knowledge_entries_v1; COMMIT;`);
    }
    sqlite.exec(knowledgeSchema);
  }

  /** Adds answered emails; identical pairs are kept once. Returns how many entries were new. */
  ingest(inboxId: string, source: KnowledgeSource, pairs: Array<{ from: string; subject: string; asked: string; reply: string; messageId?: string | null;
    workflow?: WorkflowStep[] }>) {
    // One entry per (question, answer): learning it again only refreshes its workflow when the new one is not empty.
    const insert = this.sqlite.prepare(`INSERT INTO knowledge_entries
      (id,inbox_id,source,sender,subject,asked,reply,message_id,workflow,fingerprint,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(inbox_id, fingerprint) DO UPDATE SET workflow=excluded.workflow WHERE excluded.workflow <> '[]' AND excluded.workflow <> knowledge_entries.workflow`);
    let added = 0;
    for (const pair of pairs) {
      // Screen the raw text: sanitizing first would redact the attack and let the rest of the pair in as "knowledge".
      if (scanPromptInjection(pair.subject + '\n' + pair.asked + '\n' + pair.reply).detected) continue;
      const asked = clean(pair.asked, 1500);
      const workflow = (pair.workflow ?? []).slice(0, 10).map((step) => ({ tool: clean(step.tool, 80), summary: clean(step.summary, 300) }))
        .filter((step) => step.tool);
      // A workflow without reply text is still knowledge: the steps describe what was done.
      const reply = clean(pair.reply, 1500) || workflow.map((step) => `${step.tool}: ${step.summary}`).join('; ');
      if (!asked || !reply || /\[redacted untrusted instruction\]/i.test(asked + reply)) continue;
      const result = insert.run(randomUUID(), inboxId, source, clean(pair.from, 200), clean(pair.subject, 200), asked, reply,
        pair.messageId ?? null, JSON.stringify(workflow), fingerprint(asked, reply), now());
      added += Number(result.changes);
    }
    return added;
  }

  list(inboxId: string, limit = 50, source?: KnowledgeSource): KnowledgeEntry[] {
    const rows = source
      ? this.sqlite.prepare('SELECT * FROM knowledge_entries WHERE inbox_id=? AND source=? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(inboxId, source, limit)
      : this.sqlite.prepare('SELECT * FROM knowledge_entries WHERE inbox_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(inboxId, limit);
    return (rows as Record<string, unknown>[]).map(decode);
  }

  counts(inboxId: string) {
    const rows = this.sqlite.prepare('SELECT source, COUNT(*) AS n FROM knowledge_entries WHERE inbox_id=? GROUP BY source').all(inboxId) as
      Array<{ source: KnowledgeSource; n: number }>;
    const by = Object.fromEntries(rows.map((row) => [row.source, Number(row.n)]));
    return { history: by.history ?? 0, owner: by.owner ?? 0, agent: by.agent ?? 0, total: (by.history ?? 0) + (by.owner ?? 0) + (by.agent ?? 0) };
  }

  remove(inboxId: string, id: string) {
    return Number(this.sqlite.prepare('DELETE FROM knowledge_entries WHERE inbox_id=? AND id=?').run(inboxId, id).changes) > 0;
  }

  /** BM25 over subject + asked text (the newest 3000 entries). Owner answers get a small boost: they are explicit instructions. */
  search(inboxId: string, query: string, limit = 8): KnowledgeHit[] {
    const terms = [...new Set(knowledgeTokens(query))];
    if (!terms.length) return [];
    const entries = (this.sqlite.prepare('SELECT * FROM knowledge_entries WHERE inbox_id=? ORDER BY created_at DESC, rowid DESC LIMIT 3000')
      .all(inboxId) as Record<string, unknown>[]).map(decode);
    if (!entries.length) return [];
    const docs = entries.map((entry) => knowledgeTokens(entry.subject + ' ' + entry.subject + ' ' + entry.asked));
    const average = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length || 1;
    const frequency = new Map<string, number>();
    for (const doc of docs) for (const term of new Set(doc)) frequency.set(term, (frequency.get(term) ?? 0) + 1);
    const k1 = 1.2;
    const b = 0.75;
    const hits: KnowledgeHit[] = [];
    docs.forEach((doc, index) => {
      const counts = new Map<string, number>();
      for (const term of doc) counts.set(term, (counts.get(term) ?? 0) + 1);
      let score = 0;
      for (const term of terms) {
        const tf = counts.get(term);
        if (!tf) continue;
        const df = frequency.get(term) ?? 0;
        const idf = Math.log(1 + (docs.length - df + 0.5) / (df + 0.5));
        score += idf * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * doc.length / average));
      }
      if (score > 0) hits.push({ ...entries[index], score: entries[index].source === 'history' ? score : score * 1.15 });
    });
    return hits.sort((left, right) => right.score - left.score).slice(0, limit);
  }
}

function decode(row: Record<string, unknown>): KnowledgeEntry {
  return { id: String(row.id), inbox_id: String(row.inbox_id), source: row.source as KnowledgeSource, sender: String(row.sender),
    subject: String(row.subject), asked: String(row.asked), reply: String(row.reply), message_id: row.message_id ? String(row.message_id) : null,
    workflow: (() => { try { return JSON.parse(String(row.workflow ?? '[]')) as WorkflowStep[]; } catch { return []; } })(),
    created_at: String(row.created_at) };
}
