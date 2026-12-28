import hashlib
import importlib.util
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

TOOL_PATH = Path(__file__).resolve().parents[1] / "crate_qa_preflight.py"
SPEC = importlib.util.spec_from_file_location("crate_qa_preflight", TOOL_PATH)
assert SPEC and SPEC.loader
preflight = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(preflight)


class TestCrateQaPreflight(unittest.TestCase):
    def test_prepare_copies_fixture_without_mutating_originals_and_rejects_symlinks(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            tmp_root = base / "tmp-root"
            fixture = base / "approved-fixture"
            tmp_root.mkdir()
            (fixture / "links").mkdir(parents=True)
            (fixture / "Hero.psd").write_bytes(b"psd-data")
            (fixture / "links" / "Photo.png").write_bytes(b"png-data")

            with mock.patch.object(preflight, "list_relevant_processes", return_value={"crate": [], "adobe": []}):
                rc = preflight.main(
                    [
                        "prepare",
                        "--tmp-root",
                        str(tmp_root),
                        "--fixture-dir",
                        str(fixture),
                        "--json",
                    ]
                )
            self.assertEqual(rc, 0)
            runs = list(tmp_root.glob("crate-qa-run-*"))
            self.assertEqual(len(runs), 1)
            run_root = runs[0]
            self.assertTrue((run_root / "source-copies" / "Hero.psd").is_file())
            self.assertTrue((run_root / "source-copies" / "links" / "Photo.png").is_file())

            # Mutating the copy never affects originals.
            (run_root / "source-copies" / "Hero.psd").write_bytes(b"edited-copy")
            self.assertEqual((fixture / "Hero.psd").read_bytes(), b"psd-data")

            # Symlinks inside a fixture must be rejected (fail closed).
            (fixture / "escape.png").symlink_to(base)
            with self.assertRaises(preflight.PreflightError):
                preflight.copy_fixture_safely(fixture, run_root / "source-copies")

    def test_profile_isolation_backup_and_restore_preserves_existing_profile(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            tmp_root = base / "tmp-root"
            profile_dir = base / "Application Support" / "Crate"
            tmp_root.mkdir()
            profile_dir.mkdir(parents=True)
            (profile_dir / "config.json").write_text('{"project":"jenna-real"}\n', encoding="utf-8")

            with mock.patch.object(preflight, "list_relevant_processes", return_value={"crate": [], "adobe": []}):
                rc = preflight.main(
                    [
                        "prepare",
                        "--tmp-root",
                        str(tmp_root),
                        "--isolate-profile",
                        "--profile-dir",
                        str(profile_dir),
                    ]
                )
            self.assertEqual(rc, 0)
            run_root = next(tmp_root.glob("crate-qa-run-*"))

            # Original profile was moved aside (not deleted), so Finder launch starts clean.
            self.assertFalse(profile_dir.exists())
            backup_cfg = run_root / "profile-backup" / "Crate" / "config.json"
            self.assertTrue(backup_cfg.is_file())
            self.assertIn("jenna-real", backup_cfg.read_text(encoding="utf-8"))

            # Simulate Crate writing fresh QA profile data during the smoke run.
            profile_dir.mkdir(parents=True)
            (profile_dir / "config.json").write_text('{"project":"qa-temp"}\n', encoding="utf-8")

            with mock.patch.object(preflight, "list_relevant_processes", return_value={"crate": [], "adobe": []}):
                rc_restore = preflight.main(
                    ["restore", str(run_root), "--remove-run-root"]
                )
            self.assertEqual(rc_restore, 0)
            self.assertFalse(run_root.exists())
            self.assertTrue((profile_dir / "config.json").is_file())
            self.assertEqual(
                (profile_dir / "config.json").read_text(encoding="utf-8"),
                '{"project":"jenna-real"}\n',
            )

    def test_profile_isolation_refuses_when_crate_is_running_or_symlink(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            tmp_root = base / "tmp-root"
            real_dir = base / "real"
            link_dir = base / "link-profile"
            tmp_root.mkdir()
            real_dir.mkdir()
            link_dir.symlink_to(real_dir)

            with mock.patch.object(
                preflight,
                "list_relevant_processes",
                return_value={"crate": [{"pid": 1234, "comm": "/Applications/Crate.app/Contents/MacOS/Crate"}], "adobe": []},
            ):
                rc = preflight.main(
                    [
                        "prepare",
                        "--tmp-root",
                        str(tmp_root),
                        "--isolate-profile",
                        "--profile-dir",
                        str(real_dir),
                    ]
                )
            self.assertEqual(rc, 2)

            with self.assertRaises(preflight.PreflightError):
                preflight.isolate_profile(link_dir, tmp_root)

    def test_hide_and_restore_copies_for_adobe_reopen_check(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            tmp_root = base / "tmp-root"
            fixture = base / "fixture"
            tmp_root.mkdir()
            fixture.mkdir()
            (fixture / "Poster.ai").write_bytes(b"ai-data")

            with mock.patch.object(preflight, "list_relevant_processes", return_value={"crate": [], "adobe": []}):
                self.assertEqual(
                    preflight.main(["prepare", "--tmp-root", str(tmp_root), "--fixture-dir", str(fixture)]),
                    0,
                )
            run_root = next(tmp_root.glob("crate-qa-run-*"))
            self.assertTrue((run_root / "source-copies" / "Poster.ai").is_file())

            hide_res = preflight.hide_source_copies(run_root)
            self.assertTrue(hide_res["copies_hidden"])
            self.assertFalse((run_root / "source-copies").exists())
            self.assertTrue((run_root / "hidden-originals-check" / "source-copies" / "Poster.ai").is_file())

            restore_res = preflight.restore_source_copies(run_root)
            self.assertTrue(restore_res["restored"])
            self.assertTrue((run_root / "source-copies" / "Poster.ai").is_file())

    def test_verify_package_checks_provenance_junk_and_redaction(self):
        with tempfile.TemporaryDirectory() as tmp:
            pkg = Path(tmp) / "MyClient_Package"
            (pkg / "Crate Diagnostics").mkdir(parents=True)
            (pkg / "SecretClient.psd").write_bytes(b"1234")
            (pkg / "Crate Diagnostics" / "crate-provenance.json").write_text(
                json.dumps({"nodes": [1, 2], "edges": [1], "warnings": [], "errorCount": 0}),
                encoding="utf-8",
            )

            res = preflight.verify_package_output(pkg, redact=True)
            self.assertTrue(res["passed"])
            self.assertEqual(res["file_count"], 2)
            self.assertIn("Crate Diagnostics/crate-provenance.json", res["files"])
            self.assertFalse(any("SecretClient" in name for name in res["files"]))

            # Package-root crate-provenance.json must fail verification.
            (pkg / "crate-provenance.json").write_text("{}", encoding="utf-8")
            bad_root = preflight.verify_package_output(pkg, redact=False)
            self.assertFalse(bad_root["passed"])
            self.assertFalse(bad_root["checks"]["root_provenance_absent"])
            (pkg / "crate-provenance.json").unlink()

            # .DS_Store junk file must fail verification.
            (pkg / ".DS_Store").write_bytes(b"junk")
            bad_junk = preflight.verify_package_output(pkg, redact=False)
            self.assertFalse(bad_junk["passed"])
            self.assertFalse(bad_junk["checks"]["no_junk_files"])
            (pkg / ".DS_Store").unlink()

            # Home-directory username leak in diagnostics must fail verification.
            (pkg / "Crate Diagnostics" / "crate-provenance.json").write_text(
                json.dumps({"nodes": [], "leak": f"/Users/{os.environ.get('USER', preflight.getpass.getuser())}/Desktop"}),
                encoding="utf-8",
            )
            bad_leak = preflight.verify_package_output(pkg, redact=True)
            self.assertFalse(bad_leak["passed"])
            self.assertTrue(bad_leak["diagnostics"]["home_path_leak"])

    def test_synthetic_inventory_rejects_incomplete_wrong_and_extra_copies(self):
        with tempfile.TemporaryDirectory() as tmp:
            pkg = Path(tmp) / "synthetic-package"
            (pkg / "links").mkdir(parents=True)
            (pkg / "deck").write_bytes(b"deck")
            asset = pkg / "links" / "hero.png"
            expected = [("deck", hashlib.sha256(b"deck").hexdigest()),
                        ("links/hero.png", hashlib.sha256(b"art").hexdigest())]
            argv = ["verify-package", str(pkg), "--redact", "--json"]
            for name, digest in expected:
                argv.extend(["--expect-file", name, digest])

            def check(failure=None):
                # The original structural checks alone accept all four copies.
                self.assertTrue(preflight.verify_package_output(pkg)["passed"])
                with mock.patch("sys.stdout", new_callable=io.StringIO) as output:
                    self.assertEqual(preflight.main(argv), 1 if failure else 0)
                report = output.getvalue()
                for private in (str(pkg), "hero", expected[1][1], "surplus"):
                    self.assertNotIn(private, report)
                checks = json.loads(report)["checks"]
                self.assertEqual([key for key, ok in checks.items() if not ok], [failure] if failure else [])

            check("no_missing_files")
            asset.write_bytes(b"bad")
            check("common_file_hashes_match")
            asset.write_bytes(b"art")
            check()
            (pkg / "surplus").write_bytes(b"art")
            check("no_extra_files")

    def test_synthetic_inventory_rejects_invalid_expectations_and_unsafe_reads(self):
        with tempfile.TemporaryDirectory() as tmp:
            pkg = Path(tmp)
            entry = ("asset", "0" * 64)
            for invalid in ([], [entry, entry], [("../asset", entry[1])], [("asset", "invalid")]):
                with self.assertRaises(preflight.PreflightError):
                    preflight.verify_package_output(pkg, expected_files=invalid)
            (pkg / "asset").symlink_to(pkg / "target")
            with self.assertRaisesRegex(preflight.PreflightError, "^Cannot safely read synthetic package output[.]$"):
                preflight.verify_package_output(pkg, redact=True, expected_files=[entry])

    def test_synthetic_inventory_redacts_text_and_excludes_hide_copies(self):
        with tempfile.TemporaryDirectory() as tmp:
            pkg = Path(tmp)
            (pkg / "hero.png").write_bytes(b"art")
            digest = hashlib.sha256(b"art").hexdigest()
            args = ["verify-package", str(pkg), "--redact", "--expect-file", "hero.png", digest]
            with mock.patch("sys.stdout", new_callable=io.StringIO) as output:
                self.assertEqual(preflight.main(args), 0)
            self.assertIn("Package verification: PASS", output.getvalue())
            for private in (str(pkg), "hero", ".png", digest):
                self.assertNotIn(private, output.getvalue())

            with mock.patch.object(preflight, "hide_source_copies") as hide, mock.patch("sys.stderr", io.StringIO()):
                with self.assertRaises(SystemExit) as error:
                    preflight.main(args + ["--hide-copies-in", str(pkg)])
                self.assertEqual(error.exception.code, 2)
                hide.assert_not_called()

    def test_synthetic_inventory_still_checks_diagnostics(self):
        with tempfile.TemporaryDirectory() as tmp:
            pkg = Path(tmp)
            (pkg / "deck").write_bytes(b"deck")
            name = "Crate Diagnostics/crate-provenance.json"
            (pkg / name).parent.mkdir()
            args = ["verify-package", str(pkg), "--redact", "--json",
                    "--expect-file", "deck", hashlib.sha256(b"deck").hexdigest()]

            def check(data, listed, failure=None):
                (pkg / name).write_bytes(data)
                extra = ["--expect-file", name, hashlib.sha256(data).hexdigest()] if listed else []
                with mock.patch("sys.stdout", new_callable=io.StringIO) as output:
                    self.assertEqual(preflight.main(args + extra), 1 if failure else 0)
                self.assertNotIn("private-synthetic", output.getvalue())
                checks = json.loads(output.getvalue())["checks"]
                self.assertEqual([key for key, ok in checks.items() if not ok], [failure] if failure else [])

            check(b'{"nodes":[]}', False, "no_extra_files")
            check(b'{"nodes":[]}', True)
            with mock.patch.object(preflight.getpass, "getuser", return_value="private-synthetic"):
                check(b'{"leak":"/Users/private-synthetic"}', True, "diagnostics_valid_if_present")

    def test_synthetic_inventory_fails_closed_on_unreadable_subtrees_and_special_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            pkg = Path(tmp).resolve()
            (pkg / "deck").write_bytes(b"deck")
            args = ["verify-package", str(pkg), "--redact", "--expect-file", "deck", hashlib.sha256(b"deck").hexdigest()]
            folder = pkg / "private-synthetic"
            folder.mkdir()
            scandir = os.scandir

            def deny_folder(path):
                if Path(path) == folder:
                    raise PermissionError(str(folder))
                return scandir(path)

            def check():
                with mock.patch("sys.stderr", new_callable=io.StringIO) as error:
                    self.assertEqual(preflight.main(args), 2)
                self.assertNotIn("private-synthetic", error.getvalue())
                self.assertNotIn(str(pkg), error.getvalue())

            with mock.patch.object(os, "scandir", deny_folder):
                check()
            os.mkfifo(folder / "pipe")
            check()

    def test_load_run_manifest_refuses_unmanaged_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            unmanaged = Path(tmp) / "not-a-run-dir"
            unmanaged.mkdir()
            with self.assertRaises(preflight.PreflightError):
                preflight.load_run_manifest(unmanaged)


if __name__ == "__main__":
    unittest.main()
