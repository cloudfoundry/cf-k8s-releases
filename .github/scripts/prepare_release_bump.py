#!/usr/bin/env python3
"""Prepare the same version edits as Renovate for a requested upstream release."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen


def version_key(version):
    if not re.fullmatch(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?", version):
        raise ValueError(f"Unsupported release version: {version!r}")
    core, _, prerelease = version.partition("-")
    suffix = (0, tuple((0, int(p)) if p.isdigit() else (1, p)
                       for p in prerelease.split("."))) if prerelease else (1,)
    return tuple(map(int, core.split("."))), suffix


def plan_bump(root, release_name, version):
    if not re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", release_name):
        raise ValueError(f"Invalid release name: {release_name!r}")
    requested = version_key(version)
    bake = root / release_name / "docker-bake.hcl"
    if not bake.is_file():
        raise ValueError(f"Unknown release directory: {release_name}")

    config = json.loads((root / ".github/renovate.json").read_text())
    manager = next(m for m in config["customManagers"] if m["customType"] == "regex")
    # Python's spelling of Renovate's named regex captures.
    pattern = re.compile(re.sub(r"\(\?<([a-zA-Z]+)>", r"(?P<\1>", manager["matchStrings"][0]))
    markers = [m for m in pattern.finditer(bake.read_text())
               if m["datasource"] == "github-releases"]
    dependencies = {m["depName"] for m in markers}
    if len(dependencies) != 1:
        raise ValueError(f"Expected one upstream GitHub dependency in {bake}")
    dependency = dependencies.pop()
    current = markers[0]["currentValue"]
    if requested <= version_key(current):
        return dependency, current, {}

    file_patterns = [re.compile(p[1:-1]) for p in manager["managerFilePatterns"]]
    tracked = subprocess.check_output(["git", "ls-files", "-z"], cwd=root, text=True).split("\0")
    changes = {}
    for name in tracked:
        if not any(p.search(name) for p in file_patterns):
            continue
        path = root / name
        original = path.read_text()
        updated = original
        for match in reversed(list(pattern.finditer(original))):
            if match["datasource"] != "github-releases" or match["depName"] != dependency:
                continue
            if version_key(match["currentValue"]) > requested:
                raise ValueError(f"Refusing to downgrade {name} from {match['currentValue']} to {version}")
            start, end = match.span("currentValue")
            updated = updated[:start] + version + updated[end:]
        if updated != original:
            changes[name] = updated
    return dependency, current, changes


def github_api(endpoint):
    request = Request(
        f"{os.environ.get('GITHUB_API_URL', 'https://api.github.com')}/{endpoint}",
        headers={"Authorization": f"Bearer {os.environ['GH_TOKEN']}",
                 "Accept": "application/vnd.github+json",
                 "X-GitHub-Api-Version": "2022-11-28"},
    )
    with urlopen(request, timeout=30) as response:
        return json.load(response)


def published_release(dependency, version):
    # Upstream repositories use both v-prefixed and unprefixed tags.
    for tag in (f"v{version}", version):
        try:
            release = github_api(f"repos/{dependency}/releases/tags/{quote(tag, safe='')}")
        except HTTPError as error:
            if error.code == 404:
                continue
            raise
        if release["draft"]:
            raise ValueError(f"Upstream release {dependency} {tag} is still a draft")
        return release
    raise ValueError(f"No published GitHub release found for {dependency} {version}")


def matching_renovate_pr(repository, title):
    page = 1
    while True:
        query = urlencode({"state": "open", "base": "main", "per_page": 100, "page": page})
        pulls = github_api(f"repos/{repository}/pulls?{query}")
        for pull in pulls:
            if pull["title"] == title and pull["user"]["login"] == "renovate[bot]":
                return pull["html_url"]
        if len(pulls) < 100:
            return None
        page += 1


def output(name, value):
    with Path(os.environ["GITHUB_OUTPUT"]).open("a") as stream:
        stream.write(f"{name}<<RELEASE_BUMP_OUTPUT\n{value}\nRELEASE_BUMP_OUTPUT\n")


def summary(text):
    print(text)
    with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a") as stream:
        stream.write(text + "\n")


def main():
    root = Path.cwd()
    name = os.environ["RELEASE_NAME"]
    version = os.environ["RELEASE_VERSION"].removeprefix("v")
    dependency, current, changes = plan_bump(root, name, version)
    if not changes:
        output("changed", "false")
        summary(f"{name} is already at {current}; no bump needed for {version}.")
        return

    release = published_release(dependency, version)
    title = f"Update dependency {dependency} to v{version}"
    existing = matching_renovate_pr(os.environ["GITHUB_REPOSITORY"], title)
    if existing:
        output("changed", "false")
        summary(f"Renovate already opened this update: {existing}")
        return

    for path, content in changes.items():
        (root / path).write_text(content)
    body = Path(os.environ["RUNNER_TEMP"]) / "release-bump-pr.md"
    body.write_text(
        f"Updates `{dependency}` from `{current}` to `{version}`.\n\n"
        f"[Upstream release]({release['html_url']})\n\n"
        "Updates the corresponding Renovate-marked version references.\n"
        "Auto-merge is requested, subject to required reviews and checks.\n"
    )
    for key, value in {"changed": "true", "branch": f"release-bump/{name}/{version}",
                       "title": title, "body-path": body,
                       "paths": "\n".join(changes)}.items():
        output(key, value)
    summary(f"Prepared {dependency} {current} → {version} in {len(changes)} files.")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, HTTPError, URLError, subprocess.CalledProcessError) as error:
        print(f"::error::{error}", file=sys.stderr)
        sys.exit(1)
