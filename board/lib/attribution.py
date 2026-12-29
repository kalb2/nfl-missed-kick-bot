"""Resolve missed kicks without guessing between multiple kickers."""

from __future__ import annotations

import re
from typing import Any

from lib.detect import (
    FG_KICKER_RE,
    PAT_FULLNAME_RE,
    PAT_KICKER_RE,
    athlete_id,
    full_name,
    play_texts,
)

UNKNOWN = "Unknown kicker"


def text_kicker(text: str, kind: str) -> str | None:
    if kind == "FG":
        match = FG_KICKER_RE.search(text)
        return match.group(1) if match else None
    matches = list(PAT_KICKER_RE.finditer(text))
    if matches:
        return matches[-1].group(1)
    match = PAT_FULLNAME_RE.search(text)
    if match and not re.search(r"two[- ]point", match.group(0), re.I):
        return match.group(1).strip()
    return None


def blocked_return_td(play: dict) -> bool:
    kind = play.get("type") or {}
    return str(kind.get("id") or "") == "38" or bool(
        re.search(r"blocked (?:field goal|fg) touchdown", kind.get("text") or "", re.I)
    )


def is_blocked_fg_play(play: dict) -> bool:
    kind = play.get("type") or {}
    if blocked_return_td(play) or str(kind.get("id") or "") == "18":
        return True
    if re.search(r"blocked (?:field goal|fg)", kind.get("text") or "", re.I):
        return True
    return any(
        re.search(r"(?:return of (?:a )?blocked (?:field goal|fg)|blocked (?:field goal|fg) return)", t, re.I)
        for t in play_texts(play)
    )


def return_td(play: dict) -> bool:
    return bool(re.search(r"return\s+touchdown", (play.get("type") or {}).get("text") or "", re.I)) or blocked_return_td(play)


def team_abbr(comp: dict | None) -> str:
    if not comp:
        return "UNK"
    return (comp.get("team") or {}).get("abbreviation") or str(comp.get("id") or "?")


def find_team(comps: list[dict], ref: Any = None, team_id: Any = None) -> dict | None:
    if isinstance(ref, dict):
        team_id = ref.get("id") if ref.get("id") is not None else team_id
    if team_id is not None and str(team_id):
        for comp in comps:
            if str(comp.get("id") or "") == str(team_id) or str((comp.get("team") or {}).get("id") or "") == str(team_id):
                return comp
    if isinstance(ref, dict) and ref.get("abbreviation"):
        for comp in comps:
            if team_abbr(comp).upper() == str(ref["abbreviation"]).upper():
                return comp
    return None


def kicking_team(play: dict, kind: str, comps: list[dict]) -> str | None:
    participants = play.get("teamParticipants") or []
    offense_id = next((p.get("id") for p in participants if p.get("type") == "offense"), None)
    defense_id = next((p.get("id") for p in participants if (p.get("type") or "").lower() == "defense"), None)
    offense = (
        find_team(comps, team_id=offense_id)
        or find_team(comps, (play.get("start") or {}).get("team"))
    )
    defense = find_team(comps, team_id=defense_id)
    scoring = find_team(comps, play.get("_scoringTeam"))
    team = None
    if kind == "PAT" and return_td(play):
        team = scoring or defense or find_team(comps, (play.get("end") or {}).get("team"))
    elif kind == "FG" and blocked_return_td(play):
        if offense:
            team = offense
        else:
            returning = scoring or defense or find_team(comps, play.get("team"))
            if returning and len(comps) == 2:
                team = next((c for c in comps if c is not returning), None)
    else:
        team = offense or find_team(comps, play.get("team"))
    return team_abbr(team) if team else None


def _tokens(name: str) -> list[str]:
    return re.sub(r"[.'’]", " ", name).lower().split()


def initial(name: str) -> bool:
    return bool(re.match(r"^[A-Za-z]\.\s*", name.strip()))


def compatible(a: tuple[str, str | None], b: tuple[str, str | None]) -> bool:
    if a[1] and b[1]:
        return a[1] == b[1]
    if a[0] == UNKNOWN or b[0] == UNKNOWN:
        return False
    at, bt = _tokens(a[0]), _tokens(b[0])
    if "".join(at) == "".join(bt):
        return True
    if (initial(a[0]) or initial(b[0])) and len(at) > 1 and len(bt) > 1:
        return at[0][0] == bt[0][0] and at[-1] == bt[-1]
    return False


def candidate(ath: dict | None) -> list[tuple[str, str | None]]:
    if not ath:
        return []
    name = full_name(ath) or ath.get("displayName") or ath.get("fullName") or UNKNOWN
    return [(str(name), athlete_id(ath))]


def unique(candidates: list[tuple[str, str | None]]) -> tuple[str, str | None] | None:
    if not candidates:
        return None
    for i, a in enumerate(candidates):
        for b in candidates[i + 1 :]:
            if not compatible(a, b):
                return None
    best = next((c for c in candidates if c[0] != UNKNOWN and not initial(c[0])), candidates[0])
    if best[0] == UNKNOWN:
        return None
    aid = next((c[1] for c in candidates if c[1]), None)
    return best[0], aid


def roster_athlete(row: dict) -> dict:
    return row.get("athlete") or row


def team_athletes(payloads: list[dict], comps: list[dict], team: str) -> list[dict]:
    out = []
    for payload in payloads:
        for group in (payload.get("boxscore") or {}).get("players") or []:
            if team_abbr(find_team(comps, group.get("team"))) == team:
                for stat in group.get("statistics") or []:
                    out.extend(r["athlete"] for r in stat.get("athletes") or [] if r.get("athlete"))
        for roster in payload.get("rosters") or []:
            if team_abbr(find_team(comps, roster.get("team"))) == team:
                out.extend(roster_athlete(r) for r in roster.get("roster") or [])
    return out


def expand(name: str, athletes: list[dict]) -> tuple[str, str | None]:
    matches = []
    for ath in athletes:
        full = full_name(ath)
        if full and compatible((name, None), (full, athlete_id(ath))):
            matches.extend(candidate(ath))
    if matches:
        return unique(matches) or (UNKNOWN, None)
    return name, None


def fallback(
    play: dict,
    kind: str,
    payloads: list[dict],
    plays: list[dict],
    comps: list[dict],
) -> tuple[str, str | None, str | None]:
    team = kicking_team(play, kind, comps)
    if not team:
        return UNKNOWN, None, None
    athletes = team_athletes(payloads, comps, team)
    box: list[tuple[str, str | None]] = []
    game: list[tuple[str, str | None]] = []
    for payload in payloads:
        for group in (payload.get("boxscore") or {}).get("players") or []:
            if team_abbr(find_team(comps, group.get("team"))) != team:
                continue
            for stat in group.get("statistics") or []:
                if (stat.get("name") or "").lower() == "kicking":
                    for row in stat.get("athletes") or []:
                        box.extend(candidate(row.get("athlete")))
        for roster in payload.get("rosters") or []:
            if team_abbr(find_team(comps, roster.get("team"))) != team:
                continue
            for row in roster.get("roster") or []:
                if row.get("active") is False or row.get("didNotPlay") is True:
                    continue
                ath = roster_athlete(row)
                pos = row.get("position") or ath.get("position") or {}
                if isinstance(pos, dict) and (
                    str(pos.get("abbreviation") or "").upper() in ("PK", "K")
                    or str(pos.get("name") or "").lower() in ("kicker", "placekicker")
                ):
                    game.extend(candidate(ath))

    for other in plays:
        for other_kind in ("FG", "PAT"):
            if kicking_team(other, other_kind, comps) != team:
                continue
            for text in play_texts(other):
                name = text_kicker(text, other_kind)
                if name:
                    game.append(expand(name, athletes))
            other_type = (other.get("type") or {}).get("text") or ""
            if not re.search(r"field goal|extra point|touchdown|conversion|blocked fg", other_type, re.I):
                continue
            participant_kind = "FG"
            if other.get("pointAfterAttempt") or re.search(r"touchdown", other_type, re.I):
                participant_kind = "FG" if is_blocked_fg_play(other) else "PAT"
            if str((other.get("type") or {}).get("id") or "") == "62" or re.search(r"extra point", other_type, re.I):
                if not is_blocked_fg_play(other):
                    participant_kind = "PAT"
            if participant_kind == other_kind:
                for participant in other.get("participants") or []:
                    if (participant.get("type") or "").lower() == "kicker" and participant.get("athlete"):
                        ath = participant["athlete"]
                        aid = athlete_id(ath)
                        known = next((a for a in athletes if aid and athlete_id(a) == aid), ath)
                        game.extend(candidate(known))

    if box and not unique(box):
        return UNKNOWN, None, team
    resolved = unique(box + game) if box else unique(game)
    if resolved:
        return resolved[0], resolved[1], team
    return UNKNOWN, None, team
