# Connected apps

[← Back to README](../README.md)

Siftvane's agent can use any app that offers an MCP server, and any service you can reach with a webhook. Nothing in the code lists or special-cases an app.

<img src="images/apps.png" alt="The Apps page" width="100%">

## The Apps page

Open **Apps** in the sidebar.

- **Suggested for you.** The AI reads your business profile, rules and workflows and names the kinds of apps you would use (for a shop: payments, shipping, accounting, support). Each suggestion lists matching apps from the directory. Built-in services aren't suggested again.
- **Official apps.** Apps whose server runs on the publisher's own domain, for example Notion's at `mcp.notion.com`. The registry verifies who owns each name, so this is a check, not a list someone maintains.
- **All apps.** Every app in the directory with a remote endpoint, about 30,000.
- **Search.** Live search of the whole registry. When you search a company name, that company's own server comes first.

The directory is the official [MCP Registry](https://registry.modelcontextprotocol.io). Siftvane keeps a local index, refreshes it daily, and only updates what changed.

## Connecting

Click **Connect**:

- **Apps with their own sign-in (OAuth).** Siftvane registers itself with the app, then sends you to the app's real sign-in and consent page. You approve there and come back to **Apps**, connected. The flow uses PKCE and a one-time state that expires in 15 minutes and works only once. Tokens are stored encrypted and refreshed automatically.
- **Apps that use API keys.** A key box opens, with a **Get a key** link to the app's website. The key is stored encrypted and never shown again.

A connection can only point to the address the app itself published in the registry. Removing an app also deletes its sign-in.

## Your own tools

Under **Apps → Your tools**:

- **Webhook.** An HTTPS address the agent POSTs JSON to: Zapier, Make, n8n, Power Automate (for Excel), a CRM, or your own API. You name the fields it should fill.
- **MCP server by address.** Any MCP server not in the registry, including one on your own computer.

For each tool you can set an **approval limit**: never ask, always ask, or ask when a named field is above an amount (for example `amount_inr` above 1,000). A limit on a field applies only to tools that have that field.

## How the agent uses a connected app

When an app is connected, the agent asks it for its tool list. Every tool, with its full input structure, is offered to the planner for every email, grouped under the app's name. **What the agent can do with it** on the Apps page shows the same list.

You never name tools. You write rules in plain words:

> When a customer reports a bug on our website, file it on our team board for the ENG team with priority 2 and the label "customer", post a one-line heads-up in #dev on team chat, then reply that we have logged it.

The agent picks the right tool of the right app and fills its inputs from the email. Before anything runs:

- arguments are checked against the tool's schema, with one chance to fix mistakes;
- a tool name that two apps share must be written with its app;
- addresses and links must appear exactly in the email or your sources;
- steps the rule didn't ask for are dropped;
- a step that needs an app you haven't connected becomes a question that names the app.

What the app returns (for example an order's status and tracking number) reaches the reply, so a lookup can be passed on accurately. A failed call is noted, so the reply never claims it happened.

## Tested with the real model

With six apps (an issue tracker, a store, a CRM, a team chat, a second app with a same-named tool, and a refunds webhook with an approval limit), rules written in plain words led to the right call with the right inputs:

- a bug filed with its team, priority and label;
- an order looked up and its real status quoted in the reply;
- a lead saved with nested contact details;
- a ₹5,900 refund held for approval above the ₹1,000 limit;
- a rule naming an unconnected app turned into a question;
- an owner's answer "file it in GitHub" routed to GitHub, not the other tracker.

The automated part of this is in `tests/connected-tools.test.ts` and `tests/app-directory.test.ts`.
