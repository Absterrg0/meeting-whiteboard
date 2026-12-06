/**
 * Due dates as people say them ("Friday", "tomorrow", "by the 12th") resolved to a calendar date
 * from the day of the meeting. Deliberately small: a phrase resolves only when it names one day
 * without a doubt. Anything else stays as the words that were said.
 */

const DAY = 86_400_000;
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11 };
for (const [i, m] of ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"].entries()) MONTHS[m] = i;
const NUMBERS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The calendar day of an instant in a time zone, as YYYY-MM-DD. */
export function localDate(instant: string | number | Date, timeZone = "UTC"): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(instant));
}

export function isTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function weekdayOf(date: string): string {
  const name = WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()] ?? "";
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * The date a spoken due date means, given the day of the meeting (YYYY-MM-DD), or null.
 *
 *  - "today", "tonight", "end of day"; "tomorrow"; "day after tomorrow"; "in 3 days", "in two weeks"
 *  - a weekday: its next occurrence after the meeting day ("Friday" said on a Friday is a week later)
 *  - "next <weekday>": only when the coming one already falls in next calendar week (Monday to
 *    Sunday). "next Friday" said on a Monday can mean either Friday, so it does not resolve.
 *  - "this week", "end of the week": that week's Friday. "next week", "end of next week": next week's Friday.
 *  - "end of the month", "end of next month"
 *  - "12 December", "Dec 12th", "December 12, 2027", "the 12th": the next such day, the meeting day included
 *  - an ISO date
 */
export function resolveDue(due: string, meetingDate: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(meetingDate);
  if (!m) return null;
  const [year, month, dayOfMonth] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  const base = Date.UTC(year, month, dayOfMonth);
  const dow = new Date(base).getUTCDay();
  const plus = (days: number) => iso(base + days * DAY);
  /** Monday of the meeting's week. */
  const monday = base - ((dow + 6) % 7) * DAY;

  let s = due
    .toLowerCase()
    .replace(/[.,!]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const lead = /^(due|by|on|before|until|till|no later than|sometime|at|around|this coming|coming) /;
  while (lead.test(s)) s = s.replace(lead, "");
  s = s.replace(/ (morning|afternoon|evening|night|noon|eod|end of day|at the latest|latest|sharp)$/, "").trim();
  s = s.replace(/^(the )?(end of|close of) (the )?(day|business) (on )?(?=\S)/, "");

  const isoDate = /^(\d{4}-\d{2}-\d{2})$/.exec(s);
  if (isoDate) return isoDate[1]!;
  if (/^(today|tonight|eod|cob|end of (the )?day|end of today|this (morning|afternoon|evening)|later today|right after (this|the) call)$/.test(s)) return plus(0);
  if (/^(the )?day after tomorrow$/.test(s)) return plus(2);
  if (s === "tomorrow") return plus(1);

  const within = /^in (\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten) (day|week)s?$/.exec(s);
  if (within) {
    const n = NUMBERS[within[1]!] ?? Number(within[1]);
    return plus(n * (within[2] === "week" ? 7 : 1));
  }

  const weekday = /^(this |next )?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/.exec(s);
  if (weekday) {
    const target = WEEKDAYS.indexOf(weekday[2]!);
    const coming = (target - dow + 7) % 7 || 7;
    if (weekday[1] !== "next ") return plus(coming);
    // "next Friday": certain only when the coming Friday is already in next calendar week.
    return base + coming * DAY >= monday + 7 * DAY ? plus(coming) : null;
  }

  // Monday to Friday only: on a weekend "this week" is over.
  if (/^(the )?(end of )?(this|the) week$|^eow$|^(the )?end of week$|^later this week$/.test(s)) return dow >= 1 && dow <= 5 ? iso(monday + 4 * DAY) : null;
  if (/^(the )?(end of )?next week$/.test(s)) return iso(monday + 11 * DAY);
  if (/^(the )?end of (the |this )?month$|^month end$|^eom$/.test(s)) return iso(Date.UTC(year, month + 1, 0));
  if (/^(the )?end of next month$/.test(s)) return iso(Date.UTC(year, month + 2, 0));

  const monthName = Object.keys(MONTHS).join("|");
  const dayMonth = new RegExp(`^(?:the )?(\\d{1,2})(?:st|nd|rd|th)?(?: of)? (${monthName})(?: (\\d{4}))?$`).exec(s);
  const monthDay = new RegExp(`^(${monthName}) (?:the )?(\\d{1,2})(?:st|nd|rd|th)?(?: (\\d{4}))?$`).exec(s);
  const named = dayMonth ? { d: Number(dayMonth[1]), mo: MONTHS[dayMonth[2]!]!, y: dayMonth[3] } : monthDay ? { d: Number(monthDay[2]), mo: MONTHS[monthDay[1]!]!, y: monthDay[3] } : null;
  if (named) {
    const at = (y: number) => {
      const t = Date.UTC(y, named.mo, named.d);
      // "31 November" rolls over into December: not a date.
      return new Date(t).getUTCMonth() === named.mo ? t : null;
    };
    if (named.y) {
      const t = at(Number(named.y));
      return t === null ? null : iso(t);
    }
    const thisYear = at(year);
    if (thisYear !== null && thisYear >= base) return iso(thisYear);
    const nextYear = at(year + 1);
    return nextYear === null ? null : iso(nextYear);
  }

  const ordinal = /^the (\d{1,2})(?:st|nd|rd|th)$/.exec(s);
  if (ordinal) {
    const d = Number(ordinal[1]);
    for (const mo of [month, month + 1]) {
      const t = Date.UTC(year, mo, d);
      if (new Date(t).getUTCDate() === d && t >= base) return iso(t);
    }
  }
  return null;
}
