#!/usr/bin/python3
"""Non-invasive macOS process-tree CPU and wakeup sampler for Crate Phase 0 profiling.

macOS only, Python standard library only, zero sudo required.
Uses the same verified libproc / RUSAGE_INFO_V2 / mach_timebase_info bindings
as scripts/run-tests-sampler.py to collect exact self and exited-child CPU time,
package-idle and interrupt wakeups, disk I/O, and memory footprint for user-owned
processes.

Privacy invariant:
- Never reads command-line arguments or environment variables.
- Strips executable paths immediately to sanitized basename plus a coarse bundle
  hint (`crate-app`, `electron-app`, `system`, `other`); raw directory paths are
  never emitted.

Modes:
  --once    Print one JSON snapshot to stdout and exit.
  --loop    Read line commands (`scan` or `quit`) from stdin and print one JSON
            snapshot line per `scan`. Exits cleanly on EOF.
"""

import ctypes
import errno
import json
import os
import signal
import sys
import time

PROC_PIDT_SHORTBSDINFO = 13
RUSAGE_INFO_V2 = 2
MAXCOMLEN = 16
PROC_PIDPATHINFO_MAXSIZE = 4096


class ShortBsdInfo(ctypes.Structure):
    # struct proc_bsdshortinfo, <sys/proc_info.h>
    _fields_ = [
        ("pbsi_pid", ctypes.c_uint32),
        ("pbsi_ppid", ctypes.c_uint32),
        ("pbsi_pgid", ctypes.c_uint32),
        ("pbsi_status", ctypes.c_uint32),
        ("pbsi_comm", ctypes.c_char * MAXCOMLEN),
        ("pbsi_flags", ctypes.c_uint32),
        ("pbsi_uid", ctypes.c_uint32),
        ("pbsi_gid", ctypes.c_uint32),
        ("pbsi_ruid", ctypes.c_uint32),
        ("pbsi_rgid", ctypes.c_uint32),
        ("pbsi_svuid", ctypes.c_uint32),
        ("pbsi_svgid", ctypes.c_uint32),
        ("pbsi_rfu", ctypes.c_uint32),
    ]


class RusageInfoV2(ctypes.Structure):
    # struct rusage_info_v2, <sys/resource.h>
    _fields_ = [
        ("ri_uuid", ctypes.c_uint8 * 16),
        ("ri_user_time", ctypes.c_uint64),
        ("ri_system_time", ctypes.c_uint64),
        ("ri_pkg_idle_wkups", ctypes.c_uint64),
        ("ri_interrupt_wkups", ctypes.c_uint64),
        ("ri_pageins", ctypes.c_uint64),
        ("ri_wired_size", ctypes.c_uint64),
        ("ri_resident_size", ctypes.c_uint64),
        ("ri_phys_footprint", ctypes.c_uint64),
        ("ri_proc_start_abstime", ctypes.c_uint64),
        ("ri_proc_exit_abstime", ctypes.c_uint64),
        ("ri_child_user_time", ctypes.c_uint64),
        ("ri_child_system_time", ctypes.c_uint64),
        ("ri_child_pkg_idle_wkups", ctypes.c_uint64),
        ("ri_child_interrupt_wkups", ctypes.c_uint64),
        ("ri_child_pageins", ctypes.c_uint64),
        ("ri_child_elapsed_abstime", ctypes.c_uint64),
        ("ri_diskio_bytesread", ctypes.c_uint64),
        ("ri_diskio_byteswritten", ctypes.c_uint64),
    ]


class TimebaseInfo(ctypes.Structure):
    # struct mach_timebase_info, <mach/mach_time.h>
    _fields_ = [("numer", ctypes.c_uint32), ("denom", ctypes.c_uint32)]


def sanitize_executable_hint(raw_path):
    """Strip any directory/user path and return (basename, bundle_hint)."""
    if not raw_path:
        return ("", "unknown")
    normalized = raw_path.replace("\\", "/")
    basename = normalized.rsplit("/", 1)[-1]
    lower = normalized.lower()
    if "/crate.app/contents/" in lower:
        bundle_hint = "crate-app"
    elif "/electron.app/contents/" in lower:
        bundle_hint = "electron-app"
    elif lower.startswith("/system/") or lower.startswith("/usr/") or lower.startswith("/bin/") or lower.startswith("/sbin/"):
        bundle_hint = "system"
    else:
        bundle_hint = "other"
    return (basename, bundle_hint)


class MacCpuSampler:
    def __init__(self):
        self.libproc = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
        self.libproc.proc_listallpids.argtypes = [ctypes.c_void_p, ctypes.c_int]
        self.libproc.proc_listallpids.restype = ctypes.c_int
        self.libproc.proc_pidinfo.argtypes = [
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_uint64,
            ctypes.c_void_p,
            ctypes.c_int,
        ]
        self.libproc.proc_pidinfo.restype = ctypes.c_int
        self.libproc.proc_pid_rusage.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_void_p]
        self.libproc.proc_pid_rusage.restype = ctypes.c_int
        self.libproc.proc_pidpath.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]
        self.libproc.proc_pidpath.restype = ctypes.c_int

        self.libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
        self.libc.mach_timebase_info.argtypes = [ctypes.POINTER(TimebaseInfo)]
        self.libc.mach_timebase_info.restype = ctypes.c_int

        self.pids_buf = (ctypes.c_int * 4096)()
        self.path_buf = ctypes.create_string_buffer(PROC_PIDPATHINFO_MAXSIZE)
        self.info = ShortBsdInfo()
        self.usage = RusageInfoV2()
        self.uid = os.getuid()
        self.numer, self.denom = self._read_timebase()

    def _read_timebase(self):
        tb = TimebaseInfo()
        if self.libc.mach_timebase_info(ctypes.byref(tb)) != 0 or tb.denom == 0:
            return (1, 1)
        return (int(tb.numer), int(tb.denom))

    def _list_pids(self):
        byte_size = ctypes.sizeof(self.pids_buf)
        count = self.libproc.proc_listallpids(self.pids_buf, byte_size)
        if count <= 0:
            return []
        capacity = len(self.pids_buf)
        if count >= capacity:
            new_cap = max(capacity * 2, count + 1024)
            self.pids_buf = (ctypes.c_int * new_cap)()
            count = self.libproc.proc_listallpids(self.pids_buf, ctypes.sizeof(self.pids_buf))
            if count <= 0:
                return []
        return [int(self.pids_buf[i]) for i in range(min(count, len(self.pids_buf))) if self.pids_buf[i] > 0]

    def _read_short_info(self, pid):
        ctypes.set_errno(0)
        rc = self.libproc.proc_pidinfo(
            pid,
            PROC_PIDT_SHORTBSDINFO,
            0,
            ctypes.byref(self.info),
            ctypes.sizeof(self.info),
        )
        if rc <= 0:
            return ctypes.get_errno() or errno.ESRCH
        return 0

    def _read_rusage(self, pid):
        ctypes.set_errno(0)
        rc = self.libproc.proc_pid_rusage(pid, RUSAGE_INFO_V2, ctypes.byref(self.usage))
        if rc != 0:
            return ctypes.get_errno() or errno.EPERM
        return 0

    def _read_sanitized_exec(self, pid):
        rc = self.libproc.proc_pidpath(pid, self.path_buf, PROC_PIDPATHINFO_MAXSIZE)
        if rc <= 0:
            return ("", "unknown")
        raw = self.path_buf.raw[:rc].split(b"\x00", 1)[0].decode("utf-8", errors="replace")
        return sanitize_executable_hint(raw)

    def scan(self):
        captured_ms = int(time.time() * 1000)
        monotonic_ns = time.monotonic_ns()
        pids = self._list_pids()
        processes = []
        for pid in pids:
            info_err = self._read_short_info(pid)
            if info_err != 0:
                continue
            comm = bytes(self.info.pbsi_comm).split(b"\x00", 1)[0].decode("utf-8", errors="replace")
            ppid = int(self.info.pbsi_ppid)
            uid = int(self.info.pbsi_uid)
            status = int(self.info.pbsi_status)

            # Only read executable path & rusage for our user's processes (plus
            # skip kernel/other-user proc_pid_rusage EPERM noise while keeping
            # tree links intact via ppid/comm).
            exec_name = ""
            bundle_hint = "unknown"
            usage_err = errno.EPERM
            if uid == self.uid:
                exec_name, bundle_hint = self._read_sanitized_exec(pid)
                usage_err = self._read_rusage(pid)

            row = {
                "pid": pid,
                "ppid": ppid,
                "uid": uid,
                "status": status,
                "comm": comm,
                "execName": exec_name or comm,
                "bundleHint": bundle_hint,
                "usageErrno": usage_err,
            }
            if usage_err == 0:
                u = self.usage
                row.update({
                    "startAbstime": str(int(u.ri_proc_start_abstime)),
                    "exiting": bool(u.ri_proc_exit_abstime != 0),
                    "userTimeTicks": str(int(u.ri_user_time)),
                    "systemTimeTicks": str(int(u.ri_system_time)),
                    "childUserTimeTicks": str(int(u.ri_child_user_time)),
                    "childSystemTimeTicks": str(int(u.ri_child_system_time)),
                    "pkgIdleWkups": int(u.ri_pkg_idle_wkups),
                    "interruptWkups": int(u.ri_interrupt_wkups),
                    "childPkgIdleWkups": int(u.ri_child_pkg_idle_wkups),
                    "childInterruptWkups": int(u.ri_child_interrupt_wkups),
                    "physFootprintBytes": int(u.ri_phys_footprint),
                    "residentBytes": int(u.ri_resident_size),
                    "diskReadBytes": int(u.ri_diskio_bytesread),
                    "diskWriteBytes": int(u.ri_diskio_byteswritten),
                })
            processes.append(row)

        return {
            "capturedAtMs": captured_ms,
            "monotonicNs": str(monotonic_ns),
            "timebase": {"numer": self.numer, "denom": self.denom},
            "processes": processes,
        }


def main(argv):
    mode = "--once"
    if len(argv) > 1 and argv[1] in ("--once", "--loop"):
        mode = argv[1]
    elif len(argv) > 1:
        sys.stderr.write("Usage: crate-cpu-sampler.py [--once|--loop]\n")
        return 2

    if sys.platform != "darwin":
        sys.stderr.write(json.dumps({
            "error": "unsupported_platform",
            "platform": sys.platform,
            "message": "crate-cpu-sampler.py requires macOS (darwin) libproc.",
        }) + "\n")
        return 2

    sampler = MacCpuSampler()
    if mode == "--once":
        sys.stdout.write(json.dumps(sampler.scan(), separators=(",", ":")) + "\n")
        sys.stdout.flush()
        return 0

    signal.signal(signal.SIGINT, signal.SIG_IGN)
    for line in sys.stdin:
        cmd = line.strip()
        if not cmd:
            continue
        if cmd == "quit":
            break
        if cmd == "scan":
            sys.stdout.write(json.dumps(sampler.scan(), separators=(",", ":")) + "\n")
            sys.stdout.flush()
        else:
            sys.stdout.write(json.dumps({"error": "unknown_command"}) + "\n")
            sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
