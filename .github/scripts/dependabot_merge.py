"""Merge the Dependabot pull requests that are ready. Runs in .github/workflows/dependabot-merge.yml.

A pull request of Dependabot into BASE is merged when every check of its head commit is green and
- it is a minor or patch update that contains only Dependabot's own commit, or
- carrier approved exactly this commit for this branch (label and record, both by carrier's App).

The pull request in which carrier repairs BASE is merged like an approved update, and before
all others: it is the only one that goes in while the builds of BASE are red.

One at a time: two updates that are green on their own can break BASE together. So a pull request
is merged only when it contains all of BASE, and the next one only after the builds of BASE are
green again. The first that lacks something gets BASE merged into its branch by GitHub and is
merged when its checks are green on that; such a merge leaves an approval valid. If they are red,
the approval is taken back, so that carrier looks at it again.

GitHub starts no workflow for what a workflow pushes or merges, except one it is asked to start. So
the script starts the checks of a branch it updated (CI_ON_PULL) and what follows a merge into BASE
(CI_ON_BASE) itself, waits for the checks and goes on until nothing is left to merge.
`--dry-run` only says what would happen. Tests: python3 .github/scripts/test_dependabot_merge.py
"""

import json
import os
import re
import subprocess
import sys
import time
from datetime import UTC, datetime, timedelta
from typing import Any

DEPENDABOT = "dependabot[bot]"
REPAIR = "carrier/fix-base-"  # what the branches begin with in which carrier repairs BASE
UPDATER = "github-actions[bot]"  # who this workflow is for GitHub
CI_APP = "github-actions"
GREEN = {"success", "neutral", "skipped"}
SIZES = ["patch", "minor", "major"]
# Their minor versions break packages that have no build for them yet, which CI does not always see.
RUNTIMES = {"python", "node", "golang", "ruby", "php", "rust", "openjdk", "eclipse-temurin"}
# How long the others wait for the checks of one that was brought up to date.
PATIENCE = timedelta(hours=1)
# How long to wait for a build to appear, and for everything together (below the job's timeout).
APPEARS = 10 * 60
TOGETHER = 280 * 60
PAUSE = 45
# What decides about merging, and runs with a token that can write.
OWN = re.compile(r"\.github/(scripts/|workflows/(dependabot-merge|carrier-approved)\.yml$)")
NAMES = ("filename", "previous_filename")
STALE = "carrier approved another commit or base branch"


def version(text: str) -> list[int] | None:
    found = re.match(r"v?(\d+(?:\.\d+)*)", text.strip("'\"`,"))
    return [int(part) for part in found[1].split(".")] if found else None


def step(old_text: str, new_text: str) -> str:
    """How big an update is. Below 1.0 the first non-zero part is the major one; unclear is major."""
    old, new = version(old_text), version(new_text)
    if not old or not new:
        return "major"
    width = max(len(old), len(new), 3)
    old, new = old + [0] * (width - len(old)), new + [0] * (width - len(new))
    changed = next((i for i in range(width) if old[i] != new[i]), None)
    if changed is None:
        return "major"
    lead = next(i for i in range(width) if old[i] or new[i])
    return {0: "major", 1: "minor"}.get(max(changed - lead, 0), "patch")


def update_type(message: str) -> str:
    """The biggest update in Dependabot's commit message, by the rules carrier uses."""
    names = re.findall(r"^- dependency-name: ['\"]?(.+?)['\"]?$", message, re.M)
    declared = re.findall(r"update-type: ['\"]?version-update:semver-(patch|minor|major)", message)
    pairs = re.findall(r"^(?:Updates|Bumps) \S+ from (\S+) to (\S+?)\.?$", message, re.M)
    if not names or len(pairs) < len(names):
        return "major"  # a version nobody can see could be a breaking 0.x one
    sizes = list(declared)
    for old, new in pairs:
        before = version(old)
        if len(declared) < len(names) or not before or before[0] == 0:
            sizes.append(step(old, new))
    size = max(sizes, key=SIZES.index)
    runtime = any(name.rsplit("/", 1)[-1] in RUNTIMES for name in names)
    return "major" if runtime and size == "minor" else size


def is_ci(run: dict[str, Any], required: str) -> bool:
    """Whether this is a required check, also when another workflow calls the one that has it ("test / ci").

    REQUIRED may name several: "a&b" needs both, "a|b" one of them, as pull requests and BASE can differ."""
    return run["app"]["slug"] == CI_APP and run["name"].split(" / ")[-1] in re.split(r"[|&]", required)


def is_there(runs: list[dict[str, Any]], required: str) -> bool:
    """Whether every required check has reported, which it does when it is queued."""
    return any(all(any(is_ci(r, name) for r in runs) for name in way.split("&")) for way in required.split("|"))


def not_green(runs: list[dict[str, Any]], status: dict[str, Any], required: str) -> str | None:
    """Why the checks of a commit are not all green."""
    if not is_there(runs, required):
        return f"check '{required}' has not reported yet"
    for run in runs:
        if run["status"] != "completed":
            return f"check '{run['name']}' is still running"
        if run["conclusion"] not in GREEN or (is_ci(run, required) and run["conclusion"] != "success"):
            return f"check '{run['name']}' is red ({run['conclusion']})"
    if status["total_count"] and status["state"] != "success":
        return f"the commit status is {status['state']}"
    return None


def unsettled(runs: list[dict[str, Any]], age: float, required: str) -> str | None:
    """Why nothing may be merged into BASE now, by the builds of its last commit, which is AGE seconds old."""
    builds = [run for run in runs if is_ci(run, required)]
    for run in builds:
        if run["status"] != "completed":
            return f"is still being built ('{run['name']}')"
        if run["conclusion"] not in GREEN:
            return f"is broken: '{run['name']}' is red ({run['conclusion']})"
    # Not every repository builds BASE, or not after every change.
    return "has no build yet" if age < APPEARS and not is_there(runs, required) else None


def made_by(commit: dict[str, Any], login: str) -> bool:
    """Whether GitHub made this commit for LOGIN. Anybody can write another author into a commit of their own,
    and sign it, but only GitHub signs as this committer."""
    author, committer = ((commit.get(who) or {}).get("login") for who in ("author", "committer"))
    return author == login and committer == "web-flow" and commit["commit"]["verification"]["verified"]


def without_updates(commits: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The commits before the merges of BASE this workflow asked GitHub for."""
    kept = list(commits)
    while len(kept) > 1:
        last, before = kept[-1], kept[-2]
        parents = [parent["sha"] for parent in last["parents"]]
        if not made_by(last, UPDATER) or len(parents) != 2 or parents[0] != before["sha"]:
            break
        kept.pop()
    return kept


def is_running(runs: list[dict[str, Any]], required: str, updated_at: str, now: datetime) -> bool:
    """Whether the checks of a branch that was just brought up to date are still to come."""
    if now - datetime.fromisoformat(updated_at) > PATIENCE:
        return False
    return not is_there(runs, required) or any(run["status"] != "completed" for run in runs)


def not_plain(commits: list[dict[str, Any]], labels: set[str]) -> str | None:
    """Why this is no minor or patch update as Dependabot made it."""
    held = labels & {"needs_human", "carrier-needs-human", "carrier-fixing", "carrier-waiting"}
    if held:
        return f"it has the label {', '.join(sorted(held))}"
    if len(commits) != 1 or not made_by(commits[0], DEPENDABOT):
        return "it has commits that are not Dependabot's"
    size = update_type(commits[0]["commit"]["message"])
    return "it is a major, breaking 0.x or language version update" if size == "major" else None


def not_approved(
    labels: set[str], events: list[dict[str, Any]], comments: list[dict[str, Any]], bot: str, head: str, base: str
) -> str | None:
    """Why carrier's approval is missing or not about this commit."""
    for label in ("carrier-fixing", "carrier-needs-human"):
        if label in labels:
            return f"it has the label {label}"
    if "carrier-approved" not in labels:
        return "carrier has not approved it"
    added = [e for e in events if e["event"] == "labeled" and e["label"]["name"] == "carrier-approved"]
    if not added or (added[-1]["actor"] or {}).get("login") != bot:
        return f"the label carrier-approved was not added by {bot}"
    records = [
        c for c in comments if (c["user"] or {}).get("login") == bot and c["body"].startswith("<!-- carrier:approved ")
    ]
    if not records:
        return "carrier's record of what it approved is missing"
    if records[-1]["created_at"] != records[-1]["updated_at"]:
        return "somebody edited carrier's record of what it approved"
    if records[-1]["body"].splitlines()[0].rstrip() != f"<!-- carrier:approved head={head} base={base} -->":
        return STALE
    return None


def approved_commit(comments: list[dict[str, Any]], bot: str, base: str) -> str | None:
    """The commit in carrier's last record, if that is about BASE."""
    records = [c["body"] for c in comments if (c["user"] or {}).get("login") == bot]
    records = [body for body in records if body.startswith("<!-- carrier:approved ")]
    found = re.match(rf"<!-- carrier:approved head=([0-9a-f]{{40}}) base={re.escape(base)} -->", (records or [""])[-1])
    return found[1] if found else None


def same_change(old: dict[str, Any], new: dict[str, Any]) -> bool:
    """Whether Dependabot only moved its commit to a newer BASE: both are its own and change the same lines."""

    changed = re.compile(r"^[+-].*$", re.M)

    def lines(commit: dict[str, Any]) -> list[tuple[str, str, str]] | None:
        files = commit.get("files") or []
        own = made_by(commit, DEPENDABOT)
        # GitHub lists 300 files at most, and leaves out the patch of a big or binary one.
        if not own or len(commit["parents"]) != 1 or not 0 < len(files) < 300 or any("patch" not in f for f in files):
            return None
        # Not the lines around them: another update may have changed those. CI has tested them together.
        return sorted((f["filename"], f["status"], "\n".join(changed.findall(f["patch"]))) for f in files)

    before = lines(old)
    return before is not None and before == lines(new)


def is_repair(pull: dict[str, Any], bot: str) -> bool:
    """Whether carrier repairs BASE in it. No agent can open one: carrier refuses them such branches."""
    return (pull["user"] or {}).get("login") == bot and pull["head"]["ref"].startswith(REPAIR)


def api(path: str, *args: str) -> Any:
    done = subprocess.run(["gh", "api", path, *args], capture_output=True, text=True)
    if done.returncode:
        raise RuntimeError(f"GitHub refused {path}: {done.stderr.strip()}")
    return json.loads(done.stdout)


def pages(path: str, key: str | None = None) -> list[dict[str, Any]]:
    found = api(path + ("&" if "?" in path else "?") + "per_page=100", "--paginate", "--slurp")
    return [item for page in found for item in (page[key] if key else page)]


def say(line: str) -> None:
    print(line)
    if summary := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(summary, "a") as out:
            out.write(f"- {line}\n")


class Waiting(Exception):
    """The others wait for this pull request; its head."""


def start(repo: str, workflows: str, branch: str) -> None:
    for workflow in workflows.split():
        done = subprocess.run(
            ["gh", "workflow", "run", workflow, "-R", repo, "--ref", branch], capture_output=True, text=True
        )
        if done.returncode:
            raise RuntimeError(f"GitHub did not start {workflow} on {branch}: {done.stderr.strip()}")


def is_over(runs: list[dict[str, Any]], required: str, on_base: bool) -> bool | None:
    """Whether the checks of a commit have ended; None if the required one is not there."""
    builds = [run for run in runs if is_ci(run, required)]
    if not is_there(runs, required):
        return None
    # On BASE this job is among the checks.
    return all(run["status"] == "completed" for run in (builds if on_base else runs))


def decide(repo: str, number: int, base: str, required: str, bot: str) -> tuple[str | None, str]:
    """The commit to merge, or None, and the reason."""
    pull = api(f"repos/{repo}/pulls/{number}")
    for _ in range(5):
        if pull["mergeable"] is not None:
            break
        time.sleep(3)  # GitHub is still working it out
        pull = api(f"repos/{repo}/pulls/{number}")
    head = pull["head"]["sha"]
    if (
        pull["state"] != "open"
        or pull["draft"]
        or not ((pull["user"] or {}).get("login") == DEPENDABOT or is_repair(pull, bot))
        or pull["base"]["ref"] != base
        or (pull["head"]["repo"] or {}).get("full_name") != repo
    ):
        return None, f"not an open pull request of Dependabot, or repair by carrier, for {base}"
    if not pull["mergeable"]:
        return None, "it conflicts, or GitHub does not know yet"
    runs = pages(f"repos/{repo}/commits/{head}/check-runs", "check_runs")
    labels = {label["name"] for label in pull["labels"]}
    everything = pages(f"repos/{repo}/pulls/{number}/commits")
    commits = without_updates(everything)
    updated = len(commits) < len(everything)
    if updated and is_running(runs, required, everything[-1]["commit"]["committer"]["date"], datetime.now(UTC)):
        raise Waiting(head)
    red = not_green(runs, api(f"repos/{repo}/commits/{head}/status"), required)
    if red:
        if "carrier-approved" in labels and "is red" in red and "--dry-run" not in sys.argv:
            comments = pages(f"repos/{repo}/issues/{number}/comments")
            # The label keeps carrier away. It stays only where carrier approved this very commit.
            if updated or approved_commit(comments, bot, base) != head:
                api(f"repos/{repo}/issues/{number}/labels/carrier-approved", "-X", "DELETE")
                red += ". Carrier approved it before this commit, and looks at it again"
        return None, red
    big = f"it repairs {base}" if is_repair(pull, bot) else not_plain(commits, labels)
    files = pages(f"repos/{repo}/pulls/{number}/files")
    if any(OWN.match(file.get(name) or "") for file in files for name in NAMES):
        return None, "it changes the scripts or workflows of this job: a person merges it"
    if not big:
        return head, "minor or patch update, all checks green"
    comments = pages(f"repos/{repo}/issues/{number}/comments")
    events = pages(f"repos/{repo}/issues/{number}/events")
    # Carrier looked at the update alone, or at what it became with BASE merged into it.
    seen = [commit["sha"] for commit in everything[len(commits) - 1 :]]
    questions = [not_approved(labels, events, comments, bot, sha, base) for sha in seen]
    open_question = None if None in questions else questions[0]
    if open_question == STALE:
        # Dependabot moves its open pull requests whenever BASE changes, which gives them another commit.
        approved = approved_commit(comments, bot, base)
        if approved and len(commits) == 1:
            old, new = (api(f"repos/{repo}/commits/{sha}") for sha in (approved, commits[0]["sha"]))
            if same_change(old, new):
                return head, f"carrier approved the same change at {approved}, all checks green"
        # The label keeps carrier away, so without this the pull request would wait forever.
        if "--dry-run" not in sys.argv:
            api(f"repos/{repo}/issues/{number}/labels/carrier-approved", "-X", "DELETE")
        open_question += ": it looks at the new one"
    return (None, f"{big}, and {open_question}") if open_question else (head, "approved by carrier, all checks green")


def new_head(repo: str, number: int, old: str) -> str | None:
    """The head after GitHub merged BASE into the branch, which it does in the background."""
    for _ in range(12):
        time.sleep(5)
        head = api(f"repos/{repo}/pulls/{number}")["head"]["sha"]
        if head != old:
            return head
    return None


def wait(repo: str, commit: str, required: str, on_base: bool, until: float) -> bool:
    """Wait for the checks of a commit; False when that takes too long."""
    appears = time.monotonic() + APPEARS
    while time.monotonic() < until:
        time.sleep(PAUSE)
        over = is_over(pages(f"repos/{repo}/commits/{commit}/check-runs", "check_runs"), required, on_base)
        if over:
            return True
        if over is None and time.monotonic() > appears:
            return on_base  # BASE without a build is fine, a pull request without its check is not
    return False


class Round:
    """One look at everything, which ends with the first change."""

    def __init__(self, repo: str, base: str, required: str, bot: str, first: int | None):
        self.repo, self.base, self.required, self.bot, self.first = repo, base, required, bot, first
        self.failed = False

    def run(self) -> tuple[str, bool] | None:
        """The commit to wait for and whether it is on BASE; None when there is nothing left to do."""
        pulls = [
            pull
            for pull in pages(f"repos/{self.repo}/pulls?state=open&base={self.base}")
            if (pull["user"] or {}).get("login") == DEPENDABOT or is_repair(pull, self.bot)
        ]
        if not pulls:
            say("No pull request of Dependabot and no repair is open")
            return None
        last = api(f"repos/{self.repo}/commits/{self.base}")
        tip = last["sha"]
        age = (datetime.now(UTC) - datetime.fromisoformat(last["commit"]["committer"]["date"])).total_seconds()
        runs = pages(f"repos/{self.repo}/commits/{tip}/check-runs", "check_runs")
        if why := unsettled(runs, age, self.required):
            pulls = [pull for pull in pulls if is_repair(pull, self.bot)]
            if not is_over(runs, self.required, True) or not pulls:
                say(f"Nothing is merged now: {self.base} {why}")
                return None if is_over(runs, self.required, True) else (tip, True)
            say(f"Only a repair is merged now: {self.base} {why}")

        # Oldest first, but repairs, and the one that was just brought up to date, before the others.
        def turn(pull: dict[str, Any]) -> tuple[bool, bool, int]:
            return not is_repair(pull, self.bot), pull["number"] != self.first, pull["number"]

        for pull in sorted(pulls, key=turn):
            number = pull["number"]
            try:
                if found := self.look(number, tip):
                    return found
            except Waiting as head:
                say(f"#{number} is next: it was brought up to date and its checks are running")
                return str(head), False
            except (RuntimeError, KeyError) as error:
                self.failed = True
                say(f"#{number} left open, this went wrong: {error!r}")
        return None

    def look(self, number: int, tip: str) -> tuple[str, bool] | None:
        head, why = decide(self.repo, number, self.base, self.required, self.bot)
        if not head:
            say(f"#{number} left open: {why}")
            return None
        # UP_TO_DATE=no: the full CI is too slow, or never green, to repeat it for every update.
        strict = os.environ.get("UP_TO_DATE") != "no"
        behind = strict and api(f"repos/{self.repo}/compare/{tip}...{head}")["behind_by"] > 0
        what = "brought up to date" if behind else "merged"
        if "--dry-run" in sys.argv:
            say(f"#{number} would be {what} at {head}: {why}")
            return head, False
        path = f"repos/{self.repo}/pulls/{number}"
        self.first = number
        if not behind:
            done = api(f"{path}/merge", "-X", "PUT", "-f", f"sha={head}", "-f", "merge_method=squash")
            say(f"#{number} merged at {head}: {why}")
            start(self.repo, os.environ.get("CI_ON_BASE", ""), self.base)
            return done["sha"], True
        api(f"{path}/update-branch", "-X", "PUT", "-f", f"expected_head_sha={head}")
        now = new_head(self.repo, number, head)
        if not now:
            raise RuntimeError(f"GitHub did not merge {self.base} into its branch")
        say(f"#{number} {what}, from {head} to {now}: {why}")
        start(self.repo, os.environ.get("CI_ON_PULL", ""), api(path)["head"]["ref"])
        return now, False


def main() -> int:
    repo, base, required = os.environ["GH_REPO"], os.environ["BASE"], os.environ["REQUIRED_CHECK"]
    until = time.monotonic() + TOGETHER
    first, failed = None, False
    while True:
        look = Round(repo, base, required, os.environ["CARRIER_BOT"], first)
        found = look.run()
        first, failed = look.first, failed or look.failed
        if not found or "--dry-run" in sys.argv:
            return int(failed)
        commit, on_base = found
        if not wait(repo, commit, required, on_base, until):
            say(f"Stopped waiting for the checks of {commit}; the next run goes on")
            return int(failed)


if __name__ == "__main__":
    sys.exit(main())
