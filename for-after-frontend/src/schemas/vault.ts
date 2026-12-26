import { z } from 'zod';
import { MEMORY_CATEGORIES } from '@/lib/api/memory-vault';
import {
  AFTER_DEATH_DAYS_MAX,
  CONTENT_TYPES,
  EVENT_LABEL_MAX,
  TEXT_CONTENT_MAX,
  TRIGGER_TYPES,
} from '@/lib/api/messages';
import { localToday } from '@/lib/format';
import { mobileIssue, NO_SAVED_MOBILE, type SavedMobile } from '@/lib/phone';
import { ANSWER_MAX, SONG_MOMENTS, type PromptArea } from '@/lib/api/prompts';
import { normaliseSongLink, SONG_LINK_INVALID, SONG_LINK_MAX } from '@/lib/song-link';

// Early, friendly feedback mirroring the backend DTO limits; the API stays
// authoritative. Form values are strings; blank optional fields become null
// so a PATCH clears them.

const text = (label: string, max: number) =>
  z.string().trim().max(max, `${label} must be ${max} characters or fewer.`);
const required = (label: string, max: number) =>
  text(label, max).min(1, `Enter ${label.toLowerCase()}.`);
const optional = (label: string, max: number) => text(label, max);

const email = z
  .string()
  .trim()
  .max(254, 'Email address is too long.')
  .refine((v) => !v || z.email().safeParse(v).success, 'Enter a valid email address.');
// Private notes to self (and a Recipient's private note): plain text, 2,000 max.
const privateNote = z.string().max(2000, 'Private note must be 2,000 characters or fewer.');

export const toNull = (value: string) => (value.trim() ? value.trim() : null);

const person = {
  firstName: required('First name', 100),
  lastName: optional('Last name', 100),
  relationship: optional('Relationship', 50),
  email,
};

/**
 * People I Love relationship choices. The API stores plain text (max 50), so
 * a choice is saved as its label and "Other" as the text typed for it. Labels
 * are descriptive only: they never affect access, roles or delivery.
 */
export const RELATIONSHIPS = ['Partner', 'Parent', 'Child', 'Sibling', 'Grandparent', 'Grandchild', 'Friend', 'Relative', 'Other'] as const;
export const RELATIONSHIP_OTHER = 'Other';

/**
 * `savedMobile` (Edit: the saved number as it opened) is accepted while its
 * fields are unchanged, even if it can't be read, so an older value is never
 * rewritten or blocked by a save of other fields.
 */
export const recipientSchema = (savedMobile: SavedMobile = NO_SAVED_MOBILE) =>
  z
    .object({
      firstName: person.firstName,
      lastName: person.lastName,
      email,
      // '' (not set), a RELATIONSHIPS label, or RELATIONSHIP_OTHER with relationshipOther.
      relationship: z.string(),
      relationshipOther: z.string(),
      mobileCountry: z.string(),
      mobile: z.string(),
      // <input type="date"> yields "YYYY-MM-DD", sent exactly as typed.
      birthday: z.string().refine((v) => !v || /^\d{4}-\d{2}-\d{2}$/.test(v), 'Enter a valid date.'),
      privateNote,
    })
    .superRefine((v, ctx) => {
      if (v.relationship === RELATIONSHIP_OTHER) {
        const other = v.relationshipOther.trim();
        const message = !other
          ? 'Please specify the relationship.'
          : other.length > 50
            ? 'Relationship must be 50 characters or fewer.'
            : null;
        if (message) ctx.addIssue({ code: 'custom', path: ['relationshipOther'], message });
      }
      const message = mobileIssue(v.mobileCountry, v.mobile, savedMobile);
      if (message) ctx.addIssue({ code: 'custom', path: ['mobile'], message });
    });
export type RecipientValues = z.infer<ReturnType<typeof recipientSchema>>;

// Backend CONTACT_METHOD_REQUIRED.
export const CONTACT_METHOD_REQUIRED = 'Provide an email or a mobile (or both).';
/** Same mobile rules as recipientSchema, including the unchanged saved value. */
export const trustedContactSchema = (savedMobile: SavedMobile = NO_SAVED_MOBILE) =>
  z.object({ ...person, mobileCountry: z.string(), mobile: z.string() }).superRefine((v, ctx) => {
    if (!v.email.trim() && !v.mobile.trim()) ctx.addIssue({ code: 'custom', path: ['email'], message: CONTACT_METHOD_REQUIRED });
    const message = mobileIssue(v.mobileCountry, v.mobile, savedMobile);
    if (message) ctx.addIssue({ code: 'custom', path: ['mobile'], message });
  });
export type TrustedContactValues = z.infer<ReturnType<typeof trustedContactSchema>>;

// Drafts may be incomplete (scheduling checks composition), but the API needs a
// title and at least one person on every message.
export const messageSchema = z.object({
  title: required('A title', 200),
  contentType: z.enum(CONTENT_TYPES),
  textContent: z.string().max(TEXT_CONTENT_MAX, 'Your message is longer than 20,000 characters.'),
  privateNote,
  recipientIds: z.array(z.string()).min(1, 'Choose at least one person.'),
});
export type MessageValues = z.infer<typeof messageSchema>;

// Phase 13B: a message made from a memory; the type is always chosen.
export const memoryMessageSchema = messageSchema.omit({ textContent: true, privateNote: true }).extend({
  includeText: z.boolean(),
  mediaAssetIds: z.array(z.string()),
});
export type MemoryMessageValues = z.infer<typeof memoryMessageSchema>;

export const memorySchema = z.object({
  title: required('A title', 200),
  category: z.enum(MEMORY_CATEGORIES, { message: 'Choose a category.' }),
  textContent: z.string().max(TEXT_CONTENT_MAX, 'This is longer than 20,000 characters.'),
  privateNote,
  tags: z.array(z.string()),
});
export type MemoryValues = z.infer<typeof memorySchema>;

const ZONE_TRIGGERS = ['BIRTHDAY', 'ANNIVERSARY', 'CUSTOM_EVENT', 'ANNUAL_AFTER_DEATH'];
const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;
// Any IANA name Intl can use, aliases included (Asia/Kolkata = Asia/Calcutta);
// fixed offsets and "UTC" are refused, as on the server.
const isZone = (zone: string) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return zone.includes('/');
  } catch {
    return false;
  }
};

/** The API's limit on a yearly message's last year. */
const LAST_YEAR_MAX_AHEAD = 100;

export const scheduleSchema = z
  .object({
    triggerType: z.enum(TRIGGER_TYPES),
    date: z.string(),
    time: z.string(),
    afterDeathDays: z.string(),
    timezone: z.string(),
    annualMonth: z.string(),
    annualDay: z.string(),
    lastYear: z.string(),
    eventLabel: z.string(),
  })
  .superRefine((v, ctx) => {
    const issue = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
    if (v.triggerType === 'FIXED_DATE') {
      if (!v.date) issue('date', 'Choose a date.');
      if (!v.time) issue('time', 'Choose a time.');
      if (v.date && v.time) {
        const [y, m, d] = v.date.split('-').map(Number);
        const [hh, mm] = v.time.split(':').map(Number);
        if (new Date(y, m - 1, d, hh, mm) <= new Date()) {
          issue('date', 'Choose a date and time in the future.');
        }
      }
    }
    if (v.triggerType === 'AFTER_DEATH') {
      const days = Number(v.afterDeathDays);
      if (v.afterDeathDays.trim() === '' || !Number.isInteger(days) || days < 0 || days > AFTER_DEATH_DAYS_MAX) {
        issue('afterDeathDays', `Enter a whole number of days from 0 to ${AFTER_DEATH_DAYS_MAX.toLocaleString('en-AU')}.`);
      }
    }
    if (ZONE_TRIGGERS.includes(v.triggerType)) {
      if (!HH_MM.test(v.time)) issue('time', 'Choose a time.');
      if (!isZone(v.timezone)) issue('timezone', 'Choose a time zone.');
    }
    if (v.triggerType === 'BIRTHDAY' || v.triggerType === 'ANNIVERSARY') {
      // The server checks that everyone still receives it at least once.
      const year = Number(v.lastYear);
      const now = new Date().getFullYear();
      if (!Number.isInteger(year) || year < now || year > now + LAST_YEAR_MAX_AHEAD) {
        issue('lastYear', `Enter a year from ${now} to ${now + LAST_YEAR_MAX_AHEAD}.`);
      }
    }
    if (v.triggerType === 'ANNIVERSARY') {
      const month = Number(v.annualMonth);
      const day = Number(v.annualDay);
      // 2028 is a leap year, so 29 February is allowed.
      const at = new Date(2028, month - 1, day);
      if (!month || !day || at.getMonth() !== month - 1 || at.getDate() !== day) {
        issue('annualDay', 'Choose a day that exists in that month.');
      }
    }
    if (v.triggerType === 'CUSTOM_EVENT') {
      const label = v.eventLabel.trim();
      if (!label) issue('eventLabel', 'Give the occasion a name.');
      else if (label.length > EVENT_LABEL_MAX) issue('eventLabel', `Keep it to ${EVENT_LABEL_MAX} characters.`);
      else if (/[<>]/.test(label)) issue('eventLabel', 'Please leave out < and >.');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v.date)) issue('date', 'Choose a date.');
      // The exact moment depends on the chosen zone; the server checks it precisely.
      else if (v.date < localToday()) issue('date', 'Choose a date in the future.');
    }
  });
export type ScheduleValues = z.infer<typeof scheduleSchema>;

// Backend AnswerText(): stored exactly as written (not trimmed). An answer
// may be files (or, in My Story, memories) only (Phase 14B / 15B), so blank
// text is sent as null and the server refuses an empty answer.
export const answerSchema = (area: PromptArea) =>
  z.object({
    textContent: z
      .string()
      .refine(
        (v) => v.length <= ANSWER_MAX[area],
        `Your answer is longer than ${ANSWER_MAX[area].toLocaleString('en-AU')} characters.`,
      ),
    privateNote,
  });
export type AnswerValues = z.infer<ReturnType<typeof answerSchema>>;

// My Wishes songs: the backend's limits (title 200, link 500, "Other" 100,
// note 1,000). No artist field. The link is optional; when given it must be a
// supported YouTube or Spotify song link.
export const SONG_MAX = { title: 200, link: SONG_LINK_MAX, momentOther: 100, note: 1000 } as const;
export const songSchema = z.object({
  title: required('A song title', SONG_MAX.title),
  link: z
    .string()
    .trim()
    .max(SONG_MAX.link, SONG_LINK_INVALID)
    .refine((v) => !v || normaliseSongLink(v) !== null, SONG_LINK_INVALID),
  moment: z.enum(['', ...SONG_MOMENTS]),
  momentOther: optional('This', SONG_MAX.momentOther),
  note: optional('Personal note', SONG_MAX.note),
});
export type SongValues = z.infer<typeof songSchema>;
