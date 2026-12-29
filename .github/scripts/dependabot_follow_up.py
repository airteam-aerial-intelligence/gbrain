"""Look after the pull requests of Dependabot nobody else comes back to. Runs in .github/workflows/dependabot-merge.yml.

1. Leftovers. An update can reach BASE through another pull request. Dependabot closes the older one itself, but not
   when somebody else committed to its branch or when it cannot tell. If BASE has every version the pull request
   brings, or a newer one, there is nothing left to merge: it is closed.

2. A new Python or Node that packages do not support yet. Dependabot proposes it for a Dockerfile as soon as it is
   out, often months before all packages support it. Carrier then leaves the pull request to a person (label
   carrier-needs-human). This script writes into one comment which packages hold it up, and hands it back to carrier
   once the last of them supports the new version: it asks GitHub to merge BASE into the branch, which starts the
   checks again, and takes the label off. The newest release of a package counts as well as the one in use: some,
   like bpy, support exactly one Python, so carrier has to update them together with it. A pull request is handed
   back once. If it fails again, for another reason, it stays with a person.

No AI is involved. A pull request carrier works on (label carrier-fixing) is left alone.
`--dry-run` only says what would happen. Tests: python3 .github/scripts/test_dependabot_follow_up.py
"""

import functools
import json
import os
import re
import subprocess
import sys
import time
import tomllib
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from typing import Any, NamedTuple

DEPENDABOT = "dependabot[bot]"
UPDATER = "github-actions[bot]"  # who this workflow is for GitHub
LABEL = "carrier-needs-human"
BUSY = "carrier-fixing"
WAITING = "<!-- runtime-update: waiting -->"
RETURNED = "<!-- runtime-update: returned -->"
PYPI = "https://pypi.org/simple"

Runtime = tuple[int, ...]  # Python 3.15 is (3, 15), Node 26 is (26,)


class Package(NamedTuple):
    name: str
    version: str
    files: tuple[str, ...]


def runtime_of(dockerfile: str) -> tuple[str, Runtime] | None:
    """Python or Node, and the version a Dockerfile takes."""
    image = r"^FROM (?:--platform=\S+ )?(?:docker\.io/)?(?:library/)?"
    if found := re.search(image + r"python:(\d+)\.(\d+)", dockerfile, re.M):
        return "Python", (int(found[1]), int(found[2]))
    found = re.search(image + r"node:(\d+)", dockerfile, re.M)
    return ("Node", (int(found[1]),)) if found else None


def shown(runtime: Runtime) -> str:
    return ".".join(map(str, runtime))


def fits(file: str, python: Runtime, alpine: bool = False) -> bool:
    """Whether this wheel installs on that Python in our images (Linux, x86-64); Alpine has its own wheels."""
    parts = file.removesuffix(".whl").split("-")
    if not file.endswith(".whl") or len(parts) < 5:
        return False
    tags, abis, platforms = (part.split(".") for part in parts[-3:])
    systems = ("musllinux" if alpine else "manylinux", "linux")
    if not any(p == "any" or (p.endswith("_x86_64") and p.startswith(systems)) for p in platforms):
        return False
    major, minor = python
    if "none" in abis and any(tag in (f"py{major}", f"py{major}{minor}", f"cp{major}{minor}") for tag in tags):
        return True
    if f"cp{major}{minor}" in abis:
        return True
    oldest = [int(tag[3:]) for tag in tags if re.fullmatch(rf"cp{major}\d+", tag)]
    return "abi3" in abis and any(old <= minor for old in oldest)


def locked(text: str) -> list[Package]:
    """The packages from PyPI in a uv.lock."""
    found = []
    for package in tomllib.loads(text).get("package", []):
        if package.get("source", {}).get("registry", "").rstrip("/") == PYPI:
            files = tuple(wheel["url"].rsplit("/", 1)[-1] for wheel in package.get("wheels", []))
            found.append(Package(package["name"], package["version"], files))
    return found


def pinned(text: str) -> list[tuple[str, str]]:
    """Names and versions of a requirements.txt."""
    return re.findall(r"^\s*([A-Za-z0-9._-]+)(?:\[[^]]*\])?\s*==\s*([A-Za-z0-9.!+_-]+\*?)", text, re.M)


@functools.cache
def release(name: str, version: str | None = None) -> Package | None:
    """A release on PyPI, the newest one without VERSION, or the newest one of a line such as `2.3.*`."""
    line = version.removesuffix("*") if version and version.endswith(".*") else None
    if line:
        version = None
    path = "/".join(urllib.parse.quote(part) for part in (name, version) if part)
    try:
        # The address is always https with a fixed host.
        # nosemgrep: python.lang.security.audit.dynamic-urllib-use-detected.dynamic-urllib-use-detected
        with urllib.request.urlopen(f"https://pypi.org/pypi/{path}/json", timeout=30) as answer:
            found = json.load(answer)
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return None
        raise
    if line:
        same_line = re.compile(re.escape(line[:-1]) + r"(\.\d+)*")
        usable = {v: [f for f in files if not f["yanked"]] for v, files in found["releases"].items()}
        good = {v: files for v, files in usable.items() if files and same_line.fullmatch(v)}
        if not good:
            return None
        newest = max(good, key=order)
        return Package(name, newest, tuple(f["filename"] for f in good[newest]))
    return Package(name, found["info"]["version"], tuple(f["filename"] for f in found["urls"] if not f["yanked"]))


def missing(
    packages: list[Package], old: Runtime, new: Runtime, newest: Any = release, alpine: bool = False
) -> list[str]:
    """The packages that have a build for OLD and none for NEW, neither in use nor in their newest release."""
    versions: dict[str, list[Package]] = {}
    for package in packages:
        versions.setdefault(package.name, []).append(package)
    found = []
    for name, used in sorted(versions.items()):
        # Without a build for the present Python it is built from source, or for another system only.
        if not any(fits(file, old, alpine) for package in used for file in package.files):
            continue
        if any(fits(file, new, alpine) for package in used for file in package.files):
            continue
        latest = newest(name)
        if latest and not any(fits(file, new, alpine) for file in latest.files):
            now = ", ".join(sorted({package.version for package in used}))
            found.append(f"`{name}` (in use: {now}, newest: {latest.version})")
    return found


def allows(engines: str, node: int) -> bool:
    """Whether a range such as `^22.12 || >=24` contains the newest release of this Node version."""
    newest = (node, 999, 999)

    def matches(part: str) -> bool:
        found = re.fullmatch(r"(>=|<=|>|<|\^|~|=)?v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:[-+].*)?", part)
        if not found:
            return True  # unclear is no reason to wait
        sign, *numbers = found.groups()
        given = [int(n) for n in numbers if n and n.isdigit()]
        if not given:
            return True
        low = tuple(given + [0] * (3 - len(given)))
        if sign in (">=", ">"):
            return newest >= low
        if sign == "<":
            return newest < low
        if sign == "<=":
            return newest[: len(given)] <= tuple(given)
        return newest[0] == low[0] if sign == "^" or len(given) == 1 else newest[: len(given)] == tuple(given)

    ranges = [re.sub(r"(>=|<=|>|<|\^|~|=)\s+", r"\1", part.strip()) for part in engines.split("||")]
    ranges = [re.sub(r"(\S+)\s+-\s+(\S+)", r">=\1 <=\2", part) for part in ranges]
    return any(all(matches(piece) for piece in part.split()) for part in ranges)


def engines_of(name: str, version: str = "latest") -> tuple[str, str] | None:
    """Version of a release on npm and the Node versions it says it supports."""
    url = f"https://registry.npmjs.org/{name.replace('/', '%2F')}/{version}"
    try:
        # The address is always https with a fixed host.
        # nosemgrep: python.lang.security.audit.dynamic-urllib-use-detected.dynamic-urllib-use-detected
        with urllib.request.urlopen(url, timeout=30) as answer:
            found = json.load(answer)
    except urllib.error.HTTPError as error:
        if error.code in (404, 405):
            return None
        raise
    engines = found.get("engines")
    return found["version"], (engines.get("node") or "*") if isinstance(engines, dict) else "*"


def missing_node(used: dict[str, str], old: int, new: int, look_up: Any = engines_of) -> list[str]:
    """The packages that say they support Node OLD, and in no release that they support NEW."""

    def reason(item: tuple[str, str]) -> str | None:
        name, version = item
        now = look_up(name, version)
        if not now or not allows(now[1], old) or allows(now[1], new):
            return None
        latest = look_up(name)
        if not latest or allows(latest[1], new):
            return None
        return f"`{name}` (in use: {version}, newest: {latest[0]}, supports Node {latest[1]})"

    with ThreadPoolExecutor(8) as pool:
        return [found for found in pool.map(reason, sorted(used.items())) if found]


def text_of(waiting: dict[str, tuple[str, list[str]]]) -> str:
    lines = [WAITING, "**This update waits for packages.** Nobody has to do anything.", ""]
    for folder, (runtime, packages) in sorted(waiting.items()):
        lines.append(f"`{folder}`: {runtime} is not supported yet by")
        lines += [f"- {package}" for package in packages]
        lines.append("")
    lines.append("This is checked every few hours. Once all of them do, carrier gets this pull request again.")
    return "\n".join(lines)


def gh(*args: str) -> subprocess.CompletedProcess[str]:
    for pause in (2, 10, 0):
        done = subprocess.run(["gh", "api", *args], capture_output=True, text=True)
        if "error connecting" not in done.stderr:
            break  # only what never reached GitHub is sent again
        time.sleep(pause)
    return done


def api(path: str, *args: str) -> Any:
    done = gh(path, *args)
    if done.returncode:
        raise RuntimeError(f"GitHub refused {path}: {done.stderr.strip()}")
    return json.loads(done.stdout) if done.stdout.strip() else None


def pages(path: str) -> list[dict[str, Any]]:
    found = api(path + ("&" if "?" in path else "?") + "per_page=100", "--paginate", "--slurp")
    return [item for page in found for item in page]


def content(repo: str, path: str, ref: str) -> str | None:
    """A file of the repository. Only read, never run."""
    path = f"repos/{repo}/contents/{urllib.parse.quote(path)}?ref={ref}"
    done = gh("-H", "Accept: application/vnd.github.raw", path)
    if done.returncode and "HTTP 404" not in done.stderr:
        raise RuntimeError(f"GitHub refused {path}: {done.stderr.strip()}")
    return None if done.returncode else done.stdout


def held_up(repo: str, folder: str, base: str, kind: str, old: Runtime, new: Runtime) -> list[str]:
    """The packages of a folder that do not support the new runtime."""
    if kind == "Node":
        wanted = json.loads(content(repo, f"{folder}package.json", base) or "{}")
        direct = {**wanted.get("dependencies", {}), **wanted.get("devDependencies", {})}
        for name in ("package-lock.json", "yarn.lock"):
            if lock := content(repo, folder + name, base):
                used = versions(name, lock) or {}
                return missing_node(
                    {n: max(used[same(n)], key=order) for n in direct if same(n) in used}, old[0], new[0]
                )
        return []
    image = content(repo, f"{folder}Dockerfile", base) or ""
    alpine = bool(re.search(r"^FROM (?:--platform=\S+ )?\S*python:\S*alpine", image, re.M))
    if lock := content(repo, f"{folder}uv.lock", base):
        return missing(locked(lock), old, new, alpine=alpine)
    pins = pinned(content(repo, f"{folder}requirements.txt", base) or "")
    return missing([package for name, version in pins if (package := release(name, version))], old, new, alpine=alpine)


# ── leftovers ───────────────────────────────────────────────────────────


def order(version: str) -> tuple[int, ...]:
    return tuple(int(part) for part in re.findall(r"\d+", version))


def reaches(have: str, want: str) -> bool:
    """Whether a version is another one or newer. Of pre-releases only the same one counts."""
    plain = re.compile(r"v?\d+(\.\d+)*")
    if have == want:
        return True
    have, want = have.removesuffix(".*"), want.removesuffix(".*")
    if not plain.fullmatch(have) or not plain.fullmatch(want):
        return False
    old, new = order(want), order(have)
    width = max(len(old), len(new))
    return new + (0,) * (width - len(new)) >= old + (0,) * (width - len(old))


def same(package: str) -> str:
    """One spelling: PyPI and lock files write names differently."""
    return package.lower() if package.startswith("@") else re.sub(r"[-_.]+", "-", package).lower()


def versions(name: str, text: str) -> dict[str, set[str]] | None:
    """The version of everything a file fixes; None for a file this script cannot read."""
    pairs: list[tuple[str, str]]
    if name == "uv.lock":
        pairs = [(p["name"], p["version"]) for p in tomllib.loads(text).get("package", []) if "version" in p]
    elif name == "package-lock.json":
        packages = json.loads(text).get("packages", {})
        top = re.compile(r"node_modules/((?:@[^/]+/)?[^/]+)")
        pairs = [(m[1], p["version"]) for path, p in packages.items() if (m := top.fullmatch(path)) and "version" in p]
    elif name == "yarn.lock":
        entry = re.compile(r'^"?((?:@[^/@"]+/)?[^@"\s]+)@[^\n]*:\n(?:  [^\n]*\n)*?  version:? "?([^"\s]+)', re.M)
        pairs = entry.findall(text)
    elif re.fullmatch(r"requirements.*\.txt", name):
        pairs = pinned(text)
    elif name == "Dockerfile":
        images = re.findall(r"^FROM (?:--platform=\S+ )?([^\s:@]+):v?(\d+(?:\.\d+)*)([^\s@]*)", text, re.M)
        pairs = [(image + variant, version) for image, version, variant in images]
    else:
        return None
    found: dict[str, set[str]] = {}
    for package, version in pairs:
        found.setdefault(same(package), set()).add(version)
    return found


def covered(name: str, before: str, after: str, base: str, updated: set[str]) -> bool | None:
    """Whether BASE has what an update changes in one file; None if it changes none of the UPDATED packages there."""
    old, new, now = (versions(name, text) for text in (before, after, base))
    if old is None or new is None or now is None:
        return False
    changed = [p for p in new if new[p] != old.get(p) and any(p == u or p.startswith(f"{u}-") for u in updated)]
    for package in changed:
        have, want = now.get(package, set()), new[package] - old.get(package, set())
        left = have & (old.get(package, set()) - new[package])
        if left or not all(any(reaches(h, w) for h in have) for w in want):
            return False
    return True if changed else None


def made_by(commit: dict[str, Any], logins: set[str]) -> bool:
    """Whether GitHub made this commit for one of LOGINS. Anybody can write another author into a commit of
    their own, and sign it, but only GitHub signs as this committer."""
    author, committer = ((commit.get(who) or {}).get("login") for who in ("author", "committer"))
    return author in logins and committer == "web-flow" and commit["commit"]["verification"]["verified"]


def is_leftover(repo: str, number: int, base: str) -> bool:
    """Whether BASE has every version that Dependabot's commit brings."""
    first, *later = pages(f"repos/{repo}/pulls/{number}/commits")
    # Closing drops what others added. Carrier's fixes were for this update, which BASE has without them.
    machines = {DEPENDABOT, UPDATER, os.environ.get("CARRIER_BOT", "")}
    if not made_by(first, {DEPENDABOT}) or not all(made_by(commit, machines) for commit in later):
        return False
    names = re.findall(r"^- dependency-name: ['\"]?(.+?)['\"]?$", first["commit"]["message"], re.M)
    updated = {same(name) for name in names}
    after, before = first["sha"], first["parents"][0]["sha"]
    files = [(f["filename"], f["status"]) for f in api(f"repos/{repo}/commits/{after}").get("files", [])]
    if not updated or not files or any(status != "modified" for _, status in files):
        return False
    locks = {path.rpartition("/")[0] for path, _ in files if path.endswith((".lock", "package-lock.json"))}
    seen = []
    for path, _ in files:
        folder, _, name = path.rpartition("/")
        if name in ("pyproject.toml", "package.json") and folder in locks:
            continue  # the lock file next to it says which version is really used
        texts = [content(repo, path, ref) for ref in (before, after, base)]
        if None in texts:
            return False
        result = covered(name, *texts, updated)  # type: ignore[arg-type]
        if result is False:
            return False
        seen.append(result)
    return any(seen)


# ── pull requests ───────────────────────────────────────────────────────


def updates(repo: str, number: int, head: str, base: str) -> dict[str, tuple[str, Runtime, Runtime]]:
    """The folders in which a pull request raises Python or Node: from, to."""
    found = {}
    for file in pages(f"repos/{repo}/pulls/{number}/files"):
        folder, name = file["filename"].rpartition("/")[::2]
        if name != "Dockerfile" or file["status"] != "modified":
            continue
        folder += "/" if folder else ""
        old, new = (runtime_of(content(repo, file["filename"], ref) or "") for ref in (base, head))
        if old and new and old[0] == new[0] and old[1] < new[1]:
            found[folder] = (old[0], old[1], new[1])
    return found


def wait(repo: str, base: str, pull: dict[str, Any], dry: bool) -> str | None:
    """Do what is to be done about an update a person was asked about, and say what."""
    number, head = pull["number"], pull["head"]["sha"]
    raised = updates(repo, number, head, base)
    if not raised:
        return None
    waiting = {}
    for folder, (kind, old, new) in raised.items():
        if packages := held_up(repo, folder, base, kind, old, new):
            waiting[folder.rstrip("/") or "/"] = (f"{kind} {shown(new)}", packages)
    comments = pages(f"repos/{repo}/issues/{number}/comments")
    own = [c for c in comments if (c["user"] or {}).get("login") == UPDATER]
    own = [c for c in own if c["body"].startswith((WAITING, RETURNED))]
    before = own[-1] if own else None

    def write(body: str) -> None:
        if before:
            api(f"repos/{repo}/issues/comments/{before['id']}", "-X", "PATCH", "-f", f"body={body}")
        else:
            api(f"repos/{repo}/issues/{number}/comments", "-f", f"body={body}")

    if waiting:
        body = text_of(waiting)
        if not dry and not (before and before["body"] == body):
            write(body)
        return "waits for " + "; ".join(f"{folder}: {', '.join(names)}" for folder, (_, names) in waiting.items())
    if not before or before["body"].startswith(RETURNED):
        return "stays with a person: no package holds it up"
    behind = api(f"repos/{repo}/compare/{base}...{head}")["behind_by"] > 0
    if pull["mergeable"] is not False and not behind:
        # Carrier looks at a commit once, so there has to be a new one.
        return f"all packages support it; it goes back to carrier with the next change of {base}"
    if not dry:
        if pull["mergeable"] is not False:
            api(f"repos/{repo}/pulls/{number}/update-branch", "-X", "PUT", "-f", f"expected_head_sha={head}")
        # With a conflict carrier merges BASE itself.
        write(f"{RETURNED}\nAll packages support the new version now. Carrier gets this pull request again.")
        api(f"repos/{repo}/issues/{number}/labels/{LABEL}", "-X", "DELETE")
        if pull["mergeable"] is not False:
            start_checks(repo, pull)
    return "handed back to carrier: all packages support it now"


def start_checks(repo: str, pull: dict[str, Any]) -> None:
    """GitHub merges BASE into the branch in the background, and starts no checks for it."""
    for _ in range(12):
        time.sleep(5)
        if api(f"repos/{repo}/pulls/{pull['number']}")["head"]["sha"] != pull["head"]["sha"]:
            break
    for workflow in os.environ.get("CI_ON_PULL", "").split():
        done = gh_run("workflow", "run", workflow, "-R", repo, "--ref", pull["head"]["ref"])
        if done.returncode:
            raise RuntimeError(f"GitHub did not start {workflow} on {pull['head']['ref']}: {done.stderr.strip()}")


def gh_run(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["gh", *args], capture_output=True, text=True)


def look(repo: str, base: str, number: int, dry: bool) -> str | None:
    pull = api(f"repos/{repo}/pulls/{number}")
    for _ in range(4):
        if pull["mergeable"] is not None:
            break
        time.sleep(2)  # GitHub is still working it out
        pull = api(f"repos/{repo}/pulls/{number}")
    labels = {label["name"] for label in pull["labels"]}
    if pull["state"] != "open" or BUSY in labels:
        return None
    # Without a conflict, a question or an empty change there is something to merge.
    if (pull["mergeable"] is False or LABEL in labels or not pull["changed_files"]) and is_leftover(repo, number, base):
        if not dry:
            text = f"Nothing is left to merge: `{base}` already has what this pull request updates, or a newer version."
            api(f"repos/{repo}/issues/{number}/comments", "-f", f"body={text}")
            api(f"repos/{repo}/pulls/{number}", "-X", "PATCH", "-f", "state=closed")
        return f"closed: {base} already has what it brings"
    return wait(repo, base, pull, dry) if LABEL in labels else None


def main() -> int:
    repo, base, dry = os.environ["GH_REPO"], os.environ["BASE"], "--dry-run" in sys.argv
    failed = False
    for pull in pages(f"repos/{repo}/pulls?state=open&base={base}"):
        if (pull["user"] or {}).get("login") != DEPENDABOT:
            continue
        try:
            done = look(repo, base, pull["number"], dry)
        except (RuntimeError, OSError, LookupError, ValueError) as error:
            failed, done = True, f"left alone, this went wrong: {error!r}"
        if done:
            line = f"#{pull['number']} {done}"
            print(line)
            if summary := os.environ.get("GITHUB_STEP_SUMMARY"):
                with open(summary, "a") as out:
                    out.write(f"- {line}\n")
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
