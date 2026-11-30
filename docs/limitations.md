# Known limits

[← Back to README](../README.md)

## Scope

- **Gmail only.** Outlook, Microsoft 365 and IMAP mailboxes aren't supported.
- **Google Calendar only** for meeting offers and bookings.
- **Remote MCP apps only** in the directory. Apps that publish only a local, command-line server aren't listed. Apps without a web-based connection (for example some couriers) can still be reached through a webhook, for example via Zapier or n8n.
- **Some apps need a key.** An app without a sign-in Siftvane can use asks for a key from its website.
- **The inbox assistant is the agent that uses connected apps.** Other agent types (scheduled reports, one-off tasks) use the built-in Google steps.

## AI behaviour

- **Reply wording varies between runs.** Tool calls are checked by code, but the reply is written by the model. When a draft adds a promise your sources don't give (for example "within a few business days"), the fact check stops it; after two rewrites the agent asks you instead.
- **Model size matters.** Small models misjudge rules and invent facts more often. Reasoning models (for example `openai.gpt-oss-120b` on Bedrock) are reliable at rules, comparisons and fact checks. Small local models (7B) sometimes return broken plans; Siftvane retries or rejects them, and outbound actions still wait for approval.

## Google

- **Quota.** Gmail limits requests per user per minute. Siftvane paces requests and pauses when the quota is used up, so runs take longer instead of failing. A run fails with `GOOGLE_RATE_LIMIT` only if the quota stays exhausted for about a minute.
- **Testing-mode tokens expire.** Google refresh tokens for apps in *Testing* expire after about seven days; use **Reconnect Google** when asked.
- **Sent mail can't be recalled.** Rollback undoes calendar changes and files Siftvane created, not delivered email.
