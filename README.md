# Siftvane

<img src="apps/web/src/app/icon.svg" width="72" height="72" alt="Siftvane logo">

**An email assistant that works the way you do, learns what it doesn't know by asking you, and never acts on a guess.**

Business owners spend hours a day on email that follows patterns they already know: answer the pricing question, log the complaint in a sheet, book the consultation on a Tuesday, forward the pickup to the warehouse. Generic AI assistants either do too little (draft a reply) or too much (act on guesses). Siftvane sits in between.

<img src="docs/images/apps.png" alt="The Apps page: connectable apps from the MCP Registry" width="100%">

## What it does

- **Answers like you.** It learns from the emails you already replied to, your business facts and your plain-language rules, and replies in your style.
- **Asks when it doesn't know, then remembers.** A new kind of request becomes a question to you. Your answer is planned into steps, carried out, and saved as a workflow, so the next similar email is handled without asking.
- **Acts in your apps.** Gmail, Calendar with Google Meet, Sheets, Drive, Notion, plus any app from the public MCP Registry (about 30,000) or your own webhook. The agent learns every tool a connected app offers.
- **Never acts on a guess.** Every reply is fact-checked against your sources, every tool call is checked against the app's own input schema, and anything risky waits for your approval.

## What makes it different

| | Typical AI email assistant | Siftvane |
|---|---|---|
| Unknown request | Guesses an answer | Asks you, then repeats your answer for similar mail |
| Workflows | Hard-coded templates | Learned from your answers and your sent mail; exportable as `SKILL.md` |
| Tools | A fixed integration list | Any MCP app or webhook, discovered and planned from its own schema |
| Safety | Trust the model | Independent fact check, coverage judge, approval limits, audit trail, kill switch |

## How it works

```mermaid
flowchart LR
    A[New email] --> B{Noise?}
    B -- yes --> Z[Skip]
    B -- no --> C[Find similar past cases<br/>BM25 + AI re-rank]
    C --> D[Plan steps<br/>rules, workflows, connected tools]
    D --> E{Covered by<br/>your sources?}
    E -- no --> F[Ask you] --> G[Save your answer<br/>as a workflow]
    E -- yes --> H[Run tools<br/>schema-checked, approval limits]
    G --> H
    H --> I[Write reply<br/>fact-checked]
    I --> J[Send or wait for approval]
```

More in [How it works](docs/how-it-works.md).

## Quick start

```sh
cp .env.example .env          # add an AI provider key (Bedrock, OpenAI, Anthropic, Gemini, Groq or Ollama)
pnpm install --frozen-lockfile
pnpm build
pnpm dev                      # web on http://localhost:3000, API on :4000
```

It starts with a practice mailbox, so you can try everything without connecting Google. Full setup, including Google, Notion and Docker, is in [Setup](docs/setup.md).

## Documentation

| | |
|---|---|
| [Demo script](docs/demo.md) | A 5-minute walkthrough with test emails and what to expect |
| [Features](docs/features.md) | The assistant, rules, knowledge base, owner-taught workflows, skills, recipes |
| [How it works](docs/how-it-works.md) | Architecture, the per-email pipeline, the checks that stop hallucinations |
| [Connected apps](docs/connected-apps.md) | The app directory, sign-in, webhooks, how the agent uses any tool |
| [Setup](docs/setup.md) | Install, Google, AI providers, Notion, environment variables, Docker |
| [MCP and CLI](docs/mcp-and-cli.md) | Use Siftvane from Claude Code, Cursor or any MCP client; Agent Pods; command line |
| [Safety](SAFETY.md) | Every control and where it is enforced |
| [Development](docs/development.md) | Repository layout, tests, scripts |
| [Known limits](docs/limitations.md) | What it does not do yet |

## Built with

TypeScript, Node.js 22, Fastify, Next.js 15, SQLite, the Model Context Protocol SDK, and your choice of AI provider (Amazon Bedrock with `openai.gpt-oss-120b`, used in development). 148 automated tests, including real browser runs.

[MIT License](LICENSE)
