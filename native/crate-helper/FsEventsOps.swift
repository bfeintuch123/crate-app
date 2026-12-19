import CoreServices
import Darwin
import Foundation

// Persistent FSEventStream file watching for Crate's dedicated watcher process.
//
// `fsevents_start` turns a helper process into a watcher: main.swift hands stdin
// over to `serve`, which never returns. One process owns one stream, so streaming
// never shares a process with parse, hash or process-inventory requests.
//
// FSEvents reports paths, not vnodes, and needs no descriptor per file:
//   - an atomic save (write a new file, rename it over the old one) keeps being
//     reported, and a large folder cannot exhaust descriptors (EMFILE);
//   - an exact working source outside the default roots is covered by its parent
//     directory, and only that one path inside it is reported.
//
// Protocol (NDJSON, as in main.swift):
//   requests   fsevents_start / fsevents_update / fsevents_stop, each with an id
//   responses  {"id":1,"ok":true}
//   events     {"event":"file","path":...,"kinds":[...],"exists":...,...}
//              {"event":"rescan","reason":...,"path":... or null}
// A rescan is only a signal. The walk is JavaScript's, and it is bounded there.

enum FsEventsOps {
    static let streamLatencySeconds: CFTimeInterval = 0.05
    static let maxRoots = 16
    static let maxExactPaths = 256
    static let maxExtensions = 64
    static let maxKeynoteChildDepth = 4
    static let stopWaitMilliseconds = 250

    // WatchRoot is what makes kFSEventStreamEventFlagRootChanged deliverable.
    static let createFlags = FSEventStreamCreateFlags(
        kFSEventStreamCreateFlagFileEvents
            | kFSEventStreamCreateFlagNoDefer
            | kFSEventStreamCreateFlagWatchRoot
            | kFSEventStreamCreateFlagIgnoreSelf
    )

    // A directory as the caller named it, and as FSEvents reports it.
    struct WatchRoot {
        let given: String
        let real: String
    }

    struct Config {
        var roots: [WatchRoot] = []
        var exactByRealPath: [String: String] = [:]
        var exactParents: [String] = []
        var primaryExtensions: Set<String> = []
        var lastUsedExtensions: Set<String> = []
        var maxDepth = 3

        var streamPaths: [String] {
            var paths: [String] = []
            for candidate in roots.map({ $0.real }) + exactParents where !paths.contains(candidate) {
                paths.append(candidate)
            }
            return paths
        }
    }

    // Stream state lives on this queue. FSEvents delivers its callbacks here too,
    // so a configuration change never runs beside an event.
    private static let queue = DispatchQueue(label: "crate-helper.fsevents", qos: .utility)
    private static var stream: FSEventStreamRef?
    private static var config = Config()

    private static let stopLock = NSLock()
    private static var stopRequested = false

    private static var isStopping: Bool {
        stopLock.lock()
        defer { stopLock.unlock() }
        return stopRequested
    }

    // MARK: - Process loop

    static func serve(startRequest: [String: Any]) -> Never {
        handleConfigure(startRequest)
        while let line = readLine(strippingNewline: true) {
            if line.isEmpty { continue }
            guard let data = line.data(using: .utf8),
                  let req = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  let op = req["op"] as? String else {
                CrateHelperMain.writeResponse(["id": NSNull(), "ok": false, "error": "invalid_request"])
                continue
            }
            let reqId: Any = req["id"] ?? NSNull()
            switch op {
            case "fsevents_start", "fsevents_update":
                handleConfigure(req)
            case "fsevents_stop", "shutdown":
                stopStream()
                CrateHelperMain.writeResponse(["id": reqId, "ok": true])
                exit(0)
            default:
                CrateHelperMain.writeResponse(["id": reqId, "ok": false, "error": "unknown_op"])
            }
        }
        // stdin EOF: the parent closed the pipe or died. Leave no process behind.
        stopStream()
        exit(0)
    }

    private static func handleConfigure(_ req: [String: Any]) {
        let reqId: Any = req["id"] ?? NSNull()
        // Keep `flags: []`: without it Swift picks the Objective-C dispatch_sync overload, whose
        // escape check embeds the source path's length and breaks byte-identical rebuilds.
        queue.sync(flags: []) {
            // Answered on the queue, so the response precedes every event of the new stream.
            do {
                try replaceStream(with: try parseConfig(req))
                CrateHelperMain.writeResponse(["id": reqId, "ok": true])
            } catch let err as HelperError {
                CrateHelperMain.writeResponse(["id": reqId, "ok": false, "error": err.code])
            } catch {
                CrateHelperMain.writeResponse(["id": reqId, "ok": false, "error": "fsevents_failed"])
            }
        }
    }

    private static func parseConfig(_ req: [String: Any]) throws -> Config {
        guard let rawRoots = req["roots"] as? [String],
              let rawExact = req["exactPaths"] as? [String],
              let primary = req["primaryExtensions"] as? [String],
              let lastUsed = req["lastUsedExtensions"] as? [String],
              let maxDepth = (req["maxDepth"] as? NSNumber)?.intValue,
              (0...16).contains(maxDepth),
              rawRoots.count <= maxRoots, rawExact.count <= maxExactPaths,
              primary.count <= maxExtensions, lastUsed.count <= maxExtensions,
              (rawRoots + rawExact).allSatisfy({ $0.hasPrefix("/") && $0 != "/" && !$0.contains("\u{0}") }) else {
            throw HelperError("invalid_fsevents_request")
        }
        var next = Config()
        next.maxDepth = maxDepth
        next.primaryExtensions = Set(primary.map { $0.lowercased() })
        next.lastUsedExtensions = Set(lastUsed.map { $0.lowercased() })
        // Updates must not follow a configured alias to a new destination.
        next.roots = rawRoots.map { name in
            config.roots.first(where: { $0.given == name }) ?? WatchRoot(given: name, real: canonicalPath(name))
        }
        for filePath in rawExact {
            let parent = canonicalPath((filePath as NSString).deletingLastPathComponent)
            let name = (filePath as NSString).lastPathComponent
            next.exactByRealPath[parent == "/" ? "/" + name : parent + "/" + name] = filePath
            if !next.exactParents.contains(parent) { next.exactParents.append(parent) }
        }
        if next.streamPaths.isEmpty { throw HelperError("invalid_fsevents_request") }
        return next
    }

    // FSEvents reports canonical paths. A root that does not exist yet keeps its
    // given name; FSEvents reports it once it appears.
    private static func canonicalPath(_ filePath: String) -> String {
        return resolvedPath(filePath) ?? filePath
    }

    private static func resolvedPath(_ filePath: String) -> String? {
        guard let resolved = Darwin.realpath(filePath, nil) else { return nil }
        defer { free(resolved) }
        return String(cString: resolved)
    }

    // MARK: - Stream lifecycle (on `queue`)

    private static func replaceStream(with next: Config) throws {
        if isStopping { throw HelperError("fsevents_stopping") }
        // The new stream continues where the old one stopped, so nothing that
        // happens during a change of paths is lost.
        let since = stream.map { FSEventStreamGetLatestEventId($0) } ?? FSEventsGetCurrentEventId()
        guard let created = FSEventStreamCreate(
            kCFAllocatorDefault,
            eventCallback,
            nil,
            next.streamPaths as CFArray,
            since,
            streamLatencySeconds,
            createFlags
        ) else {
            throw HelperError("fsevents_create_failed")
        }
        FSEventStreamSetDispatchQueue(created, queue)
        guard FSEventStreamStart(created) else {
            FSEventStreamInvalidate(created)
            FSEventStreamRelease(created)
            throw HelperError("fsevents_start_failed")
        }
        releaseStream()
        stream = created
        config = next
    }

    private static func releaseStream() {
        guard let active = stream else { return }
        stream = nil
        FSEventStreamStop(active)
        FSEventStreamInvalidate(active)
        FSEventStreamRelease(active)
    }

    // Called from the stdin thread right before exit(0). The wait is bounded: a
    // callback blocked on a full stdout pipe must not keep the process alive.
    private static func stopStream() {
        stopLock.lock()
        stopRequested = true
        stopLock.unlock()
        let released = DispatchSemaphore(value: 0)
        queue.async {
            releaseStream()
            released.signal()
        }
        _ = released.wait(timeout: .now() + .milliseconds(stopWaitMilliseconds))
    }

    // MARK: - Events (on `queue`)

    private static let eventCallback: FSEventStreamCallback = { _, _, eventCount, eventPaths, eventFlags, _ in
        let paths = eventPaths.assumingMemoryBound(to: UnsafePointer<CChar>.self)
        for index in 0..<eventCount {
            FsEventsOps.handleEvent(path: String(cString: paths[index]), flags: eventFlags[index])
        }
    }

    private static func has(_ flags: FSEventStreamEventFlags, _ flag: Int) -> Bool {
        return flags & FSEventStreamEventFlags(flag) != 0
    }

    // Why this event cannot be trusted as a complete report, if it cannot.
    static func rescanReason(_ flags: FSEventStreamEventFlags) -> String? {
        if has(flags, kFSEventStreamEventFlagKernelDropped) { return "kernel_dropped" }
        if has(flags, kFSEventStreamEventFlagUserDropped) { return "user_dropped" }
        if has(flags, kFSEventStreamEventFlagRootChanged) { return "root_changed" }
        if has(flags, kFSEventStreamEventFlagEventIdsWrapped) { return "event_ids_wrapped" }
        if has(flags, kFSEventStreamEventFlagMustScanSubDirs) { return "must_scan_subdirs" }
        return nil
    }

    private static func handleEvent(path eventPath: String, flags: FSEventStreamEventFlags) {
        if isStopping || has(flags, kFSEventStreamEventFlagHistoryDone) { return }
        if let reason = rescanReason(flags) {
            handleRescan(eventPath, reason: reason)
        } else if handleKeynoteBundle(eventPath, flags: flags) {
            return
        } else if has(flags, kFSEventStreamEventFlagItemIsDir) {
            handleDirectory(eventPath, flags: flags)
        } else if has(flags, kFSEventStreamEventFlagItemIsFile) {
            handleFile(eventPath, flags: flags)
        }
    }

    private static func handleRescan(_ eventPath: String, reason: String) {
        let trimmed = eventPath.count > 1 && eventPath.hasSuffix("/") ? String(eventPath.dropLast()) : eventPath
        if reason == "must_scan_subdirs", let located = locateInRoots(trimmed) {
            // One subtree of a default root. Deeper than any watched file, or
            // ignored: nothing in it could have been reported anyway.
            let touchesExact = config.exactByRealPath.keys.contains {
                relativeComponents($0, in: trimmed) != nil ||
                    ($0.lowercased().hasSuffix(".key") && relativeComponents(trimmed, in: $0) != nil)
            }
            if !touchesExact {
                let bundle = config.primaryExtensions.contains(".key") &&
                    trimmed.split(separator: "/").contains(where: { $0.lowercased().hasSuffix(".key") })
                if located.depth > config.maxDepth + (bundle ? maxKeynoteChildDepth : 0) || isIgnored(located.path)
                    || !physicalDirectory(trimmed, as: located.path) { return }
                CrateHelperMain.writeResponse(["event": "rescan", "reason": reason, "path": located.path])
                return
            }
        }
        CrateHelperMain.writeResponse(["event": "rescan", "reason": reason, "path": NSNull()])
    }

    // A folder moved, renamed or cloned into place is one event for the folder
    // and none for the files already in it.
    private static func handleDirectory(_ eventPath: String, flags: FSEventStreamEventFlags) {
        guard has(flags, kFSEventStreamEventFlagItemCreated)
                || has(flags, kFSEventStreamEventFlagItemRenamed)
                || has(flags, kFSEventStreamEventFlagItemCloned) else { return }
        guard let located = locateInRoots(eventPath),
              located.depth <= config.maxDepth,
              !isIgnored(located.path) else { return }
        guard physicalDirectory(eventPath, as: located.path) else { return }
        CrateHelperMain.writeResponse(["event": "rescan", "reason": "directory", "path": located.path])
    }

    private static func physicalDirectory(_ physical: String, as given: String) -> Bool {
        var info = stat()
        return lstat(physical, &info) == 0 && info.st_mode & S_IFMT == S_IFDIR && resolvedPath(given) == physical
    }

    // A folder presentation owns its children, even images and primary files.
    // Apply the watch depth to the document and cap internal work separately.
    // A regular .key archive still follows handleFile.
    private static func handleKeynoteBundle(_ path: String, flags: FSEventStreamEventFlags) -> Bool {
        guard config.primaryExtensions.contains(".key"), path.lowercased().contains(".key/") ||
                (has(flags, kFSEventStreamEventFlagItemIsDir) && path.lowercased().hasSuffix(".key")) else { return false }
        let parts = path.split(separator: "/")
        for index in parts.indices where parts[index].lowercased().hasSuffix(".key") {
            let bundle = "/" + parts[...index].joined(separator: "/")
            guard let given = admittedPath(bundle) else { continue }
            let children = parts.dropFirst(index + 1)
            guard children.count <= maxKeynoteChildDepth, !isIgnored(given), !isIgnored(path),
                  !children.contains(where: { $0.hasPrefix("~$") }),
                  has(flags, kFSEventStreamEventFlagItemCreated) || has(flags, kFSEventStreamEventFlagItemRenamed)
                    || has(flags, kFSEventStreamEventFlagItemCloned) || has(flags, kFSEventStreamEventFlagItemModified)
                    || has(flags, kFSEventStreamEventFlagItemRemoved),
                  physicalDirectory(bundle, as: given) else { return true }
            if !children.isEmpty {
                let parent = (path as NSString).deletingLastPathComponent
                guard physicalDirectory(parent, as: parent) else { return true }
            }
            var info = stat()
            let present = lstat(path, &info) == 0
            if present {
                guard info.st_mode & S_IFMT == S_IFREG || info.st_mode & S_IFMT == S_IFDIR,
                      resolvedPath(path) == path else { return true }
            } else if errno != ENOENT || children.isEmpty { return true }
            // Child removal is a save of the still-present document. Never read
            // last-used evidence or admit a child as an independent asset.
            let created = children.isEmpty && (has(flags, kFSEventStreamEventFlagItemCreated)
                || has(flags, kFSEventStreamEventFlagItemRenamed) || has(flags, kFSEventStreamEventFlagItemCloned))
            let reported = children.isEmpty ? given : given + "/" + children.joined(separator: "/")
            var event: [String: Any] = ["event": "file", "path": reported,
                "kinds": [created ? "created" : "modified"], "exists": true]
            if present { addIdentity(info, to: &event) }
            CrateHelperMain.writeResponse(event)
            return true
        }
        return false
    }

    private static func addIdentity(_ info: stat, to event: inout [String: Any]) {
        event["ino"] = String(info.st_ino)
        event["size"] = Int64(info.st_size)
        func milliseconds(_ value: timespec) -> Double {
            return Double(value.tv_sec) * 1000.0 + Double(value.tv_nsec) / 1_000_000.0
        }
        // JSON numbers cannot represent contemporary epoch nanoseconds exactly.
        func nanoseconds(_ value: timespec) -> String? {
            let (seconds, overflow) = Int64(value.tv_sec).multipliedReportingOverflow(by: 1_000_000_000)
            let (ns, sumOverflow) = seconds.addingReportingOverflow(Int64(value.tv_nsec))
            return overflow || sumOverflow ? nil : String(ns)
        }
        event["mtimeMs"] = milliseconds(info.st_mtimespec)
        event["ctimeMs"] = milliseconds(info.st_ctimespec)
        if let ns = nanoseconds(info.st_mtimespec) { event["mtimeNs"] = ns }
        if let ns = nanoseconds(info.st_ctimespec) { event["ctimeNs"] = ns }
    }

    private static func handleFile(_ eventPath: String, flags: FSEventStreamEventFlags) {
        // Extension first: it rejects almost everything without touching the disk.
        let ext = "." + (eventPath as NSString).pathExtension.lowercased()
        let isXattrChange = has(flags, kFSEventStreamEventFlagItemXattrMod)
        let mayReadLastUsed = isXattrChange && config.lastUsedExtensions.contains(ext)
        let isPrimary = config.primaryExtensions.contains(ext)
        if !isPrimary && !mayReadLastUsed { return }

        guard let filePath = admittedPath(eventPath), !isIgnored(filePath) else { return }

        var kinds: [String] = []
        if isPrimary {
            if has(flags, kFSEventStreamEventFlagItemCreated) { kinds.append("created") }
            if has(flags, kFSEventStreamEventFlagItemRenamed) { kinds.append("renamed") }
            if has(flags, kFSEventStreamEventFlagItemCloned) { kinds.append("cloned") }
            if has(flags, kFSEventStreamEventFlagItemModified) { kinds.append("modified") }
            if has(flags, kFSEventStreamEventFlagItemRemoved) { kinds.append("removed") }
        }

        // Flags accumulate across a file's recent history, so the disk decides
        // whether the file is there now.
        var info = stat()
        let exists = lstat(eventPath, &info) == 0
        if exists && info.st_mode & S_IFMT != S_IFREG { return }

        // Only a path that passed every filter above reaches getxattr(2).
        let lastUsedMs = exists && mayReadLastUsed ? lastUsedMilliseconds(eventPath) : nil
        if kinds.isEmpty && lastUsedMs == nil { return }

        var event: [String: Any] = ["event": "file", "path": filePath, "kinds": kinds, "exists": exists]
        if exists { addIdentity(info, to: &event) }
        if let lastUsedMs = lastUsedMs { event["lastUsedMs"] = lastUsedMs }
        CrateHelperMain.writeResponse(event)
    }

    // In-process getxattr(path, "com.apple.lastuseddate#PS", ..., XATTR_NOFOLLOW),
    // decoded by the one parser WatchOps already has for its 16-byte timespec.
    private static func lastUsedMilliseconds(_ filePath: String) -> Double? {
        let result = WatchOps.readLastUsedXattrs(paths: [filePath])
        return (result["timestamps"] as? [String: Any])?[filePath] as? Double
    }

    // MARK: - Scope

    // The path's components below `directory`: empty for the directory itself,
    // nil when the path is outside it.
    static func relativeComponents(_ filePath: String, in directory: String) -> [Substring]? {
        if filePath == directory { return [] }
        let prefix = directory.hasSuffix("/") ? directory : directory + "/"
        guard filePath.hasPrefix(prefix) else { return nil }
        return filePath.dropFirst(prefix.count).split(separator: "/")
    }

    // A path inside a default root, under the name the caller gave that root.
    private static func locateInRoots(_ eventPath: String) -> (path: String, depth: Int)? {
        for root in config.roots {
            guard let components = relativeComponents(eventPath, in: root.real) else { continue }
            let located = components.isEmpty ? root.given : root.given + "/" + components.joined(separator: "/")
            return (located, components.count)
        }
        return nil
    }

    // A file is admitted at most `maxDepth` folders below a default root, or when
    // it is exactly one of the enrolled working sources.
    private static func admittedPath(_ eventPath: String) -> String? {
        if let exact = config.exactByRealPath[eventPath] { return exact }
        guard let located = locateInRoots(eventPath),
              located.depth >= 1, located.depth <= config.maxDepth + 1 else { return nil }
        return located.path
    }

    // The chokidar `ignored` patterns in main.js (any dotfile or dot folder, such
    // as .DS_Store, and node_modules) plus Office's ~$ lock files.
    static func isIgnored(_ filePath: String) -> Bool {
        return filePath.contains("/.")
            || filePath.contains("node_modules")
            || (filePath as NSString).lastPathComponent.hasPrefix("~$")
    }
}
