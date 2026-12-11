import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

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
target "bbs" {
  contexts = {
    src = "https://github.com/cloudfoundry/diego-release.git#v${DIEGO_RELEASE_VERSION}:src"
  }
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

    def test_rejects_unknown_releases_and_invalid_versions(self):
        for name, version in [("missing", "2.155.0"),
                              ("diego", "latest"), ("diego", "2.155.0\nmalicious")]:
            with self.subTest(name=name, version=version), self.assertRaises(ValueError):
                bump.plan_bump(self.root, name, version)

    def run_main(self, version="v2.155.0"):
        env = {"RELEASE_NAME": "diego", "RELEASE_VERSION": version,
               "GITHUB_OUTPUT": str(self.root / "outputs"),
               "GITHUB_STEP_SUMMARY": str(self.root / "summary"),
               "RUNNER_TEMP": str(self.root)}
        with patch.dict(os.environ, env), patch.object(Path, "cwd", return_value=self.root):
            bump.main()
        return (self.root / "outputs").read_text()

    def test_prepares_pr_metadata_and_is_idempotent(self):
        outputs = self.run_main()
        self.assertIn("release-bump/diego/2.155.0", outputs)
        self.assertIn("Update dependency cloudfoundry/diego-release to v2.155.0", outputs)
        body = (self.root / "release-bump-pr.md").read_text()
        self.assertIn("Auto-merge is requested", body)
        self.assertIn("https://github.com/cloudfoundry/diego-release/releases/tag/v2.155.0", body)
        self.assertEqual((self.root / "diego/docker-bake.hcl").read_text(), self.bake.replace("2.154.0", "2.155.0"))
        self.assertEqual((self.root / "diego/helm/Chart.yaml").read_text(),
                         self.chart.replace("2.154.1-1", "2.155.0").replace("2.154.0", "2.155.0"))
        (self.root / "outputs").unlink()
        self.assertIn("changed<<RELEASE_BUMP_OUTPUT\nfalse\n", self.run_main())

    def test_current_and_older_versions_leave_files_unchanged_in_main(self):
        for version in ["2.154.0", "2.153.0"]:
            with self.subTest(version=version):
                outputs = self.run_main(version)
                self.assertIn("changed<<RELEASE_BUMP_OUTPUT\nfalse\n", outputs)
                self.assertNotIn("branch<<", outputs)
                self.assertFalse((self.root / "release-bump-pr.md").exists())
                self.assertEqual((self.root / "diego/docker-bake.hcl").read_text(), self.bake)
                self.assertEqual((self.root / "diego/helm/Chart.yaml").read_text(), self.chart)
                (self.root / "outputs").unlink()

    def test_upstream_release_link_uses_unprefixed_source_tag(self):
        self.write("diego/docker-bake.hcl", self.bake.replace(".git#v", ".git#"))
        self.run_main("2.155.0")
        body = (self.root / "release-bump-pr.md").read_text()
        self.assertIn("https://github.com/cloudfoundry/diego-release/releases/tag/2.155.0", body)
        self.assertNotIn("/releases/tag/v2.155.0", body)


if __name__ == "__main__":
    unittest.main()
