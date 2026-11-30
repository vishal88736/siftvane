# Siftvane

<img src="apps/web/src/app/icon.svg" width="84" height="84" alt="Siftvane logo">

Siftvane turns plain-language requests into agents that work through your Gmail, Calendar, Drive, Docs, Sheets and Photos. You say what you want ("reply to customers who ask about pricing", "log every invoice in a sheet", "add my kid's school dates to my calendar"); the **AI you choose plans the steps**, and Siftvane runs them on a schedule under your rules. Nothing about a task is built in: there are no fixed workflows, so an agent can do anything its steps can express.

Every action is checked against your rules, applied, and read back to verify it. Anything risky (replies, sends to people you haven't trusted, calendar changes with outside guests) waits in your Approval Inbox. Every run keeps a tamper-evident trace and can be rolled back.

## Quick start

Use Node.js 22+ and pnpm 10 (from source), or Docker (below).

```sh
cp .env.example .env
pnpm install --frozen-lockfile
pnpm build
pnpm dev
```

Open http://localhost:3000. Then, on **Profile**:

1. **Connect Google** (optional). Until you do, tools work in a practice mailbox with sample mail, calendar, Drive files and photos.
2. Open **Profile → MCP connection** and connect your AI client to the displayed URL with a scoped token.
3. Describe your task in the AI client. Its model chooses tools or supplies an agent plan. The dashboard shows agents, approvals and activity.

### With Docker

```sh
make sandbox
```

Open http://localhost:3000. `make logs` shows service logs; `make stop` stops the services and keeps the data volume. Compose runs the practice mailbox; connect real Google from source with `pnpm dev`.

## Connect Google in one click

1. In Google Cloud Console, enable the **Gmail, Calendar, Drive, Docs and Sheets APIs** (and **Photos Picker** if you want receipt photos). Configure the consent screen; while the app is in *Testing*, add your Gmail address as a test user. Add these scopes to the consent screen: `gmail.modify`, `calendar.events`, `drive.readonly`, `drive.file`, `documents`, `spreadsheets`, `photospicker.mediaitems.readonly`.
2. Create a **Web application** OAuth client with redirect URI `http://localhost:4000/api/auth/google/callback`.
3. In `.env` set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `SIFTVANE_INBOX_LIVE=true`, and two separate random values (`openssl rand -hex 32`) for `SIFTVANE_TOKEN_ENCRYPTION_KEY` and `SIFTVANE_SESSION_SECRET`. Restart.
4. On **Profile**, click **Connect Google**. One consent screen signs you in and grants all services; the card then shows each service as On, Off or Read only.

Full read-write Drive and every Photos write or share scope are banned outright. Agents can read your Drive but only change files Siftvane created (or Docs and Sheets they were asked to edit).

## Profile: what agents know about you

- **How I handle my email (`behavior.md`).** Siftvane reads the emails you replied to (and the ones you left unanswered) and writes down which mail you answer and how you write: greeting, sign-off, length, typical answers, rules. Agents follow it when deciding what to reply to and how to word it. It is built automatically the first time you open Profile; edit it freely, download it, or rebuild it.
- **Business profile.** The only facts agents may state when replying to customers (products, prices, hours, policies, links). Replies never invent anything that isn't written here.

## Business inbox assistant

For merchants, consultants and small businesses that deal with clients by email (quotes and orders, shipments and delivery exceptions, invoices and disputes), one agent can look after the inbox:

> Look after my customer mail: follow my personal rules, answer like I do, and ask me when unsure.

The planner composes `mail.search` → `inbox.assist` and keeps the agent running. For each new email the assistant:

1. **Skips noise.** Automated senders are dropped without a model call; the model flags marketing, newsletters and mass outreach.
2. **Finds similar past cases.** The **knowledge base** holds every email you answered (learned from sent mail) and every answer you gave an agent. BM25 retrieves candidates and the model re-ranks them, so replies follow how you actually answered similar requests.
3. **Applies your personal rules.** Rules are plain-language instructions, for example *"When a client raises a dispute, verify it is genuine and feasible; if so, record it in Notion and acknowledge it"* or *"Consultants may book 30-minute sessions only on Tuesday 15:00–17:00; if those are full, ask me."* The model decides which rule applies and whether its checks pass; Siftvane then records the item (Notion or Google Sheets, read back to verify), schedules the meeting, or replies.
4. **Asks you when it cannot settle an email.** A new kind of request, a failed or unclear check, or a meeting with no free slot in your allowed windows becomes a **Your decision needed** card in Approvals. Your answer drives the reply (or the meeting offer, overriding your usual availability) and is saved to the knowledge base, so the next similar email is handled without asking. *Do not reply* closes it.

Every reply, meeting offer and invitation still goes through the normal approval policy. Manage rules and the knowledge base on **Profile**. Personal rules are stored separately from `behavior.md`, so rebuilding the learned profile never changes them.

**Tools and workflows.** For each email the assistant plans which tools to run, in order. Built-in tools: reply, meeting (books a free slot and replies with the Google Meet link), record (Google Sheets or Notion, always with a link to the email), Gmail label, save attachments to Drive, calendar reminder, notify a teammate (only addresses you wrote in your rules), and ask you. Add your own on **Profile → Tools**: a **webhook** (an HTTPS endpoint the agent POSTs JSON to, e.g. Zapier, Make, n8n, Power Automate for Excel, a CRM) or an **MCP server** (every tool it lists). Describe what each tool does and when to use it; secrets are stored encrypted and never shown again. Calls run automatically. Tools with side effects are used only when a personal rule asks for them or a similar remembered workflow used them, so the agent never invents habits.

**Workflow memory.** The knowledge base remembers what was *done*, not only what was said: workflows the agent carried out (for example record → CRM ticket → reply) and meetings you arranged in your sent mail (a reply containing a Meet, Zoom or Teams link). A similar email repeats the workflow.

**Notion.** Set `NOTION_TOKEN` (an internal integration token) and `NOTION_DATABASE_ID` (a database shared with that integration). Fields are matched to the database's columns by name and type; anything without a column goes into the page body. Without these settings, a rule that records to Notion asks you what to do instead of writing elsewhere. The practice mailbox has a local Notion stand-in.

## What an agent can do

The AI composes each agent as a program of steps from this library, and Siftvane executes every step itself:

| | Steps |
| --- | --- |
| Read | `mail.search` (emails and their PDF or text attachments, by keywords or by meaning), `drive.find` + `drive.read` (your Drive files, Docs, PDFs), `sheets.read`, `photos.extract` (each photo's text, by OCR, for the AI to read) |
| Understand (AI) | `extract` (any named fields, no fixed schema), `classify` (keep items matching a plain-language condition), `summarize`, `filter` |
| Write | `drive.folder`, `drive.save_attachments`, `drive.save_text`, `sheets.append`, `sheets.upsert`, `docs.write`, `calendar.reminders`, `calendar.schedule_meetings`, `mail.label` |
| Outbound | `mail.draft_replies` (each reply written for its email, in your style, from your business facts and similar past answers; asks you when it cannot answer; always waits for approval), `mail.send` |
| Assistant | `inbox.assist` (triage, knowledge base, personal rules, Notion or Sheets records, meetings, owner questions) |

Plans submitted by an MCP client run once, continuously, daily or weekly. Steps that need fresh reasoning on each turn can be driven with direct MCP tool calls by the connected client. A separate optional server-side model supports model-driven background steps for existing installations.

With the optional server-side model, the `calendar.schedule_meetings` step reads your recurring availability from `behavior.md`, checks Calendar, and queues the confirmed invitation after the sender replies in the same thread. Siftvane rechecks conflicts before offering or booking a slot.

Guards that no plan can get around:
- steps must use registered operations, valid dependencies and the caller’s granted scopes;
- `mail.send` only goes to addresses you typed yourself;
- reply agents skip machines (no-reply, notifications, order updates, newsletters);
- untrusted text is screened for prompt injection, secrets and spreadsheet formula injection before it reaches the AI or a file;
- if the AI is unreachable or can't produce a usable plan, Siftvane says so (`AI_MODEL_UNAVAILABLE`, `AI_PLAN_UNUSABLE`) instead of guessing.

## Your rules and approvals

**Advanced → Rules & Policy** sets who is trusted (trusted senders may receive mail without asking; VIPs and strangers always need approval), blocked senders, the confidence needed to act, and how much an agent may do in one run (emails sent, calendar changes, tool calls). Rules are versioned; saving creates a new version.

**Approvals** lists everything waiting for you, with the full message to edit before you approve and send. Unanswered approvals expire after 24 hours and count as declined.

**Stop all agents** (top right) is the emergency stop: every agent halts at once, MCP clients get HTTP 423, and nothing can restart until you resume with a reason. From a terminal: `pnpm kill` / `pnpm resume`.

## Use Siftvane from any AI tool (MCP)

Siftvane exposes one Streamable HTTP MCP endpoint at `http://localhost:4000/mcp` locally. For a deployment, set `SIFTVANE_PUBLIC_URL` to the public API origin. In Profile, mint a token with the scopes the client needs and configure `Authorization: Bearer YOUR_TOKEN` in the client.

For Antigravity:

```sh
agy mcp add --header "Authorization: Bearer YOUR_TOKEN" siftvane-mail http://localhost:4000/mcp
```

Your model can call the individual Gmail, Calendar, Drive, Docs, Sheets and Photos tools. For a scheduled agent, the client composes the operations and sends them in `program` alongside the original `user_instruction` to `provision_and_run_agent`. A scheduled program of supported operations can run with the client closed. When a task needs new model decisions, the MCP client must run again to call tools. MCP does not turn its model into a background service.

`send_message` returns verified Gmail message and thread IDs on delivery. Use `get_thread` to read the conversation and `reply_message` to reply to a specific inbound message. For policy-gated sends, `get_run_trace` reports the approval and verified delivery when available. Tools and the agents they create are limited by the token’s scopes. Stdio-only clients can use `pnpm --silent siftvane-mcp` as a bridge to the same endpoint with `SIFTVANE_API_URL` and `SIFTVANE_MCP_TOKEN` set.

## Agent Pods: agents handing work to each other

A Pod is a group of agent inboxes (the sandbox ships with `triage` and `executor`). Mail arrives in one inbox; that inbox's agent can hand the case to another with `handoff_to_agent_inbox`, passing a summary, structured data and the attachments it was allowed to read. Every handoff is HMAC-signed, journaled and checked:

- only the inbox the email was addressed to can start a case thread, and after that only whoever currently holds it;
- an attachment can travel only if the sender received it or was handed it in the same thread;
- a hop budget and A → B → A → B detection pause runaway threads and ask you to reset them;
- `X-Siftvane-*` handoff headers on outside email are treated as forgeries and quarantined.

Mint Pod tokens on **Profile → Advanced → Agent inboxes** (`handoff:read`, `handoff:send`, `attachment:extract`). Each hop is replayed step by step under **Advanced → Runs & traces**.

## Recipes: teach once, run without the AI

An agent that handled a kind of email correctly can be saved as a **recipe** (**Advanced → Recipes**, or **Teach as recipe** on an agent). Code compiles it from the agent's steps; every value is traced to an email field, an earlier step, a fixed value or your formula, and anything it can't prove becomes a question you answer once. Add rules (*ask me first*, *skip*, *hand to an agent*) and formulas, backtest it over mail already in the inbox, then switch it on. Matching mail is then handled with zero model calls; mail it can't evaluate goes to a one-off AI agent instead of being guessed.

## Command line

```sh
pnpm agent create "Every morning, list my unread urgent emails in a sheet"
pnpm agent agents                 # list agents
pnpm agent watch                  # stream live events
pnpm agent halt "reason"          # emergency stop (resume with: pnpm agent resume "reason")
pnpm agent rollback <run_id>      # undo what a run created or changed
pnpm agent verify-trace traces/<run_id>.json
```

Set `SIFTVANE_OPERATOR_TOKEN` on the server and the CLI for operator commands against a live mailbox.

## Development

```sh
pnpm test        # unit, integration and browser tests (a local fake AI stands in for the provider)
pnpm typecheck
SIFTVANE_INBOX_LIVE=true pnpm workspace:smoke [inbox-id]   # end-to-end check against a real Google account
```

| Path | What lives there |
| --- | --- |
| `apps/server/src/platform` | The agent platform: AI planner (`llmPlanner.ts`), step library and plan repair (`generic.ts`), step executor (`programExecutor.ts`), scheduler (`runner.ts`), recipes, behavior file, AI provider settings |
| `apps/server/src/inbox` | The safety core: missions, policy, approvals, read-back checks, rollback, hash-chained traces, SQLite guards |
| `apps/server/src/mcp` | The MCP server and its tools |
| `apps/server/src/auth`, `mail`, `calendar`, `workspace` | Google sign-in and the Gmail, Calendar, Drive, Docs, Sheets and Photos adapters (live and sandbox) |
| `apps/server/src/handoffs` | Agent Pods and signed handoffs |
| `apps/server/src/sandbox/seed.ts` | The practice mailbox's sample data |
| `apps/web` | The website (Home, Approvals, Profile, Advanced) |
| `packages/shared` | Types and scanners shared by server and web |

Runs are written to `traces/` (ignored by git). The database lives in `data/siftvane.db`; keep it together with its encryption key when moving it.

## Known limits

- **Amazon Bedrock:** set `SIFTVANE_LLM_PROVIDER=bedrock`, `AWS_BEARER_TOKEN_BEDROCK` (a Bedrock API key) and `AWS_REGION`. Use a model your account has enabled, for example `openai.gpt-oss-120b-1:0` (a reasoning model: reliable at rules, comparisons and fact checks), `deepseek.v3.2`, `us.anthropic.claude-sonnet-4-6`, or a cross-region inference profile such as `us.anthropic.claude-haiku-4-5-20251001-v1:0`. Small models (Nova Lite) misjudge rules and invent facts more often. `SIFTVANE_VERIFY_MODEL` can point the reply fact check at a separate reasoning model of the same provider.
- Small local models (7B) sometimes misjudge which emails match a condition or return broken JSON; Siftvane retries or rejects bad plans, and every outbound action still waits for approval. A larger model plans and judges noticeably better.
- Gmail enforces a per-user, per-minute quota on your Google Cloud project. Siftvane paces Gmail requests, and when the quota is used up it pauses all requests for that account until the window resets (runs take longer instead of failing). A run fails with `GOOGLE_RATE_LIMIT` only if the quota stays exhausted for about a minute.
- Google refresh tokens for apps in *Testing* expire after about seven days; use **Reconnect Google** when asked.
- Sent mail cannot be recalled by rollback.

[Safety details](SAFETY.md) · [MIT License](LICENSE)
