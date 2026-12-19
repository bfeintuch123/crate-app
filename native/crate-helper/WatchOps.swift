import CoreServices
import Darwin
import Foundation

// Native macOS watching primitives replacing repeated /bin/ps, /usr/sbin/lsof,
// and /usr/bin/xattr subprocess spawns:
//   - libproc proc_listallpids / proc_pidpath          -> live running apps in < 0.5 ms (no RunLoop cache!)
//   - libproc PROC_PIDLISTFDS + PROC_PIDREGIONPATHINFO -> open & memory-mapped regular files in < 1 ms
//   - Darwin getxattr(XATTR_NOFOLLOW)                  -> batch com.apple.lastuseddate#PS in < 0.2 ms
//   - CoreServices MDItemCopyAttribute                 -> Spotlight attributes without spawning /usr/bin/mdls

enum WatchOps {
    private static let lastUsedXattrName = "com.apple.lastuseddate#PS"
    private static let maxJavascriptDateSeconds: Int64 = 8_640_000_000_000
    private static let maxVmRegionsPerPid = 16_384

    // Only EBADF (descriptor closed between PROC_PIDLISTFDS and lookup) and ENOENT
    // (vnode unlinked/revoked) are benign per-fd absences; any other errno (e.g.
    // EPERM, ENOMEM, ESRCH, EINVAL) leaves the PID's open-file inventory uncertain.
    static func isBenignVnodeLookupErrno(_ err: Int32) -> Bool {
        return err == EBADF || err == ENOENT
    }

    // On macOS XNU, PROC_PIDREGIONPATHINFO returns 0 with errno == EINVAL when the
    // scan reaches the end of the process address space. Any other errno indicates
    // an incomplete/failed VM region scan rather than confirmed exhaustion.
    static func isNormalVmRegionEndErrno(_ err: Int32) -> Bool {
        return err == EINVAL
    }

    // Per-PID proc_pidpath failures that only mean "this one process cannot be
    // named": ESRCH (exited or zombie between proc_listallpids and proc_pidpath),
    // EPERM / EACCES (root-owned or SIP-protected processes), EINVAL (kernel or
    // zombie PIDs with no executable path) and ENOENT (executable unlinked). The
    // user's own design apps are never in this set, so skipping the PID keeps
    // every same-user app visible instead of failing the whole inventory. Any
    // other errno still fails the call so callers fall back to /bin/ps.
    static func isSkippablePidPathErrno(_ err: Int32) -> Bool {
        return err == ESRCH || err == EPERM || err == EACCES || err == EINVAL || err == ENOENT
    }

    // pidErrors classification for openFiles. ESRCH means the process is gone, so
    // its files are genuinely closed. Every other failure means the inventory for
    // that PID is unknown: "eperm" (descriptor inventory unreadable) or
    // "vm_limit" (memory-mapped region scan did not reach a confirmed end).
    // Callers must re-read eperm / vm_limit PIDs another way and must never treat
    // their files as closed.
    static func pidErrorCode(forFdErrno err: Int32) -> String {
        return err == ESRCH ? "esrch" : "eperm"
    }

    static let mdItemAllowedAttributes: Set<String> = [
        "kMDItemLastUsedDate",
        "kMDItemCreatorApplicationIdentifier",
    ]
    static let maxMdItemPaths = 256

    private static func asciiLower(_ byte: UInt8) -> UInt8 {
        (65...90).contains(byte) ? byte + 32 : byte
    }

    // Only reject definite misses. Unicode case mapping and canonical equivalents
    // (including non-ASCII scalars that lowercase to ASCII) need the String path.
    private static func mayMatchKeyword(
        _ path: UnsafeRawBufferPointer, length: Int, keywords: [[UInt8]], caseSensitive: Bool
    ) -> Bool {
        for i in 0..<length where path[i] >= 128 { return true }
        for word in keywords where word.count <= length {
            for start in 0...(length - word.count) {
                var i = 0
                while i < word.count {
                    let byte = path[start + i]
                    if (caseSensitive ? byte : asciiLower(byte)) != word[i] { break }
                    i += 1
                }
                if i == word.count { return true }
            }
        }
        return false
    }

    // The final NSString check still decides dotfiles and other path edge cases.
    private static func mayMatchExtension(
        _ path: UnsafeBufferPointer<CChar>, suffixes: [[UInt8]]
    ) -> Bool {
        var i = path.count
        while i > 0 {
            i -= 1
            let byte = path[i]
            if byte < 0 { return true }
            if byte == 47 { return i == path.count - 1 } // trailing slash
            if byte != 46 { continue } // dot
            for suffix in suffixes where suffix.count == path.count - i {
                var j = 1
                while j < suffix.count && asciiLower(UInt8(bitPattern: path[i + j])) == suffix[j] {
                    j += 1
                }
                if j == suffix.count { return true }
            }
            return false
        }
        return false
    }

    static func runningApps(keywords: [String], caseSensitive: Bool = false) throws -> [[String: Any]] {
        let exactKeywords = keywords.filter { !$0.isEmpty }
        let lowerKeywords = exactKeywords.map { $0.lowercased() }
        let asciiKeywords = exactKeywords.allSatisfy { $0.utf8.allSatisfy { $0 < 128 } }
            ? (caseSensitive ? exactKeywords : lowerKeywords).map { Array($0.utf8) } : []

        errno = 0
        let estimated = proc_listallpids(nil, 0)
        guard estimated > 0 else { throw HelperError("proc_listallpids_failed") }

        let pidStride = MemoryLayout<pid_t>.stride
        var allocCount = max(Int(estimated) + 128, 256)
        var pids: [pid_t] = []
        var pidCount = 0
        var listComplete = false
        for _ in 0..<4 {
            let (byteCount, byteOverflow) = allocCount.multipliedReportingOverflow(by: pidStride)
            guard !byteOverflow, byteCount > 0, byteCount <= Int(Int32.max) else {
                throw HelperError("proc_listallpids_failed")
            }
            pids = [pid_t](repeating: 0, count: allocCount)
            // proc_listallpids takes buffer size in bytes and returns the NUMBER of PIDs filled (not bytes).
            errno = 0
            let actualCount = proc_listallpids(&pids, Int32(byteCount))
            guard actualCount > 0 else { throw HelperError("proc_listallpids_failed") }
            if Int(actualCount) >= pids.count {
                let (nextCount, countOverflow) = allocCount.multipliedReportingOverflow(by: 2)
                if countOverflow { throw HelperError("proc_listallpids_failed") }
                allocCount = nextCount
                continue
            }
            pidCount = Int(actualCount)
            listComplete = true
            break
        }
        guard listComplete else { throw HelperError("proc_listallpids_failed") }

        let pathBufSize = Int(MAXPATHLEN) * 4 // PROC_PIDPATHINFO_MAXSIZE
        var pathBuf = [CChar](repeating: 0, count: pathBufSize)
        var out: [[String: Any]] = []

        for idx in 0..<pidCount {
            let pid = pids[idx]
            guard pid > 0 else { continue }
            errno = 0
            let pathLen = proc_pidpath(pid, &pathBuf, UInt32(pathBufSize))
            if pathLen <= 0 {
                let err = errno
                if isSkippablePidPathErrno(err) { continue }
                throw HelperError("proc_pidpath_failed")
            }
            if !asciiKeywords.isEmpty && !pathBuf.withUnsafeBytes({
                mayMatchKeyword($0, length: min(Int(pathLen), $0.count), keywords: asciiKeywords, caseSensitive: caseSensitive)
            }) { continue }
            let command = String(cString: pathBuf)
            if command.isEmpty { continue }
            let name = (command as NSString).lastPathComponent
            if !exactKeywords.isEmpty {
                let matched: Bool
                if caseSensitive {
                    matched = exactKeywords.contains { command.contains($0) }
                } else {
                    let hay = command.lowercased()
                    matched = lowerKeywords.contains { hay.contains($0) }
                }
                if !matched { continue }
            }
            out.append([
                "pid": Int(pid),
                "name": name,
                "bundleId": "",
                "command": command,
            ])
        }
        return out
    }

    static func openFiles(
        pids: [Int32],
        extensions: Set<String>,
        allowedPrefixes: [String] = [],
        excludedSubstrings: [String] = [],
        includeVmRegions: Bool = true
    ) -> [String: Any] {
        var results: [[String: Any]] = []
        var vmOnlyResults: [[String: Any]] = []
        var failedPids: [Int] = []
        var pidErrors: [String: String] = [:]
        let fdInfoSize = MemoryLayout<proc_fdinfo>.stride
        let vnodeInfoSize = Int32(MemoryLayout<vnode_fdinfowithpath>.size)
        let regionInfoSize = Int32(MemoryLayout<proc_regionwithpathinfo>.size)

        // A lone "." also represents files with no extension. Keep those and
        // non-ASCII filters on the original path. The request already lowercases extensions.
        let suffixes = extensions.allSatisfy { $0.hasPrefix(".") && $0 != "." && $0.utf8.allSatisfy { $0 < 128 } }
            ? extensions.map { Array($0.utf8) } : []

        func recordIfMatching(
            pid: Int32,
            path: UnsafePointer<CChar>,
            seenForPid: inout Set<String>,
            fromVmRegion: Bool = false
        ) {
            let length = strnlen(path, Int(MAXPATHLEN))
            let bytes = UnsafeBufferPointer(start: path, count: length)
            if !suffixes.isEmpty && !mayMatchExtension(bytes, suffixes: suffixes) { return }
            let filePath = String(decoding: UnsafeRawBufferPointer(bytes), as: UTF8.self)
            guard !filePath.isEmpty, filePath.hasPrefix("/") else { return }
            if !extensions.isEmpty {
                let ext = "." + ((filePath as NSString).pathExtension).lowercased()
                if !extensions.contains(ext) { return }
            }
            if !allowedPrefixes.isEmpty && !allowedPrefixes.contains(where: { filePath.hasPrefix($0) }) { return }
            if excludedSubstrings.contains(where: { filePath.contains($0) }) { return }
            if seenForPid.insert(filePath).inserted {
                let entry: [String: Any] = [
                    "pid": Int(pid),
                    "path": filePath,
                ]
                results.append(entry)
                if fromVmRegion {
                    vmOnlyResults.append(entry)
                }
            }
        }

        for pid in pids {
            var seenForPid = Set<String>()

            // 1. Open file descriptors (PROC_PIDLISTFDS) with explicit completeness & truncation retry.
            errno = 0
            let initialBufSize = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, nil, 0)
            if initialBufSize <= 0 {
                let err = errno
                failedPids.append(Int(pid))
                pidErrors[String(pid)] = pidErrorCode(forFdErrno: err)
                continue
            }

            var allocCount = max(1, (Int(initialBufSize) / fdInfoSize) + 32)
            var fdReadOk = false
            var fdErrno: Int32 = 0
            var fds: [proc_fdinfo] = []
            var actualCount = 0

            for _ in 0..<3 {
                let allocBytes = Int32(allocCount * fdInfoSize)
                fds = [proc_fdinfo](repeating: proc_fdinfo(), count: allocCount)
                errno = 0
                let actual = fds.withUnsafeMutableBytes { raw -> Int32 in
                    proc_pidinfo(pid, PROC_PIDLISTFDS, 0, raw.baseAddress, allocBytes)
                }
                if actual <= 0 {
                    fdErrno = errno
                    fdReadOk = false
                    break
                }
                if actual >= allocBytes {
                    allocCount *= 2
                    continue
                }
                actualCount = Int(actual) / fdInfoSize
                fdReadOk = true
                break
            }

            if !fdReadOk {
                failedPids.append(Int(pid))
                pidErrors[String(pid)] = pidErrorCode(forFdErrno: fdErrno)
                continue
            }

            var pidFailed = false
            var pidFailedErrno: Int32 = 0
            for idx in 0..<actualCount {
                let fdInfo = fds[idx]
                if fdInfo.proc_fdtype != PROX_FDTYPE_VNODE { continue }
                var vnodeInfo = vnode_fdinfowithpath()
                errno = 0
                let ret = proc_pidfdinfo(pid, fdInfo.proc_fd, PROC_PIDFDVNODEPATHINFO, &vnodeInfo, vnodeInfoSize)
                if ret <= 0 {
                    let err = errno
                    if isBenignVnodeLookupErrno(err) { continue }
                    pidFailedErrno = err
                    pidFailed = true
                    break
                }
                if ret < vnodeInfoSize {
                    pidFailedErrno = 0
                    pidFailed = true
                    break
                }
                // Regular files only (VREG == 1)
                if vnodeInfo.pvip.vip_vi.vi_type != 1 { continue }

                withUnsafePointer(to: &vnodeInfo.pvip.vip_path) { ptr in
                    ptr.withMemoryRebound(to: CChar.self, capacity: Int(MAXPATHLEN)) { cStr in
                        recordIfMatching(pid: pid, path: cStr, seenForPid: &seenForPid)
                    }
                }
            }
            if pidFailed {
                failedPids.append(Int(pid))
                pidErrors[String(pid)] = pidErrorCode(forFdErrno: pidFailedErrno)
                continue
            }

            // 2. Memory-mapped regular files (PROC_PIDREGIONPATHINFO) — matches lsof TXT/mapped vnodes.
            // Callers on intermediate 3s ticks may set includeVmRegions = false to skip this
            // scan for already-inventoried PIDs, running full FD + VM sweeps on new PIDs,
            // wake catch-up, explicit scans, close verification, and the periodic VM cadence.
            if includeVmRegions {
                var address: UInt64 = 0
                var vmScanExhausted = false
                for _ in 0..<maxVmRegionsPerPid {
                    var regionInfo = proc_regionwithpathinfo()
                    errno = 0
                    let ret = proc_pidinfo(pid, PROC_PIDREGIONPATHINFO, address, &regionInfo, regionInfoSize)
                    if ret <= 0 {
                        let err = errno
                        vmScanExhausted = isNormalVmRegionEndErrno(err)
                        break
                    }
                    if ret < regionInfoSize {
                        vmScanExhausted = false
                        break
                    }
                    if regionInfo.prp_vip.vip_vi.vi_type == 1 {
                        withUnsafePointer(to: &regionInfo.prp_vip.vip_path) { ptr in
                            ptr.withMemoryRebound(to: CChar.self, capacity: Int(MAXPATHLEN)) { cStr in
                                recordIfMatching(pid: pid, path: cStr, seenForPid: &seenForPid, fromVmRegion: true)
                            }
                        }
                    }
                    let regionStart = regionInfo.prp_prinfo.pri_address
                    let regionSize = regionInfo.prp_prinfo.pri_size
                    if regionSize == 0 {
                        vmScanExhausted = false
                        break
                    }
                    let (nextAddress, overflow) = regionStart.addingReportingOverflow(regionSize)
                    if overflow {
                        vmScanExhausted = true
                        break
                    }
                    if nextAddress <= address {
                        vmScanExhausted = false
                        break
                    }
                    address = nextAddress
                }
                if !vmScanExhausted {
                    failedPids.append(Int(pid))
                    pidErrors[String(pid)] = "vm_limit"
                }
            }
        }
        return [
            "files": results,
            "complete": failedPids.isEmpty,
            "failedPids": failedPids,
            "pidErrors": pidErrors,
            "vmRegionsScanned": includeVmRegions,
            "vmOnlyFiles": vmOnlyResults,
        ]
    }

    // Spotlight attributes through CoreServices instead of spawning /usr/bin/mdls
    // per file. Only allowlisted attribute names are read. A date becomes Unix
    // milliseconds, a string stays a string, and anything else (including a
    // missing attribute) is null. A path Spotlight cannot open is null with an
    // entry in `errors`, matching mdls's "(null)" / failure handling in main.js.
    static func mdItemAttributes(paths: [String], attributes: [String]) throws -> [String: Any] {
        if paths.count > maxMdItemPaths { throw HelperError("too_many_md_item_paths") }
        if attributes.isEmpty || attributes.contains(where: { !mdItemAllowedAttributes.contains($0) }) {
            throw HelperError("invalid_md_attribute")
        }
        var items: [String: Any] = [:]
        var errors: [String: String] = [:]
        for filePath in paths {
            var values: [String: Any] = [:]
            for attribute in attributes { values[attribute] = NSNull() }
            guard filePath.hasPrefix("/"), !filePath.contains("\u{0}") else {
                errors[filePath] = "invalid_path"
                items[filePath] = values
                continue
            }
            guard let item = MDItemCreate(kCFAllocatorDefault, filePath as CFString) else {
                errors[filePath] = "md_item_unavailable"
                items[filePath] = values
                continue
            }
            for attribute in attributes {
                guard let raw = MDItemCopyAttribute(item, attribute as CFString) else { continue }
                let value = raw as AnyObject
                if let date = value as? Date {
                    let unixMs = date.timeIntervalSince1970 * 1000.0
                    if unixMs.isFinite { values[attribute] = unixMs }
                } else if let text = value as? String {
                    values[attribute] = text
                }
            }
            items[filePath] = values
        }
        return [
            "items": items,
            "errors": errors,
        ]
    }

    static func readLastUsedXattrs(paths: [String]) -> [String: Any] {
        var out: [String: Any] = [:]
        var errors: [String: String] = [:]
        var raw = [UInt8](repeating: 0, count: 16)
        for filePath in paths {
            errno = 0
            let len = filePath.withCString { cPath in
                lastUsedXattrName.withCString { cAttr in
                    Darwin.getxattr(cPath, cAttr, &raw, raw.count, 0, XATTR_NOFOLLOW)
                }
            }
            if len == 16 {
                // com.apple.lastuseddate#PS stores a native 16-byte little-endian timespec:
                // signed 64-bit Unix seconds followed by signed 64-bit nanoseconds.
                let secRaw: Int64 = raw.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 0, as: Int64.self) }
                let nsecRaw: Int64 = raw.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 8, as: Int64.self) }
                let seconds = Int64(littleEndian: secRaw)
                let nanoseconds = Int64(littleEndian: nsecRaw)
                if seconds > 0
                    && seconds <= maxJavascriptDateSeconds
                    && !(seconds == maxJavascriptDateSeconds && nanoseconds > 0)
                    && nanoseconds >= 0
                    && nanoseconds < 1_000_000_000 {
                    let unixMs = Double(seconds) * 1000.0 + Double(nanoseconds) / 1_000_000.0
                    if unixMs.isFinite && unixMs <= 8_640_000_000_000_000.0 {
                        out[filePath] = unixMs
                        continue
                    }
                }
                errors[filePath] = "invalid_timespec"
                out[filePath] = NSNull()
                continue
            }
            if len < 0 {
                let err = errno
                if err == ENOATTR {
                    out[filePath] = NSNull()
                } else {
                    errors[filePath] = "errno_\(err)"
                    out[filePath] = NSNull()
                }
                continue
            }
            errors[filePath] = "invalid_length_\(len)"
            out[filePath] = NSNull()
        }
        return [
            "timestamps": out,
            "errors": errors,
        ]
    }
}
