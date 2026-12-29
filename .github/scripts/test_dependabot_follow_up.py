"""Tests of dependabot_follow_up.py: python3 .github/scripts/test_dependabot_follow_up.py"""

import io
import json
import subprocess
import unittest
from typing import Any
from unittest.mock import patch

import dependabot_follow_up as job
from dependabot_follow_up import (
    Package,
    allows,
    covered,
    fits,
    locked,
    missing,
    missing_node,
    pinned,
    reaches,
    runtime_of,
    versions,
)

LINUX = "manylinux_2_17_x86_64.manylinux2014_x86_64"
OLD, NEW = (3, 11), (3, 15)


class Wheels(unittest.TestCase):
    def test_a_wheel_fits(self) -> None:
        for file in (
            f"open3d-1.0-cp315-cp315-{LINUX}.whl",
            "requests-1.0-py3-none-any.whl",
            "six-1.0-py2.py3-none-any.whl",
            f"cryptography-1.0-cp311-abi3-{LINUX}.whl",
            f"orjson-1.0-cp314.cp315-cp314.cp315-{LINUX}.whl",
            f"ruff-1.0-1-py3-none-{LINUX}.whl",
        ):
            self.assertTrue(fits(file, NEW), file)

    def test_a_wheel_does_not_fit(self) -> None:
        for file in (
            f"open3d-1.0-cp314-cp314-{LINUX}.whl",
            f"open3d-1.0-cp315-cp315t-{LINUX}.whl",
            "open3d-1.0-cp315-cp315-manylinux_2_28_aarch64.whl",
            "open3d-1.0-cp315-cp315-musllinux_1_2_x86_64.whl",
            "open3d-1.0-cp315-cp315-win_amd64.whl",
            f"future-1.0-cp316-abi3-{LINUX}.whl",
            "open3d-1.0.tar.gz",
        ):
            self.assertFalse(fits(file, NEW), file)


class Files(unittest.TestCase):
    def test_alpine_has_its_own_wheels(self) -> None:
        glibc, musl = (f"x-1-cp315-cp315-{system}_x86_64.whl" for system in ("manylinux_2_28", "musllinux_1_2"))
        self.assertEqual([fits(glibc, (3, 15)), fits(musl, (3, 15))], [True, False])
        self.assertEqual([fits(glibc, (3, 15), True), fits(musl, (3, 15), True)], [False, True])
        self.assertTrue(fits("x-1-py3-none-any.whl", (3, 15), True))

    def test_runtime_of(self) -> None:
        self.assertEqual(runtime_of("FROM python:3.11-slim-bookworm\n"), ("Python", (3, 11)))
        self.assertEqual(runtime_of("# x\nFROM --platform=linux/amd64 python:3.15.1 AS app\n"), ("Python", (3, 15)))
        self.assertEqual(runtime_of("FROM node:26-alpine AS base\n"), ("Node", (26,)))
        self.assertIsNone(runtime_of("FROM mongo:9.0\n"))

    def test_locked(self) -> None:
        text = """
[[package]]
name = "a"
version = "1"
source = { registry = "https://pypi.org/simple" }
wheels = [{ url = "https://files.pythonhosted.org/x/a-1-py3-none-any.whl" }]
[[package]]
name = "ours"
version = "2"
source = { virtual = "." }
"""
        self.assertEqual(locked(text), [Package("a", "1", ("a-1-py3-none-any.whl",))])

    def test_pinned(self) -> None:
        text = "# c\nopen3d==0.19.0\nuvicorn[standard] == 1.2 ; python_version > '3'\nflask>=2\n-r other.txt\n"
        self.assertEqual(pinned(text), [("open3d", "0.19.0"), ("uvicorn", "1.2")])


def wheel(name: str, version: str, *pythons: int) -> Package:
    return Package(name, version, tuple(f"{name}-{version}-cp3{p}-cp3{p}-{LINUX}.whl" for p in pythons))


class Missing(unittest.TestCase):
    def names(self, used: list[Package], *newest: Package) -> list[str]:
        latest = {package.name: package for package in newest}
        return missing(used, OLD, NEW, latest.get)

    def test_no_build_in_any_release(self) -> None:
        found = self.names([wheel("bpy", "5.0.1", 11)], wheel("bpy", "5.3.1", 13))
        self.assertEqual(found, ["`bpy` (in use: 5.0.1, newest: 5.3.1)"])

    def test_the_newest_release_is_enough(self) -> None:
        self.assertEqual(self.names([wheel("bpy", "5.0.1", 11)], wheel("bpy", "6.0", 15)), [])

    def test_one_of_two_locked_versions_is_enough(self) -> None:
        self.assertEqual(self.names([wheel("numpy", "1", 11), wheel("numpy", "2", 15)]), [])

    def test_what_has_no_build_today_holds_up_nothing(self) -> None:
        self.assertEqual(
            self.names([Package("source", "1", ()), Package("win", "1", ("win-1-cp311-cp311-win32.whl",))]), []
        )

    def test_a_package_that_left_pypi_holds_up_nothing(self) -> None:
        self.assertEqual(self.names([wheel("gone", "1", 11)]), [])


class Wait(unittest.TestCase):
    def wait(
        self, blocked: list[str], comment: str | None, mergeable: bool = True, behind: int = 1
    ) -> tuple[Any, list]:
        calls = []

        def api(path: str, *args: str) -> Any:
            if "-X" in args or "-f" in args:
                calls.append((args[1] if args[0] == "-X" else "POST", path.split("o/r/")[1]))
            return {"behind_by": behind, "head": {"sha": "new"}}

        comments = [{"id": 5, "user": {"login": job.UPDATER}, "body": comment}] if comment else []
        comments.append({"id": 6, "user": {"login": "somebody"}, "body": job.WAITING})
        raised = {"a/": ("Python", OLD, NEW)}
        with (
            patch("time.sleep"),
            patch.object(job, "api", api),
            patch.object(job, "pages", lambda _: comments),
            patch.object(job, "updates", lambda *_: raised),
            patch.object(job, "held_up", lambda *_: blocked),
        ):
            pull = {"number": 7, "head": {"sha": "abc", "ref": "dependabot/x"}, "mergeable": mergeable}
            return job.wait("o/r", "staging", pull, False), calls

    def test_the_reason_is_written_once(self) -> None:
        self.assertEqual(self.wait(["`x`"], None)[1], [("POST", "issues/7/comments")])
        body = job.text_of({"a": ("Python 3.15", ["`x`"])})
        self.assertIn("Python 3.15 is not supported yet by\n- `x`", body)
        self.assertEqual(self.wait(["`x`"], body)[1], [])
        self.assertEqual(self.wait(["`y`"], body)[1], [("PATCH", "issues/comments/5")])

    def test_it_goes_back_when_the_last_package_is_there(self) -> None:
        returned = [("PATCH", "issues/comments/5"), ("DELETE", "issues/7/labels/carrier-needs-human")]
        self.assertEqual(self.wait([], job.WAITING)[1], [("PUT", "pulls/7/update-branch"), *returned])
        self.assertEqual(self.wait([], job.WAITING, mergeable=False)[1], returned)

    def test_it_waits_for_a_new_commit(self) -> None:
        self.assertEqual(self.wait([], job.WAITING, behind=0)[1], [])

    def test_it_goes_back_only_once_and_only_if_packages_held_it_up(self) -> None:
        self.assertEqual(self.wait([], job.RETURNED)[1], [])
        self.assertEqual(self.wait([], None)[1], [])


class StartChecks(unittest.TestCase):
    def start(self, code: int) -> list[tuple[str, ...]]:
        calls: list[tuple[str, ...]] = []

        def run(*args: str) -> Any:
            calls.append(args)
            return subprocess.CompletedProcess(args, code, "", "no such workflow")

        heads = iter(["old", "new"])
        with (
            patch("time.sleep"),
            patch.dict("os.environ", {"CI_ON_PULL": "ci.yml"}),
            patch.object(job, "api", lambda _: {"head": {"sha": next(heads)}}),
            patch.object(job, "gh_run", run),
        ):
            job.start_checks("o/r", {"number": 7, "head": {"sha": "old", "ref": "dependabot/x"}})
        return calls

    def test_they_start_on_the_new_commit(self) -> None:
        self.assertEqual(self.start(0), [("workflow", "run", "ci.yml", "-R", "o/r", "--ref", "dependabot/x")])

    def test_a_failed_start_is_reported_and_stops_no_other_update(self) -> None:
        with self.assertRaisesRegex(RuntimeError, "no such workflow"):  # main catches it for each update
            self.start(1)


class Node(unittest.TestCase):
    def test_ranges(self) -> None:
        for engines, yes, no in (
            (">=18", 28, 17),
            ("^20.19.0 || ^22.12.0 || >=24.0.0", 28, 23),
            ("^20.19.0 || ^22.12.0", 22, 28),
            (">=18 <27", 26, 28),
            (">= 18.0.0 < 27", 26, 27),
            ("18 - 26", 26, 27),
            ("26.x", 26, 28),
            ("26", 26, 28),
            ("~26.4", 28, 28),
        ):
            if yes != no:
                self.assertTrue(allows(engines, yes), (engines, yes))
            self.assertFalse(allows(engines, no), (engines, no))

    def test_no_range_or_an_unclear_one_holds_up_nothing(self) -> None:
        for engines in ("*", "", "x", "lts/*"):
            self.assertTrue(allows(engines, 28), engines)

    def test_missing_node(self) -> None:
        npm = {
            ("old", "1"): ("1", "^26"), ("old", "latest"): ("2", "^26"),
            ("fixed", "1"): ("1", "^26"), ("fixed", "latest"): ("2", ">=26"),
            ("never", "1"): ("1", "^8"), ("never", "latest"): ("1", "^8"),
        }  # fmt: skip
        used = {"old": "1", "fixed": "1", "never": "1", "private": "1"}
        found = missing_node(used, 26, 28, lambda name, version="latest": npm.get((name, version)))
        self.assertEqual(found, ["`old` (in use: 1, newest: 2, supports Node ^26)"])


def npm_lock(**packages: str) -> str:
    return json.dumps({"packages": {f"node_modules/{name}": {"version": v} for name, v in packages.items()}})


class Leftovers(unittest.TestCase):
    def covers(self, before: str, after: str, base: str) -> bool | None:
        texts = (npm_lock(vitest=v, other=o) for v, o in (before.split(), after.split(), base.split()))
        return covered("package-lock.json", *texts, {"vitest"})

    def test_reaches(self) -> None:
        for have, want in (("5.1.2", "5.1.2"), ("5.2", "5.1.2"), ("5.1.0", "5.1"), ("5.1", "5.1.0"), ("3.15", "3.9")):
            self.assertTrue(reaches(have, want), (have, want))
        for have, want in (("5.1.1", "5.1.2"), ("4", "5"), ("6.0.0-beta.1", "5.0.0"), ("5.0.0rc1", "5.0.0")):
            self.assertFalse(reaches(have, want), (have, want))

    def test_a_line_of_versions(self) -> None:
        self.assertTrue(reaches("3.1.*", "3.0.*"))
        self.assertTrue(reaches("3.1.5", "3.1.*"))
        self.assertFalse(reaches("3.0.*", "3.1.*"))
        self.assertEqual(job.pinned("flask==2.3.*  # web\nredis==5.0.1\n"), [("flask", "2.3.*"), ("redis", "5.0.1")])
        files = {v: [{"filename": f"flask-{v}.whl", "yanked": False}] for v in ("2.3.9", "2.3.10", "2.3.11rc1", "3.0")}
        files["2.3.12"] = [{"filename": "flask-2.3.12.whl", "yanked": True}]
        answer = io.BytesIO(json.dumps({"info": {"version": "3.0"}, "releases": files, "urls": []}).encode())
        with patch("urllib.request.urlopen", lambda *_, **__: answer):
            self.assertEqual(job.release("flask-of-this-test", "2.3.*").version, "2.3.10")

    def test_covered(self) -> None:
        self.assertTrue(self.covers("4.1 1", "5.1 1", "5.1 1"))
        self.assertTrue(self.covers("4.1 1", "5.1 2", "5.2 1"))  # only what the update is about counts
        self.assertFalse(self.covers("4.1 1", "5.1 1", "4.9 1"))
        self.assertIsNone(self.covers("4.1 1", "4.1 2", "4.1 1"))

    def test_an_old_version_that_is_still_used_is_not_covered(self) -> None:
        old, new = "a==1\n", "a==2\n"
        self.assertFalse(covered("requirements.txt", old, new, old + new, {"a"}))
        self.assertTrue(covered("requirements.txt", old, new, new, {"a"}))

    def test_a_file_nobody_can_read_is_not_covered(self) -> None:
        self.assertFalse(covered("Chart.yaml", "version: 1", "version: 2", "version: 2", {"a"}))

    def test_versions(self) -> None:
        yarn = """# yarn lockfile v1


"@a/b@^1.0.0", "@a/b@^1.2.0":
  version "1.2.3"
  resolved "https://x"

vue@^3:
  version "3.5.0"
"""
        self.assertEqual(versions("yarn.lock", yarn), {"@a/b": {"1.2.3"}, "vue": {"3.5.0"}})
        self.assertEqual(versions("Dockerfile", "FROM python:3.14-slim AS a\n"), {"python-slim": {"3.14"}})
        self.assertEqual(versions("requirements.txt", "Foo_Bar==1\n"), {"foo-bar": {"1"}})


class Look(unittest.TestCase):
    def look(self, leftover: bool, *labels: str, mergeable: bool = True) -> list[str]:
        calls = []

        def api(path: str, *args: str) -> Any:
            if args:
                calls.append(args[-1])
            named = [{"name": label} for label in labels]
            return {"state": "open", "mergeable": mergeable, "changed_files": 1, "labels": named}

        with (
            patch.object(job, "api", api),
            patch.object(job, "is_leftover", lambda *_: leftover),
            patch.object(job, "wait", lambda *_: calls.append("wait")),
        ):
            job.look("o/r", "staging", 7, False)
        return calls

    def test_a_leftover_is_closed(self) -> None:
        self.assertEqual(self.look(True, job.LABEL)[-1], "state=closed")
        self.assertEqual(self.look(True, mergeable=False)[-1], "state=closed")

    def test_what_a_person_added_is_not_closed(self) -> None:
        def commit(login: str | None, by: str = "web-flow") -> dict[str, Any]:
            message = "- dependency-name: foo"
            made = {"message": message, "verification": {"verified": True}}
            who = {"author": login and {"login": login}, "committer": {"login": by}}
            return {"sha": "a", "commit": made, "parents": [{"sha": "0"}]} | who

        ours = commit(job.DEPENDABOT)
        for commits, leftover in [
            ([ours, commit(job.UPDATER)], True),
            ([ours, commit("carrier[bot]")], True),
            ([ours, commit("ada")], False),
            ([ours, commit(None)], False),
            ([ours, commit("carrier[bot]", by="ada")], False),
            ([commit(job.DEPENDABOT, by="ada")], False),
        ]:
            files = {"files": [{"filename": "requirements.txt", "status": "modified"}]}
            texts = {"0": "foo==1", "a": "foo==2", "staging": "foo==2"}
            with (
                patch.dict("os.environ", {"CARRIER_BOT": "carrier[bot]"}),
                patch.object(job, "pages", lambda *_, found=commits: found),
                patch.object(job, "api", lambda *_, found=files: found),
                patch.object(job, "content", lambda _repo, _path, ref, found=texts: found[ref]),
            ):
                self.assertEqual(job.is_leftover("o/r", 7, "staging"), leftover, commits)

    def test_everything_else_stays_open(self) -> None:
        self.assertEqual(self.look(True), [])
        self.assertEqual(self.look(True, job.BUSY, mergeable=False), [])
        self.assertEqual(self.look(False, mergeable=False), [])
        self.assertEqual(self.look(False, job.LABEL), ["wait"])


if __name__ == "__main__":
    unittest.main()
