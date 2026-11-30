import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createSiftvaneApp } from '../apps/server/src/app.js';
import { GoogleCalendar } from '../apps/server/src/calendar/google.js';
import { nextMeetingSlot } from '../apps/server/src/calendar/scheduling.js';
import { meetingIntent } from '../apps/server/src/platform/programExecutor.js';
import { genericStepScopes, repairProgram } from '../apps/server/src/platform/generic.js';
import { fakeModel } from './support/fakeModel.js';

it.each([false, true])('uses behavior and calendar availability, then checks for new conflicts at approval (conflict=%s)', async (conflict) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'siftvane-meeting-'));
  const model = await fakeModel({
    name: 'Meeting scheduling', reasoning: 'Find meeting requests and handle them against the calendar.', schedule_mode: 'one_shot',
    program: [
      { id: 'mail', op: 'mail.search', keywords: ['availability request'], from_contains: 'maya@meeting-test.example' },
      { id: 'meetings', op: 'calendar.schedule_meetings', from: 'mail' },
    ],
  }, (prompt) => {
    if (prompt.startsWith('Write the reply')) {
      expect(prompt).toContain('Mandatory verified meeting facts');
      return { reply: 'Maya, does Monday, December 21, 2026 at 12:00 PM UTC work for 30 minutes?' };
    }
    if (!prompt.startsWith('Interpret this meeting email')) return { reasoning: 'Done', done: true };
    if (prompt.includes('Yes, that exact time works.')) return { status: 'confirmed' };
    expect(prompt).toContain('I am generally available on Monday at 12 p.m.');
    return { status: 'request', weekday: 1, time: '12:00' };
  });
  const runtime = await createSiftvaneApp({ databasePath: ':memory:', agent: model.agent, config: {
    inboxLive: false, tracesDir: path.join(dir, 'traces'), mailAttachmentsDir: path.join(dir, 'attachments'),
  } });
  const { app, inbox, platform, missions } = runtime;
  const source = 'maya@meeting-test.example';
  const calendar = () => inbox.store.entities<{ id: string }>('sandbox', 'calendar');
  const hold = (id: string, start: string, end: string) => inbox.store.setEntity('sandbox', 'calendar', id,
    { id, title: 'Already busy', start, end, kind: 'event', guests: [], flexible: false });
  const approve = (id: string) => app.inject({ method: 'POST', url: '/api/inbox/approvals/' + id, payload: { approve: true } });
  const waitForRun = async (id: string, previous?: string | null) => {
    await expect.poll(() => {
      const agent = platform.agent(id);
      return Boolean(agent?.state.last_run_id && agent.state.last_run_id !== previous && !agent.state.running_run_id);
    }).toBe(true);
    return platform.agent(id)!;
  };
  try {
    hold('next-monday-busy', '2026-12-14T11:30:00.000Z', '2026-12-14T12:30:00.000Z');
    expect((await app.inject({ method: 'PUT', url: '/api/inbox/platform/behavior',
      payload: { markdown: 'I am generally available on Monday at 12 p.m.' } })).statusCode).toBe(200);
    const incoming = await app.inject({ method: 'POST', url: '/api/inbox/platform/sandbox/messages',
      payload: { from: source, subject: 'Availability request', text: 'Could we schedule a meeting?' } });
    expect(incoming.statusCode).toBe(200);
    const first = incoming.json();
    const created = await app.inject({ method: 'POST', url: '/api/inbox/platform/agents',
      payload: { instruction: `Schedule meetings from ${source} using my behavior file and Google Calendar.` } });
    expect(created.statusCode).toBe(200);
    const id = created.json().agent_id;
    const agent = await waitForRun(id);
    expect(agent.schedule_mode).toBe('continuous');
    const [offer] = inbox.store.meetingApprovals('sandbox');
    expect(offer).toMatchObject({ status: 'PENDING', proposed_action: { playbook: 'meeting_offer',
      meetingOffer: { start: '2026-12-21T12:00:00.000Z', end: '2026-12-21T12:30:00.000Z' },
      after: { text: expect.stringContaining('December 21, 2026 at 12:00 PM UTC') },
    } });
    expect(offer.proposed_action.after?.text).toContain('Maya, does Monday');
    expect(inbox.store.entities('sandbox', 'send')).toHaveLength(0);
    expect((await approve(offer.approval_id)).json().approval.status).toBe('APPROVED');
    expect(inbox.store.entities('sandbox', 'send')).toHaveLength(1);
    expect(inbox.store.meetingApprovals('sandbox')).toHaveLength(1);

    // A terse acceptance must be found in the tracked thread even without search keywords.
    inbox.store.sqlite.prepare("INSERT INTO inbox_sandbox_messages VALUES (?, 'workspace', ?)").run('meeting-confirmation', JSON.stringify({
      id: 'meeting-confirmation', threadId: first.message_id, from: source, subject: 'Re: A time', text: 'Yes, that exact time works.',
      receivedAt: '2026-12-07T12:15:00.000Z', labels: ['INBOX'], verifiedSender: true,
    }));
    platform.updateAgentIfStatus(id, 'active', () => ({ next_run_at: new Date().toISOString() }));
    await missions.tick();
    const second = await waitForRun(id, agent.state.last_run_id);
    const [booking] = inbox.store.meetingApprovals('sandbox');
    expect(booking).toMatchObject({ status: 'PENDING', proposed_action: { playbook: 'meeting_booking', notifyCalendarGuests: true,
      after: { start: '2026-12-21T12:00:00.000Z', end: '2026-12-21T12:30:00.000Z', guests: [source], kind: 'meeting' },
    } });
    const eventId = booking.proposed_action.target;
    expect(calendar().some((event) => event.id === eventId)).toBe(false);
    if (conflict) hold('new-conflict', '2026-12-21T12:15:00.000Z', '2026-12-21T12:45:00.000Z');
    const decision = (await approve(booking.approval_id)).json();
    expect(decision.approval.status).toBe(conflict ? 'FAILED' : 'APPROVED');
    expect(decision.run.error).toBe(conflict ? 'CALENDAR_COLLISION' : null);
    expect(calendar().some((event) => event.id === eventId)).toBe(!conflict);

    platform.updateAgentIfStatus(id, 'active', () => ({ next_run_at: new Date().toISOString() }));
    await missions.tick();
    await waitForRun(id, second.state.last_run_id);
    expect(inbox.store.meetingApprovals('sandbox')).toHaveLength(2);
  } finally {
    await runtime.close();
    await model.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('keeps a requested Google Meet link on a planned calendar event', () => {
  const { steps, issues } = repairProgram([{ id: 'meet', op: 'calendar.create_event', title: 'Design review', start: '2026-12-02T11:00:00Z',
    end: '2026-12-02T11:30:00Z', meet: true }], 'Set up a design review with a Google Meet link on 2 December at 11:00 UTC.');
  expect(issues).toEqual([]);
  expect(steps[0]).toMatchObject({ op: 'calendar.create_event', meet: true, guests: [] });
  expect(repairProgram([{ id: 'plain', op: 'calendar.create_event', title: 'Focus', start: '2026-12-02T11:00:00Z', end: '2026-12-02T12:00:00Z' }],
    'Block focus time.').steps[0]).toMatchObject({ meet: false });
});

it('reads paginated Google Calendar busy blocks with the calendar time zone and sends invitation updates on managed event writes', async () => {
  const calls: Array<{ url: URL; init: RequestInit | undefined }> = [];
  const calendar = new GoogleCalendar(async () => '', 'primary', () => {}, async (input, init) => {
    const url = new URL(input);
    calls.push({ url, init });
    if (init?.method === 'POST') return new Response('{}');
    if (url.searchParams.has('pageToken')) return Response.json({
      timeZone: 'America/New_York',
      items: [{ id: 'declined', attendees: [{ self: true, responseStatus: 'declined' }],
        start: { dateTime: '2026-03-09T16:00:00Z' }, end: { dateTime: '2026-03-09T17:00:00Z' } }],
    });
    return Response.json({ timeZone: 'America/New_York', nextPageToken: 'next', items: [
      { id: 'all-day', start: { date: '2026-03-02' }, end: { date: '2026-03-03' } },
      { id: 'free', transparency: 'transparent', start: { date: '2026-03-09' }, end: { date: '2026-03-10' } },
    ] });
  });
  const start = '2026-03-01T00:00:00Z';
  const end = '2026-03-20T00:00:00Z';
  const available = await calendar.availability(start, end);
  expect(available).toEqual({ timeZone: 'America/New_York', busy: [
    { id: 'all-day', start: '2026-03-02T05:00:00.000Z', end: '2026-03-03T05:00:00.000Z' },
  ] });
  const slot = nextMeetingSlot({ weekday: 1, time: '12:00', minutes: 30 }, available, Date.parse(start), Date.parse(end))!;
  expect(slot.start).toBe('2026-03-09T16:00:00.000Z');
  const id = '4bad0123';
  await calendar.write(id, null, { id, title: 'Meeting', start: slot.start, end: slot.end, guests: ['maya@example.com'],
    kind: 'meeting', flexible: false }, new AbortController().signal, true);
  expect(calls[0].url.searchParams.get('singleEvents')).toBe('true');
  expect(calls[0].url.searchParams.get('timeMin')).toBe(start);
  expect(calls[1].url.searchParams.get('pageToken')).toBe('next');
  expect(calls[2].url.searchParams.get('sendUpdates')).toBe('all');
  expect(JSON.parse(String(calls[2].init?.body))).toMatchObject({ attendees: [{ email: 'maya@example.com' }] });
});

it('validates meeting plans and preserves mail and calendar permission checks', () => {
  const raw = [{ id: 'mail', op: 'mail.search' }, { id: 'schedule', op: 'calendar.reminders', from: 'mail', date_field: 'date', title: 'Meeting' }];
  const repaired = repairProgram(raw, 'Schedule meetings from incoming email using my calendar').steps;
  expect(repaired[1]).toMatchObject({ id: 'schedule', op: 'calendar.reminders', from: 'mail' });
  expect(genericStepScopes({ id: 'schedule', op: 'calendar.schedule_meetings', from: 'mail' })).toEqual(['mail:read', 'mail:send', 'calendar:propose']);
  expect(repairProgram(raw, 'Set a personal reminder for each meeting mentioned in incoming emails').steps[1].op).toBe('calendar.reminders');
});

it('requeues recurring agents through two interruptions and reconciles stranded approvals by read-back', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'siftvane-recovery-'));
  const runtime = await createSiftvaneApp({ databasePath: ':memory:', config: {
    inboxLive: false, tracesDir: path.join(dir, 'traces'), mailAttachmentsDir: path.join(dir, 'attachments'),
  } });
  const { inbox, platform, missions } = runtime;
  try {
    await missions.close();
    const interactive = missions.interactiveAgent('fixture-user', 'sandbox', 'web');
    const agent = platform.createAgent({ userId: 'fixture-user', inboxId: 'sandbox', name: 'Recoverable',
      goal: 'Fixture', sourceCli: 'web', services: [], plan: interactive.workflow_plan, scheduleMode: 'continuous', intervalSeconds: 300, state: { mail_cursor: { mail: 123 } } });
    for (let attempt = 1; attempt <= 3; attempt++) {
      const current = platform.agent(agent.id)!;
      if (attempt !== 1) platform.updateAgent(agent.id, { next_run_at: new Date().toISOString() });
      expect(platform.claimDueAgent(agent.id, 'interrupted-' + attempt)).toBeTruthy();
      platform.recoverAgentRuns(Date.now() + 16_000);
      expect(platform.agent(agent.id)).toMatchObject({ status: attempt < 3 ? 'active' : 'paused',
        next_run_at: attempt < 3 ? expect.any(String) : null,
        state: { consecutive_interruptions: attempt, mail_cursor: current.state.mail_cursor, running_run_id: null } });
    }

    const mode = 'sandbox';
    const after = { id: 'calendarfixture', title: 'New event', start: '2031-07-09T09:45:00.000Z',
      end: '2031-07-09T10:30:00.000Z', kind: 'meeting', flexible: false, guests: [] };
    const action = { kind: 'calendar' as const, target: after.id, version: 'v1', playbook: 'fixture', sourceId: 'fixture-mail',
      after, requestedTier: 2 as const, confidence: 1 };
    const { outcomes } = await inbox.submitActions(mode, [action]);
    const approval = inbox.store.approval(outcomes[0].approval_id!)!;
    const { policy, version } = inbox.store.policy(mode);
    const run = inbox.store.start('approval:' + approval.approval_id, mode, version, policy);
    inbox.store.claim({ id: 'recovery-claim', runId: run.id, kind: 'calendar', target: after.id, mode, before: null, after,
      plan: action, tier: 2, ruleId: 'OPERATOR_REVIEW', status: 'APPLIED', providerId: after.id, traceId: null });
    inbox.store.setEntity(mode, 'calendar', after.id, after);
    inbox.store.updateApproval({ ...approval, status: 'EXECUTING', execution_run_ids: [run.id], execution_started_at: new Date(Date.now() - 61_000).toISOString() });
    await inbox.recoverStaleApproval();
    expect(inbox.store.approval(approval.approval_id)).toMatchObject({ status: 'APPROVED', reconciliation: 'Provider state verified' });
    expect(inbox.store.action('recovery-claim')).toMatchObject({ status: 'VERIFIED' });
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('keeps meeting and Photos steps for casual instructions', () => {
  const meeting = repairProgram([{ id: 'mail', op: 'mail.search' }, { id: 'sync', op: 'calendar.schedule_meetings', from: 'mail' }],
    'When someone emails asking to sync up, check my calendar and propose a free time');
  expect(meeting.issues).toEqual([]);
  expect(meeting.steps.map(({ op }) => op)).toEqual(['mail.search', 'calendar.schedule_meetings']);
  const expenses = repairProgram([{ id: 'photos', op: 'photos.extract' },
    { id: 'entries', op: 'sheets.append', from: 'photos', title: 'Expenses', columns: ['Date', 'Total'] }],
    'Read the receipts I snapped and track them in an Expenses sheet');
  expect(expenses.issues).toEqual([]);
  expect(expenses.steps.map(({ op }) => op)).toEqual(['photos.extract', 'sheets.append']);
});

it('checks every window in chronological order and accounts for DST overlap', () => {
  const intent = meetingIntent.parse({ status: 'request', minutes: 45, windows: [
    { weekday: 4, start: '14:00', end: '17:00' }, { weekday: 2, start: '14:00', end: '17:00' },
  ] });
  const availability = { timeZone: 'Asia/Kolkata', busy: [{ id: 'tue', start: '2026-12-08T08:30:00Z', end: '2026-12-08T09:30:00Z' }] };
  const after = Date.parse('2026-12-07T00:00:00Z');
  const through = Date.parse('2026-12-12T00:00:00Z');
  const preference = { windows: intent.windows!, minutes: intent.minutes! };
  expect(nextMeetingSlot(preference, availability, after, through)?.start).toBe('2026-12-08T09:30:00.000Z');
  availability.busy[0].end = '2026-12-08T11:30:00Z';
  expect(nextMeetingSlot(preference, availability, after, through)?.start).toBe('2026-12-10T08:30:00.000Z');
  expect(nextMeetingSlot({ ...preference, specificDate: '2026-12-08' }, availability, after, through)).toBeNull();

  const dst = { timeZone: 'America/New_York', busy: [{ id: 'first', start: '2026-11-01T05:30:00Z', end: '2026-11-01T06:00:00Z' }] };
  expect(nextMeetingSlot({ weekday: 0, time: '01:30', minutes: 30 }, dst,
    Date.parse('2026-11-01T04:00:00Z'), Date.parse('2026-11-01T08:00:00Z'))?.start).toBe('2026-11-01T06:30:00.000Z');
});

it('reserves three different Monday slots and passes only ordinary mail to a follow-on reply step', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'siftvane-mixed-meetings-'));
  const model = await fakeModel({
    name: 'Meet and reply', reasoning: 'Arrange requests and respond normally to the other emails.', schedule_mode: 'continuous',
    program: [
      { id: 'mail', op: 'mail.search', subject_contains: 'Mixed fixture' },
      { id: 'meet', op: 'calendar.schedule_meetings', from: 'mail' },
      { id: 'reply', op: 'mail.draft_replies', from: 'meet', subject: 'Re: {{subject}}', body: 'Thanks for letting me know.' },
    ],
  }, (prompt) => {
    if (prompt.startsWith('Interpret this meeting email')) return prompt.includes('An ordinary update with no request')
      ? { status: 'ignore' } : { status: 'request', windows: [{ weekday: 1, start: '12:00' }] };
    if (prompt.startsWith('Write the reply')) {
      const slot = /Mandatory verified meeting facts: the proposed time is "([^"]+)"/.exec(prompt)?.[1];
      return { reply: slot ? `Would ${slot} work for our 30-minute conversation?` : 'Thanks for letting me know.', needs_calendar: false };
    }
    return { done: true, reasoning: 'Done.' };
  });
  const runtime = await createSiftvaneApp({ databasePath: ':memory:', agent: model.agent, config: {
    inboxLive: false, tracesDir: path.join(dir, 'traces'), mailAttachmentsDir: path.join(dir, 'attachments'),
  } });
  try {
    const { app, inbox, platform } = runtime;
    for (const [index, body] of ['Can we meet?', 'Could we book a time to meet?', 'Could you share a meeting slot?', 'An ordinary update with no request'].entries()) {
      const seeded = await app.inject({ method: 'POST', url: '/api/inbox/platform/sandbox/messages',
        payload: { from: 'fixture-' + index + '@example.test', subject: 'Mixed fixture ' + index, text: body } });
      expect(seeded.statusCode).toBe(200);
    }
    const created = await app.inject({ method: 'POST', url: '/api/inbox/platform/agents', payload: {
      instruction: 'Arrange meetings and draft ordinary replies for mail whose subject contains "Mixed fixture".',
    } });
    expect(created.statusCode).toBe(200);
    const agentId = created.json().agent_id;
    await expect.poll(() => Boolean(platform.agent(agentId)?.state.last_run_id && !platform.agent(agentId)?.state.running_run_id)).toBe(true);
    const approvals = inbox.store.approvals('sandbox', undefined, { pending: true });
    const offers = approvals.filter((row) => row.proposed_action.playbook === 'meeting_offer');
    expect(offers).toHaveLength(3);
    const starts = offers.map((row) => row.proposed_action.meetingOffer!.start);
    expect(new Set(starts).size).toBe(3);
    expect(starts.every((start) => new Date(start).getUTCDay() === 1 && start.includes('T12:00:00'))).toBe(true);
    const ordinary = approvals.filter((row) => row.proposed_action.playbook === 'agent_reply');
    expect(ordinary).toHaveLength(1);
    expect(ordinary[0].proposed_action.effectiveContact).toBe('fixture-3@example.test');
  } finally {
    await runtime.close();
    await model.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it.each(['conference', 'collision', 'precondition', 'edited'] as const)('does not invite anyone when the staged meeting fails at %s', async (failure) => {
  const event = { id: 'a98d761be021', title: 'Staged meeting', start: '2026-12-14T12:00:00.558Z', end: '2026-12-14T12:30:00.558Z',
    guests: ['guest@example.test'], kind: 'meeting', flexible: false };
  const methods: string[] = [];
  let staged: Record<string, unknown> | undefined;
  const calendar = new GoogleCalendar(async () => '', 'primary', () => {}, async (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? 'GET';
    methods.push(method + ' ' + (url.pathname.endsWith('/events') ? 'list' : 'event'));
    if (method === 'POST') {
      staged = { ...JSON.parse(String(init?.body)), etag: 'staged-etag', ...(failure === 'conference' ?
        { conferenceData: { createRequest: { status: { statusCode: 'failure' } } } } : { hangoutLink: 'https://meet.google.com/xyz-abcd-efg' }) };
      return Response.json(staged);
    }
    if (method === 'DELETE') {
      expect(new Headers(init?.headers).get('If-Match')).toBe('staged-etag');
      expect(url.searchParams.get('sendUpdates')).toBe('none');
      return new Response(null, { status: 204 });
    }
    if (url.pathname.endsWith('/events')) return Response.json({ timeZone: 'UTC', items: failure === 'collision' ?
      [{ id: 'other', start: { dateTime: event.start }, end: { dateTime: event.end } }] : [] });
    if (method === 'PATCH') {
      expect(failure).toBe('precondition');
      return new Response(null, { status: 412 });
    }
    if (failure === 'edited') return Response.json({ ...staged, summary: 'Changed by the user', etag: 'user-etag' });
    return Response.json(staged);
  });
  const errors = { conference: 'GOOGLE_MEET_CREATION_FAILED', collision: 'CALENDAR_COLLISION',
    precondition: 'CALENDAR_WRITE_412', edited: 'GOOGLE_MEET_LINK_UNAVAILABLE' };
  await expect(calendar.inviteWithMeet(event, new AbortController().signal)).rejects.toThrow(errors[failure]);
  expect(staged?.start).toEqual({ dateTime: '2026-12-14T12:00:00.000Z' });
  const attempts = { conference: [], collision: ['GET list'],
    precondition: Array.from({ length: 3 }, () => ['GET list', 'GET event', 'PATCH event']).flat(), edited: ['GET list', 'GET event'] };
  expect(methods).toEqual(['POST list', ...attempts[failure], 'GET event', ...(failure === 'edited' ? [] : ['DELETE event'])]);
});

it('does not queue an unchecked time from a Gmail-only reply agent', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'siftvane-reply-calendar-'));
  const model = await fakeModel({
    name: 'Reply only', reasoning: 'Draft ordinary email replies.',
    program: [{ id: 'mail', op: 'mail.search', subject_contains: 'Scheduling fixture' },
      { id: 'reply', op: 'mail.draft_replies', from: 'mail', subject: 'Re: {{subject}}', body: 'I am available at noon on Monday.' }],
  }, (prompt) => prompt.startsWith('Write the reply') ? { reply: 'I am available at noon on Monday.', needs_calendar: true } : { done: true });
  const runtime = await createSiftvaneApp({ databasePath: ':memory:', agent: model.agent, config: {
    inboxLive: false, tracesDir: path.join(dir, 'traces'), mailAttachmentsDir: path.join(dir, 'attachments'),
  } });
  try {
    const { app, inbox, platform } = runtime;
    await app.inject({ method: 'POST', url: '/api/inbox/platform/sandbox/messages',
      payload: { from: 'guest@example.test', subject: 'Scheduling fixture', text: 'When can we meet?' } });
    const created = await app.inject({ method: 'POST', url: '/api/inbox/platform/agents',
      payload: { instruction: 'Draft a reply to email whose subject contains "Scheduling fixture".' } });
    expect(created.statusCode).toBe(200);
    const agentId = created.json().agent_id;
    await expect.poll(() => platform.agent(agentId)?.status).toBe('completed');
    const agent = platform.agent(agentId)!;
    expect(inbox.store.approvals('sandbox', undefined, { pending: true })).toEqual([]);
    expect(platform.logs(agent.user_id, { agentId })).toContainEqual(expect.objectContaining({
      policy_rule_id: 'REPLY_NEEDS_CALENDAR', verified: false,
    }));
  } finally {
    await runtime.close();
    await model.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('checks a meeting offer by the values it states, not its wording: a wrong time is sent back, a natural rewording is accepted', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'siftvane-offer-check-'));
  const drafts: string[] = [];
  let expectedStart = '';
  const { localStamp } = await import('../apps/server/src/platform/programExecutor.js');
  const model = await fakeModel({
    name: 'Meet', reasoning: 'Arrange meeting requests.', schedule_mode: 'one_shot',
    program: [{ id: 'mail', op: 'mail.search', subject_contains: 'Offer check' }, { id: 'meet', op: 'calendar.schedule_meetings', from: 'mail' }],
  }, (prompt) => {
    if (prompt.startsWith('Interpret this meeting email')) return { status: 'request', windows: [{ weekday: 1, start: '12:00' }], minutes: 30 };
    if (prompt.startsWith('Write the reply')) {
      const label = /the proposed time is "([^"]+)"/.exec(prompt)![1];
      expectedStart = localStamp(new Date(Date.parse(label.replace(' at ', ' '))).toISOString(), 'UTC');
      // First draft: the wrong hour. Second: the right slot in loose wording ("noon", "half an hour").
      const reply = drafts.length ? 'Hi, would Monday at noon work for half an hour?' : 'Hi, would Monday at 3 pm work for half an hour?';
      drafts.push(reply);
      return { reply, needs_calendar: false };
    }
    if (prompt.startsWith('Read this draft reply')) {
      const slot = /local date and time in the (\S+) time zone/.exec(prompt)?.[1];
      expect(slot).toBeTruthy();
      const draft = JSON.parse(/DRAFT REPLY: (".*")/.exec(prompt)![1]) as string;
      return { proposals: [{ start: draft.includes('noon') ? expectedStart : expectedStart.replace(/T\d\d/, 'T15'), minutes: 30 }], presented_as_booked: false };
    }
    return { done: true, reasoning: 'Done.' };
  });
  const runtime = await createSiftvaneApp({ databasePath: ':memory:', agent: model.agent, config: {
    inboxLive: false, tracesDir: path.join(dir, 'traces'), mailAttachmentsDir: path.join(dir, 'attachments'),
  } });
  try {
    const { app, inbox, platform } = runtime;
    await app.inject({ method: 'POST', url: '/api/inbox/platform/sandbox/messages', payload: { from: 'offer@example.test', subject: 'Offer check', text: 'Can we meet?' } });
    const created = await app.inject({ method: 'POST', url: '/api/inbox/platform/agents', payload: { instruction: 'Arrange meetings for mail whose subject contains "Offer check".' } });
    const agentId = created.json().agent_id;
    await expect.poll(() => Boolean(platform.agent(agentId)?.state.last_run_id && !platform.agent(agentId)?.state.running_run_id)).toBe(true);
    const [offer] = inbox.store.meetingApprovals('sandbox');
    expect(drafts).toHaveLength(2);
    expect(offer?.proposed_action.after?.text).toBe(drafts[1]);
    const rejected = inbox.store.sqlite.prepare("SELECT output_summary FROM agent_execution_logs WHERE action_name='meeting_offer_draft'").all() as Array<{ output_summary: string }>;
    expect(rejected[0]?.output_summary).toMatch(/proposes .*15:00 instead of .*12:00/);
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('reads a meeting confirmation however the model writes the fields it leaves empty', () => {
  for (const empty of [{}, { windows: [] }, { windows: null, specific_date: '', time: null }])
    expect(meetingIntent.safeParse({ status: 'confirmed', minutes: 30, ...empty }).success).toBe(true);
  expect(meetingIntent.safeParse({ status: 'request', windows: [{ weekday: 9, start: '16:00' }] }).success).toBe(false);
});
