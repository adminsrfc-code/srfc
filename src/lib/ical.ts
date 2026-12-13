// src/lib/ical.ts
//
// iCal / ICS fixture feed
// ───────────────────────
// Reads a calendar's "secret address in iCal format" (for example a Google
// Calendar that is kept in sync by Spond) and turns match events into the
// site's `Fixture` shape.
//
// Configure with:
//   ICAL_FIXTURES_URL=https://calendar.google.com/calendar/ical/.../basic.ics
//
// Optional:
//   ICAL_CLUB_NAME=Southwell                 # used to work out home / away
//   ICAL_DEFAULT_COMPETITION=Club fixture    # fallback competition label
//
// If the env var is missing (or the feed cannot be read) this returns [] so the
// site silently keeps using the RFU API + Google Sheets.

import type { Fixture } from "./rfu";

const ICAL_URL =
  process.env.ICAL_FIXTURES_URL?.trim() ||
  process.env.FIXTURES_ICAL_URL?.trim() ||
  "";

const CLUB_NAME = process.env.ICAL_CLUB_NAME?.trim() || "Southwell";
const DEFAULT_COMPETITION =
  process.env.ICAL_DEFAULT_COMPETITION?.trim() || "Club fixture";
const HOME_VENUE = "Park Lane, Southwell NG25 0QN";

// Cache the feed for 15 minutes. Fixtures change far less often than the
// Google Sheet, so this keeps the upstream calendar load low.
const REVALIDATE = 900;

interface ICalProperty {
  name: string;
  params: Record<string, string>;
  value: string;
}

interface ICalDate {
  date: string; // YYYY-MM-DD
  time: string; // HH:MM, or "All day"
  timestamp: number; // for sorting only
}

/**
 * Unfold folded lines (RFC 5545 §3.1) and split into VEVENT property blocks.
 */
function parseIcalEvents(text: string): ICalProperty[][] {
  const unfolded = text.replace(/\r?\n[ \t]/g, "");
  const lines = unfolded.split(/\r?\n/);
  const events: ICalProperty[][] = [];
  let current: ICalProperty[] | null = null;

  for (const line of lines) {
    if (!line) continue;
    const prop = parseProperty(line);
    if (!prop) continue;

    if (prop.name === "BEGIN" && prop.value.toUpperCase() === "VEVENT") {
      current = [];
      continue;
    }
    if (prop.name === "END" && prop.value.toUpperCase() === "VEVENT") {
      if (current) events.push(current);
      current = null;
      continue;
    }
    if (current) current.push(prop);
  }

  return events;
}

function parseProperty(line: string): ICalProperty | null {
  // Find the first ":" that isn't inside a quoted parameter value.
  let colon = -1;
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ":" && !inQuotes) {
      colon = i;
      break;
    }
  }
  if (colon === -1) return null;

  const meta = line.slice(0, colon);
  const value = line.slice(colon + 1);
  const [rawName, ...paramParts] = meta.split(";");
  const params: Record<string, string> = {};

  for (const part of paramParts) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).toUpperCase();
    let val = part.slice(eq + 1);
    if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
    params[key] = val;
  }

  return { name: rawName.toUpperCase(), params, value };
}

function unescapeIcal(value: string): string {
  return value
    .replace(/\\[nN]/g, "\n")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\");
}

function londonParts(date: Date): { date: string; hour: string; minute: string } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);

  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    hour: get("hour"),
    minute: get("minute"),
  };
}

function parseIcalDate(prop: ICalProperty | undefined): ICalDate | null {
  if (!prop) return null;

  const raw = prop.value.trim();
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(raw);
  if (!match) return null;

  const [, year, month, day, hour, minute] = match;
  const isUtc = Boolean(match[7]);

  if (hour === undefined) {
    return {
      date: `${year}-${month}-${day}`,
      time: "All day",
      timestamp: Date.UTC(Number(year), Number(month) - 1, Number(day)),
    };
  }

  const timestamp = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute)
  );

  if (isUtc) {
    // Convert UTC timestamps to UK wall-clock time for display.
    const london = londonParts(new Date(timestamp));
    return {
      date: london.date,
      time: `${london.hour}:${london.minute}`,
      timestamp,
    };
  }

  // TZID / floating times are already local to the club — keep them as-is.
  return {
    date: `${year}-${month}-${day}`,
    time: `${hour}:${minute}`,
    timestamp,
  };
}

function splitVersus(summary: string): [string, string] | null {
  const cleaned = summary.replace(/^(?:match|fixture)\s*[:\-]\s*/i, "").trim();

  const versus = /^(.+?)\s+(?:vs\.?|versus|v)\s+(.+)$/i.exec(cleaned);
  if (versus) {
    const left = versus[1].trim();
    const right = versus[2].trim();
    if (left && right) return [left, right];
  }

  // Some calendars use "Home Team - Away Team". Only accept this when it looks
  // like a match (one side is the club) rather than "Training - 1st XV".
  if (cleaned.includes(" - ")) {
    const [left, right] = cleaned.split(" - ", 2).map((part) => part.trim());
    const club = CLUB_NAME.toLowerCase();
    const mentionsClub = left.toLowerCase().includes(club) || right.toLowerCase().includes(club);
    const looksLikeEvent =
      /\b(?:training|social|meeting|event|agm|dinner|quiz|fundrais|fitness|touch|walking|camp|presentation|awards|christmas|party)\b/i.test(
        cleaned
      );
    if (left && right && mentionsClub && !looksLikeEvent) return [left, right];
  }

  return null;
}

function inferHome(summary: string, location: string, left: string, right: string): boolean {
  const club = CLUB_NAME.toLowerCase();
  const leftHasClub = left.toLowerCase().includes(club);
  const rightHasClub = right.toLowerCase().includes(club);

  if (leftHasClub && !rightHasClub) return true;
  if (rightHasClub && !leftHasClub) return false;

  const place = `${location} ${summary}`.toLowerCase();
  if (place.includes("park lane") || place.includes("southwell")) return true;

  return false;
}

function inferTeam(summary: string): string {
  const age =
    /\bU\s?(\d{1,2})\b/i.exec(summary) ??
    /\bunder\s?(\d{1,2})\b/i.exec(summary);

  if (age) {
    const girls = /\b(?:girls?|women)\b/i.test(summary) ? " Girls" : "";
    return `U${Number(age[1])}${girls}`;
  }

  if (/\bwomen(?:'s)?\b/i.test(summary)) return "Women";
  if (/\bcolts?\b/i.test(summary)) return "Colts";

  const ordinal = /\b(1st|2nd|3rd|4th|5th)\b/i.exec(summary);
  if (ordinal) return `${ordinal[1]} XV`;

  const numbered = /\b([1-5])(?:st|nd|rd|th)?\s*(?:xv|team)\b/i.exec(summary);
  if (numbered) return `${numbered[1]} XV`;

  return "Club";
}

function inferCompetition(description: string): string {
  const match = /(?:competition|league|cup)\s*[:\-]\s*(.+)/i.exec(description);
  if (match) return match[1].split("\n")[0].trim() || DEFAULT_COMPETITION;
  return DEFAULT_COMPETITION;
}

function parseScore(description: string): { home: number; away: number } | null {
  const match = /(?:score|result)\s*[:\-]\s*(\d{1,3})\s*[-–]\s*(\d{1,3})/i.exec(description);
  if (!match) return null;
  return { home: Number(match[1]), away: Number(match[2]) };
}

function eventToFixture(event: ICalProperty[], index: number): Fixture | null {
  const get = (name: string) => event.find((p) => p.name === name);

  const summary = unescapeIcal(get("SUMMARY")?.value ?? "").trim();
  if (!summary) return null;

  const start = parseIcalDate(get("DTSTART"));
  if (!start) return null;

  const pair = splitVersus(summary);
  if (!pair) return null; // not a match (training, social, etc.)

  const [left, right] = pair;
  const location = unescapeIcal(get("LOCATION")?.value ?? "").trim();
  const description = unescapeIcal(get("DESCRIPTION")?.value ?? "").trim();
  const home = inferHome(summary, location, left, right);
  const score = parseScore(description);

  const statusValue = (get("STATUS")?.value ?? "").toUpperCase();
  const isPostponed = /\bpostponed\b/i.test(summary);
  const status: Fixture["status"] = score
    ? "result"
    : statusValue === "CANCELLED" || /\bcancelled\b/i.test(summary)
      ? "cancelled"
      : isPostponed
        ? "postponed"
        : "upcoming";

  const uid = get("UID")?.value ?? `${start.date}-${index}`;

  return {
    id: `ical-${uid}`,
    date: start.date,
    time: start.time,
    home,
    homeTeam: left,
    awayTeam: right,
    venue: location || (home ? HOME_VENUE : "Away"),
    competition: inferCompetition(description),
    status,
    homeScore: score?.home ?? null,
    awayScore: score?.away ?? null,
    team: inferTeam(`${summary} ${description}`),
  };
}

/**
 * Parse an ICS document into fixtures. Exported separately so the parser can be
 * exercised without hitting the network.
 */
export function parseIcalFixtures(text: string): Fixture[] {
  return parseIcalEvents(text)
    .map((event, index) => eventToFixture(event, index))
    .filter((fixture): fixture is Fixture => fixture !== null)
    .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
}

export async function getICalFixtures(): Promise<Fixture[]> {
  if (!ICAL_URL) return [];

  try {
    const res = await fetch(ICAL_URL, {
      next: { revalidate: REVALIDATE },
      headers: { Accept: "text/calendar,text/plain;q=0.9,*/*;q=0.8" },
    });

    if (!res.ok) {
      console.warn(`[ical] fixture feed request failed: ${res.status} ${res.statusText}`);
      return [];
    }

    const text = await res.text();
    return parseIcalFixtures(text);
  } catch (err) {
    console.error("[ical] fixture feed fetch threw:", err);
    return [];
  }
}
