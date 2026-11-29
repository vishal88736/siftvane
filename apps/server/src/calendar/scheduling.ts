import type { CalendarAvailability, MeetingSlot } from '../inbox/contracts.js';

export const dayMs = 86_400_000;
const minuteMs = 60_000;
export const localTimePattern = /^([01]\d|2[0-3]):[0-5]\d$/;

export interface AvailabilityWindow {
  weekday: number;
  start: string;
  end?: string;
}

type SlotPreference = { weekday: number; time: string; minutes: number } |
  { windows: AvailabilityWindow[]; specificDate?: string; minutes: number };

const wallFormat = (timeZone: string) => new Intl.DateTimeFormat('en-GB', {
  timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function wallParts(instant: number, format: Intl.DateTimeFormat) {
  const parts = Object.fromEntries(format.formatToParts(instant).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

function offsetsAround(day: number, format: Intl.DateTimeFormat) {
  const offsets = new Set<number>();
  for (let hour = -36; hour <= 48; hour += 6) {
    const instant = day + hour * 60 * minuteMs;
    offsets.add(Date.parse(wallParts(instant, format) + ':00Z') - instant);
  }
  return offsets;
}

// Round trips reject nonexistent spring-forward times and keep both occurrences of a repeated wall time.
function wallInstants(wall: string, offsets: Set<number>, format: Intl.DateTimeFormat) {
  const clock = Date.parse(wall + ':00Z');
  if (!Number.isFinite(clock)) return [];
  return [...offsets].map((offset) => clock - offset).filter((instant) => wallParts(instant, format) === wall)
    .sort((left, right) => left - right);
}

export function calendarInstant(date: string, time: string, timeZone: string) {
  const day = Date.parse(date + 'T00:00:00Z');
  if (!Number.isFinite(day) || !localTimePattern.test(time)) return null;
  const format = wallFormat(timeZone);
  const [instant] = wallInstants(date + 'T' + time, offsetsAround(day, format), format);
  return instant === undefined ? null : new Date(instant).toISOString();
}

export function isCalendarFree(slot: Pick<MeetingSlot, 'start' | 'end'>, busy: CalendarAvailability['busy'], ignoreId?: string) {
  return !busy.some((event) => event.id !== ignoreId &&
    Date.parse(event.start) < Date.parse(slot.end) && Date.parse(slot.start) < Date.parse(event.end));
}

const clockMinutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

export function nextMeetingSlot(preference: SlotPreference, availability: CalendarAvailability,
  after: number, through: number): MeetingSlot | null {
  const { timeZone, busy } = availability;
  const minutes = preference.minutes;
  if (!Number.isFinite(after) || !Number.isFinite(through) || !Number.isInteger(minutes) || minutes <= 0 || through <= after) return null;
  const windows = 'windows' in preference ? preference.windows : [{ weekday: preference.weekday, start: preference.time }];
  const specificDate = 'windows' in preference ? preference.specificDate : undefined;
  const format = wallFormat(timeZone);
  const firstDay = Date.parse(wallParts(after, format).slice(0, 10) + 'T00:00:00Z');
  const lastDay = Date.parse(wallParts(through, format).slice(0, 10) + 'T00:00:00Z');
  for (let day = firstDay; day <= lastDay; day += dayMs) {
    const date = new Date(day).toISOString().slice(0, 10);
    if (specificDate && date !== specificDate) continue;
    const daily = windows.filter((window) => window.weekday === new Date(day).getUTCDay());
    if (!daily.length) continue;
    const offsets = offsetsAround(day, format);
    const candidates: MeetingSlot[] = [];
    for (const window of daily) {
      if (!localTimePattern.test(window.start) || (window.end && !localTimePattern.test(window.end))) continue;
      const first = clockMinutes(window.start);
      const last = window.end ? clockMinutes(window.end) - minutes : first;
      for (let minute = first; minute <= last; minute += 15) {
        const time = String(Math.floor(minute / 60)).padStart(2, '0') + ':' + String(minute % 60).padStart(2, '0');
        for (const instant of wallInstants(date + 'T' + time, offsets, format)) {
          const finish = instant + minutes * minuteMs;
          if (instant <= after || finish > through) continue;
          const localEnd = window.end && wallParts(finish, format);
          if (window.end && localEnd && (localEnd > date + 'T' + window.end || localEnd < date + 'T' + window.start)) continue;
          const slot = { start: new Date(instant).toISOString(), end: new Date(finish).toISOString(), timeZone };
          if (isCalendarFree(slot, busy)) candidates.push(slot);
        }
      }
    }
    if (candidates.length) return candidates.sort((left, right) => left.start.localeCompare(right.start))[0];
  }
  return null;
}

export function meetingTimeLabel(slot: MeetingSlot) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: slot.timeZone, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }).format(Date.parse(slot.start));
}
