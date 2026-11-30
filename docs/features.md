# Features

[← Back to README](../README.md)

## The inbox assistant

One agent looks after your inbox. You give it one instruction, for example:

> Look after my customer mail: follow my personal rules, answer like I do, and ask me when unsure.

For each new email it skips noise, finds how you handled similar mail, applies your rules, runs the tools the job needs, and replies. It is built for merchants, consultants and small businesses whose email is quotes, orders, deliveries, invoices, disputes and bookings, but nothing in it is specific to one trade.

## What the agent knows about you

| Source | What it is | Where you manage it |
|---|---|---|
| **Email habits** (`behavior.md`) | Which mail you answer, which you ignore, and how you write (greeting, sign-off, length, typical answers). Learned from your sent mail. | Profile, editable, rebuildable |
| **Business profile** | The only facts a reply may state: products, prices, policies, hours, links. | Profile |
| **Personal rules** | Plain-language standing instructions, for example *"When a customer reports a damaged item, refund the full price with the refunds tool and apologise."* Kept separate from `behavior.md`, so rebuilding your habits never changes them. | Profile |
| **Knowledge base** | Every email you answered, every answer you gave the agent, and every workflow it carried out. | Profile, searchable |

## Asks when it doesn't know, then remembers

When your rules, past cases and facts don't settle an email, the agent doesn't guess. It asks you in **Approvals**, in plain words.

Your answer is treated as **steps**, not just text:

1. The agent turns your answer into tool calls ("record it in the Pickups sheet, forward to the warehouse, reply with the hours").
2. It runs them, then writes the reply.
3. It saves the email, your answer and the steps that ran as a **workflow**.

The next email that asks the same kind of thing, even in different words, repeats the workflow without asking. Workflows are also learned from your sent mail: a reply containing a Meet or Zoom link teaches that this kind of request gets a meeting.

## Built-in tools

| Tool | What it does |
|---|---|
| reply | Answers in your style from your sources; fact-checked before it goes out |
| meeting | Checks your calendar, offers a free slot within your rules, books it with a Google Meet link after the sender confirms |
| record | Files the email as a row in Google Sheets or a page in Notion, always with a link to the email |
| label | Applies a Gmail label |
| save_attachments | Saves attachments to a Drive folder |
| reminder | Adds a calendar reminder on a date from the email |
| notify | Forwards the email with a note, only to addresses you wrote yourself |
| ask_owner | Asks you a question in Approvals |

Plus every tool of every app you connect. See [Connected apps](connected-apps.md).

## Approvals and control

- **Autonomy per agent:** ask for approval for everything, act on its own for trusted senders, or act on its own for verified senders.
- **Approval limits per tool:** for example *ask me when `amount` is above 1,000*. The call waits with its exact arguments and runs as shown once you approve.
- **Trusted, VIP and blocked senders**, and per-run limits on emails, calendar changes and tool calls (**Advanced → Rules & Policy**, versioned).
- **Emergency stop:** **Stop all agents** halts everything at once; nothing restarts until you resume it.

## Skills: export what it learned

**Profile → Skills** turns the recorded workflows into `SKILL.md` files, one per kind of situation. Each file holds the trigger, the steps, where each tool argument comes from, your instructions word for word, when to ask you, and redacted examples. Another agent (Claude Code, or any MCP client through `list_skills` and `get_skill`) can load them and work the same way.

## Recipes: run without the AI

An agent that handled a kind of email correctly can be saved as a **recipe** (**Advanced → Recipes**). Code compiles it from the agent's steps, and every value must trace back to an email field, an earlier step, a fixed value or your formula. You backtest it on mail you already have, then switch it on. Matching mail then runs with **zero model calls**, and anything it can't evaluate goes to an agent instead of being guessed.

## The interface

<img src="images/profile.png" alt="Profile page" width="100%">

Home, Approvals, Apps and Profile cover daily use. **Advanced** holds the agent console with live logs, recipes, rules and policy, and every run's step-by-step trace. Night mode is the default; a day mode is one click away.
