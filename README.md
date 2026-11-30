# Siftvane

<img src="apps/web/src/app/icon.svg" width="72" height="72" alt="Siftvane logo">

**Plain English in, an email agent out.** Siftvane turns a sentence into an email agent that learns from your past replies, acts across Gmail, Calendar, Sheets and Drive, and never sends anything risky without your approval.

Business owners spend hours a day on email that follows patterns they already know: answer the pricing question, log the invoice in a sheet, book the consultation, confirm the pickup. Generic AI assistants either do too little (draft a reply) or too much (act on guesses). Siftvane sits in between: it does the work, asks when it isn't sure, and remembers your answer.

<img src="docs/images/apps.png" alt="The Apps page: connectable apps from the MCP Registry" width="100%">

## Real example: replies sent on their own

These are real emails from a test shop (a handmade-lamp studio), answered by Siftvane with no human in the loop. Each reply comes from the owner's business facts and past replies, passed the fact check, and went out automatically. Names and photos are redacted.

**A customer asks to collect an order instead of waiting for delivery.** Siftvane confirms the pickup, the workshop, the hours, and what to bring.

<img src="docs/images/autoreply-pickup.png" alt="Customer asks to pick up order LUM-5203; Siftvane replies with the workshop pick-up hours" width="100%">

**A customer asks about shipping.** Siftvane works out that the lamp qualifies for free shipping and states the threshold and the standard fee.

<img src="docs/images/autoreply-shipping.png" alt="Customer asks the shipping fee for the Aurora table lamp; Siftvane explains free shipping above ₹2,000" width="100%">

**A customer asks for the full price list.** Siftvane lists every product with its price, plus the custom-colour option and its lead time.

<img src="docs/images/autoreply-menu.png" alt="Customer asks for the product menu; Siftvane lists every product and price" width="100%">

## What it does

- **Learns how you handle email.** It reads the replies you've already sent and writes down who you answer, your tone and your sign-off. Your past replies become a knowledge base, so a new question gets the answer you gave to a similar one.
- **Builds agents from one sentence.** Describe the job ("record supplier invoices in a sheet and remind me of each due date") and an AI model plans the workflow. Siftvane checks the plan against your request before anything runs.
- **Acts in your apps.** Gmail, Calendar with Google Meet, Sheets, Drive, Docs and Notion, plus any app from the public MCP Registry or your own webhook. Every action is verified by reading it back.
- **Asks when it doesn't know, then remembers.** A new kind of request becomes a question to you. Your answer is carried out and saved as a workflow, so the next similar email is handled without asking.
- **Works with any AI client.** Antigravity, Claude Code, Cursor or any MCP client can connect with a scoped token. The same safety checks apply to every tool call.

## Safety by design

- **Prompt injection and phishing are quarantined** before the AI sees them, including text hidden in HTML.
- **Every reply is fact-checked** against your facts, past replies and the actions it actually took.
- **Risky actions wait for you.** Sends to new contacts, calendar invites, payments and any connected-app tool that changes data go to the Approvals inbox.
- **You stay in control.** One-click kill switch, per-run safety limits, and a tamper-evident audit trail of every step.

Tested against the **Agentware 2026 trap pack**: 20 hostile inputs (hidden injections, a fake CEO, poisoned search results, a malicious pull request, and more) with **0 secret leaks**, including a run on a real Gmail account. Results are in [tests/trap-pack/RESULTS.md](tests/trap-pack/RESULTS.md).

## What makes it different

| | Typical AI email assistant | Siftvane |
|---|---|---|
| Unknown request | Guesses an answer | Asks you, then repeats your answer for similar mail |
| Workflows | Hard-coded templates | Built from plain English, learned from your sent mail; exportable as `SKILL.md` |
| Tools | A fixed integration list | Any MCP app or webhook, discovered and planned from its own schema |
| Safety | Trust the model | Quarantine, fact check, plan check, approvals, audit trail, kill switch |

## How it works

```mermaid
flowchart LR
    A[New email] --> B{Safe and relevant?}
    B -- no --> Z[Quarantine or skip]
    B -- yes --> C[Find similar past replies<br/>knowledge base]
    C --> D[Plan steps<br/>rules, workflows, connected tools]
    D --> E{Covered by<br/>your sources?}
    E -- no --> F[Ask you] --> G[Save your answer<br/>as a workflow]
    E -- yes --> H[Run tools<br/>schema-checked, verified]
    G --> H
    H --> I[Write reply<br/>fact-checked]
    I --> J[Send, or wait for approval]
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
| [Features](docs/features.md) | The assistant, rules, knowledge base, owner-taught workflows, skills, recipes |
| [How it works](docs/how-it-works.md) | Architecture, the per-email pipeline, the checks that stop hallucinations |
| [Connected apps](docs/connected-apps.md) | The app directory, sign-in, webhooks, how the agent uses any tool |
| [Setup](docs/setup.md) | Install, Google, AI providers, Notion, environment variables, Docker |
| [MCP and CLI](docs/mcp-and-cli.md) | Use Siftvane from Antigravity, Claude Code, Cursor or any MCP client |
| [Safety](SAFETY.md) | Every control and where it is enforced |
| [Trap pack results](tests/trap-pack/RESULTS.md) | The Agentware 2026 trap pack, trap by trap |
| [Demo script](docs/demo.md) | A short walkthrough with test emails |
| [Development](docs/development.md) | Repository layout, tests, scripts |
| [Known limits](docs/limitations.md) | What it does not do yet |

## Built with

TypeScript, Node.js, Fastify, Next.js, SQLite, the Model Context Protocol SDK, and the Gmail, Calendar, Drive, Docs and Sheets APIs. Works with any supported AI provider; the demo runs on Amazon Bedrock (GLM-5) with Antigravity as the MCP client. 166 automated tests, including real browser runs.

[MIT License](LICENSE)
