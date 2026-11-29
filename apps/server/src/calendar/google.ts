import type { InboxCalendarEvent } from '@siftvane/shared';
import type { CalendarAvailability, Snapshot } from '../inbox/contracts.js';
import type { GoogleAccounts } from '../auth/google.js';
import type { CalendarAdapter } from '../mail/inboxAdapter.js';
import { setTimeout as delay } from 'node:timers/promises';
import { calendarInstant, isCalendarFree } from './scheduling.js';

interface GoogleEvent {
  id: string;
  etag?: string;
  summary?: string;
  status?: string;
  transparency?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  attendees?: { email?: string; self?: boolean; responseStatus?: string }[];
  extendedProperties?: { private?: Record<string, string> };
  hangoutLink?: string;
  conferenceData?: {
    createRequest?: { status?: { statusCode?: string } };
    entryPoints?: Array<{ entryPointType?: string; uri?: string }>;
  };
}

export function googleMeetUrl(value: unknown) {
  if (typeof value !== 'string') return undefined;
  const url = URL.canParse(value) ? new URL(value) : undefined;
  return url?.origin === 'https://meet.google.com' && !url.username && !url.password &&
    /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/i.test(url.pathname) ? url.origin + url.pathname : undefined;
}

export function googleEventTimes(event: Pick<InboxCalendarEvent, 'start' | 'end'>) {
  const start = Math.floor(Date.parse(event.start) / 1000) * 1000;
  const end = Math.floor(Date.parse(event.end) / 1000) * 1000;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) throw new Error('INVALID_CALENDAR_TIME_RANGE');
  return { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
}

function fromGoogle(event: GoogleEvent): InboxCalendarEvent | null {
  if (event.status === 'cancelled' || !event.start?.dateTime || !event.end?.dateTime) return null;
  const tags = event.extendedProperties?.private ?? {};
  const meet = googleMeetUrl(event.hangoutLink) ??
    googleMeetUrl(event.conferenceData?.entryPoints?.find((point) => point.entryPointType === 'video')?.uri);
  return {
    id: event.id, etag: event.etag, title: event.summary ?? 'Calendar event',
    start: new Date(event.start.dateTime).toISOString(), end: new Date(event.end.dateTime).toISOString(),
    guests: (event.attendees ?? []).filter((guest) => guest.email && !guest.self)
      .map((guest) => guest.email!.toLowerCase()).sort(),
    kind: ((tags.siftvaneKind ?? tags.clamKind) || 'event').slice(0, 40),
    flexible: (tags.siftvaneFlexible ?? tags.clamFlexible) === 'true',
    ...(meet ? { meet_url: meet } : {}),
  };
}

export class GoogleCalendar implements CalendarAdapter {
  constructor(private readonly token: () => Promise<string>, private readonly calendarId: string, private readonly guard: () => void,
    private readonly transport?: (url: string, init?: RequestInit) => Promise<Response>,
    private readonly redact?: (text: string) => string) {}

  private async request(suffix: string, init?: RequestInit) {
    const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(this.calendarId)}/events${suffix}`;
    if (this.transport) return this.transport(url, init);
    const token = await this.token();
    this.guard();
    init?.signal?.throwIfAborted();
    return fetch(url, {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(12000)]) : AbortSignal.timeout(12000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...init?.headers },
    });
  }

  private normalize(event: GoogleEvent) {
    const result = fromGoogle(event);
    if (!result || !this.redact) return result;
    return { ...result, title: this.redact(result.title) };
  }

  async list(): Promise<InboxCalendarEvent[]> {
    const query = new URLSearchParams({
      timeMin: new Date(Date.now() - 86_400_000).toISOString(),
      timeMax: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      maxResults: '250', singleEvents: 'true',
    });
    const events: InboxCalendarEvent[] = [];
    do {
      const response = await this.request('?' + query);
      if (!response.ok) throw new Error('CALENDAR_LIST_' + response.status);
      const parsed = await response.json() as { items: GoogleEvent[]; nextPageToken?: string };
      for (const event of parsed.items ?? []) {
        const normalized = this.normalize(event);
        if (normalized) events.push(normalized);
      }
      if (!parsed.nextPageToken) return events;
      query.set('pageToken', parsed.nextPageToken);
    } while (events.length < 1000);
    throw new Error('CALENDAR_WINDOW_TOO_LARGE');
  }

  async get(id: string) {
    const response = await this.request('/' + encodeURIComponent(id));
    if ([404, 410].includes(response.status)) return null;
    if (!response.ok) throw new Error('CALENDAR_READ_' + response.status);
    return this.normalize(await response.json() as GoogleEvent);
  }

  async availability(start: string, end: string, signal?: AbortSignal): Promise<CalendarAvailability> {
    const query = new URLSearchParams({
      timeMin: start, timeMax: end, maxResults: '250', singleEvents: 'true',
      fields: 'timeZone,nextPageToken,items(id,status,transparency,start,end,attendees(self,responseStatus))',
    });
    const busy: CalendarAvailability['busy'] = [];
    let timeZone: string | undefined;
    const visited = new Set<string>();
    for (let page = 0; page < 20; page++) {
      const response = await this.request('?' + query, { signal });
      if (!response.ok) throw new Error('CALENDAR_LIST_' + response.status);
      const result = await response.json() as { timeZone?: string; items?: GoogleEvent[]; nextPageToken?: string };
      timeZone ??= result.timeZone;
      if (!timeZone) throw new Error('CALENDAR_TIME_ZONE_UNAVAILABLE');
      for (const event of result.items ?? []) {
        if (event.status === 'cancelled' || event.transparency === 'transparent' ||
          event.attendees?.some((attendee) => attendee.self && attendee.responseStatus === 'declined')) continue;
        const from = event.start?.dateTime ?? (event.start?.date ? calendarInstant(event.start.date, '00:00', timeZone) : null);
        const to = event.end?.dateTime ?? (event.end?.date ? calendarInstant(event.end.date, '00:00', timeZone) : null);
        if (!from || !to || !Number.isFinite(Date.parse(from)) || !(Date.parse(to) > Date.parse(from))) throw new Error('CALENDAR_EVENT_TIME_UNAVAILABLE');
        busy.push({ id: event.id, start: from, end: to });
      }
      if (!result.nextPageToken) return { timeZone, busy };
      if (visited.has(result.nextPageToken)) break;
      visited.add(result.nextPageToken);
      query.set('pageToken', result.nextPageToken);
    }
    throw new Error('CALENDAR_WINDOW_TOO_LARGE');
  }

  async write(id: string, before: Snapshot, after: Snapshot, signal: AbortSignal, notifyGuests = false) {
    const current = before as InboxCalendarEvent | null;
    const target = after ? { ...after as InboxCalendarEvent, ...googleEventTimes(after as InboxCalendarEvent) } : null;
    if (target && !current && !/^[a-v0-9]{5,1024}$/.test(id)) throw new Error('INVALID_GOOGLE_EVENT_ID');
    const suffix = (current ? '/' + encodeURIComponent(id) : '') + '?sendUpdates=' + (notifyGuests ? 'all' : 'none') +
      (current?.meet_url ? '&conferenceDataVersion=1' : '');
    const patch = target ? {
      ...(!current ? { id } : {}),
      summary: target.title, start: { dateTime: target.start }, end: { dateTime: target.end },
      ...(!current || JSON.stringify(current.guests) !== JSON.stringify(target.guests)
        ? { attendees: target.guests.map((email) => ({ email })) } : {}),
      extendedProperties: { private: {
        siftvaneKind: target.kind, siftvaneFlexible: String(target.flexible),
      } },
    } : null;
    const response = await this.request(suffix, {
      method: target ? current ? 'PATCH' : 'POST' : 'DELETE',
      headers: current?.etag ? { 'If-Match': current.etag } : undefined,
      body: patch ? JSON.stringify(patch) : undefined,
      signal,
    });
    if (!response.ok) throw new Error('CALENDAR_WRITE_' + response.status);
  }

  /** Create and verify the conference before adding guests, so the initial invitation already has the link. */
  async inviteWithMeet(event: InboxCalendarEvent, signal: AbortSignal, onCreated?: (id: string) => void) {
    if (!/^[a-v0-9]{5,1024}$/.test(event.id)) throw new Error('INVALID_GOOGLE_EVENT_ID');
    event = { ...event, ...googleEventTimes(event) };
    const requestId = 'siftvane-meet-' + event.id;
    const response = await this.request('?sendUpdates=none&conferenceDataVersion=1', {
      method: 'POST', signal, body: JSON.stringify({
        id: event.id, summary: event.title, start: { dateTime: event.start }, end: { dateTime: event.end },
        extendedProperties: { private: { siftvaneKind: event.kind, siftvaneFlexible: String(event.flexible), siftvaneMeetRequest: requestId } },
        conferenceData: { createRequest: { requestId, conferenceSolutionKey: { type: 'hangoutsMeet' } } },
      }),
    });
    if (!response.ok) throw new Error('CALENDAR_WRITE_' + response.status);
    const resource = '/' + encodeURIComponent(event.id);
    const readStage = async () => {
      const read = await this.request(resource, { signal });
      if (!read.ok) throw new Error('CALENDAR_READ_' + read.status);
      return await read.json() as GoogleEvent;
    };
    let mayHaveInvited = false;
    try {
      onCreated?.(event.id);
      let raw = await response.json() as GoogleEvent;
      for (let attempt = 0; !fromGoogle(raw)?.meet_url && attempt < 6; attempt++) {
        if (raw.conferenceData?.createRequest?.status?.statusCode === 'failure') throw new Error('GOOGLE_MEET_CREATION_FAILED');
        await delay(500 * (attempt + 1), undefined, { signal });
        raw = await readStage();
      }
      if (raw.conferenceData?.createRequest?.status?.statusCode === 'failure') throw new Error('GOOGLE_MEET_CREATION_FAILED');
      if (!this.stagedMeeting(raw, event, requestId)?.meet_url) throw new Error('GOOGLE_MEET_LINK_UNAVAILABLE');
      for (let attempt = 0; attempt < 3; attempt++) {
        const availability = await this.availability(event.start, event.end, signal);
        if (!isCalendarFree(event, availability.busy, event.id)) throw new Error('CALENDAR_COLLISION');
        const staged = this.stagedMeeting(await readStage(), event, requestId);
        if (!staged?.meet_url || !staged.etag) throw new Error('GOOGLE_MEET_LINK_UNAVAILABLE');
        mayHaveInvited = true;
        const invited = await this.request(resource + '?sendUpdates=all&conferenceDataVersion=1', {
          method: 'PATCH', signal, headers: { 'If-Match': staged.etag },
          body: JSON.stringify({ attendees: event.guests.map((email) => ({ email })) }),
        });
        if (invited.ok) return;
        mayHaveInvited = invited.status === 408 || invited.status >= 500;
        // A definite precondition rejection allows a fresh conflict check and a conditional retry.
        if (invited.status !== 412 || attempt === 2) throw new Error('CALENDAR_WRITE_' + invited.status);
      }
    } catch (error) {
      if (!mayHaveInvited && !signal.aborted) {
        await this.discardMeetingStage(resource, event, requestId, signal).catch(() => undefined);
      }
      throw error;
    }
  }

  private stagedMeeting(raw: GoogleEvent, event: InboxCalendarEvent, requestId: string) {
    const current = this.normalize(raw);
    if (raw.extendedProperties?.private?.siftvaneMeetRequest === requestId && current?.id === event.id &&
      current.title === event.title && current.start === event.start && current.end === event.end &&
      current.kind === event.kind && current.flexible === event.flexible && !raw.attendees?.length) return current;
    return undefined;
  }

  private async discardMeetingStage(resource: string, event: InboxCalendarEvent, requestId: string, signal: AbortSignal) {
    const response = await this.request(resource, { signal });
    if (!response.ok) return;
    const staged = this.stagedMeeting(await response.json() as GoogleEvent, event, requestId);
    if (staged?.etag) await this.request(resource + '?sendUpdates=none', {
      method: 'DELETE', signal, headers: { 'If-Match': staged.etag },
    });
  }
}

export class GoogleCalendarLiveAdapter extends GoogleCalendar {
  constructor(accounts: GoogleAccounts, inboxId: string, calendarId: string, guard: () => void) {
    super(async () => { throw new Error('GOOGLE_AUTH_UNAVAILABLE'); }, calendarId, guard,
      (url, init) => accounts.api(inboxId, init?.method && init.method !== 'GET' ? 'calendar:write' : 'calendar:read', url, guard, init),
      (value) => accounts.redact(inboxId, value));
  }
}
