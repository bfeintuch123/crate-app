"""Doctor must find its own checkout even in noninteractive workers."""

import os
from pathlib import Path
import runpy
import shutil
import tempfile
import unittest
from unittest.mock import patch


DOCTOR = Path(__file__).resolve().parents[1] / "crate_doctor.py"


class DoctorCheckoutTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.checkout = self.base / "worktree"
        self.script = self.checkout / ".codex" / "tools" / DOCTOR.name
        self.script.parent.mkdir(parents=True)
        shutil.copyfile(DOCTOR, self.script)

    def load(self, **env):
        with patch.dict(os.environ, env, clear=True):
            return runpy.run_path(str(self.script))

    def test_default_follows_script_outside_cwd(self):
        for env in ({}, {"CRATE_REPO": ""}):
            with self.subTest(env=env):
                doctor = self.load(**env)
                self.assertEqual(doctor["ROOT"], self.checkout)
                with patch("subprocess.run") as run:
                    doctor["run"](["git", "status"])
                    self.assertEqual(run.call_args.kwargs["cwd"], str(self.checkout))

    def test_explicit_checkout_wins(self):
        doctor = self.load(CRATE_REPO=str(self.base))
        self.assertEqual(doctor["ROOT"], self.base)
        with patch("subprocess.run") as run:
            doctor["run"](["git", "status"])
            self.assertEqual(run.call_args.kwargs["cwd"], str(self.base))

    def test_mismatched_origin_fails_without_echoing_it(self):
        doctor = self.load()
        with patch("subprocess.run") as run:
            run.return_value.returncode = 0
            run.return_value.stdout = "private-remote-value"
            check = next(c for c in doctor["check_repo"]() if c.name == "repo.remote")
        self.assertEqual(check.status, "fail")
        self.assertNotIn("private-remote-value", check.detail)
