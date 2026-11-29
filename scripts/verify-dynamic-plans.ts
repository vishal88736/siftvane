import assert from 'node:assert/strict';
import { nextMeetingSlot } from '../apps/server/src/calendar/scheduling.js';
import { repairProgram } from '../apps/server/src/platform/generic.js';
import { meetingIntent } from '../apps/server/src/platform/programExecutor.js';

const mail = { id: 'mail', op: 'mail.search' };
const photos = { id: 'photos', op: 'photos.extract' };

function checkPlan(label: string, instruction: string, steps: Array<{ op: string; id: string } & Record<string, unknown>>) {
  const repaired = repairProgram(steps, instruction);
  assert.deepEqual(repaired.issues, []);
  assert.deepEqual(repaired.steps.map((step) => step.op), steps.map((step) => step.op));
  console.log(`PASS ${label} — ${repaired.steps.map((step) => step.op).join(' -> ')} (0 repair issues)`);
}

checkPlan('A', 'When someone emails asking to sync up, check my calendar and propose a free time', [
  mail, { id: 'meet', op: 'calendar.schedule_meetings', from: 'mail' },
]);
checkPlan('B', 'Read the receipts I snapped and track them in an Expenses sheet', [
  photos, { id: 'rows', op: 'sheets.append', from: 'photos', title: 'Expenses', columns: ['Date', 'Total'] },
]);
checkPlan('C', 'Watch my inbox for incoming bills, keep a running Bills sheet updated, and maintain a monthly summary doc', [
  mail, { id: 'fields', op: 'extract', from: 'mail', fields: ['Vendor', 'Amount'] },
  { id: 'rows', op: 'sheets.append', from: 'fields', title: 'Bills', columns: ['Vendor', 'Amount'] },
  { id: 'summary', op: 'docs.write', from: 'rows', title: 'Bills Summary', heading: 'This month', content: '{{rows}}' },
]);

const after = Date.parse('2026-12-07T00:00:00Z');
const through = Date.parse('2026-12-20T00:00:00Z');
const exact = nextMeetingSlot({ weekday: 4, time: '15:15', minutes: 45 }, {
  timeZone: 'Asia/Kolkata', busy: [{ id: 'busy', start: '2026-12-10T09:45:00Z', end: '2026-12-10T10:30:00Z' }],
}, after, through);
assert.equal(exact?.start, '2026-12-17T09:45:00.000Z');
assert.equal(exact.end, '2026-12-17T10:30:00.000Z');
console.log(`PASS D — Thursday 15:15 IST, 45 minutes, first Thursday busy -> ${exact.start} to ${exact.end}`);

const intent = meetingIntent.parse({ status: 'request', minutes: 45,
  windows: [{ weekday: 4, start: '14:00', end: '17:00' }, { weekday: 2, start: '14:00', end: '17:00' }],
});
const windowed = (end: string) => nextMeetingSlot({ windows: intent.windows!, minutes: intent.minutes! },
  { timeZone: 'Asia/Kolkata', busy: [{ id: 'tuesday', start: '2026-12-08T08:30:00Z', end }] }, after, through);
const partial = windowed('2026-12-08T09:30:00Z');
const full = windowed('2026-12-08T11:30:00Z');
assert.equal(partial?.start, '2026-12-08T09:30:00.000Z');
assert.equal(partial.end, '2026-12-08T10:15:00.000Z');
assert.equal(full?.start, '2026-12-10T08:30:00.000Z');
assert.equal(full.end, '2026-12-10T09:15:00.000Z');
console.log(`PASS E — Tue/Thu 14:00–17:00 IST, 45 minutes -> ${partial.start} (Tuesday partly busy), ${full.start} (Tuesday fully busy)`);
