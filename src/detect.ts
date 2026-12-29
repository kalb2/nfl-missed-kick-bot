import type { EspnClient } from "./espn.js";
import type {
  AthleteRef,
  BoxscorePlayers,
  Competitor,
  GameContext,
  GameSummary,
  KickType,
  MissedKick,
  Play,
  WinProbabilityPoint,
} from "./types.js";
import { attachWinProbability, extractWinProbability } from "./win-probability.js";

const FG_MISS_TYPE_ID = "60";
const PAT_MISS_TYPE_ID = "62";
const PAT_GOOD_TYPE_ID = "61";
/** ESPN `pointAfterAttempt.id` for a blocked extra point (text "Blocked PAT"). */
const PAT_BLOCKED_TYPE_ID = "43";

/** ESPN PBP uses "W.Lutz" or "W. Lutz". Last name cannot include another "X." */
const FG_KICKER_RE =
  /([A-Z]\.\s*[\p{L}'’-]+)\s+(\d+)\s+yard (?:fair[- ]catch (?:free[- ]kick )?)?field goal/u;
const PAT_KICKER_RE = /([A-Z]\.\s*[\p{L}'’-]+)\s+extra point/giu;
/**
 * Scoring-summary wording: "(Riley Patterson PAT failed)", "(Riley Patterson Kick)".
 * The drive PBP for the same play can drop the name entirely: "(  PAT failed)".
 */
const PAT_FULLNAME_RE =
  /\(\s*(\p{Lu}[\p{L}'’.-]*(?:\s+[\p{L}'’.-]+){1,3}?)\s+(?:PAT|Kick)\b[^)]*\)/u;
const TWO_POINT_RE = /two[- ]point/i;
const INITIAL_NAME_RE = /^[A-Za-z]\.\s*[\p{L}'’.\-]+$/u;
const NAME_SUFFIXES = new Set(["jr", "sr", "ii", "iii", "iv", "v"]);
const RESULT_RE =
  /(?:is\s+)?No Good(?:,\s*)?([^.,]+)?|field goal is BLOCKED|extra point is BLOCKED|BLOCKED/i;
const PAT_NO_GOOD_RE = /extra point is No Good/i;
const PAT_BLOCKED_RE = /extra point is Blocked/i;

/**
 * Walk a summary (or any ESPN JSON blob) and collect play-like objects.
 * ESPN puts plays on `drives.previous[]` / `drives.current` and sometimes
 * other arrays; we take every `plays[]` plus objects that look like plays.
 */
export function collectPlays(root: unknown): Play[] {
  const out: Play[] = [];
  const seen = new Set<string>();

  const add = (play: Play): void => {
    if (!play || typeof play !== "object") return;
    if (!play.id || (!play.type && !play.text && !play.pointAfterAttempt)) return;
    const id = String(play.id);
    if (seen.has(id)) {
      const first = out.find((p) => String(p.id) === id);
      if (first && play.text && play.text !== first.text) {
        first.altTexts = [...(first.altTexts ?? []), play.text];
      }
      if (first && !first.pointAfterAttempt && play.pointAfterAttempt) {
        first.pointAfterAttempt = play.pointAfterAttempt;
      }
      if (first && !first.teamParticipants?.length && play.teamParticipants?.length) {
        first.teamParticipants = play.teamParticipants;
      }
      return;
    }
    seen.add(id);
    // Shallow copy so merging duplicate-id texts never mutates the ESPN payload.
    out.push({ ...play });
  };

  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj.plays)) {
      for (const item of obj.plays) add(item as Play);
    }
    if (looksLikePlay(obj)) add(obj as Play);
    for (const [key, value] of Object.entries(obj)) {
      if (key === "plays") continue;
      walk(value);
    }
  };

  walk(root);
  const summary = root as Partial<GameSummary> | null;
  if (summary && typeof summary === "object" && Array.isArray(summary.scoringPlays)) {
    for (const scoring of summary.scoringPlays) {
      if (!scoring?.id || !scoring.team) continue;
      const play = out.find((p) => String(p.id) === String(scoring.id));
      if (play) play.scoringTeam = { id: scoring.team.id, abbreviation: scoring.team.abbreviation };
    }
  }
  return out;
}

function looksLikePlay(obj: Record<string, unknown>): boolean {
  if (obj.id === undefined || obj.id === null) return false;
  const type = obj.type as { text?: string; id?: unknown } | undefined;
  return Boolean(type?.text || obj.text || obj.pointAfterAttempt);
}

/** ESPN sometimes rewrites a blocked field goal returned for a touchdown as a scoring summary. */
export function isBlockedFieldGoalReturnTouchdown(play: Play): boolean {
  const typeId = String(play.type?.id ?? "");
  const typeText = play.type?.text ?? "";
  return typeId === "38" || /blocked (?:field goal|fg) touchdown/i.test(typeText);
}

function isBlockedFieldGoal(play: Play): boolean {
  if (isBlockedFieldGoalReturnTouchdown(play)) return true;
  const typeId = String(play.type?.id ?? "");
  if (typeId === "18" || /blocked (?:field goal|fg)/i.test(play.type?.text ?? "")) return true;
  return [play.text, play.shortText, ...(play.altTexts ?? [])].some((t) =>
    Boolean(t && /(?:return of (?:a )?blocked (?:field goal|fg)|blocked (?:field goal|fg) return)/i.test(t)),
  );
}

export function isFieldGoalMiss(play: Play): boolean {
  if (isBlockedFieldGoal(play)) return true;
  const typeId = String(play.type?.id ?? "");
  const typeText = play.type?.text ?? "";
  if (typeId === FG_MISS_TYPE_ID || typeText === "Field Goal Missed") return true;
  if (/field goal missed/i.test(typeText)) return true;
  if (/field goal is No Good/i.test(play.text ?? "")) return true;
  if (/field goal is BLOCKED/i.test(play.text ?? "")) return true;
  return false;
}

function isBlockedPointAfter(paa: NonNullable<Play["pointAfterAttempt"]>): boolean {
  const paaId = String(paa.id ?? "");
  return paaId === PAT_BLOCKED_TYPE_ID || paa.text === "Blocked PAT" || paa.abbreviation === "Blocked PAT";
}

export function isExtraPointMiss(play: Play): boolean {
  const paa = play.pointAfterAttempt;
  if (paa) {
    const paaId = String(paa.id ?? "");
    if (paaId === PAT_GOOD_TYPE_ID || paa.text === "Extra Point Good") return false;
    // 2-pt tries (and fakes) are not kicks.
    if (paa.value === 2 || TWO_POINT_RE.test(`${paa.text ?? ""} ${paa.abbreviation ?? ""}`)) return false;
    if (paaId === PAT_MISS_TYPE_ID || paa.text === "Extra Point Missed") return true;
    // Blocked PATs are not id 62. ESPN attaches id 43 / "Blocked PAT" to the TD play.
    if (isBlockedPointAfter(paa)) return true;
  }
  const typeId = String(play.type?.id ?? "");
  const typeText = play.type?.text ?? "";
  if (typeId === PAT_MISS_TYPE_ID || typeText === "Extra Point Missed") return true;
  // Structured PAA is preferred; text is a backup when ESPN omits pointAfterAttempt.
  const text = `${play.text ?? ""} ${play.shortText ?? ""}`;
  if (PAT_NO_GOOD_RE.test(text) || PAT_BLOCKED_RE.test(text)) return true;
  return false;
}

export function classifyMiss(play: Play): KickType | null {
  // PAT miss is often attached to the TD play, so check it first.
  if (isExtraPointMiss(play)) return "PAT";
  if (isFieldGoalMiss(play)) return "FG";
  return null;
}

function lastCapture(text: string, re: RegExp): string | undefined {
  const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
  const copy = new RegExp(re.source, flags);
  let last: string | undefined;
  for (const match of text.matchAll(copy)) last = match[1];
  return last;
}

export function parseKicker(text: string, kickType: KickType): string {
  // A blocked field goal returned for a touchdown can involve two different kickers.
  const blockedReturn = /(?:blocked (?:field goal|fg)|field goal is blocked)/i.test(text);
  if (kickType === "FG") {
    const m = text.match(FG_KICKER_RE);
    if (m) return m[1];
    if (blockedReturn) return "Unknown kicker";
  }
  const pat = lastCapture(text, PAT_KICKER_RE);
  if (pat) return pat;
  const full = text.match(PAT_FULLNAME_RE);
  if (full && !TWO_POINT_RE.test(full[0])) return full[1].trim();
  const fg = text.match(FG_KICKER_RE);
  if (fg && !(kickType === "PAT" && blockedReturn)) return fg[1];
  return "Unknown kicker";
}

export function isInitialStyleName(name: string): boolean {
  return INITIAL_NAME_RE.test(name.trim());
}

export function kickerNameTokens(name: string): string[] {
  const tokens = name
    .normalize("NFKD")
    .replace(/['’]/g, "")
    .replace(/[.]/g, " ")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  while (tokens.length > 1 && NAME_SUFFIXES.has(tokens[tokens.length - 1].toLowerCase())) {
    tokens.pop();
  }
  return tokens;
}

export function compactKickerName(name: string): string {
  return kickerNameTokens(name).join("").toLowerCase();
}

/** First initial + last name, e.g. Wil Lutz / W. Lutz → wlutz. */
export function initialLastCompact(name: string): string | undefined {
  const tokens = kickerNameTokens(name);
  if (tokens.length < 2) return undefined;
  const first = tokens[0];
  const last = tokens[tokens.length - 1];
  if (!first || !last) return undefined;
  return `${first[0]}${last}`.toLowerCase();
}

export function fullNameFromAthlete(athlete?: AthleteRef): string | undefined {
  if (!athlete) return undefined;
  const firstLast = [athlete.firstName, athlete.lastName]
    .map((part) => (typeof part === "string" ? part.trim() : ""))
    .filter(Boolean)
    .join(" ");
  const candidates = [athlete.displayName, athlete.fullName, firstLast].filter(
    (part): part is string => Boolean(part && part.trim()),
  );
  for (const raw of candidates) {
    const name = raw.replace(/\s+/g, " ").trim();
    if (isInitialStyleName(name)) continue;
    if (kickerNameTokens(name).length < 2) continue;
    if (name.split(/\s+/)[0]?.replace(/[.]/g, "").length < 2) continue;
    return name;
  }
  return undefined;
}

export interface KickingRosterEntry {
  athlete: AthleteRef;
  teamId?: string;
  teamAbbr?: string;
}

/** Boxscore kicking athletes, kept with the team they kick for. */
export function kickingRosterFromSummary(summary: GameSummary): KickingRosterEntry[] {
  const out: KickingRosterEntry[] = [];
  const seen = new Set<string>();
  const players = summary.boxscore?.players;
  if (!Array.isArray(players)) return out;

  for (const team of players as BoxscorePlayers[]) {
    for (const group of team.statistics ?? []) {
      if ((group.name ?? "").toLowerCase() !== "kicking") continue;
      for (const row of group.athletes ?? []) {
        const athlete = row.athlete;
        if (!athlete) continue;
        const id = athleteIdFromRef(athlete);
        const key = id || fullNameFromAthlete(athlete) || athlete.displayName;
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push({
          athlete,
          ...(team.team?.id ? { teamId: String(team.team.id) } : {}),
          ...(team.team?.abbreviation ? { teamAbbr: team.team.abbreviation } : {}),
        });
      }
    }
  }
  return out;
}

export function kickingAthletesFromSummary(summary: GameSummary): AthleteRef[] {
  return kickingRosterFromSummary(summary).map((row) => row.athlete);
}

export function kickerAthleteFromPlay(play: Play): AthleteRef | undefined {
  const participants = play.participants;
  if (Array.isArray(participants)) {
    const kicker = participants.find((p) => (p.type ?? "").toLowerCase() === "kicker");
    if (kicker?.athlete) return kicker.athlete;
  }
  if (Array.isArray(play.athletesInvolved) && play.athletesInvolved.length > 0) {
    const text = play.text || play.shortText || "";
    const parsed = parseKicker(text, classifyMiss(play) ?? "FG");
    const parsedLast = initialLastCompact(parsed) ?? compactKickerName(parsed);
    const named = play.athletesInvolved.find((athlete) => {
      const full = fullNameFromAthlete(athlete);
      if (!full || parsed === "Unknown kicker") return Boolean(full);
      const key = initialLastCompact(full) ?? compactKickerName(full);
      return Boolean(parsedLast && key && (key === parsedLast || compactKickerName(full) === compactKickerName(parsed)));
    });
    if (named) return named;
    const anyNamed = play.athletesInvolved.find((athlete) => fullNameFromAthlete(athlete));
    if (anyNamed && play.athletesInvolved.length === 1) return anyNamed;
  }
  if (play.athlete && fullNameFromAthlete(play.athlete)) return play.athlete;
  return play.athlete;
}

function athleteNameMatches(parsed: string, athlete: AthleteRef): boolean {
  if (parsed === "Unknown kicker") return false;
  const parsedLast = lastToken(parsed);
  const athleteLast = athlete.lastName
    ? lastToken(athlete.lastName)
    : lastToken(fullNameFromAthlete(athlete) || athlete.displayName || athlete.fullName || "");
  if (!parsedLast || !athleteLast || parsedLast !== athleteLast) return false;
  const parsedInitial = firstInitial(parsed);
  const athleteInitial = firstInitial(
    athlete.firstName || fullNameFromAthlete(athlete) || athlete.displayName || "",
  );
  if (parsedInitial && athleteInitial) return parsedInitial === athleteInitial;
  return true;
}

function lastToken(name: string): string | undefined {
  const tokens = kickerNameTokens(name);
  return tokens[tokens.length - 1]?.toLowerCase();
}

function firstInitial(name: string): string | undefined {
  const tokens = kickerNameTokens(name);
  return tokens[0]?.[0]?.toLowerCase();
}

export function matchKickerAthlete(
  parsed: string,
  athleteId: string | undefined,
  roster: AthleteRef[],
): AthleteRef | undefined {
  if (athleteId) {
    const byId = roster.find((athlete) => athleteIdFromRef(athlete) === athleteId);
    if (byId) return byId;
  }
  const matches = roster.filter((athlete) => athleteNameMatches(parsed, athlete));
  if (matches.length === 1) return matches[0];
  return undefined;
}

/** Only a participant ESPN explicitly marks as the kicker identifies an otherwise unnamed kick. */
function explicitKickerParticipant(play: Play, kickType: KickType): AthleteRef | undefined {
  if (kickType === "PAT" && isBlockedFieldGoalReturnTouchdown(play)) {
    // ESPN's "kicker" participant on this play is the original field-goal kicker.
    return play.participants?.find((p) => (p.type ?? "").toLowerCase() === "patkicker")?.athlete;
  }
  return play.participants?.find((p) => (p.type ?? "").toLowerCase() === "kicker")?.athlete;
}

export function resolveKickerName(
  play: Play,
  kickType: KickType,
  roster: AthleteRef[] = [],
): { kicker: string; athleteId?: string } {
  const texts = [play.text, play.shortText, ...(play.altTexts ?? [])].filter(
    (t): t is string => Boolean(t),
  );
  let parsed = "Unknown kicker";
  for (const t of texts) {
    parsed = isBlockedFieldGoal(play)
      ? (directKickName(t, kickType) ?? "Unknown kicker")
      : parseKicker(t, kickType);
    if (parsed !== "Unknown kicker") break;
  }
  // Touchdown runners/returners are not kickers. Ignore generic athletes unless
  // the text itself names the kicker or ESPN marks that participant as the kicker.
  const unsafeGeneric = parsed === "Unknown kicker" &&
    (kickType === "PAT" || isBlockedFieldGoalReturnTouchdown(play)) &&
    (Boolean(play.pointAfterAttempt) || isBlockedFieldGoalReturnTouchdown(play) || /touchdown/i.test(play.type?.text ?? ""));
  const restricted = unsafeGeneric || (kickType === "PAT" && isBlockedFieldGoalReturnTouchdown(play));
  const playAthlete = restricted ? explicitKickerParticipant(play, kickType) : kickerAthleteFromPlay(play);
  const playId = restricted
    ? athleteIdFromRef(playAthlete)
    : athleteIdFromPlay(play) ?? athleteIdFromRef(playAthlete);
  const fromPlay = fullNameFromAthlete(playAthlete);
  if (fromPlay) {
    return { kicker: fromPlay, ...(playId ? { athleteId: playId } : {}) };
  }

  const rosterMatch = matchKickerAthlete(parsed, playId, roster);
  const fromRoster = fullNameFromAthlete(rosterMatch);
  const rosterId = athleteIdFromRef(rosterMatch);
  const athleteId = playId ?? rosterId;
  if (fromRoster) {
    return { kicker: fromRoster, ...(athleteId ? { athleteId } : {}) };
  }

  return { kicker: parsed, ...(athleteId ? { athleteId } : {}) };
}

export async function enrichKickerNames(
  espn: Pick<EspnClient, "getAthlete"> | { getAthlete?: EspnClient["getAthlete"] },
  misses: MissedKick[],
): Promise<void> {
  const getAthlete = espn.getAthlete?.bind(espn);
  if (!getAthlete) return;

  const needed = misses.filter(
    (miss) =>
      miss.athleteId && (isInitialStyleName(miss.kicker) || miss.kicker === "Unknown kicker"),
  );
  if (needed.length === 0) return;

  const ids = [...new Set(needed.map((miss) => miss.athleteId!))];
  const names = new Map<string, string>();
  await Promise.all(
    ids.map(async (id) => {
      try {
        const athlete = await getAthlete(id);
        const name = fullNameFromAthlete(athlete);
        if (name) names.set(id, name);
      } catch (err) {
        console.warn("athlete profile failed for %s: %s", id, (err as Error).message);
      }
    }),
  );

  for (const miss of needed) {
    const name = miss.athleteId ? names.get(miss.athleteId) : undefined;
    if (name) miss.kicker = name;
  }
}

export function parseDistance(play: Play, kickType: KickType): number | undefined {
  if (kickType !== "FG") return undefined;
  const fromText = play.text?.match(/(\d+)\s+yard (?:fair[- ]catch (?:free[- ]kick )?)?field goal/i);
  if (fromText) return Number.parseInt(fromText[1], 10);
  const typeId = String(play.type?.id ?? "");
  if (typeId === FG_MISS_TYPE_ID && typeof play.statYardage === "number" && play.statYardage > 0) {
    return play.statYardage;
  }
  return undefined;
}

export function parseResult(text: string): string {
  const blocked = /blocked/i.test(text);
  const match = text.match(RESULT_RE);
  const detail = match?.[1]?.trim();
  if (detail) {
    const cleaned = detail.replace(/\s+/g, " ").replace(/,$/, "");
    if (cleaned) return cleaned;
  }
  if (blocked) return "Blocked";
  if (/no good/i.test(text)) return "No Good";
  return "No Good";
}

export function formatQuarter(period?: number): string {
  if (!period || period < 1) return "Q?";
  if (period <= 4) return `Q${period}`;
  if (period === 5) return "OT";
  return `OT${period - 4}`;
}

function competitorAbbr(c: Competitor): string {
  return c.team?.abbreviation || c.id || "?";
}

function competitorName(c: Competitor): string {
  return c.team?.displayName || c.team?.name || competitorAbbr(c);
}

function competitorById(competitors: Competitor[], id?: string): Competitor | undefined {
  if (!id) return undefined;
  return competitors.find((c) => c.id === id || c.team?.id === id);
}

function competitorByAbbr(competitors: Competitor[], abbr?: string): Competitor | undefined {
  if (!abbr) return undefined;
  const key = abbr.trim().toUpperCase();
  return competitors.find((c) => competitorAbbr(c).toUpperCase() === key);
}

/** Interception, fumble, punt, and kickoff returns. ESPN still labels the snapping team "offense". */
export function isReturnTouchdown(play: Play): boolean {
  return /return\s+touchdown/i.test(play.type?.text ?? "") || isBlockedFieldGoalReturnTouchdown(play);
}

export function teamFromPlay(play: Play, competitors: Competitor[]): Competitor | undefined {
  const offenseId =
    play.teamParticipants?.find((p) => p.type === "offense")?.id ||
    play.start?.team?.id ||
    play.team?.id;
  return competitorById(competitors, offenseId);
}

/**
 * On a return touchdown the scoring team kicked the PAT. Prefer that kicker's
 * boxscore team; otherwise the defense participant (the team that scored).
 */
export function teamForKick(
  play: Play,
  kickType: KickType,
  competitors: Competitor[],
  resolved: { kicker: string; athleteId?: string },
  roster: KickingRosterEntry[] = [],
): Competitor | undefined {
  const offense = teamFromPlay(play, competitors);
  if (kickType !== "PAT" || !isReturnTouchdown(play)) return offense;

  if (resolved.kicker && resolved.kicker !== "Unknown kicker") {
    const match = matchKickerAthlete(
      resolved.kicker,
      resolved.athleteId,
      roster.map((row) => row.athlete),
    );
    const row = match ? roster.find((entry) => entry.athlete === match) : undefined;
    const fromKicker = row
      ? competitorById(competitors, row.teamId) ?? competitorByAbbr(competitors, row.teamAbbr)
      : undefined;
    if (fromKicker) return fromKicker;
  }

  const defenseId = play.teamParticipants?.find((p) => (p.type ?? "").toLowerCase() === "defense")?.id;
  return competitorById(competitors, defenseId) ?? offense;
}

export function buildGameContext(
  eventId: string,
  summary: GameSummary,
  fallback?: Partial<GameContext>,
): GameContext {
  const headerComp = summary.header?.competitions?.[0];
  const competitors = headerComp?.competitors ?? fallback?.competitors ?? [];
  return {
    eventId,
    shortName: fallback?.shortName || "",
    date: fallback?.date,
    statusState: fallback?.statusState,
    competitors,
  };
}

export function matchupLabel(competitors: Competitor[], shortName?: string): string {
  if (shortName) return shortName;
  const home = competitors.find((c) => c.homeAway === "home");
  const away = competitors.find((c) => c.homeAway === "away");
  if (away && home) return `${competitorAbbr(away)} @ ${competitorAbbr(home)}`;
  return competitors.map(competitorAbbr).join(" vs ");
}

const ATHLETE_REF_RE = /\/athletes\/(\d+)/i;

export function athleteIdFromRef(athlete?: AthleteRef): string | undefined {
  if (!athlete) return undefined;
  if (athlete.id !== undefined && athlete.id !== null && String(athlete.id).length > 0) {
    return String(athlete.id);
  }
  const match = athlete.$ref?.match(ATHLETE_REF_RE);
  return match?.[1];
}

/** Prefer a participant marked as the kicker; ignore rushers/receivers on PAT-on-TD plays. */
export function athleteIdFromPlay(play: Play): string | undefined {
  const participants = play.participants;
  if (Array.isArray(participants)) {
    const kicker = participants.find((p) => (p.type ?? "").toLowerCase() === "kicker");
    const fromKicker = athleteIdFromRef(kicker?.athlete);
    if (fromKicker) return fromKicker;
  }
  if (Array.isArray(play.athletesInvolved)) {
    for (const athlete of play.athletesInvolved) {
      const id = athleteIdFromRef(athlete);
      if (id) return id;
    }
  }
  return athleteIdFromRef(play.athlete);
}

interface ResolvedKicker {
  kicker: string;
  athleteId?: string;
}

function competitorForTeam(
  competitors: Competitor[],
  team?: { id?: string; abbreviation?: string },
): Competitor | undefined {
  if (!team) return undefined;
  return (team.id !== undefined ? competitorById(competitors, String(team.id)) : undefined)
    ?? competitorByAbbr(competitors, team.abbreviation);
}

function opponentOf(competitors: Competitor[], team?: Competitor): Competitor | undefined {
  if (!team || competitors.length !== 2) return undefined;
  const others = competitors.filter((c) => c !== team);
  return others.length === 1 ? others[0] : undefined;
}

/** The team responsible for this particular kick; never infer it from the other team's kicker. */
export function kickingTeamWithoutGuessing(
  play: Play,
  kickType: KickType,
  competitors: Competitor[],
): Competitor | undefined {
  const offense =
    competitorById(competitors, play.teamParticipants?.find((p) => p.type === "offense")?.id) ??
    competitorById(competitors, play.start?.team?.id);
  const defense = competitorById(
    competitors,
    play.teamParticipants?.find((p) => (p.type ?? "").toLowerCase() === "defense")?.id,
  );
  const scoring = competitorForTeam(competitors, play.scoringTeam);

  if (kickType === "PAT" && isReturnTouchdown(play)) {
    return scoring ?? defense ?? competitorForTeam(competitors, play.end?.team);
  }
  if (kickType === "FG" && isBlockedFieldGoalReturnTouchdown(play)) {
    if (offense) return offense;
    const returning = scoring ?? defense ?? competitorForTeam(competitors, play.team);
    return opponentOf(competitors, returning);
  }
  return offense ?? competitorForTeam(competitors, play.team);
}

function sameTeam(rowTeam: { id?: string; abbreviation?: string } | undefined, team: Competitor): boolean {
  if (!rowTeam) return false;
  if (rowTeam.id !== undefined && (team.team?.id !== undefined || team.id !== undefined)) {
    return String(rowTeam.id) === String(team.team?.id ?? team.id) || String(rowTeam.id) === String(team.id);
  }
  return Boolean(
    rowTeam.abbreviation &&
    team.team?.abbreviation &&
    rowTeam.abbreviation.toUpperCase() === team.team.abbreviation.toUpperCase(),
  );
}

function candidateFromAthlete(athlete?: AthleteRef): ResolvedKicker[] {
  if (!athlete) return [];
  const name = fullNameFromAthlete(athlete) ?? athlete.displayName?.trim() ?? athlete.fullName?.trim();
  const id = athleteIdFromRef(athlete);
  if (!name || name === "Unknown kicker") {
    // Preserve an unreadable row so it cannot make an ambiguous list look unique.
    return [{ kicker: "Unknown kicker", ...(id ? { athleteId: id } : {}) }];
  }
  return [{ kicker: name, ...(id ? { athleteId: id } : {}) }];
}

function compatibleKickers(a: ResolvedKicker, b: ResolvedKicker): boolean {
  if (a.kicker === "Unknown kicker" || b.kicker === "Unknown kicker") {
    return Boolean(a.athleteId && b.athleteId && a.athleteId === b.athleteId);
  }
  if (a.athleteId && b.athleteId) return a.athleteId === b.athleteId;
  if (compactKickerName(a.kicker) === compactKickerName(b.kicker)) return true;
  if (isInitialStyleName(a.kicker) || isInitialStyleName(b.kicker)) {
    const ai = initialLastCompact(a.kicker);
    return Boolean(ai && ai === initialLastCompact(b.kicker));
  }
  return false;
}

function uniqueKicker(candidates: ResolvedKicker[]): ResolvedKicker | undefined {
  if (!candidates.length) return undefined;
  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      if (!compatibleKickers(candidates[i], candidates[j])) return undefined;
    }
  }
  // Prefer a full name over initials, and retain any known athlete id.
  const best = candidates.find((c) => !isInitialStyleName(c.kicker) && c.kicker !== "Unknown kicker") ?? candidates[0];
  if (best.kicker === "Unknown kicker") return undefined;
  const id = candidates.find((c) => c.athleteId)?.athleteId;
  return { kicker: best.kicker, ...(id ? { athleteId: id } : {}) };
}

function distinctKickerCount(candidates: ResolvedKicker[]): number {
  if (!candidates.length) return 0;
  return uniqueKicker(candidates) ? 1 : 2;
}

function directKickName(text: string, kind: KickType): string | undefined {
  if (kind === "FG") return text.match(FG_KICKER_RE)?.[1];
  const pat = lastCapture(text, PAT_KICKER_RE);
  if (pat) return pat;
  const full = text.match(PAT_FULLNAME_RE);
  if (full && !TWO_POINT_RE.test(full[0])) return full[1].trim();
  return undefined;
}

interface GameRoster {
  team?: { id?: string; abbreviation?: string };
  roster?: Array<{
    athlete?: AthleteRef;
    active?: boolean;
    didNotPlay?: boolean;
    position?: { abbreviation?: string; name?: string };
    id?: string | number;
    displayName?: string;
    fullName?: string;
    firstName?: string;
    lastName?: string;
  }>;
}

function teamGameAthletes(summary: GameSummary, team: Competitor): AthleteRef[] {
  const out: AthleteRef[] = [];
  for (const group of summary.boxscore?.players ?? []) {
    if (!sameTeam(group.team, team)) continue;
    for (const stat of group.statistics ?? []) {
      for (const row of stat.athletes ?? []) if (row.athlete) out.push(row.athlete);
    }
  }
  if (Array.isArray(summary.rosters)) {
    for (const roster of summary.rosters as GameRoster[]) {
      if (!sameTeam(roster.team, team)) continue;
      for (const row of roster.roster ?? []) out.push(row.athlete ?? row);
    }
  }
  return out;
}

function expandCandidate(name: string, athletes: AthleteRef[]): ResolvedKicker {
  const matches = athletes.filter((a) => {
    const full = fullNameFromAthlete(a);
    if (!full) return false;
    return compatibleKickers({ kicker: name }, { kicker: full });
  });
  const candidates = matches.flatMap(candidateFromAthlete);
  if (candidates.length) {
    const unique = uniqueKicker(candidates);
    if (unique) return unique;
    return { kicker: "Unknown kicker" };
  }
  return { kicker: name };
}

/** Kickers explicitly named on this team's field goals and extra points, or listed as its game roster kickers. */
function gameKickersForTeam(summary: GameSummary, plays: Play[], game: GameContext, team: Competitor): ResolvedKicker[] {
  const athletes = teamGameAthletes(summary, team);
  const out: ResolvedKicker[] = [];

  if (Array.isArray(summary.rosters)) {
    for (const roster of summary.rosters as GameRoster[]) {
      if (!sameTeam(roster.team, team)) continue;
      for (const row of roster.roster ?? []) {
        if (row.active === false || row.didNotPlay === true) continue;
        const athlete = row.athlete ?? row;
        const position = row.position ?? athlete.position;
        if (position && (/^(?:PK|K)$/i.test(position.abbreviation ?? "") || /^(?:place)?kicker$/i.test(position.name ?? ""))) {
          out.push(...candidateFromAthlete(athlete));
        }
      }
    }
  }

  for (const other of plays) {
    for (const kind of ["FG", "PAT"] as KickType[]) {
      const otherTeam = kickingTeamWithoutGuessing(other, kind, game.competitors);
      if (otherTeam !== team) continue;
      const names: string[] = [];
      for (const text of [other.text, other.shortText, ...(other.altTexts ?? [])]) {
        if (!text) continue;
        const name = directKickName(text, kind);
        if (name) names.push(name);
      }
      for (const name of names) out.push(expandCandidate(name, athletes));
      const otherType = other.type?.text ?? "";
      const isPlaceKick = /field goal|extra point|touchdown|conversion|blocked fg/i.test(otherType);
      const participants = isPlaceKick ? other.participants ?? [] : [];
      for (const participant of participants) {
        const role = (participant.type ?? "").toLowerCase();
        if (role !== "kicker") continue;
        // On a blocked field goal returned for a touchdown, ESPN's "kicker" is the original field-goal kicker.
        const participantKind: KickType =
          isExtraPointMiss(other) || other.pointAfterAttempt || /touchdown/i.test(other.type?.text ?? "")
            ? (isBlockedFieldGoal(other) ? "FG" : "PAT")
            : "FG";
        if (participantKind !== kind || !participant.athlete) continue;
        const id = athleteIdFromRef(participant.athlete);
        const known = id ? athletes.find((a) => athleteIdFromRef(a) === id) : undefined;
        out.push(...candidateFromAthlete(known ?? participant.athlete));
      }
    }
  }
  return out;
}

function boxKickersForTeam(summary: GameSummary, team: Competitor): ResolvedKicker[] {
  const out: ResolvedKicker[] = [];
  for (const group of summary.boxscore?.players ?? []) {
    if (!sameTeam(group.team, team)) continue;
    for (const stat of group.statistics ?? []) {
      if ((stat.name ?? "").toLowerCase() !== "kicking") continue;
      for (const row of stat.athletes ?? []) out.push(...candidateFromAthlete(row.athlete));
    }
  }
  return out;
}

/**
 * Fallback for a play that does not identify its kicker:
 *   1. the team's game kicker in the box score, if unambiguous
 *   2. the only kicker for that team elsewhere in this game
 * Multiple or conflicting kickers stay unknown.
 */
export function fallbackKicker(
  summary: GameSummary,
  plays: Play[],
  play: Play,
  game: GameContext,
  kickType: KickType,
): { resolved?: ResolvedKicker; team?: Competitor } {
  const team = kickingTeamWithoutGuessing(play, kickType, game.competitors);
  if (!team) return {};
  const box = boxKickersForTeam(summary, team);
  const gameKickers = gameKickersForTeam(summary, plays, game, team);
  if (box.length) {
    if (distinctKickerCount(box) !== 1) return { team };
    const resolved = uniqueKicker([...box, ...gameKickers]);
    return { ...(resolved ? { resolved } : {}), team };
  }
  const resolved = uniqueKicker(gameKickers);
  return { ...(resolved ? { resolved } : {}), team };
}

export function toMissedKick(
  play: Play,
  game: GameContext,
  roster: AthleteRef[] = [],
  kickingRoster: KickingRosterEntry[] = [],
): MissedKick | null {
  const kickType = classifyMiss(play);
  if (!kickType || !play.id) return null;

  const text = play.text || play.shortText || "";
  const resolved = resolveKickerName(play, kickType, roster);
  let team = teamForKick(play, kickType, game.competitors, resolved, kickingRoster);
  if (kickType === "FG" && isBlockedFieldGoalReturnTouchdown(play)) {
    team = kickingTeamWithoutGuessing(play, kickType, game.competitors);
  } else if (kickType === "PAT" && isReturnTouchdown(play)) {
    // If the PAT itself names its kicker, keep that kicker's team. Otherwise use the scoring team.
    const knownKicker = resolved.kicker !== "Unknown kicker" && matchKickerAthlete(
      resolved.kicker, resolved.athleteId, kickingRoster.map((row) => row.athlete),
    );
    if (!knownKicker) {
      team = kickingTeamWithoutGuessing(play, kickType, game.competitors) ?? team;
    }
  }
  const home = game.competitors.find((c) => c.homeAway === "home");
  const away = game.competitors.find((c) => c.homeAway === "away");

  const altTexts = (play.altTexts ?? []).filter((t) => t && t !== text);
  return {
    ...(altTexts.length ? { altPlayTexts: altTexts } : {}),
    playId: String(play.id),
    eventId: game.eventId,
    kickType,
    playType: `${play.type?.id ?? ""}/${play.pointAfterAttempt?.id ?? ""}`,
    kicker: resolved.kicker,
    ...(resolved.athleteId ? { athleteId: resolved.athleteId } : {}),
    teamAbbr: team ? competitorAbbr(team) : "UNK",
    teamName: team ? competitorName(team) : "Unknown team",
    distance: parseDistance(play, kickType),
    result: parseResult(text),
    quarter: formatQuarter(play.period?.number),
    clock: play.clock?.displayValue || "?:??",
    awayAbbr: away ? competitorAbbr(away) : "AWAY",
    homeAbbr: home ? competitorAbbr(home) : "HOME",
    awayScore: play.awayScore,
    homeScore: play.homeScore,
    matchup: matchupLabel(game.competitors, game.shortName),
    playText: text,
  };
}

/**
 * FG misses (and standalone Extra Point Missed plays) can use the play's WP
 * swing. PAT misses attached to a TD play cannot — that delta includes the TD.
 * A blocked PAT (pointAfterAttempt id 43) is still attached to the touchdown,
 * so the play type stays the TD and win probability stays off.
 */
export function canAttributeWinProbability(play: Play, kickType: KickType): boolean {
  if (kickType === "FG") return true;
  const typeId = String(play.type?.id ?? "");
  const typeText = play.type?.text ?? "";
  return typeId === PAT_MISS_TYPE_ID || typeText === "Extra Point Missed";
}

export function attachAvailableWinProbability(
  misses: MissedKick[],
  plays: Play[],
  points: WinProbabilityPoint[],
): void {
  if (!points.length) return;
  const byId = new Map(plays.map((play) => [String(play.id), play]));
  for (const miss of misses) {
    if (miss.wpDelta !== undefined) continue;
    const play = byId.get(miss.playId);
    if (!play) continue;
    const kickType = classifyMiss(play) ?? miss.kickType;
    if (!canAttributeWinProbability(play, kickType)) continue;
    attachWinProbability(miss, points);
  }
}

export function missesNeedWinProbability(misses: MissedKick[], plays: Play[]): boolean {
  const byId = new Map(plays.map((play) => [String(play.id), play]));
  return misses.some((miss) => {
    if (miss.wpDelta !== undefined) return false;
    const play = byId.get(miss.playId);
    if (!play) return miss.kickType === "FG";
    return canAttributeWinProbability(play, classifyMiss(play) ?? miss.kickType);
  });
}

const PENALTY_TYPE_ID = "8";
const NO_PLAY_RE = /\bno\s+play\b/i;
const NULLIFIED_RE = /\bnullified\b/i;
const REVERSED_RE = /\breversed\b\.?/gi;
const REPLAYED_DOWN_RE = /\breplay(?:ed)?\s+the\s+down\b|\bdown\s+(?:will\s+be\s+|was\s+|is\s+)?replayed\b/i;
/** A kick-miss phrase in play text (drive PBP or scoring-summary wording). */
const MISS_PHRASE_RE =
  /(?:field goal|extra point)\s+is\s+(?:No Good|BLOCKED)|\bPAT\s+(?:failed|blocked)\b|\bblocked\b/i;
const BETWEEN_DOWNS_RE = /enforced\s+between\s+downs/i;

/**
 * Why a play that *looks* like a miss must never be posted, or undefined when
 * it stands. ESPN keeps the original kick text when a flag erases the snap:
 *
 *   type 8 "Penalty": "J.Myers 53 yard field goal is No Good, Wide Right ...
 *   PENALTY on LAC-T.Tuipulotu, Leverage, 15 yards, enforced at LAC 35 - No Play."
 *
 * The word PENALTY alone is NOT disqualifying. A flag on the touchdown
 * (taunting, unsportsmanlike, enforced between downs or on the kickoff) does
 * not erase a PAT whose result is still recorded. Skip an accepted flag only
 * when it is on the kick itself: a field goal, or a standalone extra-point
 * play. No Play, NULLIFIED, a penalty play type, a replayed down, or a
 * reversed ruling still drop the kick.
 */
export function nullifiedReason(play: Play, scoringPlayIds?: Set<string>): string | undefined {
  const typeId = String(play.type?.id ?? "");
  if (typeId === PENALTY_TYPE_ID || /^penalty$/i.test(play.type?.text ?? "")) return "penalty play type";
  const texts = [play.text, play.shortText, ...(play.altTexts ?? [])].filter(
    (t): t is string => typeof t === "string" && t.length > 0,
  );
  const all = texts.join("\n");
  if (NO_PLAY_RE.test(all)) return "No Play";
  if (NULLIFIED_RE.test(all)) return "nullified";
  if (REPLAYED_DOWN_RE.test(all)) return "down replayed";
  // "...the play was REVERSED.<corrected play>" — only the text after the last
  // reversal is the ruling that stands. No miss phrase there → do not post.
  for (const text of texts) {
    const matches = [...text.matchAll(REVERSED_RE)];
    if (!matches.length) continue;
    const last = matches[matches.length - 1];
    const after = text.slice((last.index ?? 0) + last[0].length);
    if (!MISS_PHRASE_RE.test(after)) return "ruling reversed";
  }
  // Accepted flag on the kick itself (not a dead-ball flag on the TD) replays the try.
  const status = `${play.penalty?.status?.slug ?? ""} ${play.penalty?.status?.text ?? ""}`;
  const typeText = play.type?.text ?? "";
  const kickIsThisPlay =
    classifyMiss(play) !== "PAT" || typeId === PAT_MISS_TYPE_ID || /^extra point missed$/i.test(typeText);
  if (play.isPenalty && /accepted/i.test(status) && !BETWEEN_DOWNS_RE.test(all) && kickIsThisPlay) {
    return "accepted penalty on the kick";
  }
  // A PAT that rides on a touchdown play only stands while that TD is still a scoring play.
  if (scoringPlayIds && scoringPlayIds.size > 0 && play.scoringPlay === true && play.id) {
    if (!scoringPlayIds.has(String(play.id))) return "touchdown no longer in scoringPlays";
  }
  return undefined;
}

export function detectMissedKicks(summary: GameSummary, game: GameContext): MissedKick[] {
  const plays = collectPlays(summary);
  const kickingRoster = kickingRosterFromSummary(summary);
  const roster = kickingRoster.map((row) => row.athlete);
  const points = extractWinProbability(summary);
  const scoringPlayIds = Array.isArray(summary.scoringPlays)
    ? new Set(summary.scoringPlays.map((p) => String(p?.id ?? "")).filter(Boolean))
    : undefined;
  const misses: MissedKick[] = [];
  for (const play of plays) {
    const miss = toMissedKick(play, game, roster, kickingRoster);
    if (!miss) continue;
    const reason = nullifiedReason(play, scoringPlayIds);
    if (reason) {
      console.log("skip play %s (%s): %s", miss.playId, game.shortName, reason);
      continue;
    }
    if (miss.kicker === "Unknown kicker") {
      // An unnamed generic athlete on a touchdown may be the runner or returner.
      delete miss.athleteId;
      const explicit = explicitKickerParticipant(play, miss.kickType);
      const explicitId = athleteIdFromRef(explicit);
      if (explicitId) {
        miss.athleteId = explicitId;
      }
      const fallback = fallbackKicker(summary, plays, play, game, miss.kickType);
      if (fallback.team) {
        miss.teamAbbr = competitorAbbr(fallback.team);
        miss.teamName = competitorName(fallback.team);
      } else if (
        (miss.kickType === "PAT" && isReturnTouchdown(play)) ||
        (miss.kickType === "FG" && isBlockedFieldGoalReturnTouchdown(play))
      ) {
        miss.teamAbbr = "UNK";
        miss.teamName = "Unknown team";
      }
      if (explicitId && fallback.resolved?.athleteId && fallback.resolved.athleteId !== explicitId) {
        // The play explicitly identifies a different athlete; let profile enrichment resolve that id.
      } else if (fallback.resolved) {
        miss.kicker = fallback.resolved.kicker;
        if (fallback.resolved.athleteId) miss.athleteId = fallback.resolved.athleteId;
        else if (!explicitId) delete miss.athleteId;
      }
    } else if (!miss.athleteId && isInitialStyleName(miss.kicker)) {
      // Text named a kicker using initials. Expand only that same name using this game's data.
      const team = competitorByAbbr(game.competitors, miss.teamAbbr);
      if (team) {
        const expanded = expandCandidate(miss.kicker, teamGameAthletes(summary, team));
        if (expanded.kicker !== "Unknown kicker") miss.kicker = expanded.kicker;
        if (expanded.athleteId) miss.athleteId = expanded.athleteId;
      }
    }
    if (canAttributeWinProbability(play, miss.kickType)) {
      attachWinProbability(miss, points);
    }
    misses.push(miss);
  }
  return misses;
}
