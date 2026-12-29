#!/usr/bin/env python3
"""Open deduplicated bot-alert issues for board plays whose kicker is unknown.

Usage: python3 board/alert_unknown.py REPORT_JSON [--create]
Without --create this only prints the unresolved plays.
GitHub Actions uses GITHUB_TOKEN; a local run can use its existing gh login.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import urllib.request
from pathlib import Path


class GitHub:
    def __init__(self, repo: str, token: str | None = None):
        self.repo = repo
        self.token = token

    def request(self, method: str, path: str, data: dict | None = None):
        endpoint = f"repos/{self.repo}/{path}"
        if self.token:
            req = urllib.request.Request(
                "https://api.github.com/" + endpoint,
                method=method,
                data=json.dumps(data).encode() if data is not None else None,
                headers={
                    "Authorization": f"Bearer {self.token}",
                    "Accept": "application/vnd.github+json",
                    "Content-Type": "application/json",
                    "User-Agent": "nfl-missed-kick-bot",
                },
            )
            with urllib.request.urlopen(req, timeout=30) as response:
                return json.loads(response.read().decode())
        args = ["gh", "api", "--method", method, endpoint]
        if data is not None:
            args += ["--input", "-"]
        result = subprocess.run(
            args,
            input=json.dumps(data) if data is not None else None,
            text=True,
            capture_output=True,
            check=True,
        )
        return json.loads(result.stdout)


def send_alerts(misses: list[dict], github) -> int:
    unknown = [m for m in misses if m.get("kicker") == "Unknown kicker"]
    if not unknown:
        return 0
    existing = []
    page = 1
    while True:
        batch = github.request("GET", f"issues?state=all&labels=bot-alert&per_page=100&page={page}")
        existing.extend(issue for issue in batch if not issue.get("pull_request"))
        if len(batch) < 100:
            break
        page += 1

    created = 0
    failures = 0
    for miss in unknown:
        play_id = str(miss["playId"])
        marker = f"[play {play_id}]"
        if any(
            marker in (issue.get("title") or "")
            and (
                "unknown kicker" in (issue.get("title") or "").lower()
                or "needs manual post" in (issue.get("title") or "").lower()
            )
            for issue in existing
        ):
            continue
        game = miss.get("shortName") or str(miss.get("eventId") or "")
        title = f"[bot-alert] Board unknown kicker: {game} {marker}"
        raw = str(miss.get("playText") or "")
        body = "\n".join([
            "The season board could not uniquely identify this kicker. The play is recorded as Unknown kicker.",
            "Checked the play text, the team's box-score kicker, the other kickers for that team in this game, and ESPN's exact-play details.",
            "",
            "- **Reason:** unknown_kicker",
            f"- **Game:** {game} (week {miss.get('week')})",
            "- **Kicker:** Unknown kicker",
            f"- **Team:** {miss.get('teamAbbr') or 'UNK'}",
            f"- **Kick:** {miss.get('kickType')}",
            f"- **Play id:** {play_id}",
            f"- **Raw ESPN text:** {raw}",
            f"- **ESPN link:** https://www.espn.com/nfl/game/_/gameId/{miss.get('eventId')}",
            "",
            "Nothing was posted to X.",
            f"<!-- missed-kick-bot board_unknown_kicker {marker} -->",
        ])
        try:
            issue = github.request("POST", "issues", {"title": title, "body": body, "labels": ["bot-alert"]})
            existing.append(issue)
            created += 1
        except Exception as exc:  # noqa: BLE001
            failures += 1
            print(f"ERROR unknown-kicker alert failed for play {play_id}: {exc}", file=sys.stderr)
    if failures:
        raise RuntimeError(f"{failures} unknown-kicker alert(s) could not be opened")
    return created


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__, file=sys.stderr)
        return 2
    report = json.loads(Path(sys.argv[1]).read_text())
    misses = report.get("unknownKickers") or []
    for miss in misses:
        print(f"WARN UNKNOWN_KICKER play {miss.get('playId')} ({miss.get('shortName')}): {miss.get('playText')}")
    if "--create" not in sys.argv[2:] or not misses:
        return 0
    repo = os.environ.get("GITHUB_REPOSITORY") or "kalb2/nfl-missed-kick-bot"
    token = os.environ.get("GITHUB_TOKEN") or None
    created = send_alerts(misses, GitHub(repo, token))
    print(f"Opened {created} unknown-kicker bot-alert issue(s).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
