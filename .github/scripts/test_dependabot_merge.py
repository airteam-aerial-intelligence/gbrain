"""python3 .github/scripts/test_dependabot_merge.py"""

import sys
import unittest
from datetime import UTC, datetime
from unittest import mock

import dependabot_merge as merge

CI = "rc-auto-ci (engineering-368717)"
BOT = "airteam-carrier[bot]"


def message(*updates: tuple[str, str, str | None]) -> str:
    lines = [f"Updates `x{i}` from {old} to {new}" for i, (old, new, _) in enumerate(updates)]
    for i, (_, new, size) in enumerate(updates):
        lines += [f"- dependency-name: x{i}", f"  dependency-version: {new}"]
        lines += [f"  update-type: version-update:semver-{size}"] if size else []
    return "\n".join(lines)


def check(name: str = CI, conclusion: str | None = "success", app: str = "github-actions") -> dict:
    status = "completed" if conclusion else "in_progress"
    return {"name": name, "status": status, "conclusion": conclusion, "app": {"slug": app}}


def update(sha: str, parents: list[str], login: str = "github-actions[bot]", verified: bool = True) -> dict:
    made = {"sha": sha, "parents": [{"sha": parent} for parent in parents], "author": {"login": login}}
    made["committer"] = {"login": "web-flow"}
    return made | {"commit": {"message": "Merge", "verification": {"verified": verified}}}


def commit(login: str = "dependabot[bot]", verified: bool = True, text: str | None = None) -> dict:
    text = text or message(("1.0.0", "1.1.0", "minor"))
    made = {"message": text, "verification": {"verified": verified}}
    return {"author": {"login": login}, "committer": {"login": "web-flow"}, "commit": made}


def change(line: str, at: int = 1, **other: object) -> dict:
    """A commit with its files, as GitHub answers for a single one."""
    file = {"filename": "uv.lock", "status": "modified", "patch": f"@@ -{at} +{at} @@ [[package]]\n-1.0.0\n{line}"}
    return commit() | {"parents": [{"sha": "0"}], "files": [file]} | other


class Hub:
    """GitHub with plain updates by number, and how many commits of the base branch each lacks."""

    def __init__(self, behind: dict[int, int], breaks: set[str] = frozenset(), repair: int = 0, approved: bool = True):
        self.repair, self.approved = repair, approved
        self.behind, self.breaks, self.done, self.tip = behind, breaks, [], "m0"
        self.started: list[str] = []
        self.heads = {number: f"h{number}" for number in behind}
        self.lines: dict[str, str] = {}  # what a commit changes
        self.major, self.record, self.file = 0, f"h{repair}", "uv.lock"

    def runs(self, sha: str) -> list[dict]:
        return [check(CI if sha.startswith("h") else f"test / {CI}", "failure" if sha in self.breaks else "success")]

    def pull(self, number: int) -> dict:
        ours = number == self.repair
        name = "carrier/fix-base-m0-1" if ours else f"dependabot/x{number}"
        head = {"sha": self.heads[number], "ref": name, "repo": {"full_name": "o/r"}}
        author = {"login": BOT if ours else "dependabot[bot]"}
        labels = [{"name": "carrier-approved"}] if number in (self.repair, self.major) and self.approved else []
        made = {"number": number, "user": author, "head": head, "base": {"ref": "staging"}, "labels": labels}
        return made | {"state": "open", "draft": False, "mergeable": True}

    def pages(self, path: str, key: str | None = None) -> list[dict]:
        if "/check-runs" in path:
            return self.runs(path.split("/")[4])
        if path.endswith("/commits"):
            number = int(path.split("/")[4])
            text = message(("1.0", "2.0", "major")) if number == self.major else None
            by = {"login": BOT} if number == self.repair else {}
            first = commit(text=text) | {"sha": f"h{number}", "parents": [{"sha": "0"}]}
            first["author"] = by or first["author"]
            mine = update(f"h{number}+", [f"h{number}", "m"])
            mine["commit"]["committer"] = {"date": "2026-12-29T10:00:00Z"}
            return [first] if self.heads[number] == f"h{number}" else [first, mine]
        if path.endswith("/events"):
            return [{"event": "labeled", "label": {"name": "carrier-approved"}, "actor": {"login": BOT}}]
        if path.endswith("/files"):
            return [{"filename": self.file}]
        if path.endswith("/comments"):
            record = f"<!-- carrier:approved head={self.record} base=staging -->"
            return [{"user": {"login": BOT}, "body": record, "created_at": "1", "updated_at": "1"}]
        return [self.pull(number) for number in self.heads]

    def api(self, path: str, *args: str) -> dict:
        parts = path.split("/")
        if parts[3] == "compare":
            head = parts[4].split("...")[1]
            return {"behind_by": self.behind[next(n for n, sha in self.heads.items() if sha == head)]}
        if parts[3] == "commits":
            return {"total_count": 0, "state": "pending"} if parts[-1] == "status" else self.commit(parts[-1])
        number = int(parts[4])
        if parts[-1] == "update-branch":
            self.done.append(f"update {number}")
            self.heads[number], self.behind[number] = f"h{number}+", 0
        elif "DELETE" in args:
            self.done.append(f"ask again {number}")
        elif parts[-1] == "merge":
            self.done.append(f"merge {number}")
            self.tip = f"m{number}"
            del self.heads[number]
            self.behind = {n: count + 1 for n, count in self.behind.items()}
            return {"sha": self.tip}
        return self.pull(number)

    def start(self, repo: str, workflow: str, branch: str) -> None:
        self.started.append(f"{workflow} {branch}")

    def commit(self, name: str) -> dict:
        if name == "staging":
            return {"sha": self.tip, "commit": {"committer": {"date": "2026-12-29T10:00:00Z"}}}
        return change(self.lines.get(name, "+1.1.0"))

    def run(self) -> int:
        world = {"GH_REPO": "o/r", "BASE": "staging", "REQUIRED_CHECK": CI, "CARRIER_BOT": BOT}
        world |= {"CI_ON_PULL": "checks.yml", "CI_ON_BASE": "release.yml"}
        fakes = {"api": self.api, "pages": self.pages, "say": lambda line: None, "start": self.start}
        with mock.patch.multiple(merge, **fakes), mock.patch.dict("os.environ", world), mock.patch("time.sleep"):
            return merge.main()


class Tests(unittest.TestCase):
    def test_update_type(self):
        for updates, expected in [
            ([("1.2.3", "1.2.4", "patch")], "patch"),
            ([("1.2.3", "1.2.4", "patch"), ("1.2", "1.3", "minor")], "minor"),
            ([("1.2.3", "1.2.4", "patch"), ("1.2", "2.0", "major")], "major"),
            ([("0.348.0", "0.350.0", "minor")], "major"),
            ([("0.27.0", "0.27.1", "patch")], "minor"),
            ([("3.14-slim", "3.15-slim", None)], "minor"),
            ([("3.14-slim", "4.0-slim", None)], "major"),
            ([("abc", "def", None)], "major"),
        ]:
            self.assertEqual(merge.update_type(message(*updates)), expected, updates)
        self.assertEqual(merge.update_type("Bumps the group with 2 updates."), "major")
        for name, new, size, expected in [
            ("python", "3.15-slim", "minor", "major"),
            ("library/node", "3.15", "minor", "major"),
            ("python", "3.14.3-slim", "patch", "patch"),
            ("python-dateutil", "3.15.0", "minor", "minor"),
        ]:
            text = f"Bumps {name} from 3.14.2 to {new}.\n- dependency-name: {name}\n"
            text += f"  update-type: version-update:semver-{size}"
            self.assertEqual(merge.update_type(text), expected, name)
        single = "Bumps [zipp](https://x) from 3.23.0 to 3.24.0.\n- dependency-name: zipp\n"
        single += "  update-type: version-update:semver-minor"
        self.assertEqual(merge.update_type(single), "minor")

    def test_checks(self):
        none = {"total_count": 0, "state": "pending"}
        self.assertIsNone(merge.not_green([check(), check("other", "skipped", "x")], none, CI))
        for runs in [
            [],
            [check(app="google-cloud-build")],
            [check(conclusion=None)],
            [check(conclusion="failure")],
            [check(conclusion="skipped")],
            [check(), check("other", "failure")],
            [check(), check("other", None)],
        ]:
            self.assertIsNotNone(merge.not_green(runs, none, CI), runs)
        self.assertIsNotNone(merge.not_green([check()], {"total_count": 1, "state": "failure"}, CI))

    def test_plain(self):
        self.assertIsNone(merge.not_plain([commit()], {"dependencies"}))
        for commits, labels in [
            ([commit(), commit()], set()),
            ([commit("someone")], set()),
            ([commit(verified=False)], set()),
            ([commit()], {"needs_human"}),
            ([commit()], {"carrier-fixing"}),
            ([commit(text=message(("1.0", "2.0", "major")))], set()),
        ]:
            self.assertIsNotNone(merge.not_plain(commits, labels))

    def test_builds_of_the_base_branch(self):
        self.assertIsNone(merge.unsettled([check(f"test / {CI}"), check("x", "failure")], 0, CI))
        self.assertIsNone(merge.unsettled([check(app="x")], merge.APPEARS, CI))  # this repository builds nothing
        for runs in [[], [check(app="x")], [check(conclusion=None)], [check(), check(conclusion="failure")]]:
            self.assertIsNotNone(merge.unsettled(runs, 0, CI), runs)

    def test_only_our_merges_of_the_base_branch_are_left_out(self):
        first = commit() | {"sha": "a", "parents": [{"sha": "0"}]}
        ours, again = update("b", ["a", "s1"]), update("c", ["b", "s2"])
        self.assertEqual(merge.without_updates([first, ours, again]), [first])
        self.assertEqual(merge.without_updates([ours]), [ours])
        for other in [
            update("b", ["a", "s1"], login="someone"),
            update("b", ["a", "s1"], verified=False),
            update("b", ["a"]),
            update("b", ["s1", "a"]),
        ]:
            self.assertEqual(merge.without_updates([first, other]), [first, other])
            behind = update("c", ["b", "s2"])
            self.assertEqual(merge.without_updates([first, other, behind]), [first, other])

    def test_the_others_wait_an_hour_at_most(self):
        def running(runs, hour):
            return merge.is_running(runs, CI, "2026-12-29T10:00:00Z", datetime(2026, 12, 29, hour, 30, tzinfo=UTC))

        self.assertTrue(running([], 10))
        self.assertTrue(running([check("other")], 10))
        self.assertTrue(running([check(), check("other", None)], 10))
        self.assertFalse(running([check(conclusion="failure")], 10))
        self.assertFalse(running([], 11))

    def test_several_required_checks(self):
        none = {"total_count": 0, "state": "pending"}
        self.assertIsNone(merge.not_green([check("a"), check("b")], none, "a&b"))
        self.assertIsNotNone(merge.not_green([check("a")], none, "a&b"))
        self.assertIsNotNone(merge.unsettled([check("a")], 0, "a&b"))
        self.assertIsNone(merge.is_over([check("a")], "a&b", True))
        self.assertIsNotNone(merge.unsettled([check("a", "failure")], merge.APPEARS, "a&b"))
        self.assertIsNone(merge.not_green([check("b")], none, "a|b"))

    def test_when_checks_are_over(self):
        other = check("other", None)
        for on_base in (True, False):
            self.assertIsNone(merge.is_over([other], CI, on_base))
            self.assertFalse(merge.is_over([check(conclusion=None)], CI, on_base))
            self.assertTrue(merge.is_over([check(conclusion="failure")], CI, on_base))
        self.assertFalse(merge.is_over([check(), other], CI, False))
        self.assertTrue(merge.is_over([check(), other], CI, True))
        self.assertTrue(merge.is_over([check("full")], f"{CI}|full", True))

    def test_two_updates_go_in_one_after_the_other(self):
        """The first is up to date, the second needs what the first brought; its CI is what counts."""
        hub = Hub({1: 0, 2: 0})
        self.assertEqual(hub.run(), 0)
        self.assertEqual(hub.done, ["merge 1", "update 2", "merge 2"])
        self.assertEqual(hub.started, ["release.yml staging", "checks.yml dependabot/x2", "release.yml staging"])

    def test_a_repository_that_does_not_need_updates_of_the_branch(self):
        hub = Hub({1: 0, 2: 3})
        with mock.patch.dict("os.environ", {"UP_TO_DATE": "no"}):
            hub.run()
        self.assertEqual(hub.done, ["merge 1", "merge 2"])

    def test_a_broken_base_branch_stops_everything(self):
        hub = Hub({1: 0, 2: 0}, breaks={"m1"})
        hub.run()
        self.assertEqual(hub.done, ["merge 1"])

    def test_a_repair_goes_in_first_while_the_base_branch_is_broken(self):
        hub = Hub({1: 0, 2: 1}, breaks={"m0"}, repair=2)
        hub.run()
        self.assertEqual(hub.done, ["update 2", "merge 2", "update 1", "merge 1"])

    def test_a_repair_needs_the_approval_and_green_checks(self):
        for hub in (
            Hub({1: 0, 2: 0}, breaks={"m0"}, repair=2, approved=False),
            Hub({1: 0, 2: 0}, breaks={"m0", "h2"}, repair=2),
        ):
            with mock.patch.object(merge, "approved_commit", lambda *_: "h2"):
                hub.run()
            self.assertEqual(hub.done, [])

    def test_only_carrier_repairs(self):
        def pull(login: str, ref: str) -> dict:
            return {"user": {"login": login}, "head": {"ref": ref}}

        self.assertTrue(merge.is_repair(pull(BOT, "carrier/fix-base-1"), BOT))
        self.assertFalse(merge.is_repair(pull("ada", "carrier/fix-base-1"), BOT))
        self.assertFalse(merge.is_repair(pull(BOT, "ai/fix"), BOT))

    def test_an_update_that_breaks_on_top_of_the_others_stays_open(self):
        hub = Hub({1: 1, 2: 0, 3: 1}, breaks={"h1+"})
        hub.run()
        self.assertEqual(hub.done, ["update 1", "merge 2", "update 3", "merge 3"])

    def test_a_dry_run_changes_nothing(self):
        hub = Hub({1: 1})
        with mock.patch.object(sys, "argv", ["x", "--dry-run"]):
            hub.run()
        self.assertEqual(hub.done, [])

    def test_approval(self):
        def why(labels=("carrier-approved",), actor=BOT, author=BOT, updated="1", record="head=abc base=staging"):
            events = [{"event": "labeled", "label": {"name": "carrier-approved"}, "actor": {"login": actor}}]
            body = f"<!-- carrier:approved {record} -->\ntext"
            comments = [{"user": {"login": author}, "body": body, "created_at": "1", "updated_at": updated}]
            return merge.not_approved(set(labels), events, comments, BOT, "abc", "staging")

        self.assertIsNone(why())
        self.assertIsNotNone(why(labels=()))
        self.assertIsNotNone(why(labels=("carrier-approved", "carrier-fixing")))
        self.assertIsNotNone(why(labels=("carrier-approved", "carrier-needs-human")))
        self.assertIsNotNone(why(actor="someone"))
        self.assertIsNotNone(why(author="someone"))
        self.assertIsNotNone(why(updated="2"))
        self.assertIsNotNone(why(record="head=old base=staging"))
        self.assertIsNotNone(why(record="head=abc base=main"))

    def test_the_same_change_on_a_newer_base_branch(self):
        self.assertTrue(merge.same_change(change("+1.1.0"), change("+1.1.0", at=40)))
        moved = change("+1.1.0")
        moved["files"][0]["patch"] += "\n a neighbour that another update changed"
        self.assertTrue(merge.same_change(change("+1.1.0"), moved))
        big = {"filename": "uv.lock", "status": "modified"}
        for new in [
            change("+1.2.0"),
            change("+1.1.0", author={"login": "someone"}),
            change("+1.1.0", commit={"verification": {"verified": False}}),
            change("+1.1.0", parents=[{"sha": "0"}, {"sha": "1"}]),
            change("+1.1.0", files=[]),
            change("+1.1.0", files=[big]),
        ]:
            self.assertFalse(merge.same_change(change("+1.1.0"), new))

    def test_an_approval_from_before_dependabot_moved_its_commit(self):
        for line, done in [("+1.1.0", ["merge 1"]), ("+1.2.0", ["ask again 1"])]:
            hub = Hub({1: 0})
            hub.major, hub.record, hub.lines = 1, "a" * 40, {"h1": line}
            hub.run()
            self.assertEqual(hub.done, done)

    def test_carrier_approved_the_update_with_the_base_branch_in_it(self):
        hub = Hub({1: 0})
        hub.major, hub.record, hub.heads[1] = 1, "h1+", "h1+"
        hub.run()
        self.assertEqual(hub.done, ["merge 1"])

    def test_the_base_branch_moved_after_carrier_approved_a_merge_of_it(self):
        hub = Hub({1: 1})
        hub.major, hub.record, hub.heads[1] = 1, "h1+", "h1+"
        first = commit(text=message(("1.0", "2.0", "major"))) | {"sha": "h1", "parents": [{"sha": "0"}]}
        merges = [update("h1+", ["h1", "m"]), update("h1++", ["h1+", "m"])]
        for made in merges:
            made["commit"]["committer"] = {"date": "2026-12-29T10:00:00Z"}
        pages, api = hub.pages, hub.api

        def commits(path, key=None):
            whole = [first, *merges]
            return whole[: 3 if hub.heads[1] == "h1++" else 2] if path.endswith("/commits") else pages(path, key)

        def moved(path, *args):
            answer = api(path, *args)
            if path.endswith("update-branch"):
                hub.heads[1] = "h1++"
            return answer

        hub.pages, hub.api = commits, moved
        hub.run()
        self.assertEqual(hub.done, ["update 1", "merge 1"])

    def test_a_person_merges_what_changes_this_job(self):
        for file in (".github/scripts/dependabot_merge.py", ".github/workflows/dependabot-merge.yml"):
            for repair in (0, 1):  # a minor update, and a repair by carrier
                hub = Hub({1: 0}, repair=repair)
                hub.file = file
                hub.run()
                self.assertEqual(hub.done, [], (file, repair))

    def test_a_red_commit_carrier_did_not_approve_goes_back_to_it(self):
        for approved, done in (("h1", []), ("h0", ["ask again 1"])):
            hub = Hub({1: 0}, breaks={"h1"})
            hub.major = 1
            with mock.patch.object(merge, "approved_commit", lambda *_, sha=approved: sha):
                hub.run()
            self.assertEqual(hub.done, done, approved)

    def test_a_person_cannot_pass_for_a_bot(self):
        person = {"committer": {"login": "ada"}}
        self.assertIsNotNone(merge.not_plain([commit() | person], set()))
        first = commit() | {"sha": "a", "parents": [{"sha": "0"}]}
        hidden = update("b", ["a", "s1"]) | person
        self.assertEqual(merge.without_updates([first, hidden]), [first, hidden])
        self.assertFalse(merge.same_change(change("+1"), change("+1") | person))

    def test_a_deleted_author_stops_nothing(self):
        hub = Hub({1: 0, 2: 0})
        whole = hub.pull
        hub.pull = lambda number: whole(number) | ({"user": None} if number == 1 else {})
        hub.run()
        self.assertEqual(hub.done, ["merge 2"])

    def test_a_base_branch_without_builds(self):
        hub = Hub({1: 0, 2: 0})
        runs = hub.runs
        hub.runs = lambda sha: runs(sha) if sha.startswith("h") else []
        clock = iter(range(0, 10**7, 100))
        with mock.patch("time.monotonic", lambda: next(clock)):
            hub.run()
        self.assertEqual(hub.done, ["merge 1", "update 2", "merge 2"])


if __name__ == "__main__":
    unittest.main()
