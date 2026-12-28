#!/usr/bin/env python3
"""Preflight, isolation, verification, and cleanup helper for Crate Tier 2 signed-DMG QA.

Standard library only (macOS built-in python3). Default command is read-only `inspect`.
Mutating actions (`prepare`, `hide-copies`, `restore-copies`, `restore`) require explicit
subcommands and fail closed on symlinks, running Crate instances, or paths outside the
run workspace. Never mutates or deletes original fixture files or user profiles.
"""

from __future__ import annotations

import argparse
import datetime as dt
import getpass
import hashlib
import json
import os
import plistlib
import re
import secrets
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

MANIFEST_NAME = "run-manifest.json"
MANIFEST_SCHEMA = "crate-tier2-qa-preflight/v1"
DEFAULT_APP_PATH = Path("/Applications/Crate.app")
DEFAULT_TMP_ROOT = Path("/private/tmp")
DEFAULT_PROFILE_DIR = Path.home() / "Library" / "Application Support" / "Crate"
RUN_DIR_PREFIX = "crate-qa-run-"

ADOBE_PROCESS_MARKERS = (
    "Adobe Photoshop",
    "Adobe Illustrator",
    "Adobe InDesign",
)


class PreflightError(RuntimeError):
    """Fail-closed operational or safety error."""


def utc_now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def run_cmd(cmd: list[str], timeout: int = 120) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def redact_text(value: str, username: str | None = None) -> str:
    user = username or getpass.getuser()
    if not value:
        return value
    home = str(Path.home())
    out = value
    if home:
        out = out.replace(home, "<HOME>")
    if user:
        out = out.replace(f"/Users/{user}", "/Users/<USER>")
    return out


def redact_relpath(rel_path: str) -> str:
    parts = Path(rel_path).parts
    if not parts:
        return rel_path
    if len(parts) >= 2 and parts[0] == "Crate Diagnostics" and parts[-1] == "crate-provenance.json":
        return "Crate Diagnostics/crate-provenance.json"
    if rel_path == "crate-provenance.json":
        return "crate-provenance.json"
    ext = Path(rel_path).suffix.lower()
    token = hashlib.sha256(rel_path.encode("utf-8")).hexdigest()[:8]
    if len(parts) == 1:
        return f"file-{token}{ext}"
    dir_token = hashlib.sha256("/".join(parts[:-1]).encode("utf-8")).hexdigest()[:6]
    return f"dir-{dir_token}/file-{token}{ext}"


def list_relevant_processes() -> dict[str, list[dict[str, Any]]]:
    proc = run_cmd(["/bin/ps", "ax", "-o", "pid=,comm="], timeout=10)
    crate_procs: list[dict[str, Any]] = []
    adobe_procs: list[dict[str, Any]] = []
    if proc.returncode != 0:
        return {"crate": crate_procs, "adobe": adobe_procs}

    for raw_line in proc.stdout.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        pieces = line.split(None, 1)
        if len(pieces) != 2:
            continue
        pid_str, comm = pieces
        try:
            pid = int(pid_str)
        except ValueError:
            continue
        if "/Crate.app/Contents/MacOS/Crate" in comm or comm.endswith("/Crate.app/Contents/MacOS/Crate"):
            crate_procs.append({"pid": pid, "comm": comm})
            continue
        for marker in ADOBE_PROCESS_MARKERS:
            if marker in comm:
                adobe_procs.append({"pid": pid, "app": marker, "comm": comm})
                break
    return {"crate": crate_procs, "adobe": adobe_procs}


def quit_crate_cleanly(wait_seconds: float = 8.0) -> bool:
    procs = list_relevant_processes()["crate"]
    if not procs:
        return True
    run_cmd(["/usr/bin/osascript", "-e", 'tell application id "com.crate.app" to quit'], timeout=10)
    deadline = time.monotonic() + wait_seconds
    while time.monotonic() < deadline:
        if not list_relevant_processes()["crate"]:
            return True
        time.sleep(0.25)
    for item in list_relevant_processes()["crate"]:
        try:
            os.kill(item["pid"], 15)
        except OSError:
            pass
    deadline = time.monotonic() + 4.0
    while time.monotonic() < deadline:
        if not list_relevant_processes()["crate"]:
            return True
        time.sleep(0.25)
    return not list_relevant_processes()["crate"]


def read_app_bundle_info(app_path: Path) -> dict[str, Any]:
    info: dict[str, Any] = {
        "path": str(app_path),
        "exists": app_path.exists(),
        "is_symlink": app_path.is_symlink(),
        "version": None,
        "build": None,
        "bundle_id": None,
        "codesign_ok": False,
        "spctl_ok": False,
    }
    if not app_path.exists() or app_path.is_symlink():
        return info
    plist_path = app_path / "Contents" / "Info.plist"
    if plist_path.is_file():
        try:
            with plist_path.open("rb") as handle:
                data = plistlib.load(handle)
            info["version"] = data.get("CFBundleShortVersionString")
            info["build"] = data.get("CFBundleVersion")
            info["bundle_id"] = data.get("CFBundleIdentifier")
        except Exception as exc:
            info["plist_error"] = str(exc)

    cs = run_cmd(["/usr/bin/codesign", "--verify", "--deep", "--strict", str(app_path)], timeout=30)
    info["codesign_ok"] = cs.returncode == 0
    if cs.returncode != 0:
        info["codesign_error"] = (cs.stderr or cs.stdout).strip()[:300]

    sp = run_cmd(["/usr/sbin/spctl", "--assess", "--type", "execute", "--verbose", str(app_path)], timeout=30)
    info["spctl_ok"] = sp.returncode == 0
    if sp.returncode != 0:
        info["spctl_error"] = (sp.stderr or sp.stdout).strip()[:300]
    return info


def verify_signed_dmg(dmg_path: Path) -> dict[str, Any]:
    if dmg_path.is_symlink():
        raise PreflightError(f"DMG path must not be a symlink: {dmg_path}")
    if not dmg_path.is_file():
        raise PreflightError(f"DMG file not found: {dmg_path}")
    if dmg_path.suffix.lower() != ".dmg":
        raise PreflightError(f"Expected a .dmg file: {dmg_path}")

    real_dmg = Path(os.path.realpath(dmg_path))
    digest = sha256_file(real_dmg)
    size_bytes = real_dmg.stat().st_size

    cs = run_cmd(["/usr/bin/codesign", "--verify", "--strict", "--verbose=2", str(real_dmg)], timeout=30)
    if cs.returncode != 0:
        raise PreflightError(f"DMG codesign verification failed: {(cs.stderr or cs.stdout).strip()}")

    sp = run_cmd(
        ["/usr/sbin/spctl", "-a", "-t", "open", "--context", "context:primary-signature", "-v", str(real_dmg)],
        timeout=30,
    )
    if sp.returncode != 0:
        raise PreflightError(f"DMG Gatekeeper (spctl) verification failed: {(sp.stderr or sp.stdout).strip()}")

    return {
        "path": str(real_dmg),
        "name": real_dmg.name,
        "size_bytes": size_bytes,
        "sha256": digest,
        "codesign_ok": True,
        "spctl_ok": True,
    }


def install_app_from_dmg(dmg_path: Path, app_dest: Path, run_root: Path) -> dict[str, Any]:
    if list_relevant_processes()["crate"]:
        raise PreflightError("Crate is currently running; quit Crate (or pass --quit-crate) before --install-app.")
    if app_dest.is_symlink():
        raise PreflightError(f"Target app path must not be a symlink: {app_dest}")

    attach = run_cmd(
        ["/usr/bin/hdiutil", "attach", "-readonly", "-nobrowse", "-plist", str(dmg_path)],
        timeout=60,
    )
    if attach.returncode != 0:
        raise PreflightError(f"Failed to mount DMG: {(attach.stderr or attach.stdout).strip()}")

    mount_point: Path | None = None
    try:
        plist_data = plistlib.loads(attach.stdout.encode("utf-8"))
        for entity in plist_data.get("system-entities", []):
            mp = entity.get("mount-point")
            if mp:
                mount_point = Path(mp)
                break
        if mount_point is None or not mount_point.is_dir():
            raise PreflightError("Mounted DMG did not expose a mount-point directory.")

        mounted_apps = [p for p in mount_point.iterdir() if p.name == "Crate.app" and p.is_dir() and not p.is_symlink()]
        if len(mounted_apps) != 1:
            raise PreflightError(f"Expected exactly one Crate.app in DMG, found {len(mounted_apps)}.")
        mounted_app = mounted_apps[0]
        mounted_info = read_app_bundle_info(mounted_app)
        if not mounted_info["codesign_ok"] or not mounted_info["spctl_ok"]:
            raise PreflightError(f"Mounted Crate.app failed codesign/spctl verification: {mounted_info}")

        backup_app = run_root / "previous-app-backup" / "Crate.app"
        had_previous_app = app_dest.exists()
        if had_previous_app:
            backup_app.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            shutil.move(str(app_dest), str(backup_app))

        try:
            ditto = run_cmd(["/usr/bin/ditto", str(mounted_app), str(app_dest)], timeout=120)
            if ditto.returncode != 0:
                raise PreflightError(f"Failed to install Crate.app with ditto: {(ditto.stderr or ditto.stdout).strip()}")
        except Exception:
            if had_previous_app and backup_app.exists() and not app_dest.exists():
                shutil.move(str(backup_app), str(app_dest))
            raise

        installed_info = read_app_bundle_info(app_dest)
        if not installed_info["codesign_ok"] or not installed_info["spctl_ok"]:
            raise PreflightError(f"Installed Crate.app failed verification after copy: {installed_info}")
        return {
            "installed": True,
            "previous_app_backed_up": had_previous_app,
            "previous_app_backup_path": str(backup_app) if had_previous_app else None,
            "installed_app": installed_info,
        }
    finally:
        if mount_point is not None:
            run_cmd(["/usr/bin/hdiutil", "detach", str(mount_point)], timeout=30)


def copy_fixture_safely(fixture_dir: Path, dest_dir: Path) -> dict[str, Any]:
    if fixture_dir.is_symlink():
        raise PreflightError(f"Fixture directory must not be a symlink: {fixture_dir}")
    if not fixture_dir.is_dir():
        raise PreflightError(f"Fixture directory does not exist: {fixture_dir}")

    src_real = Path(os.path.realpath(fixture_dir))
    dest_real = Path(os.path.realpath(dest_dir))
    if dest_real == src_real or src_real in dest_real.parents or dest_real in src_real.parents:
        raise PreflightError("Fixture directory and destination source-copies directory must not overlap.")

    copied_files = 0
    total_bytes = 0
    for root, dirs, files in os.walk(src_real, followlinks=False):
        root_path = Path(root)
        rel_root = root_path.relative_to(src_real)
        for dirname in list(dirs):
            candidate = root_path / dirname
            if candidate.is_symlink():
                raise PreflightError(f"Refusing to copy symlink directory inside fixture: {rel_root / dirname}")
            target_subdir = dest_real / rel_root / dirname
            target_subdir.mkdir(parents=True, exist_ok=True)
        for filename in files:
            candidate = root_path / filename
            if candidate.is_symlink():
                raise PreflightError(f"Refusing to copy symlink file inside fixture: {rel_root / filename}")
            if not candidate.is_file():
                continue
            target_file = dest_real / rel_root / filename
            target_file.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(candidate, target_file)
            copied_files += 1
            total_bytes += target_file.stat().st_size

    return {
        "source_dir": str(src_real),
        "copied_files": copied_files,
        "total_bytes": total_bytes,
    }


def isolate_profile(profile_dir: Path, run_root: Path) -> dict[str, Any]:
    if profile_dir.is_symlink():
        raise PreflightError(f"Refusing to isolate symlink profile directory: {profile_dir}")
    backup_root = run_root / "profile-backup"
    backup_target = backup_root / profile_dir.name
    if backup_target.exists():
        raise PreflightError(f"Profile backup destination already exists: {backup_target}")

    had_existing = profile_dir.exists()
    if had_existing:
        if not profile_dir.is_dir():
            raise PreflightError(f"Expected profile path to be a directory: {profile_dir}")
        backup_root.mkdir(mode=0o700, parents=True, exist_ok=True)
        shutil.move(str(profile_dir), str(backup_target))

    return {
        "isolated": True,
        "had_existing_profile": had_existing,
        "profile_dir": str(profile_dir),
        "backup_path": str(backup_target) if had_existing else None,
        "restored": False,
    }


def load_run_manifest(run_root: Path) -> tuple[Path, dict[str, Any]]:
    if run_root.is_symlink():
        raise PreflightError(f"Run root must not be a symlink: {run_root}")
    if not run_root.is_dir():
        raise PreflightError(f"Run root directory not found: {run_root}")
    real_root = Path(os.path.realpath(run_root))
    if not real_root.name.startswith(RUN_DIR_PREFIX):
        raise PreflightError(f"Refusing to operate on directory without '{RUN_DIR_PREFIX}' prefix: {real_root}")
    manifest_path = real_root / MANIFEST_NAME
    if manifest_path.is_symlink() or not manifest_path.is_file():
        raise PreflightError(f"Missing {MANIFEST_NAME} in run root: {real_root}")
    data = json.loads(manifest_path.read_text(encoding="utf-8"))
    if data.get("schema") != MANIFEST_SCHEMA:
        raise PreflightError(f"Unexpected manifest schema in {manifest_path}: {data.get('schema')}")
    if os.path.realpath(data.get("run_root", "")) != str(real_root):
        raise PreflightError(f"Manifest run_root mismatch: {data.get('run_root')} != {real_root}")
    return real_root, data


def save_run_manifest(run_root: Path, manifest: dict[str, Any]) -> None:
    manifest_path = run_root / MANIFEST_NAME
    tmp_path = run_root / f".{MANIFEST_NAME}.tmp"
    tmp_path.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    os.chmod(tmp_path, 0o600)
    os.replace(tmp_path, manifest_path)


def hide_source_copies(run_root: Path) -> dict[str, Any]:
    real_root, manifest = load_run_manifest(run_root)
    copies_dir = real_root / "source-copies"
    hidden_dir = real_root / "hidden-originals-check" / "source-copies"
    if hidden_dir.exists():
        raise PreflightError(f"Source copies are already hidden at: {hidden_dir}")
    if not copies_dir.is_dir() or copies_dir.is_symlink():
        raise PreflightError(f"source-copies directory not found at: {copies_dir}")
    hidden_dir.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    shutil.move(str(copies_dir), str(hidden_dir))
    manifest["copies_hidden"] = True
    save_run_manifest(real_root, manifest)
    return {
        "copies_hidden": True,
        "hidden_path": str(hidden_dir),
    }


def restore_source_copies(run_root: Path) -> dict[str, Any]:
    real_root, manifest = load_run_manifest(run_root)
    copies_dir = real_root / "source-copies"
    hidden_dir = real_root / "hidden-originals-check" / "source-copies"
    if not hidden_dir.exists():
        return {"copies_hidden": False, "restored": False}
    if copies_dir.exists():
        raise PreflightError(f"Cannot restore hidden copies; destination already exists: {copies_dir}")
    shutil.move(str(hidden_dir), str(copies_dir))
    manifest["copies_hidden"] = False
    save_run_manifest(real_root, manifest)
    return {
        "copies_hidden": False,
        "restored": True,
        "copies_path": str(copies_dir),
    }


def verify_package_output(
    package_dir: Path, redact: bool = False, *, expected_files: list[tuple[str, str]] | None = None,
) -> dict[str, Any]:
    if expected_files is None:
        return _verify_package_output(package_dir, redact, None)

    # Expectations are comparison keys only. Never open a caller-supplied asset path.
    expected = {}
    for name, digest in expected_files:
        if (not name or name in expected or Path(name).is_absolute() or
                any(part in ("", ".", "..") for part in name.split("/")) or
                not re.fullmatch(r"[0-9a-fA-F]{64}", digest)):
            raise PreflightError("Expected unique relative fixture names and SHA-256 digests.")
        expected[name] = digest.lower()
    if not expected:
        raise PreflightError("Expected at least one fixture file.")
    try:
        result = _verify_package_output(package_dir, redact, expected)
        if redact:
            result.update(package_dir="<PACKAGE>", files=[], junk_files=[], extension_counts={})
        return result
    except (OSError, UnicodeError, PreflightError):
        raise PreflightError("Cannot safely read synthetic package output.") from None


def _verify_package_output(package_dir: Path, redact: bool, expected: dict[str, str] | None) -> dict[str, Any]:
    if package_dir.is_symlink():
        raise PreflightError(f"Package directory must not be a symlink: {package_dir}")
    if not package_dir.is_dir():
        raise PreflightError(f"Package directory not found: {package_dir}")

    real_pkg = Path(os.path.realpath(package_dir))
    files_list: list[str] = []
    junk_files: list[str] = []
    ext_counts: dict[str, int] = {}
    total_bytes = 0

    def unreadable(error: OSError) -> None:
        raise error

    actual = {}
    for root, dirs, files in os.walk(real_pkg, followlinks=False, onerror=unreadable if expected is not None else None):
        root_path = Path(root)
        for dirname in dirs:
            candidate = root_path / dirname
            if candidate.is_symlink():
                raise PreflightError(f"Unexpected symlink directory in package output: {candidate.relative_to(real_pkg)}")
        for filename in files:
            candidate = root_path / filename
            if candidate.is_symlink():
                raise PreflightError(f"Unexpected symlink file in package output: {candidate.relative_to(real_pkg)}")
            rel = candidate.relative_to(real_pkg).as_posix()
            if filename == ".DS_Store" or filename.startswith("._"):
                junk_files.append(redact_relpath(rel) if redact else rel)
                continue
            if expected is not None:
                if not candidate.is_file():
                    raise PreflightError("Expected a regular file.")
                actual[rel] = sha256_file(candidate) if rel in expected else None
            files_list.append(redact_relpath(rel) if redact else rel)
            ext = candidate.suffix.lower() or "(no-ext)"
            ext_counts[ext] = ext_counts.get(ext, 0) + 1
            total_bytes += candidate.stat().st_size

    files_list.sort()
    junk_files.sort()

    root_prov = real_pkg / "crate-provenance.json"
    diag_prov = real_pkg / "Crate Diagnostics" / "crate-provenance.json"
    diag_summary: dict[str, Any] = {
        "present": diag_prov.is_file() and not diag_prov.is_symlink(),
        "valid_json": False,
        "home_path_leak": False,
    }
    if diag_summary["present"]:
        raw_text = diag_prov.read_text(encoding="utf-8")
        home_marker = f"/Users/{getpass.getuser()}"
        diag_summary["home_path_leak"] = home_marker in raw_text
        try:
            parsed = json.loads(raw_text)
            diag_summary["valid_json"] = True
            if isinstance(parsed, dict):
                nodes = parsed.get("nodes")
                edges = parsed.get("edges")
                warnings = parsed.get("warnings")
                errors = parsed.get("errors")
                diag_summary["node_count"] = len(nodes) if isinstance(nodes, list) else None
                diag_summary["edge_count"] = len(edges) if isinstance(edges, list) else None
                diag_summary["warning_count"] = len(warnings) if isinstance(warnings, list) else None
                diag_summary["error_count"] = (
                    parsed.get("errorCount")
                    if isinstance(parsed.get("errorCount"), int)
                    else (len(errors) if isinstance(errors, list) else None)
                )
        except json.JSONDecodeError as exc:
            diag_summary["json_error"] = str(exc)

    checks = {
        "root_provenance_absent": not root_prov.exists(),
        "no_junk_files": len(junk_files) == 0,
        "diagnostics_valid_if_present": (not diag_summary["present"]) or (
            diag_summary["valid_json"] and not diag_summary["home_path_leak"]
        ),
        "non_empty_package": len(files_list) > 0,
    }
    if expected is not None:
        checks.update({
            "no_missing_files": expected.keys() <= actual.keys(),
            "no_extra_files": actual.keys() <= expected.keys(),
            "common_file_hashes_match": all(actual[key] == expected[key] for key in actual.keys() & expected.keys()),
        })
    passed = all(checks.values())

    return {
        "passed": passed,
        "package_dir": redact_text(str(real_pkg)) if redact else str(real_pkg),
        "redacted": redact,
        "file_count": len(files_list),
        "total_bytes": total_bytes,
        "extension_counts": dict(sorted(ext_counts.items())),
        "files": files_list,
        "junk_files": junk_files,
        "diagnostics": diag_summary,
        "checks": checks,
    }


def cmd_inspect(args: argparse.Namespace) -> int:
    app_path = Path(args.app_path).expanduser()
    profile_dir = Path(args.profile_dir).expanduser()
    disk = shutil.disk_usage("/")
    procs = list_relevant_processes()
    app_info = read_app_bundle_info(app_path)

    report = {
        "mode": "inspect",
        "timestamp_utc": utc_now_iso(),
        "app": app_info,
        "profile": {
            "path": redact_text(str(profile_dir)) if args.redact else str(profile_dir),
            "exists": profile_dir.exists(),
            "is_symlink": profile_dir.is_symlink(),
        },
        "running_processes": {
            "crate_count": len(procs["crate"]),
            "adobe_apps": sorted({item["app"] for item in procs["adobe"]}),
        },
        "disk_free_gb": round(disk.free / (1024 ** 3), 2),
    }
    if args.redact and isinstance(report["app"].get("path"), str):
        report["app"]["path"] = redact_text(report["app"]["path"])

    if args.json:
        print(json.dumps(report, indent=2, sort_keys=True))
    else:
        print(f"Crate QA Preflight (read-only inspect) @ {report['timestamp_utc']}")
        print(
            f"  App: {app_info['path']} | exists={app_info['exists']} | "
            f"version={app_info['version']} | codesign={app_info['codesign_ok']} | spctl={app_info['spctl_ok']}"
        )
        print(
            f"  Profile: {report['profile']['path']} | exists={report['profile']['exists']} | "
            f"symlink={report['profile']['is_symlink']}"
        )
        print(
            f"  Processes: crate={report['running_processes']['crate_count']} | "
            f"adobe={', '.join(report['running_processes']['adobe_apps']) or 'none'}"
        )
        print(f"  Disk free (/): {report['disk_free_gb']} GB")
    return 0


def cmd_prepare(args: argparse.Namespace) -> int:
    tmp_root = Path(args.tmp_root).expanduser()
    if tmp_root.is_symlink() or not tmp_root.is_dir():
        raise PreflightError(f"Temp root must be an existing non-symlink directory: {tmp_root}")
    real_tmp_root = Path(os.path.realpath(tmp_root))

    if args.quit_crate:
        if not quit_crate_cleanly():
            raise PreflightError("Crate did not exit cleanly after --quit-crate.")
    elif (args.isolate_profile or args.install_app) and list_relevant_processes()["crate"]:
        raise PreflightError("Crate is running. Close Crate or pass --quit-crate before isolating profile or installing app.")

    run_id = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%d-%H%M%S") + "-" + secrets.token_hex(3)
    run_root = real_tmp_root / f"{RUN_DIR_PREFIX}{run_id}"
    run_root.mkdir(mode=0o700, parents=False, exist_ok=False)
    for sub in ("source-copies", "package-out", "hidden-originals-check", "evidence"):
        (run_root / sub).mkdir(mode=0o700)

    manifest: dict[str, Any] = {
        "schema": MANIFEST_SCHEMA,
        "created_at_utc": utc_now_iso(),
        "run_root": str(run_root),
        "copies_hidden": False,
        "profile": {"isolated": False, "restored": False},
        "fixture": None,
        "dmg": None,
        "install": None,
    }

    try:
        if args.dmg:
            dmg_info = verify_signed_dmg(Path(args.dmg).expanduser())
            manifest["dmg"] = dmg_info
            if args.install_app:
                manifest["install"] = install_app_from_dmg(
                    Path(dmg_info["path"]),
                    Path(args.app_path).expanduser(),
                    run_root,
                )
        elif args.install_app:
            raise PreflightError("--install-app requires --dmg <path>.")

        if args.fixture_dir:
            manifest["fixture"] = copy_fixture_safely(
                Path(args.fixture_dir).expanduser(),
                run_root / "source-copies",
            )

        if args.isolate_profile:
            manifest["profile"] = isolate_profile(
                Path(args.profile_dir).expanduser(),
                run_root,
            )

        save_run_manifest(run_root, manifest)
    except Exception:
        if manifest["profile"].get("isolated") and not manifest["profile"].get("restored"):
            profile_dir = Path(manifest["profile"]["profile_dir"])
            backup_path = manifest["profile"].get("backup_path")
            if backup_path and Path(backup_path).exists() and not profile_dir.exists():
                shutil.move(backup_path, str(profile_dir))
        raise

    output = dict(manifest)
    if args.redact:
        output = json.loads(redact_text(json.dumps(output)))

    if args.json:
        print(json.dumps(output, indent=2, sort_keys=True))
    else:
        print(f"Prepared Tier 2 QA run root: {output['run_root']}")
        print(f"  source-copies: {run_root / 'source-copies'}")
        print(f"  package-out:   {run_root / 'package-out'}")
        if manifest["fixture"]:
            print(f"  copied fixture files: {manifest['fixture']['copied_files']}")
        if manifest["profile"]["isolated"]:
            print(f"  profile isolated (had_existing={manifest['profile']['had_existing_profile']})")
        if manifest["dmg"]:
            print(f"  DMG verified: {manifest['dmg']['name']} (sha256={manifest['dmg']['sha256'][:12]}...)")
        if manifest["install"]:
            ver = manifest["install"]["installed_app"].get("version")
            print(f"  installed Crate.app version: {ver}")
    return 0


def cmd_verify_package(args: argparse.Namespace) -> int:
    result = verify_package_output(Path(args.package_dir).expanduser(), redact=args.redact,
                                   expected_files=args.expect_file)
    if args.hide_copies_in:
        result["hide_copies"] = hide_source_copies(Path(args.hide_copies_in).expanduser())
    if args.json:
        print(json.dumps(result, indent=2, sort_keys=True))
    else:
        status = "PASS" if result["passed"] else "FAIL"
        print(f"Package verification: {status}")
        print(f"  package_dir: {result['package_dir']}")
        print(f"  files: {result['file_count']} ({result['total_bytes']} bytes)")
        print(f"  extensions: {result['extension_counts']}")
        print(f"  diagnostics present: {result['diagnostics']['present']} | valid_json: {result['diagnostics']['valid_json']} | home_path_leak: {result['diagnostics']['home_path_leak']}")
        print(f"  checks: {result['checks']}")
        if result["junk_files"]:
            print(f"  junk_files: {result['junk_files']}")
        if args.hide_copies_in:
            print("  source-copies hidden for Photoshop/Illustrator relink reopen check.")
    return 0 if result["passed"] else 1


def cmd_hide_copies(args: argparse.Namespace) -> int:
    res = hide_source_copies(Path(args.run_root).expanduser())
    if args.json:
        print(json.dumps(res, indent=2, sort_keys=True))
    else:
        print(f"Hidden source-copies at: {res['hidden_path']}")
    return 0


def cmd_restore_copies(args: argparse.Namespace) -> int:
    res = restore_source_copies(Path(args.run_root).expanduser())
    if args.json:
        print(json.dumps(res, indent=2, sort_keys=True))
    else:
        print(f"Restored source-copies: {res['restored']}")
    return 0


def cmd_restore(args: argparse.Namespace) -> int:
    real_root, manifest = load_run_manifest(Path(args.run_root).expanduser())
    if args.quit_crate:
        if not quit_crate_cleanly():
            raise PreflightError("Crate did not exit cleanly after --quit-crate.")
    elif manifest.get("profile", {}).get("isolated") and not manifest.get("profile", {}).get("restored"):
        if list_relevant_processes()["crate"]:
            raise PreflightError("Crate is running. Quit Crate (or pass --quit-crate) before restoring profile.")

    copies_res = restore_source_copies(real_root)
    _, manifest = load_run_manifest(real_root)

    profile_info = manifest.get("profile", {})
    profile_restored = False
    if profile_info.get("isolated") and not profile_info.get("restored"):
        profile_dir = Path(profile_info["profile_dir"])
        if profile_dir.is_symlink():
            raise PreflightError(f"Refusing to touch symlink profile path: {profile_dir}")
        qa_profile_archive = real_root / "qa-profile-discarded"
        if profile_dir.exists():
            shutil.move(str(profile_dir), str(qa_profile_archive))
        if profile_info.get("had_existing_profile"):
            backup_path = Path(profile_info["backup_path"])
            if not backup_path.exists():
                raise PreflightError(f"Profile backup missing at: {backup_path}")
            shutil.move(str(backup_path), str(profile_dir))
        profile_info["restored"] = True
        manifest["profile"] = profile_info
        save_run_manifest(real_root, manifest)
        profile_restored = True

    removed_run_root = False
    if args.remove_run_root:
        shutil.rmtree(real_root)
        removed_run_root = True

    res = {
        "run_root": str(real_root),
        "copies_restored": copies_res["restored"],
        "profile_restored": profile_restored,
        "removed_run_root": removed_run_root,
    }
    if args.json:
        print(json.dumps(res, indent=2, sort_keys=True))
    else:
        print(f"Restored QA run: {real_root}")
        print(f"  copies_restored={res['copies_restored']} profile_restored={res['profile_restored']} removed_run_root={res['removed_run_root']}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="crate_qa_preflight.py",
        description="Tier 2 signed-DMG QA preflight, safe isolation, package verification, and restore helper.",
    )
    sub = parser.add_subparsers(dest="command")

    p_inspect = sub.add_parser("inspect", help="Read-only preflight inspection (default).")
    p_inspect.add_argument("--app-path", default=str(DEFAULT_APP_PATH))
    p_inspect.add_argument("--profile-dir", default=str(DEFAULT_PROFILE_DIR))
    p_inspect.add_argument("--redact", action="store_true")
    p_inspect.add_argument("--json", action="store_true")
    p_inspect.set_defaults(func=cmd_inspect)

    p_prepare = sub.add_parser("prepare", help="Create isolated QA run root, copy fixture, optionally isolate profile/install DMG.")
    p_prepare.add_argument("--tmp-root", default=str(DEFAULT_TMP_ROOT))
    p_prepare.add_argument("--fixture-dir", default=None, help="Approved local fixture folder to duplicate into source-copies/.")
    p_prepare.add_argument("--dmg", default=None, help="Signed Crate DMG to verify (and optionally install with --install-app).")
    p_prepare.add_argument("--install-app", action="store_true", help="Install verified Crate.app from --dmg into --app-path.")
    p_prepare.add_argument("--app-path", default=str(DEFAULT_APP_PATH))
    p_prepare.add_argument("--isolate-profile", action="store_true", help="Non-destructively move Crate profile aside into run backup.")
    p_prepare.add_argument("--profile-dir", default=str(DEFAULT_PROFILE_DIR))
    p_prepare.add_argument("--quit-crate", action="store_true", help="Cleanly quit running Crate before profile isolation or install.")
    p_prepare.add_argument("--redact", action="store_true")
    p_prepare.add_argument("--json", action="store_true")
    p_prepare.set_defaults(func=cmd_prepare)

    p_verify = sub.add_parser("verify-package", help="Verify packaged output folder and optional diagnostics.")
    p_verify.add_argument("package_dir", help="Path to packaged output folder.")
    mode = p_verify.add_mutually_exclusive_group()
    mode.add_argument("--expect-file", nargs=2, action="append", metavar=("RELATIVE_NAME", "SHA256"),
                      help="Synthetic only. Repeat for every expected file, including diagnostics if present.")
    mode.add_argument("--hide-copies-in", default=None, help="Optional run root whose source-copies/ will be hidden for Adobe reopen test.")
    p_verify.add_argument("--redact", action="store_true")
    p_verify.add_argument("--json", action="store_true")
    p_verify.set_defaults(func=cmd_verify_package)

    p_hide = sub.add_parser("hide-copies", help="Reversibly move source-copies/ aside inside a QA run root.")
    p_hide.add_argument("run_root")
    p_hide.add_argument("--json", action="store_true")
    p_hide.set_defaults(func=cmd_hide_copies)

    p_unhide = sub.add_parser("restore-copies", help="Restore hidden source-copies/ inside a QA run root.")
    p_unhide.add_argument("run_root")
    p_unhide.add_argument("--json", action="store_true")
    p_unhide.set_defaults(func=cmd_restore_copies)

    p_restore = sub.add_parser("restore", help="Restore hidden copies and isolated Crate profile (never deletes user data).")
    p_restore.add_argument("run_root")
    p_restore.add_argument("--quit-crate", action="store_true")
    p_restore.add_argument("--remove-run-root", action="store_true", help="Remove temporary QA run root after restoring profile.")
    p_restore.add_argument("--json", action="store_true")
    p_restore.set_defaults(func=cmd_restore)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv if argv is not None else ["inspect"])
    if not getattr(args, "command", None):
        args = parser.parse_args(["inspect"])
    try:
        return args.func(args)
    except PreflightError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:] if len(sys.argv) > 1 else None))
