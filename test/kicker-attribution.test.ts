import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { AlertRouter, type AlertSink } from "../src/alerts.js";
import { recoverCoreKickers } from "../src/attribution.js";
import { buildGameContext, detectMissedKicks, parseKicker } from "../src/detect.js";
import { EspnClient } from "../src/espn.js";
import { LogStateAlerter, UNKNOWN_KICKER, type IssueRef, type MissNotifier } from "../src/notify.js";
import { pollOnce } from "../src/poll.js";
import { SeenStore } from "../src/store.js";
import { SeasonTallyIndex } from "../src/tallies.js";
import type { GameSummary, MissedKick, Play, ScoreboardEvent } from "../src/types.js";

function load(name: string): GameSummary {
  return JSON.parse(readFileSync(new URL("./fixtures/" + name + ".json", import.meta.url), "utf8")) as GameSummary;
}
const PINEIRO = "4018731244436";
const REICHARD = "4018730772139";
function pineiro() { return load("recorded/fg-blocked-return-td-pineiro"); }
function reichard() { return load("recorded/fg-fair-catch-reichard"); }
function play(s: GameSummary, id: string): Play {
  const p = (s.drives?.previous ?? []).flatMap((d) => d.plays ?? []).find((x) => x.id === id);
  if (!p) throw new Error("missing fixture play " + id);
  return p;
}
function detect(s: GameSummary) {
  return detectMissedKicks(s, buildGameContext(String(s.header?.id), s));
}
function target(s: GameSummary, id = PINEIRO): MissedKick {
  const found = detect(s).filter((m) => m.playId === id);
  expect(found).toHaveLength(1);
  return found[0];
}
function isolate(s: GameSummary, id: string): GameSummary {
  s.drives = { previous: [{ plays: [play(s, id)] }] };
  return s;
}
function kicking(s: GameSummary, abbr: string) {
  const group = s.boxscore?.players?.find((t) => t.team?.abbreviation === abbr)?.statistics?.find((g) => g.name === "kicking");
  if (!group) throw new Error("missing kicking box score");
  return group;
}
const backup = { id: "999001", displayName: "Test Backup", firstName: "Test", lastName: "Backup" };

describe("recorded attribution gaps", () => {
  it("credits Pineiro's unnamed Week 15 blocked field goal returned for a touchdown to SF", () => {
    const s = pineiro();
    expect(play(s, PINEIRO).text).not.toContain("Pineiro");
    expect(target(s)).toMatchObject({
      kicker: "Eddy Pineiro", athleteId: "4034949", teamAbbr: "SF",
      kickType: "FG", result: "Blocked", quarter: "Q4", clock: "1:18",
    });
    expect(target(s).distance).toBeUndefined(); // ESPN statYardage here is the return, not the kick.
  });

  it("handles the Pineiro play when only ESPN's scoring-summary copy remains", () => {
    const s = pineiro();
    s.drives = { previous: [] };
    expect(target(s)).toMatchObject({ kicker: "Eddy Pineiro", teamAbbr: "SF", result: "Blocked" });
  });

  it("reads Reichard's name and distance from the Week 11 fair-catch free kick", () => {
    const s = reichard();
    expect(parseKicker(play(s, REICHARD).text!, "FG")).toBe("W.Reichard");
    delete s.boxscore;
    isolate(s, REICHARD);
    expect(target(s, REICHARD)).toMatchObject({ kicker: "W.Reichard", teamAbbr: "MIN", distance: 71, result: "Short" });
    expect(target(reichard(), REICHARD)).toMatchObject({ kicker: "Will Reichard", athleteId: "4567104", teamAbbr: "MIN" });
  });

  it("uses a named alternate copy before falling back to the box score", () => {
    const s = isolate(pineiro(), PINEIRO);
    s.scoringPlays![0].text = "T.Backup 40 yard field goal is BLOCKED (A.Smith). D.Jackson for 54 yards, TOUCHDOWN. TWO-POINT CONVERSION ATTEMPT.";
    expect(target(s)).toMatchObject({ kicker: "T.Backup", teamAbbr: "SF" });
  });

  it("uses Reichard's name from text even when the box score lists two Minnesota kickers", () => {
    const s = reichard();
    kicking(s, "MIN").athletes!.push({ athlete: backup });
    expect(target(s, REICHARD).kicker).toBe("Will Reichard");
  });
});

describe("unnamed-kicker fallback chain", () => {
  it("uses the kicking team's single box-score kicker, never the returning team", () => {
    const s = isolate(pineiro(), PINEIRO);
    expect(target(s)).toMatchObject({ kicker: "Eddy Pineiro", teamAbbr: "SF" });
  });

  it("uses the only kicker named on that team's other kicks when the box score is missing", () => {
    const s = pineiro();
    delete s.boxscore;
    expect(target(s)).toMatchObject({ kicker: "E.Pineiro", teamAbbr: "SF" });

    const r = reichard();
    delete r.boxscore;
    play(r, REICHARD).text = "71 yard fair catch free kick field goal is No Good, Short, Holder-B.Thorson.";
    expect(target(r, REICHARD)).toMatchObject({ kicker: "W.Reichard", teamAbbr: "MIN" });
  });

  it("expands the game's only kicker using that game's roster", () => {
    const s = isolate(pineiro(), PINEIRO);
    delete s.boxscore;
    s.rosters = [{
      team: { id: "25", abbreviation: "SF" },
      roster: [
        { athlete: { id: "4034949", displayName: "Eddy Pineiro" }, position: { abbreviation: "PK" } },
        { athlete: { id: "3125280", displayName: "Corliss Waitman" }, position: { abbreviation: "P" } },
      ],
    }];
    expect(target(s)).toMatchObject({ kicker: "Eddy Pineiro", athleteId: "4034949", teamAbbr: "SF" });
  });

  it("does not use a punter or kickoff specialist as the only kicker", () => {
    const s = isolate(pineiro(), PINEIRO);
    delete s.boxscore;
    s.drives!.previous![0].plays!.push({
      id: "kickoff", type: { id: "53", text: "Kickoff" },
      text: "C.Waitman kicks 58 yards from SF 35 to LAC 7.",
      teamParticipants: [{ id: "25", type: "offense" }],
      participants: [{ type: "kicker", athlete: { id: "3125280", displayName: "Corliss Waitman" } }],
    });
    expect(target(s).kicker).toBe(UNKNOWN_KICKER);
  });

  it("leaves the kicker unknown when the box score has two kickers for that team", () => {
    const s = pineiro();
    kicking(s, "SF").athletes!.push({ athlete: backup });
    const miss = target(s);
    expect(miss).toMatchObject({ kicker: UNKNOWN_KICKER, teamAbbr: "SF" });
    expect(miss.athleteId).toBeUndefined();
  });

  it("leaves the kicker unknown when other plays name two different kickers", () => {
    const s = pineiro();
    delete s.boxscore;
    s.drives!.previous![0].plays!.push({
      id: "other", type: { id: "59", text: "Field Goal Good" },
      text: "T.Backup 30 yard field goal is GOOD.",
      teamParticipants: [{ id: "25", type: "offense" }],
    });
    expect(target(s).kicker).toBe(UNKNOWN_KICKER);
  });

  it("does not choose a box-score kicker that conflicts with another kick in the game", () => {
    const s = pineiro();
    s.drives!.previous![0].plays!.push({
      id: "other", type: { id: "59", text: "Field Goal Good" },
      text: "T.Backup 30 yard field goal is GOOD.",
      teamParticipants: [{ id: "25", type: "offense" }],
    });
    expect(target(s).kicker).toBe(UNKNOWN_KICKER);
  });

  it("does not credit the returning player listed as a generic athlete", () => {
    const s = pineiro();
    const p = play(s, PINEIRO);
    p.athletesInvolved = [{ id: "3843769", displayName: "Donte Jackson" }];
    p.athlete = { id: "3843769", displayName: "Donte Jackson" };
    expect(target(s).kicker).toBe("Eddy Pineiro");
    isolate(s, PINEIRO);
    delete s.boxscore;
    const miss = target(s);
    expect(miss.kicker).toBe(UNKNOWN_KICKER);
    expect(miss.athleteId).toBeUndefined();
  });

  it("stays unknown if the kicking team itself is unknown", () => {
    const s = isolate(pineiro(), PINEIRO);
    const p = play(s, PINEIRO);
    delete p.teamParticipants;
    delete p.start;
    delete p.end;
    s.scoringPlays = [];
    expect(target(s)).toMatchObject({ kicker: UNKNOWN_KICKER, teamAbbr: "UNK" });
  });

  it("recovers an ambiguous play only from ESPN core data explicitly naming its kicker", async () => {
    const s = pineiro();
    kicking(s, "SF").athletes!.push({ athlete: backup });
    const misses = detect(s);
    const core = JSON.parse(readFileSync(
      new URL("./fixtures/recorded/fg-blocked-return-td-pineiro-core.json", import.meta.url), "utf8",
    )) as Play;
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toContain("/events/401873124/competitions/401873124/plays/" + PINEIRO);
      return new Response(JSON.stringify(core), { status: 200 });
    });
    const client = new EspnClient({ userAgent: "test", fetchImpl: fetchImpl as typeof fetch });
    await recoverCoreKickers(client, misses, s);
    expect(misses.find((m) => m.playId === PINEIRO)).toMatchObject({ kicker: "Eddy Pineiro", teamAbbr: "SF" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps unknown when core data names only a returner or the other team's kicker, or fails", async () => {
    const s = isolate(pineiro(), PINEIRO);
    delete s.boxscore;
    for (const core of [
      { id: PINEIRO, participants: [{ type: "scorer", athlete: { id: "3843769", displayName: "Donte Jackson" } }] },
      null,
    ]) {
      const misses = detect(s);
      await recoverCoreKickers({
        getCorePlay: async () => {
          if (!core) throw new Error("unavailable");
          return core as Play;
        },
      }, misses, s);
      expect(misses[0].kicker).toBe(UNKNOWN_KICKER);
    }
    const full = pineiro();
    kicking(full, "SF").athletes!.push({ athlete: backup });
    const misses = detect(full);
    await recoverCoreKickers({
      getCorePlay: async () => ({ id: PINEIRO, participants: [{ type: "kicker", athlete: { id: "4362081", displayName: "Cameron Dicker" } }] }),
    }, misses, full);
    expect(misses.find((m) => m.playId === PINEIRO)?.kicker).toBe(UNKNOWN_KICKER);
  });
});

describe("counting rules applied to recorded fixtures", () => {
  it.each([
    ["recorded/fg-blocked-aubrey", "FG", "Brandon Aubrey"],
    ["recorded/pat-blocked-fitzgerald", "PAT", "Ryan Fitzgerald"],
    ["recorded/fg-blocked-return-td-pineiro", "FG", "Eddy Pineiro"],
  ])("counts a blocked kick in %s", (name, kind, kicker) => {
    const s = load(name);
    const misses = detect(s).filter((m) => m.kicker === kicker);
    expect(misses.some((m) => m.kickType === kind && m.result === "Blocked")).toBe(true);
  });

  it.each([
    { type: { id: "8", text: "Penalty" }, suffix: " PENALTY on SF, False Start, 5 yards." },
    { type: { id: "38", text: "Blocked Field Goal Touchdown" }, suffix: " - No Play." },
    { type: { id: "38", text: "Blocked Field Goal Touchdown" }, suffix: " NULLIFIED by Penalty." },
    { type: { id: "38", text: "Blocked Field Goal Touchdown" }, suffix: " Replay the down." },
  ])("skips an erased unnamed kick without using fallbacks: $suffix", ({ type, suffix }) => {
    const s = isolate(pineiro(), PINEIRO);
    const p = play(s, PINEIRO);
    p.type = type;
    s.scoringPlays![0].text += suffix;
    expect(detect(s)).toEqual([]);
  });

  it("skips the recorded Myers and Szmyt penalty plays", () => {
    expect(detect(load("fg-no-play-myers-penalty"))).toEqual([]);
    expect(detect(load("recorded/fg-blocked-no-play-szmyt"))).toEqual([]);
  });

  it.each([
    ["recorded/pat-taunting-fitzgerald", "Ryan Fitzgerald", "CAR"],
    ["recorded/pat-miss-between-downs-aubrey", "Brandon Aubrey", "DAL"],
    ["recorded/pat-miss-between-downs-stevens", "Drew Stevens", "WSH"],
  ])("counts the PAT despite a flag on the touchdown or between downs: %s", (name, kicker, team) => {
    const s = load(name);
    expect(detect(s)).toEqual([expect.objectContaining({ kickType: "PAT", kicker, teamAbbr: team })]);
    for (const d of s.drives?.previous ?? []) {
      for (const p of d.plays ?? []) {
        p.text = (p.text ?? "")
          .replace(/[A-Z]\.\s*[\p{L}'’-]+\s+extra point/gu, "extra point")
          .replace(/\([^)]*\s+PAT\s+(?:failed|blocked)\)/giu, "(PAT failed)");
      }
    }
    for (const p of s.scoringPlays ?? []) {
      p.text = (p.text ?? "")
        .replace(/[A-Z]\.\s*[\p{L}'’-]+\s+extra point/gu, "extra point")
        .replace(/\([^)]*\s+PAT\s+(?:failed|blocked)\)/giu, "(PAT failed)");
    }
    expect(detect(s)).toEqual([expect.objectContaining({ kickType: "PAT", kicker, teamAbbr: team })]);
  });

  it.each(["boxscore", "other plays"])("credits an unnamed return-touchdown PAT to the scoring team via %s", (source) => {
    const s = load("recorded/pat-fumble-return-carlson");
    const p = s.drives!.previous![0].plays![0];
    p.text = p.text!.replace("D.Carlson extra point", "extra point");
    s.scoringPlays![0].text = "Jonas Sanker 87 Yd Fumble Return (PAT Failed)";
    if (source === "other plays") {
      delete s.boxscore;
      s.drives!.previous![0].plays!.push({
        id: "no-other-kick", type: { id: "59", text: "Field Goal Good" },
        text: "D.Carlson 30 yard field goal is GOOD.",
        teamParticipants: [{ id: "18", type: "offense" }],
      });
    }
    expect(detect(s)).toEqual([expect.objectContaining({
      kickType: "PAT",
      kicker: source === "boxscore" ? "Daniel Carlson" : "D.Carlson",
      teamAbbr: "NO",
    })]);
  });

  it("keeps the two teams separate when a blocked field goal is returned for a missed PAT", () => {
    const s = pineiro();
    const p = play(s, PINEIRO);
    p.text = "E.Pineiro 40 yard field goal is BLOCKED (A.Smith). D.Jackson for 54 yards, TOUCHDOWN. extra point is No Good, Wide Right.";
    p.pointAfterAttempt = { id: 62, text: "Extra Point Missed" };
    expect(parseKicker(p.text, "PAT")).toBe(UNKNOWN_KICKER);
    expect(parseKicker(p.text, "FG")).toBe("E.Pineiro");
    // The PAT on this play belongs to LAC; it must never be credited to Pineiro.
    expect(target(s)).toMatchObject({ kickType: "PAT", kicker: "Cameron Dicker", teamAbbr: "LAC" });
    p.text = "Donte Jackson 54 Yd Return of Blocked Field Goal (Cameron Dicker PAT Failed)";
    expect(parseKicker(p.text, "FG")).toBe(UNKNOWN_KICKER);
  });

  it("does not count a return as a return-touchdown PAT when the scoring team cannot be identified", () => {
    const s = load("recorded/pat-fumble-return-carlson");
    const p = s.drives!.previous![0].plays![0];
    p.text = p.text!.replace("D.Carlson extra point", "extra point");
    p.teamParticipants = [{ id: "16", type: "offense" }];
    s.scoringPlays = [];
    expect(detect(s)).toEqual([expect.objectContaining({ kicker: UNKNOWN_KICKER, teamAbbr: "UNK" })])
  });
});

describe("attribution through polling and season tallies", () => {
  function harness(s: GameSummary, historical = false) {
    const eventId = String(s.header?.id);
    const liveId = historical ? "other-game" : eventId;
    const event = {
      id: liveId, shortName: "test game", date: new Date().toISOString(),
      season: { type: 2, year: 2026 },
      status: { type: { state: "in", completed: false } },
      competitions: s.header?.competitions,
    } as ScoreboardEvent;
    const finalEvent = {
      ...event, id: eventId,
      status: { type: { state: "post", completed: true } },
    } as ScoreboardEvent;
    const espn = {
      concurrency: 1,
      getScoreboard: async () => ({
        events: historical ? [event, finalEvent] : [event],
        season: { type: 2, year: 2026 }, week: { number: 1 },
      }),
      getSummary: async (id: string) => id === eventId ? s : { drives: { previous: [] } },
      getWinProbability: async () => [],
    } as unknown as EspnClient;
    const opened: MissedKick[] = [];
    const issues = new Map<string, IssueRef>();
    const notifier: MissNotifier = {
      find: async (id) => issues.get(id),
      open: async (miss) => {
        opened.push(miss);
        const ref: IssueRef = { number: opened.length, state: "open" };
        issues.set(miss.playId, ref);
        return ref;
      },
      resolve: async () => undefined,
    };
    const payloads: Parameters<AlertSink["send"]>[0][] = [];
    const router = new AlertRouter({ issues: notifier, stateIssues: new LogStateAlerter() });
    const alerts: AlertSink = {
      send: async (payload, ctx) => {
        payloads.push(payload);
        return router.send(payload, ctx);
      },
    };
    const posted: string[] = [];
    const store = new SeenStore("/tmp/kickbot-attribution-test-" + crypto.randomUUID() + ".json");
    const tallies = new SeasonTallyIndex();
    const deps = {
      espn, store, notifier, alerts, tallies,
      poster: { post: async (text: string) => { posted.push(text); return { id: "test" }; } },
      sleep: async () => undefined,
    };
    const opts = { dryRun: false, seedSeen: false, allToday: true, persist: false, recentFinalWindowMin: 45, recheckDelayMs: 0 };
    return { deps, opts, opened, payloads, posted, tallies, store };
  }

  it("records fallback-attributed misses in season tallies without alerts", async () => {
    const s = isolate(pineiro(), PINEIRO);
    const h = harness(s);
    await pollOnce(h.deps, h.opts);
    expect(h.tallies.leaderboard()).toEqual(expect.arrayContaining([
      expect.objectContaining({ kicker: "Eddy Pineiro", teamAbbr: "SF", fg: 1 }),
    ]));
    expect(h.opened).toHaveLength(0);
  });

  it.each([false, true])("records unknown and sends one bot-alert, without tweeting (historical=%s)", async (historical) => {
    const s = isolate(pineiro(), PINEIRO);
    delete s.boxscore;
    const h = harness(s, historical);
    await pollOnce(h.deps, h.opts);
    await pollOnce(h.deps, h.opts);
    expect(h.posted).toEqual([]);
    expect(h.opened).toHaveLength(1);
    expect(h.payloads[0]).toMatchObject({ reason: "needs_manual_post", playId: PINEIRO, kicker: UNKNOWN_KICKER, team: "SF" });
    expect(h.tallies.cachedGames().flatMap((g) => g.misses)).toEqual([
      expect.objectContaining({ playId: PINEIRO, kicker: UNKNOWN_KICKER }),
    ]);
  });
});
