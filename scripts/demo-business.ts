/**
 * Demo business for trying the inbox assistant on a real Gmail account (stop `pnpm dev` first: one process runs agents).
 *
 *   pnpm demo:business [inbox-id]            set up: business profile, demo personal rules, demo knowledge base, demo agent
 *   pnpm demo:business [inbox-id] --remove   remove exactly what the setup added (your own rules and entries are kept)
 *
 * The demo agent only reads email whose subject contains "Lumora", so the rest of the mailbox is left alone.
 * "Lumora Home Studio" is fictional; every address and number here is a placeholder.
 */
import { createSiftvaneApp } from '../apps/server/src/app.js';
import { planFromProgram } from '../apps/server/src/platform/planner.js';

const demoDomain = 'lumora-demo.example';
const agentName = 'Lumora inbox assistant (demo)';

const businessProfile = `Business: Lumora Home Studio — handmade ceramic table lamps, floor lamps and home decor, made in Pune and shipped across India.
Products (prices include GST): Aurora table lamp ₹2,400; Dune floor lamp ₹5,900; Pebble bedside lamp ₹1,650; replacement linen shade ₹650; ceramic vase set ₹1,200.
Bulbs: every lamp has a standard E27 holder; use an LED bulb of up to 12 W. Bulbs are not included.
Shipping: free above ₹2,000, otherwise ₹99. Orders are dispatched within 2 business days. Delivery takes 2–3 business days to metro cities (Mumbai, Delhi, Bengaluru, Chennai, Hyderabad, Kolkata) and 4–6 business days elsewhere in India. Carriers: Delhivery and Blue Dart; a tracking link is emailed at dispatch. No international shipping yet.
Returns: within 14 days of delivery, unused and in the original packaging. Refunds reach the original payment method 5–7 business days after the return arrives.
Damaged on arrival: free replacement when reported within 14 days of delivery with the order number and a photo of the damage; the replacement is dispatched within 2 business days.
Warranty: 1 year on electrical parts (wiring, switch, holder).
Payment: UPI, credit and debit cards, net banking. Cash on delivery is not available, because the courier has to be paid in cash upfront.
Cancellations: free before dispatch.
Invoices: a GST invoice is emailed with every order.
Custom colours: available on the Aurora lamp for ₹300 extra; adds 5 business days.
Supplier payments: supplier invoices are paid by bank transfer within 30 days of receipt.
Support: Monday–Saturday, 10:00–18:00 IST, support@${demoDomain}.`;

const rules = [
  { title: 'Demo: Client disputes', instruction: 'When a customer reports a damaged, wrong or missing item, first verify that it is a genuine dispute (an order number ' +
    'starting with LUM- and a clear description of the problem) and that it is feasible (reported within 14 days of delivery). If both hold, record it in the ' +
    'Google Sheet "Client disputes" with order number, customer, issue, delivery date and requested resolution, then reply with an apology and the next step ' +
    'from the business profile. If either check fails, ask me before replying.' },
  { title: 'Demo: Shipment exceptions', instruction: 'When a carrier or customer reports a delayed, lost or undeliverable shipment, record it in the Google ' +
    'Sheet "Shipment exceptions" with order number, tracking (AWB) number, carrier, issue and new expected date. Reply to customers with the next step; reply ' +
    'to carriers with a short acknowledgement confirming the new delivery date.' },
  { title: 'Demo: Supplier quotes', instruction: 'When a supplier sends a quotation, record it in the Google Sheet "Supplier quotes" with supplier, item, ' +
    'quantity, unit price, total and validity. Reply thanking them and saying I will confirm after review; never accept or commit to a quote. If the total is ' +
    'above ₹50,000, ask me before replying.' },
  { title: 'Demo: Supplier invoices', instruction: 'When a supplier sends an invoice, record it in the Google Sheet "Payables" with vendor, invoice number, ' +
    'amount, invoice date and due date, then acknowledge receipt and mention our 30-day payment terms. If the amount or the due date is missing, ask me.' },
  { title: 'Demo: Customer complaints', instruction: 'List every customer complaint (about a product, delivery or service) in my Google Sheet ' +
    '"Complaints" with the reference link to the email, the customer, the order number if given, and the issue. Then reply with an apology and the ' +
    'next step from the business profile.' },
  { title: 'Demo: Wholesale and custom orders', instruction: 'Any request for a bulk, wholesale, corporate or hotel order (10 or more units) or for custom ' +
    'branding needs my decision: ask me what to reply.' },
];

/** Past emails and the owner's replies, in the owner's own style. */
const sign = '\n\nBest regards,\nSreenivas Tatuskar';
const history: Array<[string, string, string, string]> = [
  ['ananya', 'Delivery time to Bengaluru', 'Hi, how long will the Aurora table lamp take to reach Bengaluru?',
    'Dear Ananya,\n\nThank you for your interest. Orders are dispatched within 2 business days and reach Bengaluru in 2–3 business days. You will receive a Delhivery or Blue Dart tracking link by email when it ships.'],
  ['rohit', 'Shipping to Kolhapur', 'Do you deliver to Kolhapur? How many days does it take?',
    'Dear Rohit,\n\nYes, we deliver across India. Orders are dispatched within 2 business days and reach Kolhapur in 4–6 business days, with a tracking link emailed at dispatch.'],
  ['fatima', 'Shipping to Dubai', 'Can you ship a floor lamp to Dubai?',
    'Dear Fatima,\n\nThank you for asking. We do not ship internationally yet; we currently deliver only within India.'],
  ['kavya', 'Return a lamp', 'The Pebble lamp is too small for my table. Can I return it?',
    'Dear Kavya,\n\nOf course. Returns are accepted within 14 days of delivery if the lamp is unused and in its original packaging. Your refund reaches the original payment method 5–7 business days after we receive it.'],
  ['arjun', 'Order LUM-1187 arrived damaged', 'My order LUM-1187 was delivered yesterday and the shade is torn.',
    'Dear Arjun,\n\nI am sorry the shade arrived torn. Please reply with a photo of the damage; we will send a free replacement within 2 business days.'],
  ['meera', 'Which bulb to use', 'Which bulb should I buy for the Dune floor lamp?',
    'Dear Meera,\n\nAll our lamps have a standard E27 holder. Please use an LED bulb of up to 12 W; bulbs are not included.'],
  ['sanjay', 'Cash on delivery', 'Is cash on delivery available?',
    'Dear Sanjay,\n\nCash on delivery is not available, because our courier has to be paid in cash upfront. You can pay by UPI, credit or debit card, or net banking.'],
  ['neeraj', 'GST invoice copy', 'Can you send me the GST invoice for order LUM-1120 again?',
    'Dear Neeraj,\n\nCertainly. A GST invoice is emailed with every order; I will resend the invoice for LUM-1120 to this address today.'],
  ['priya', 'Cancel my order', 'I placed order LUM-1203 an hour ago. Can I cancel it?',
    'Dear Priya,\n\nYes. Cancellation is free before dispatch, so I have cancelled LUM-1203 and the refund will reach your original payment method in 5–7 business days.'],
  ['ishaan', 'Custom colour', 'Can I get the Aurora lamp in deep green?',
    'Dear Ishaan,\n\nYes, custom colours are available on the Aurora lamp for ₹300 extra; it adds 5 business days before dispatch.'],
  ['lakshmi', 'Where is my order?', 'I ordered LUM-1166 five days ago and have not received it.',
    'Dear Lakshmi,\n\nThank you for your patience. I am checking LUM-1166 with the carrier and will share the latest tracking status with you today.'],
  ['vikram', 'Switch stopped working', 'The switch on my lamp stopped working after six months.',
    'Dear Vikram,\n\nI am sorry about that. Electrical parts carry a 1-year warranty; please reply with your order number and a photo, and we will send a free replacement part.'],
  ['accounts.clayworks', 'Payment status for invoice CW-332', 'Could you confirm when invoice CW-332 will be paid?',
    'Dear Clayworks team,\n\nThank you for the reminder. We pay supplier invoices by bank transfer within 30 days of receipt; CW-332 is scheduled within that period.'],
  ['ops.swiftship', 'Delivery attempt failed for LUM-1150', 'Delivery of LUM-1150 failed because the customer was unavailable.',
    'Dear SwiftShip team,\n\nThank you for letting us know. Please reattempt delivery tomorrow; I have asked the customer to be available.'],
  ['tanvi', 'Replacement shade', 'How much is a replacement linen shade?',
    'Dear Tanvi,\n\nA replacement linen shade costs ₹650, and shipping is free on orders above ₹2,000.'],
];

async function main() {
  const remove = process.argv.includes('--remove');
  const explicit = process.argv.slice(2).find((value) => !value.startsWith('--'));
  const runtime = await createSiftvaneApp();
  try {
    const inboxId = explicit ?? runtime.accounts.activeInboxIds()[0];
    const connection = inboxId ? runtime.accounts.connection(inboxId) : undefined;
    if (!connection || connection.status !== 'active') throw new Error('No active Google connection. Connect Google on Profile first.');
    const { platform } = runtime;
    const sqlite = runtime.inbox.store.sqlite;
    const own = platform.personalRules(inboxId).filter((rule) => !rule.title.startsWith('Demo: '));
    if (remove) {
      platform.setPersonalRules(inboxId, own);
      if (platform.businessProfile(inboxId).text.startsWith('Business: Lumora Home Studio')) platform.setBusinessProfile(inboxId, '');
      const entries = Number(sqlite.prepare('DELETE FROM knowledge_entries WHERE inbox_id=? AND sender LIKE ?').run(inboxId, '%@' + demoDomain).changes);
      const agents = Number(sqlite.prepare("UPDATE user_agents SET status='archived', next_run_at=NULL WHERE inbox_id=? AND name IN (?, ?) AND status!='archived'")
        .run(inboxId, agentName, agentName.replace(' (demo)', '')).changes);
      console.log(`Removed the demo from ${connection.email}: ${entries} knowledge entries, demo rules, demo business profile, ${agents} demo agent(s).`);
      return;
    }
    if (!platform.businessProfile(inboxId).text) platform.setBusinessProfile(inboxId, businessProfile);
    else console.log('A business profile already exists; it was left unchanged.');
    platform.setPersonalRules(inboxId, [...own, ...rules]);
    const added = platform.knowledge.ingest(inboxId, 'history', history.map(([name, subject, asked, reply]) => ({
      from: `${name}@${demoDomain}`, subject, asked, reply: reply + sign })));
    const existing = sqlite.prepare("SELECT id FROM user_agents WHERE inbox_id=? AND name=? AND status!='archived'").get(inboxId, agentName);
    if (!existing) {
      const instruction = 'Look after customer, supplier and carrier email for Lumora Home Studio whose subject contains "Lumora": follow my personal ' +
        'rules, answer the way I do from my knowledge base and business profile, and ask me when you are not sure.';
      const compiled = planFromProgram({ name: agentName, scheduleMode: 'continuous', reasoning: 'Demo: triage Lumora email with the inbox assistant.',
        program: [
          { id: 'mail', op: 'mail.search', keywords: [], subject_contains: 'Lumora', include_attachments: false, limit: 25 },
          { id: 'assist', op: 'inbox.assist', from: 'mail' },
        ] }, instruction, 'llm-planner');
      platform.createAgent({ userId: connection.user_id, inboxId, name: agentName, goal: instruction, sourceCli: 'web',
        services: ['gmail', 'calendar', 'sheets', 'drive'], plan: compiled.plan, scheduleMode: 'continuous', intervalSeconds: 60, autonomyMode: 'approval' });
    }
    console.log(`Demo ready on ${connection.email}: business profile, ${rules.length} demo rules (your own ${own.length} kept), ${added} new knowledge ` +
      `entries (${platform.knowledge.counts(inboxId).total} total), agent "${agentName}" ${existing ? 'already present' : 'created'} (checks every minute).`);
  } finally {
    await runtime.close();
  }
}

void main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
