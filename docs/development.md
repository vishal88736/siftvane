# Development

[← Back to README](../README.md)

## Checks

```sh
pnpm typecheck
pnpm build
pnpm test        # unit, integration and headless-browser tests; a local fake AI stands in for the provider
SIFTVANE_INBOX_LIVE=true pnpm workspace:smoke [inbox-id]   # end-to-end check against a real Google account
```

All three of the first commands must pass before a change is finished (see `AGENTS.md`). Tests use injected Google transports and in-process MCP servers, so they never touch a real account or app.

## Repository layout

| Path | What lives there |
|---|---|
| `apps/server/src/platform` | The agent platform: planner (`llmPlanner.ts`), step library (`generic.ts`), step executor and inbox assistant (`programExecutor.ts`), scheduler (`runner.ts`), knowledge base, connected tools (`tools.ts`), app directory (`directory.ts`), skills, recipes |
| `apps/server/src/inbox` | The safety core: missions, policy, approvals, read-back checks, rollback, hash-chained traces, SQLite guards |
| `apps/server/src/mcp` | The MCP server and its tools |
| `apps/server/src/auth`, `mail`, `calendar`, `workspace` | Google sign-in, and the Gmail, Calendar, Drive, Docs, Sheets, Photos and Notion adapters (live and practice) |
| `apps/server/src/handoffs` | Agent Pods and signed handoffs |
| `apps/server/src/sandbox/seed.ts` | The practice mailbox's sample data |
| `apps/web` | The website (Home, Approvals, Apps, Profile, Advanced) |
| `packages/shared` | Types and scanners shared by server and web |
| `scripts` | The command line, kill switch, and the demo business |
| `tests` | All automated tests |

## Rules for contributors

From `AGENTS.md`:

- **No hard-coded scenario playbooks**, domain-specific extraction schemas or keyword routing of user goals. A new kind of request is handled by plans, rules and the owner's answers, not new code.
- **No silent fallbacks:** no rewritten intent, no partial plan presented as complete, no sandbox or template substituted in live mode.
- **Nothing bypasses the Shield:** MCP calls and approvals go through the same checks as planned steps.

## Data

- Runs are written to `traces/` (ignored by git).
- The database is `data/siftvane.db`. Keep it together with its encryption key when moving it.
- Exported skills go to `skills/` (ignored by git).
