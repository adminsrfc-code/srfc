// src/lib/rfu.ts
//
// RFU Cluster API — Southwell RFC fixture fetcher
// ─────────────────────────────────────────────────
// Base URL: https://cluster.england-rfu.com  (powers englandrugby.com)
//
// SOUTHWELL_CLUB_ID = 1523
//   This is the RFU's permanent, internal club identifier — it does NOT
//   change between seasons. You can verify it by visiting:
//   https://www.englandrugby.com/clubs/southwell-rfc-1523
//   or by inspecting the network tab on that page.
//
// CURRENT_SEASON_ID = 1754367  (2025–2026 season)
//   Used as a hard-coded fallback; getCurrentSeasonId() auto-detects the
//   live value from the /seasons endpoint and refreshes daily (86400s ISR).
//
// If the API stops responding:
//   - getSouthwellFixtures() returns [] gracefully (no unhandled errors).
//   - The Upcoming Fixtures section and Hero "next fixture" card are simply
//     hidden from the page — no error boundary needed.
//   - As a last resort, fixtures can be linked from:
//     https://www.englandrugby.com/fixtures-and-results (manual link only).

import { getSheetFixtures } from "./sheets";
import { getICalFixtures } from "./ical";

//import { scrapeEnglandRugbyTeamPage } from "@/lib/scrapeRfu"

const RFU_BASE = "https://cluster.england-rfu.com";
const CURRENT_SEASON_ID = 1754367; // 2025–2026; auto-detected at runtime
const SOUTHWELL_CLUB_ID = 1523;    // Permanent RFU club ID — do not change

export interface RFUMatch {
  id: string;
  date: string;
  kickOff: string | null;
  homeTeam: { name: string; clubId?: number };
  awayTeam: { name: string; clubId?: number };
  venue?: string;
  competition?: string;
  status: "scheduled" | "played" | "postponed" | "cancelled";
  homeScore?: number | null;
  awayScore?: number | null;
  isHome?: boolean;
}

export interface Fixture {
  id: string;
  date: string;
  time: string;
  home: boolean;
  homeTeam: string;
  awayTeam: string;
  venue: string;
  competition: string;
  status: "upcoming" | "result" | "postponed" | "cancelled";
  homeScore?: number | null;
  awayScore?: number | null;
  team: string;
}

async function getCurrentSeasonId(): Promise<number> {
  try {
    const res = await fetch(`${RFU_BASE}/fixtures-and-results/seasons`, {
      next: { revalidate: 86400 },
      headers: { Origin: "https://www.englandrugby.com" },
    });
    if (!res.ok) return CURRENT_SEASON_ID;
    const seasons = await res.json();
    if (!Array.isArray(seasons)) return CURRENT_SEASON_ID;
    const current = seasons.find((s: { isCurrent: boolean; id: number }) => s.isCurrent);
    return current?.id ?? CURRENT_SEASON_ID;
  } catch {
    return CURRENT_SEASON_ID;
  }
}


type FixtureSeed = Omit<Fixture, "id"> & { id?: string };

function normalizeName(value: string): string {
  return value
    .toLowerCase()
    .replace(/\b(?:rfc|rufc)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Merge fixture sources in order of precedence (later sources win).
 *
 * Sources are matched first on date + team + both team names, then on
 * date + team + home/away. The looser match lets the iCal feed replace an RFU
 * entry for the same team even if the opponent is spelled slightly differently.
 */
function mergeFixtures(...sources: FixtureSeed[][]): Fixture[] {
  const merged: Fixture[] = [];

  const exactKey = (f: FixtureSeed) =>
    [f.date, f.team, f.homeTeam, f.awayTeam].map(normalizeName).join("|");

  const teamsKey = (f: FixtureSeed) =>
    [f.date, f.homeTeam, f.awayTeam].map(normalizeName).join("|");

  const looseKey = (f: FixtureSeed) =>
    [f.date, f.team, f.home ? "home" : "away"].map(normalizeName).join("|");

  const hasSpecificTeam = (f: FixtureSeed) => {
    const team = normalizeName(f.team);
    return team !== "" && team !== "club";
  };

  sources.forEach((source, sourceIndex) => {
    source.forEach((fixture, index) => {
      const complete: Fixture = {
        ...fixture,
        id: fixture.id ?? `merged-${sourceIndex}-${index}`,
      };

      const exactIndex = merged.findIndex((f) => exactKey(f) === exactKey(complete));
      if (exactIndex !== -1) {
        merged[exactIndex] = complete;
        return;
      }

      // Same teams on the same day, but one source could not work out the team
      // (iCal titles sometimes omit "1st XV" etc.). Treat those as duplicates.
      const teamsIndex = merged.findIndex((f) => teamsKey(f) === teamsKey(complete));
      if (
        teamsIndex !== -1 &&
        (!hasSpecificTeam(complete) || !hasSpecificTeam(merged[teamsIndex]))
      ) {
        merged[teamsIndex] = complete;
        return;
      }

      if (hasSpecificTeam(complete)) {
        const looseIndex = merged.findIndex(
          (f) => hasSpecificTeam(f) && looseKey(f) === looseKey(complete)
        );
        if (looseIndex !== -1) {
          merged[looseIndex] = complete;
          return;
        }
      }

      merged.push(complete);
    });
  });

  return merged
    .filter((f) => f.date)
    .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
}

export async function getSouthwellFixtures(): Promise<Fixture[]> {
  const [apiFixtures, sheetFixtures, icalFixtures] = await Promise.all([
    getAPISouthwellFixtures(),
    getSheetFixtures(),
    getICalFixtures(),
  ]);

  // Precedence: RFU API → Google Sheet overrides → iCal/Spond calendar.
  return mergeFixtures(apiFixtures, sheetFixtures, icalFixtures);
}

export async function getAPISouthwellFixtures(): Promise<Fixture[]> {
  try {
    const seasonId = await getCurrentSeasonId();
    const url = `${RFU_BASE}/fixtures-and-results/full-matches?season=${seasonId}&groupId=${SOUTHWELL_CLUB_ID}`;

    const res = await fetch(url, {
      next: { revalidate: 3600 },
      headers: {
        Origin: "https://www.englandrugby.com",
        Accept: "application/json",
      },
    });

    if (!res.ok) {
      // 500 here means the upstream service is failing — nothing to parse.
      console.warn(`[rfu] fixtures request failed: ${res.status} ${res.statusText}`);
      //return await scrapeEnglandRugbyTeamPage("19820");
      return []
    }

    const data: unknown = await res.json();
    if (!isFixturesResponse(data)) {
      console.warn("[rfu] unexpected response shape from fixtures endpoint");
      return [];
    }

    return [...data.fixtures, ...data.results]
      .map((m) => normalizeMatch(m, SOUTHWELL_CLUB_ID))
      .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
  } catch (err) {
    console.error("[rfu] fixtures fetch threw:", err);
    return [];
  }
}

function isFixturesResponse(
  data: unknown
): data is { fixtures: RFUMatch[]; results: RFUMatch[] } {
  if (typeof data !== "object" || data === null) return false;
  const d = data as Record<string, unknown>;
  if (d.fixtures !== undefined && !Array.isArray(d.fixtures)) return false;
  if (d.results !== undefined && !Array.isArray(d.results)) return false;
  // Normalise missing keys to empty arrays so the caller can always spread.
  d.fixtures ??= [];
  d.results ??= [];
  return true;
}

function normalizeMatch(m: RFUMatch, clubId: number): Fixture {
  const isHome =
    m.isHome ??
    (m.homeTeam?.clubId === clubId ||
      m.homeTeam?.name?.toLowerCase().includes("southwell"));

  const homeScore = m.homeScore ?? null;
  const awayScore = m.awayScore ?? null;
  const hasScore = homeScore !== null && awayScore !== null;

  return {
    id: m.id,
    date: m.date,
    time: m.kickOff ?? "15:00",
    home: isHome,
    homeTeam: m.homeTeam?.name ?? "Southwell RFC",
    awayTeam: m.awayTeam?.name ?? "TBC",
    venue: m.venue ?? (isHome ? "Park Lane, Southwell NG25 0QN" : "Away"),
    competition: m.competition ?? "Counties 1 Midlands East (North)",
    status: hasScore ? "result" : m.status === "postponed" ? "postponed" : "upcoming",
    homeScore,
    awayScore,
    team: "1st XV",
  };
}