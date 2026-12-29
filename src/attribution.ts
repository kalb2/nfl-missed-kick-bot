import {
  athleteIdFromRef,
  collectPlays,
  fullNameFromAthlete,
  isBlockedFieldGoalReturnTouchdown,
} from "./detect.js";
import type { EspnClient } from "./espn.js";
import type { AthleteRef, GameSummary, MissedKick } from "./types.js";

/**
 * December 22 recovery: when the summary cannot identify the kicker, read only
 * the participant ESPN explicitly labels as the kicker on that exact play.
 */
export async function recoverCoreKickers(
  espn: Partial<Pick<EspnClient, "getCorePlay" | "getAthlete">>,
  misses: MissedKick[],
  summary: GameSummary,
): Promise<void> {
  if (!espn.getCorePlay) return;
  for (const miss of misses) {
    if (miss.kicker !== "Unknown kicker" || !miss.eventId) continue;
    try {
      const play = collectPlays(summary).find((p) => String(p.id) === miss.playId);
      if (!play) continue;
      if (miss.kickType === "PAT" && isBlockedFieldGoalReturnTouchdown(play)) continue;
      const core = await espn.getCorePlay(miss.eventId, miss.playId);
      if (!core) continue;
      if (core.id !== undefined && String(core.id) !== miss.playId) continue;
      const participants = (core.participants ?? []).filter((p) => (p.type ?? "").toLowerCase() === "kicker");
      const ids = [...new Set(participants.map((p) => athleteIdFromRef(p.athlete)).filter((id): id is string => Boolean(id)))];
      if (ids.length !== 1) continue;
      const id = ids[0];
      if (miss.athleteId && miss.athleteId !== id) continue;

      let known: AthleteRef | undefined = participants[0]?.athlete;
      const teams = new Set<string>();
      for (const t of summary.boxscore?.players ?? []) {
        for (const group of t.statistics ?? []) {
          for (const row of group.athletes ?? []) {
            if (athleteIdFromRef(row.athlete) !== id) continue;
            known = row.athlete;
            const competitor = summary.header?.competitions?.[0]?.competitors?.find(
              (c) => (t.team?.id && String(c.team?.id ?? c.id) === String(t.team.id)),
            );
            const team = t.team?.abbreviation ?? competitor?.team?.abbreviation;
            if (team) teams.add(team);
          }
        }
      }
      if (teams.size && (teams.size !== 1 || (miss.teamAbbr !== "UNK" && !teams.has(miss.teamAbbr)))) continue;
      let name = fullNameFromAthlete(known);
      if (!name && espn.getAthlete) name = fullNameFromAthlete(await espn.getAthlete(id));
      if (!name) continue;
      miss.kicker = name;
      miss.athleteId = id;
    } catch (err) {
      console.warn("core play kicker lookup failed for %s: %s", miss.playId, (err as Error).message);
    }
  }
}
