# Setup

[← Back to README](../README.md)

## Requirements

Node.js 22 or newer and pnpm 10, or Docker.

## Run from source

```sh
cp .env.example .env
pnpm install --frozen-lockfile
pnpm build
pnpm dev
```

Open http://localhost:3000. Until you connect Google, everything runs against a practice mailbox with sample mail, calendar, Drive files and photos.

## Run with Docker

```sh
make sandbox      # start (practice mailbox)
make logs         # follow the logs
make stop         # stop, keeping the data volume
```

To use a real Google account, run from source.

## Choose an AI provider

Set these in `.env`, or choose the provider on **Profile → AI provider** (that choice overrides `.env`).

| Provider | Settings |
|---|---|
| Amazon Bedrock | `SIFTVANE_LLM_PROVIDER=bedrock`, `AWS_BEARER_TOKEN_BEDROCK` (a Bedrock API key), `AWS_REGION`, `SIFTVANE_LLM_MODEL` (for example `openai.gpt-oss-120b-1:0`) |
| OpenAI, Anthropic, Gemini, Groq | `SIFTVANE_LLM_PROVIDER` and the matching `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` or `GROQ_API_KEY` |
| Ollama (local) | `SIFTVANE_LLM_PROVIDER=ollama`, `OLLAMA_BASE_URL` |

`SIFTVANE_VERIFY_MODEL` optionally points the checks (coverage, fact check, step check) at a separate model of the same provider. A reasoning model works best there.

Without an AI provider no agent is created: Siftvane says so (`AI_PROVIDER_REQUIRED`) instead of falling back to a template.

## Connect Google

1. In Google Cloud Console, enable the **Gmail, Calendar, Drive, Docs and Sheets APIs** (and **Photos Picker** for receipt photos).
2. Configure the consent screen. While the app is in *Testing*, add your Gmail address as a test user. Scopes: `gmail.modify`, `calendar.events`, `drive.readonly`, `drive.file`, `documents`, `spreadsheets`, `photospicker.mediaitems.readonly`.
3. Create a **Web application** OAuth client with redirect URI `http://localhost:4000/api/auth/google/callback`.
4. In `.env`, set:
   - `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`;
   - `SIFTVANE_INBOX_LIVE=true`;
   - two different random values (`openssl rand -hex 32`) for `SIFTVANE_TOKEN_ENCRYPTION_KEY` and `SIFTVANE_SESSION_SECRET`.
5. Restart, then click **Connect Google** on **Profile**. One consent screen grants every service.

Full read-write Drive and every Photos write or share scope are refused outright. Agents can read Drive but change only files Siftvane created.

## Connect Notion (optional)

Create an internal integration, share one database with it, and set `NOTION_TOKEN` and `NOTION_DATABASE_ID`. Fields are matched to the database's columns by name and type. Without these settings, a rule that records to Notion asks you what to do instead of writing elsewhere.

You can also connect Notion's own MCP server from **Apps**, which gives the agent every Notion tool. See [Connected apps](connected-apps.md).

## Other settings

| Setting | Purpose |
|---|---|
| `SIFTVANE_ASSIST_LOOKBACK_DAYS` | How far back the inbox assistant looks on its first run (default 1 day) |
| `SIFTVANE_MAIL_LOOKBACK_DAYS` | The same for other watching agents (default 14 days) |
| `SIFTVANE_WEB_ORIGIN` | The website's address; app sign-ins return to `<origin>/connect/callback` |
| `SIFTVANE_PUBLIC_URL` | The public API address, for MCP clients of a deployed server |
| `SIFTVANE_OPERATOR_TOKEN` | Lets the command line operate a live mailbox |

Every setting is listed with a comment in `.env.example`.

## Try the demo business

```sh
pnpm demo:business            # adds a fictional shop's profile, rules, knowledge base and agent
pnpm demo:business --remove   # removes exactly what it added
```

Then follow the [demo script](demo.md).
