"""Board attribution and counting rules using recorded ESPN fixtures."""

from __future__ import annotations

import contextlib
import copy
import io
import json
import re
import unittest
from unittest import mock

import support  # noqa: F401
import alert_unknown
import rescan
from lib.detect import parse_kicker_text

PINEIRO = "4018731244436"
REICHARD = "4018730772139"
BACKUP = {"id": "999001", "displayName": "Test Backup"}


def load(name):
    return json.loads((support.ROOT / "test" / "fixtures" / (name + ".json")).read_text())


def scan(summary, other=None, core=None):
    event = {"id": str(summary.get("header", {}).get("id") or "game"), "shortName": "test game"}
    calls = []

    def fetch(url, retries=3):
        calls.append(url)
        if "/plays/" in url:
            if core is not None:
                return copy.deepcopy(core)
            raise RuntimeError("offline fixture has no core play")
        if url == rescan.SUMMARY_URLS[1].format(event_id=event["id"]) and other is not None:
            return copy.deepcopy(other)
        return copy.deepcopy(summary)

    with mock.patch.object(rescan, "fetch_json", side_effect=fetch), contextlib.redirect_stdout(io.StringIO()):
        result = rescan.process_game(15, event)
    result["calls"] = calls
    return result


def find_play(s, pid):
    return next(p for d in s["drives"]["previous"] for p in d["plays"] if p["id"] == pid)


def isolate(s, pid):
    s["drives"]["previous"][0]["plays"] = [find_play(s, pid)]
    return s


def selected(s, pid, **kwargs):
    rows = [m for m in scan(s, **kwargs)["misses"] if m["playId"] == pid]
    assert len(rows) == 1, rows
    return rows[0]


def remove_pat_names(s):
    plays = [p for d in (s.get("drives") or {}).get("previous", []) for p in d.get("plays", [])]
    for p in plays + (s.get("scoringPlays") or []):
        text = p.get("text") or ""
        text = re.sub(r"[A-Z]\.\s*[\w'’-]+\s+extra point", "extra point", text)
        p["text"] = re.sub(r"\([^)]*\s+PAT\s+(?:failed|blocked)\)", "(PAT Failed)", text, flags=re.I)


class BoardAttributionTests(unittest.TestCase):
    def pineiro(self):
        return load("recorded/fg-blocked-return-td-pineiro")

    def test_pineiro_unnamed_blocked_return_uses_original_kicking_team(self):
        for scoring_only in (False, True):
            s = self.pineiro()
            if scoring_only:
                s["drives"] = {"previous": []}
            miss = selected(s, PINEIRO)
            self.assertEqual(
                (miss["kicker"], miss["athleteId"], miss["teamAbbr"], miss["outcome"]),
                ("Eddy Pineiro", "4034949", "SF", "blocked"),
            )

    def test_reichard_fair_catch_name_comes_from_text(self):
        s = isolate(load("recorded/fg-fair-catch-reichard"), REICHARD)
        del s["boxscore"]
        miss = selected(s, REICHARD)
        self.assertEqual((miss["kicker"], miss["teamAbbr"]), ("W.Reichard", "MIN"))
        miss = selected(load("recorded/fg-fair-catch-reichard"), REICHARD)
        self.assertEqual((miss["kicker"], miss["athleteId"]), ("Will Reichard", "4567104"))

    def test_named_copy_on_second_espn_host_has_priority(self):
        s = isolate(self.pineiro(), PINEIRO)
        other = copy.deepcopy(s)
        find_play(other, PINEIRO)["text"] = "T.Backup 40 yard field goal is BLOCKED (A.Smith). D.Jackson for 54 yards, TOUCHDOWN."
        other["scoringPlays"] = []
        miss = selected(s, PINEIRO, other=other)
        self.assertEqual(miss["kicker"], "T.Backup")

    def test_single_boxscore_kicker(self):
        miss = selected(isolate(self.pineiro(), PINEIRO), PINEIRO)
        self.assertEqual((miss["kicker"], miss["teamAbbr"]), ("Eddy Pineiro", "SF"))

    def test_only_kicker_elsewhere_in_game(self):
        s = self.pineiro()
        del s["boxscore"]
        self.assertEqual(selected(s, PINEIRO)["kicker"], "E.Pineiro")

        s = isolate(self.pineiro(), PINEIRO)
        del s["boxscore"]
        s["rosters"] = [{
            "team": {"id": "25", "abbreviation": "SF"},
            "roster": [
                {"athlete": {"id": "4034949", "displayName": "Eddy Pineiro"}, "position": {"abbreviation": "PK"}},
                {"athlete": BACKUP, "position": {"abbreviation": "PK"}, "active": False},
            ],
        }]
        self.assertEqual(selected(s, PINEIRO)["kicker"], "Eddy Pineiro")

    def test_multiple_or_conflicting_kickers_stay_unknown(self):
        s = self.pineiro()
        sf = next(t for t in s["boxscore"]["players"] if t["team"]["abbreviation"] == "SF")
        sf["statistics"][0]["athletes"].append({"athlete": BACKUP})
        miss = selected(s, PINEIRO)
        self.assertEqual((miss["kicker"], miss["athleteId"], miss["teamAbbr"]), ("Unknown kicker", None, "SF"))

        s = self.pineiro()
        s["drives"]["previous"][0]["plays"].append({
            "id": "other", "type": {"id": "59", "text": "Field Goal Good"},
            "text": "T.Backup 30 yard field goal is GOOD.",
            "teamParticipants": [{"id": "25", "type": "offense"}],
        })
        self.assertEqual(selected(s, PINEIRO)["kicker"], "Unknown kicker")
        del s["boxscore"]
        self.assertEqual(selected(s, PINEIRO)["kicker"], "Unknown kicker")

    def test_core_lookup_preserves_december_22_fix(self):
        s = isolate(self.pineiro(), PINEIRO)
        del s["boxscore"]
        core = load("recorded/fg-blocked-return-td-pineiro-core")
        s["boxscore"] = {"players": copy.deepcopy(self.pineiro()["boxscore"]["players"])}
        s["boxscore"]["players"][0]["statistics"][0]["athletes"].append({"athlete": BACKUP})
        self.assertEqual(selected(s, PINEIRO, core=core)["kicker"], "Eddy Pineiro")

    def test_returner_is_not_mistaken_for_kicker(self):
        s = isolate(self.pineiro(), PINEIRO)
        find_play(s, PINEIRO)["athletesInvolved"] = [{"id": "3843769", "displayName": "Donte Jackson"}]
        self.assertEqual(selected(s, PINEIRO)["kicker"], "Eddy Pineiro")
        del s["boxscore"]
        miss = selected(s, PINEIRO)
        self.assertEqual(miss["kicker"], "Unknown kicker")


class BoardCountingRegressionTests(unittest.TestCase):
    def test_blocked_field_goals_and_extra_points_count(self):
        for name, kind, kicker in [
            ("recorded/fg-blocked-aubrey", "FG", "Brandon Aubrey"),
            ("recorded/pat-blocked-fitzgerald", "PAT", "Ryan Fitzgerald"),
        ]:
            with self.subTest(name=name):
                misses = scan(load(name))["misses"]
                self.assertEqual(len(misses), 1)
                self.assertEqual(
                    (misses[0]["kickType"], misses[0]["kicker"], misses[0]["blocked"]),
                    (kind, kicker, True),
                )

    def test_penalties_and_no_play_skip_recorded_and_unnamed_kicks(self):
        for name in ("fg-no-play-myers-penalty", "recorded/fg-blocked-no-play-szmyt"):
            with self.subTest(name=name):
                result = scan(load(name))
                self.assertEqual(result["misses"], [])
                self.assertTrue(result["skipped"])
        for suffix in (" - No Play.", " NULLIFIED by Penalty.", " Replay the down."):
            with self.subTest(suffix=suffix):
                s = isolate(load("recorded/fg-blocked-return-td-pineiro"), PINEIRO)
                s["scoringPlays"][0]["text"] += suffix
                result = scan(s)
                self.assertEqual(result["misses"], [])
                self.assertFalse(any("/plays/" in url for url in result["calls"]))
        s = isolate(load("recorded/fg-blocked-return-td-pineiro"), PINEIRO)
        find_play(s, PINEIRO)["type"] = {"id": "8", "text": "Penalty"}
        self.assertEqual(scan(s)["misses"], [])

    def test_flag_on_touchdown_or_between_downs_still_counts_pat(self):
        for name, kicker, team in [
            ("recorded/pat-taunting-fitzgerald", "Ryan Fitzgerald", "CAR"),
            ("recorded/pat-miss-between-downs-aubrey", "Brandon Aubrey", "DAL"),
            ("recorded/pat-miss-between-downs-stevens", "Drew Stevens", "WSH"),
        ]:
            for unnamed in (False, True):
                with self.subTest(name=name, unnamed=unnamed):
                    s = load(name)
                    if unnamed:
                        remove_pat_names(s)
                    misses = scan(s)["misses"]
                    self.assertEqual(
                        [(m["kickType"], m["kicker"], m["teamAbbr"]) for m in misses],
                        [("PAT", kicker, team)],
                    )

    def test_return_touchdown_pat_goes_to_scoring_team(self):
        for mode in ("named", "boxscore", "other plays", "unknown"):
            with self.subTest(mode=mode):
                s = load("recorded/pat-fumble-return-carlson")
                if mode != "named":
                    remove_pat_names(s)
                if mode in ("other plays", "unknown"):
                    del s["boxscore"]
                if mode == "other plays":
                    s["drives"]["previous"][0]["plays"].append({
                        "id": "other", "type": {"id": "59", "text": "Field Goal Good"},
                        "text": "D.Carlson 30 yard field goal is GOOD.",
                        "teamParticipants": [{"id": "18", "type": "offense"}],
                    })
                misses = scan(s)["misses"]
                self.assertEqual(len(misses), 1)
                expected = {
                    "named": "Daniel Carlson", "boxscore": "Daniel Carlson",
                    "other plays": "D.Carlson", "unknown": "Unknown kicker",
                }[mode]
                self.assertEqual((misses[0]["kicker"], misses[0]["teamAbbr"]), (expected, "NO"))

    def test_returned_field_goal_and_following_pat_are_different_kickers(self):
        text = "E.Pineiro 40 yard field goal is BLOCKED. D.Jackson for 54 yards, TOUCHDOWN. extra point is No Good."
        self.assertEqual(parse_kicker_text(text, "PAT"), "Unknown kicker")
        self.assertEqual(parse_kicker_text(text, "FG"), "E.Pineiro")
        s = load("recorded/fg-blocked-return-td-pineiro")
        p = find_play(s, PINEIRO)
        p["text"] = text
        p["pointAfterAttempt"] = {"id": 62, "text": "Extra Point Missed"}
        miss = selected(s, PINEIRO)
        self.assertEqual((miss["kickType"], miss["kicker"], miss["teamAbbr"]), ("PAT", "Cameron Dicker", "LAC"))


class BoardUnknownAlertTests(unittest.TestCase):
    class FakeGitHub:
        def __init__(self):
            self.issues = []

        def request(self, method, path, data=None):
            if method == "GET":
                return self.issues
            self.issues.append(data)
            return data

    def test_unknown_is_reported_and_alerted_once_even_after_issue_closes(self):
        s = isolate(load("recorded/fg-blocked-return-td-pineiro"), PINEIRO)
        del s["boxscore"]
        misses = scan(s)["misses"]
        report = rescan.build_report(misses, [], [], 1, [])
        self.assertEqual([m["playId"] for m in report["unknownKickers"]], [PINEIRO])
        gh = self.FakeGitHub()
        self.assertEqual(alert_unknown.send_alerts(report["unknownKickers"], gh), 1)
        self.assertEqual(gh.issues[0]["labels"], ["bot-alert"])
        self.assertIn(PINEIRO, gh.issues[0]["title"])
        gh.issues[0]["state"] = "closed"
        self.assertEqual(alert_unknown.send_alerts(report["unknownKickers"], gh), 0)
        self.assertEqual(len(gh.issues), 1)

    def test_existing_live_alert_prevents_duplicate_board_alert(self):
        gh = self.FakeGitHub()
        gh.issues.append({"title": f"[bot-alert] Missed FG needs manual post: SF @ LAC [play {PINEIRO}]"})
        misses = [{"playId": PINEIRO, "kicker": "Unknown kicker"}]
        self.assertEqual(alert_unknown.send_alerts(misses, gh), 0)

    def test_resolved_kicker_opens_no_alert_and_makes_no_request(self):
        gh = mock.Mock()
        self.assertEqual(alert_unknown.send_alerts([{"playId": PINEIRO, "kicker": "Eddy Pineiro"}], gh), 0)
        gh.request.assert_not_called()

    def test_alert_failure_is_reported(self):
        gh = mock.Mock()
        def request(method, path, data=None):
            if method == "GET":
                return []
            raise RuntimeError("GitHub unavailable")
        gh.request.side_effect = request
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(RuntimeError):
            alert_unknown.send_alerts([{"playId": PINEIRO, "kicker": "Unknown kicker"}], gh)


if __name__ == "__main__":
    unittest.main()
