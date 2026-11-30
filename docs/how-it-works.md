# How it works

[← Back to README](../README.md)

## Architecture

Siftvane is split into three layers. The rule is simple: the AI decides, Siftvane does, and a separate layer checks everything before it happens.

```mermaid
flowchart TB
    subgraph Brain
        P[Planner<br/>AI you choose]
        V[Verifier<br/>a second model call]
    end
    subgraph Hands
        G[Gmail, Calendar, Drive,<br/>Docs, Sheets, Photos]
        N[Notion]
        X[Connected apps<br/>MCP servers, webhooks]
    end
    subgraph Shield
        S[Scopes and sender checks<br/>injection and secret scanning<br/>approvals and limits<br/>kill switch<br/>hash-chained trace]
    end
    P --> S --> G & N & X
    V --> S
```

- **Brain.** The AI composes plans from registered operations and tools. It returns data (a plan, a draft, a verdict), never actions.
- **Hands.** Reusable operations for Google services, Notion and any connected app. Every write is read back to confirm it happened.
- **Shield.** Every step, whether planned by the agent or called directly over MCP, passes the same checks. See [Safety](../SAFETY.md).

There are no hard-coded scenario playbooks or keyword routing. A new kind of business needs new rules, not new code.

## The life of one email

```mermaid
sequenceDiagram
    participant E as Email
    participant A as Assistant
    participant K as Knowledge base
    participant O as Owner
    participant T as Tools
    E->>A: arrives
    A->>A: noise check (automated senders skip the AI)
    A->>K: similar past cases (BM25, then AI re-rank)
    A->>A: plan: rule, workflow, tools (checked against each tool's schema)
    alt sources do not settle it
        A->>O: question in Approvals
        O->>A: steps in plain words
        A->>K: saved as a workflow
    end
    A->>T: run tools (approval limits, read-back)
    A->>A: write reply, fact-check every statement
    A->>E: reply (or wait for approval)
```

## The checks that stop guessing

Each check is a separate step, so one model slip doesn't reach your customer.

| Check | What it catches |
|---|---|
| **Grounding** | A tool that changes something runs only when a rule, your steps or a remembered workflow asks for it. Otherwise you are asked. |
| **Coverage judge** | A second model call decides whether your sources actually settle the email. Knowing that you usually reply isn't enough; a commitment needs your recorded decision. |
| **Schema check** | Planned arguments are checked against the tool's own published input structure: required fields, types, allowed values, nested objects. The model gets one chance to fix mistakes; steps still wrong are skipped. |
| **Copy check** | Every email address and link in a tool's arguments must appear exactly in the email or your sources. Near misses (`pri@…` for `priya@…`) are caught. |
| **Step check** | A second model compares each planned step with your rule or your words. Steps nobody asked for are dropped. |
| **Fact check** | The draft reply is split into statements. Facts must match your sources; "it has been done" must match an action that really completed; statements rejected once stay rejected in other wording. |
| **Meeting check** | The model reads the offer back as a date, time and length; code compares those values with the slot actually held in your calendar. |

## Data

- **SQLite** (`data/siftvane.db`) holds agents, rules, the knowledge base, approvals, logs and traces. Append-only tables are protected by database triggers.
- **Secrets** (Google tokens, app keys, app sign-ins) are encrypted with AES-256-GCM.
- **Traces** of every run are hash-chained, so a one-byte edit is detectable.
