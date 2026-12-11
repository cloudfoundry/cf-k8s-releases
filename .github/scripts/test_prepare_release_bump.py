import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

import prepare_release_bump as bump


class ReleaseBumpTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        (self.root / ".github").mkdir()
        shutil.copyfile(Path(__file__).resolve().parents[1] / "renovate.json",
                        self.root / ".github/renovate.json")
        self.bake = '''variable "DIEGO_RELEASE_VERSION" {
  # renovate: dataSource=github-releases depName=cloudfoundry/diego-release
  default = "2.154.0"
}
variable "IMAGE_VERSION" {
  # renovate: dataSource=github-releases depName=cloudfoundry/diego-release
  default = "2.154.0"
}
variable "TAR_VERSION" {
  default = "1.35"
}
'''
        self.chart = '''name: diego
# renovate: dataSource=github-releases depName=cloudfoundry/diego-release
version: 2.154.1-1
# renovate: dataSource=github-releases depName=cloudfoundry/diego-release
appVersion: 2.154.0'''
        self.write("diego/docker-bake.hcl", self.bake)
        self.write("diego/helm/Chart.yaml", self.chart)
        subprocess.run(["git", "init", "--quiet"], cwd=self.root, check=True)
        self.track_files()

    def write(self, name, content):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)

    def track_files(self):
        subprocess.run(["git", "add", "."], cwd=self.root, check=True)

    def test_diego_matches_renovate_pr_496(self):
        dependency, current, changes = bump.plan_bump(self.root, "diego", "2.155.0")
        self.assertEqual((dependency, current), ("cloudfoundry/diego-release", "2.154.0"))
        self.assertEqual(changes, {
            "diego/docker-bake.hcl": self.bake.replace("2.154.0", "2.155.0"),
            "diego/helm/Chart.yaml": self.chart.replace("2.154.1-1", "2.155.0").replace("2.154.0", "2.155.0"),
        })
        self.assertEqual((self.root / "diego/helm/Chart.yaml").read_text(), self.chart)

    def test_updates_cross_chart_references_but_preserves_other_dependencies(self):
        values = '''# renovate: dataSource=github-releases depName=cloudfoundry/diego-release
tag: "2.154.0"
# renovate: dataSource=github-releases depName=cloudfoundry/routing-release
tag: "0.401.0"
'''
        self.write("consumer/helm/values.yaml", values)
        self.write("README.md", values)
        self.track_files()
        changes = bump.plan_bump(self.root, "diego", "2.155.0")[2]
        self.assertEqual(changes["consumer/helm/values.yaml"], values.replace("2.154.0", "2.155.0"))
        self.assertNotIn("README.md", changes)

    def test_current_and_older_versions_are_noops(self):
        for version in ["2.154.0", "2.153.0"]:
            with self.subTest(version=version):
                self.assertEqual(bump.plan_bump(self.root, "diego", version)[2], {})

    def test_final_version_replaces_chart_prerelease(self):
        changes = bump.plan_bump(self.root, "diego", "2.154.1")[2]
        self.assertIn("version: 2.154.1\n", changes["diego/helm/Chart.yaml"])
        self.assertNotIn("2.154.1-1", changes["diego/helm/Chart.yaml"])

    def test_rejects_chart_downgrade(self):
        self.write("diego/helm/Chart.yaml", self.chart.replace("2.154.1-1", "2.156.0-1"))
        with self.assertRaisesRegex(ValueError, "Refusing to downgrade"):
            bump.plan_bump(self.root, "diego", "2.155.0")

    def test_rejects_unknown_releases_and_invalid_inputs(self):
        for name, version in [("../diego", "2.155.0"), ("missing", "2.155.0"),
                              ("diego", "latest"), ("diego", "2.155.0\nmalicious")]:
            with self.subTest(name=name, version=version), self.assertRaises(ValueError):
                bump.plan_bump(self.root, name, version)

    def test_upstream_tag_fallback_only_on_not_found(self):
        release = {"draft": False, "html_url": "https://github.com/example/release"}
        missing = HTTPError("https://api.github.com/test", 404, "Not Found", {}, None)
        with patch.object(bump, "github_api", side_effect=[missing, release]) as api:
            self.assertEqual(bump.published_release("cloudfoundry/diego-release", "2.155.0"), release)
            self.assertTrue(api.call_args_list[0].args[0].endswith("/v2.155.0"))
            self.assertTrue(api.call_args_list[1].args[0].endswith("/2.155.0"))
        denied = HTTPError("https://api.github.com/test", 403, "Forbidden", {}, None)
        with patch.object(bump, "github_api", side_effect=denied) as api:
            with self.assertRaises(HTTPError):
                bump.published_release("cloudfoundry/diego-release", "2.155.0")
            self.assertEqual(api.call_count, 1)

    def test_rejects_draft_and_missing_upstream_releases(self):
        missing = HTTPError("https://api.github.com/test", 404, "Not Found", {}, None)
        for response in [missing, {"draft": True}]:
            with self.subTest(response=response):
                kwargs = {"side_effect": response} if isinstance(response, Exception) else {"return_value": response}
                with patch.object(bump, "github_api", **kwargs), self.assertRaises(ValueError):
                    bump.published_release("cloudfoundry/diego-release", "2.155.0")

    def run_main(self, existing=None):
        env = {"RELEASE_NAME": "diego", "RELEASE_VERSION": "v2.155.0",
               "GITHUB_REPOSITORY": "cloudfoundry/cf-k8s-releases",
               "GITHUB_OUTPUT": str(self.root / "outputs"),
               "GITHUB_STEP_SUMMARY": str(self.root / "summary"),
               "RUNNER_TEMP": str(self.root)}
        release = {"html_url": "https://github.com/cloudfoundry/diego-release/releases/tag/v2.155.0"}
        with patch.dict(os.environ, env), patch.object(Path, "cwd", return_value=self.root), \
                patch.object(bump, "published_release", return_value=release), \
                patch.object(bump, "matching_renovate_pr", return_value=existing):
            bump.main()
        return (self.root / "outputs").read_text()

    def test_prepares_pr_metadata_and_is_idempotent(self):
        outputs = self.run_main()
        self.assertIn("release-bump/diego/2.155.0", outputs)
        self.assertIn("Update dependency cloudfoundry/diego-release to v2.155.0", outputs)
        self.assertIn("Auto-merge is requested", (self.root / "release-bump-pr.md").read_text())
        (self.root / "outputs").unlink()
        self.assertIn("changed<<RELEASE_BUMP_OUTPUT\nfalse\n", self.run_main())

    def test_existing_renovate_pr_prevents_duplicate_edits(self):
        url = "https://github.com/cloudfoundry/cf-k8s-releases/pull/496"
        self.assertIn("changed<<RELEASE_BUMP_OUTPUT\nfalse\n", self.run_main(existing=url))
        self.assertEqual((self.root / "diego/helm/Chart.yaml").read_text(), self.chart)
        self.assertIn(url, (self.root / "summary").read_text())

    def test_duplicate_detection_only_uses_matching_renovate_prs(self):
        title = "Update dependency cloudfoundry/diego-release to v2.155.0"
        pulls = [{"title": title, "user": {"login": "someone-else"}, "html_url": "unrelated"},
                 {"title": title, "user": {"login": "renovate[bot]"}, "html_url": "matching"}]
        with patch.object(bump, "github_api", return_value=pulls):
            self.assertEqual(bump.matching_renovate_pr("cloudfoundry/cf-k8s-releases", title), "matching")


if __name__ == "__main__":
    unittest.main()
