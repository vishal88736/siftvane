# Demo script

A 5-minute walkthrough that shows the four ideas behind Siftvane: it answers like you, asks when it doesn't know, remembers your answer as a workflow, and acts in your apps without guessing.

[← Back to README](../README.md)

## Before you start (5 minutes, once)

1. Run Siftvane with an AI provider and a connected Google account ([Setup](setup.md)).
2. Load the demo business, a fictional lamp shop called Lumora Home Studio. It adds a business profile, personal rules, a small knowledge base and an agent that only reads mail whose subject contains "Lumora":

   ```sh
   pnpm demo:business            # stop `pnpm dev` first; `pnpm demo:business --remove` undoes it
   pnpm dev
   ```

3. Keep a second email account ready to send test mail from.
4. Open http://localhost:3000 next to that account's mailbox.

## The walkthrough

| # | What to say | What to do | What the audience sees |
|---|---|---|---|
| 1 | "It answers from what the owner already knows." | Send: subject **Lumora: delivery to Chennai**, body *How long does delivery to Chennai take?* | Within about a minute, a reply that uses the shipping times from the business profile, in the owner's style. |
| 2 | "It never makes things up." | Send: **Lumora: cash on delivery?**, body *Can I pay cash on delivery for the Dune floor lamp?* | If the facts settle it, a correct reply. If not, a question appears in **Approvals** instead of a guessed answer. |
| 3 | "When it doesn't know, it asks, and then it remembers." | Send: **Lumora: can I collect it?**, body *Can I pick up order LUM-5120 from your workshop on Saturday?* Then in **Approvals**, answer: *Record it in the Sheet "Pickups" with the order number and day. Forward the email to the warehouse at (an address you control). Reply that pickups are Monday to Saturday, 11 AM to 5 PM.* | The agent records the row, forwards the email, and replies, all from your answer. |
| 4 | "The next similar email needs no question." | Send: **Lumora: skip the courier?**, body *Instead of shipping, could I come and get order LUM-5203 myself?* | No question this time. Same three steps, with the new order number. The log says *remembered workflow*. |
| 5 | "Rules can book meetings." | Add a personal rule on **Profile**: *Consultation requests: offer a 30-minute Google Meet on Tuesday or Wednesday between 4 and 6 PM.* Send: **Lumora: lighting consultation**, body *Could we set up a session next week?* Reply *Yes, that works* to the offer. | A slot offer that is really free in your calendar, then a Calendar event with a Google Meet link, the invite, and a confirmation. |
| 6 | "It works with any app." | Open **Apps**. Show **Suggested for you** (picked from the business profile), search *Notion*, click **Connect**. | Notion's own sign-in page. After approval, **What the agent can do with it** lists every Notion tool. |
| 7 | "Everything it learned is portable." | On **Profile → Skills**, click **Generate skills**. | `SKILL.md` files that another agent (for example Claude Code) can load to work the same way. |

## Talking points

- **No hard-coded workflows.** Every step above came from the business profile, a plain-language rule, or the owner's answer.
- **Grounded actions.** A tool that changes something runs only when a rule, the owner's steps or a remembered workflow asks for it. An app that isn't connected is named in a question; the agent doesn't substitute another tool.
- **Checked by a second model.** Replies are fact-checked statement by statement, and planned steps are compared with the owner's words. Unrequested steps are dropped.
- **The owner stays in control.** Approval limits per tool (for example *ask me for refunds above ₹1,000*), an approval inbox, a kill switch, and a tamper-evident trace of every run.

## If something goes off-script

- **No reply after a minute:** open **Advanced → Agents & Activity** and read the live log. It says what the agent decided and why.
- **A question you didn't expect:** that is the agent declining to guess. Answer it; that answer is now part of its knowledge.
- **Forward waiting in Approvals:** forwards to an address that isn't on your trusted list wait for approval. Add it under **Advanced → Rules & Policy** to send automatically.
