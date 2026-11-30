# MCP and command line

[← Back to README](../README.md)

## Use Siftvane from any AI tool

Siftvane exposes one Streamable HTTP MCP endpoint, `http://localhost:4000/mcp` locally. For a deployment, set `SIFTVANE_PUBLIC_URL` to the public API address.

1. On **Profile → Advanced**, create a scoped MCP token with only the permissions the client needs.
2. In your client, set the header `Authorization: Bearer YOUR_TOKEN`.

For example, in Antigravity:

```sh
agy mcp add --header "Authorization: Bearer YOUR_TOKEN" siftvane-mail http://localhost:4000/mcp
```

Stdio-only clients can use `pnpm --silent siftvane-mcp` as a bridge, with `SIFTVANE_API_URL` and `SIFTVANE_MCP_TOKEN` set.

**What a client can do:**
- call the Gmail, Calendar, Drive, Docs, Sheets and Photos tools directly;
- create a scheduled agent by sending a program of operations with the original request to `provision_and_run_agent`;
- read the owner's learned skills with `list_skills` and `get_skill`.

**Shared guards:** every call passes the same checks as the website: token scopes, approvals, the kill switch and the trace. `send_message` returns verified Gmail IDs; `get_run_trace` reports approvals and delivery.

A scheduled program keeps running with the client closed. Steps that need new model decisions on every run need the client, or Siftvane's own AI provider.

## Agent Pods: agents handing work to each other

A Pod is a group of agent inboxes (the practice mailbox ships with `triage` and `executor`). One inbox's agent can hand a case to another with `handoff_to_agent_inbox`, passing a summary, structured data and attachments it was allowed to read. Every handoff is HMAC-signed and journaled:

- only the inbox the email was addressed to can start a case thread, and after that only whoever currently holds it;
- an attachment can travel only if the sender received it or was handed it in the same thread;
- a hop budget and A → B → A → B detection pause runaway threads;
- handoff headers on outside email are treated as forgeries and quarantined.

Pod tokens are minted on **Profile → Advanced → Agent inboxes**. Each hop is replayed step by step under **Advanced → Runs & traces**.

## Command line

```sh
pnpm agent create "Every morning, list my unread urgent emails in a sheet"
pnpm agent agents                 # list agents
pnpm agent watch                  # stream live events
pnpm agent halt "reason"          # emergency stop; resume with: pnpm agent resume "reason"
pnpm agent rollback <run_id>      # undo what a run created or changed
pnpm agent verify-trace traces/<run_id>.json
pnpm kill / pnpm resume           # the kill switch, from a terminal
```

Set `SIFTVANE_OPERATOR_TOKEN` on the server and the command line to operate a live mailbox.
