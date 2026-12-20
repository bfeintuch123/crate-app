import Darwin
import Foundation

// Persistent NDJSON-over-stdio native macOS helper for Crate.
// Zero third-party dependencies — built solely on Apple system frameworks.
//
// Concurrency model:
//   - The main thread only reads stdin and routes requests.
//   - Light read-only ops run on a bounded concurrent queue (at most
//     `maxConcurrentReadOnlyOps` in flight) so a slow parse or a large open-file
//     inventory never delays a process check.
//   - Heavy parse ops (whole-document PSD / PDF / AI reads) run one at a time on
//     a serial queue, preserving the helper's previous peak memory.
//   - Mutating ops (clone_verified_file) and shutdown wait for every in-flight
//     op to finish first.
//   - Every response line is written under one lock, so concurrent responses
//     never interleave on stdout.
//   - On stdin EOF the helper drains in-flight work and exits 0, so the parent
//     never leaves a helper process behind.
//   - `fsevents_start` hands the process over to FsEventsOps, which streams file
//     events until `fsevents_stop` or stdin EOF. Crate uses a separate process for
//     it, so a stream never waits behind, or holds up, the ops above.

@main
struct CrateHelperMain {
    static let maxConcurrentReadOnlyOps = 4
    static let readOnlySlots = DispatchSemaphore(value: maxConcurrentReadOnlyOps)
    static let inFlight = DispatchGroup()
    static let readOnlyQueue = DispatchQueue(label: "crate-helper.read-only", attributes: .concurrent)
    static let heavyParseQueue = DispatchQueue(label: "crate-helper.heavy-parse")
    static let stdoutLock = NSLock()

    static let concurrentReadOnlyOps: Set<String> = [
        "ping",
        "list_fonts",
        "resolve_fonts",
        "running_apps",
        "open_files",
        "read_last_used_xattr",
        "md_item_attrs",
        "sha256_file",
    ]
    static let heavyParseOps: Set<String> = [
        "parse_psd",
        "extract_psd_embedded",
        "parse_pdf_ai",
    ]

    static func main() {
        // Ensure unbuffered line-by-line JSON responses on stdout.
        setvbuf(stdout, nil, _IOLBF, 0)

        while let line = readLine(strippingNewline: true) {
            if line.isEmpty { continue }
            guard let data = line.data(using: .utf8),
                  let req = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  let op = req["op"] as? String else {
                writeResponse(["id": NSNull(), "ok": false, "error": "invalid_request"])
                continue
            }
            let reqId: Any = req["id"] ?? NSNull()
            if op == "shutdown" {
                inFlight.wait()
                writeResponse(["id": reqId, "ok": true])
                exit(0)
            }

            if op == "fsevents_start" {
                // This process becomes a dedicated file watcher. `serve` owns stdin
                // from here and tears its stream down before its own exit(0).
                inFlight.wait()
                FsEventsOps.serve(startRequest: req)
            }

            if concurrentReadOnlyOps.contains(op) {
                readOnlySlots.wait()
                inFlight.enter()
                readOnlyQueue.async {
                    let response = CrateHelperMain.dispatch(op: op, req: req, reqId: reqId)
                    CrateHelperMain.writeResponse(response)
                    CrateHelperMain.readOnlySlots.signal()
                    CrateHelperMain.inFlight.leave()
                }
                continue
            }

            if heavyParseOps.contains(op) {
                inFlight.enter()
                heavyParseQueue.async {
                    let response = CrateHelperMain.dispatch(op: op, req: req, reqId: reqId)
                    CrateHelperMain.writeResponse(response)
                    CrateHelperMain.inFlight.leave()
                }
                continue
            }

            // Mutating or unknown ops run alone, after every in-flight op.
            inFlight.wait()
            let response = dispatch(op: op, req: req, reqId: reqId)
            writeResponse(response)
        }

        // stdin EOF: the parent closed the pipe. Drain, then exit cleanly.
        inFlight.wait()
        exit(0)
    }

    static func parsePositiveInt64(_ raw: Any) -> Int64? {
        guard let num = raw as? NSNumber else { return nil }
        if CFGetTypeID(num) == CFBooleanGetTypeID() { return nil }
        let dbl = num.doubleValue
        if !dbl.isFinite || dbl <= 0 || floor(dbl) != dbl || dbl > Double(Int64.max) {
            return nil
        }
        let val = num.int64Value
        return val > 0 ? val : nil
    }

    #if arch(arm64)
    static let compiledArch = "arm64"
    #elseif arch(x86_64)
    static let compiledArch = "x86_64"
    #else
    static let compiledArch = "unknown"
    #endif

    static func dispatch(op: String, req: [String: Any], reqId: Any) -> [String: Any] {
        switch op {
        case "ping":
            return [
                "id": reqId,
                "ok": true,
                "result": [
                    "version": 1,
                    "pid": Int(getpid()),
                    "arch": compiledArch,
                ],
            ]

        case "parse_psd":
            guard let filePath = req["filePath"] as? String else {
                return ["id": reqId, "ok": false, "error": "missing_file_path"]
            }
            let includeDigest = (req["includeDigest"] as? Bool) ?? false
            var maxFileBytes: Int64? = nil
            if let rawMax = req["maxFileBytes"], !(rawMax is NSNull) {
                guard let parsedMax = parsePositiveInt64(rawMax) else {
                    return ["id": reqId, "ok": false, "error": "invalid_max_file_bytes"]
                }
                maxFileBytes = parsedMax
            }
            do {
                let result = try PsdParser.parse(
                    filePath: filePath,
                    includeDigest: includeDigest,
                    maxFileBytes: maxFileBytes,
                    includeEmbeddedDigests: (req["includeEmbeddedDigests"] as? Bool) ?? false
                )
                return ["id": reqId, "ok": true, "result": result]
            } catch let err as HelperError {
                return ["id": reqId, "ok": false, "error": err.code]
            } catch {
                return ["id": reqId, "ok": false, "error": "psd_parse_failed"]
            }

        case "extract_psd_embedded":
            do {
                let result = try PsdParser.extractEmbedded(req)
                return ["id": reqId, "ok": true, "result": result]
            } catch let err as HelperError {
                return ["id": reqId, "ok": false, "error": err.code]
            } catch {
                return ["id": reqId, "ok": false, "error": "psd_extract_failed"]
            }

        case "parse_pdf_ai":
            guard let filePath = req["filePath"] as? String else {
                return ["id": reqId, "ok": false, "error": "missing_file_path"]
            }
            let includeDigest = (req["includeDigest"] as? Bool) ?? false
            let decompressStreams = (req["decompressStreams"] as? Bool) ?? true
            var maxFileBytes: Int64? = nil
            if let rawMax = req["maxFileBytes"], !(rawMax is NSNull) {
                guard let parsedMax = parsePositiveInt64(rawMax) else {
                    return ["id": reqId, "ok": false, "error": "invalid_max_file_bytes"]
                }
                maxFileBytes = parsedMax
            }
            do {
                let result = try PdfAiParser.parse(
                    filePath: filePath,
                    includeDigest: includeDigest,
                    decompressStreams: decompressStreams,
                    maxFileBytes: maxFileBytes
                )
                return ["id": reqId, "ok": true, "result": result]
            } catch let err as HelperError {
                return ["id": reqId, "ok": false, "error": err.code]
            } catch {
                return ["id": reqId, "ok": false, "error": "pdf_ai_parse_failed"]
            }

        case "sha256_file":
            guard let filePath = req["filePath"] as? String else {
                return ["id": reqId, "ok": false, "error": "missing_file_path"]
            }
            do {
                let result = try PackageOps.sha256File(filePath: filePath)
                return ["id": reqId, "ok": true, "result": result]
            } catch let err as HelperError {
                return ["id": reqId, "ok": false, "error": err.code]
            } catch {
                return ["id": reqId, "ok": false, "error": "sha256_failed"]
            }

        case "clone_verified_file":
            do {
                let result = try PackageOps.cloneVerifiedFile(req: req)
                return ["id": reqId, "ok": true, "result": result]
            } catch let err as HelperError {
                return ["id": reqId, "ok": false, "error": err.code]
            } catch {
                return ["id": reqId, "ok": false, "error": "clone_failed"]
            }

        case "list_fonts", "resolve_fonts":
            do {
                let result: [String: Any]
                if op == "list_fonts" {
                    result = try FontOps.listFonts()
                } else if let names = req["names"] as? [String] {
                    result = try FontOps.resolveFonts(names)
                } else {
                    return ["id": reqId, "ok": false, "error": "invalid_font_request"]
                }
                return ["id": reqId, "ok": true, "result": result]
            } catch {
                return ["id": reqId, "ok": false, "error": "font_registry_failed"]
            }

        case "running_apps":
            let keywords = (req["keywords"] as? [String]) ?? []
            let caseSensitive = (req["caseSensitive"] as? Bool) ?? false
            do {
                let apps = try WatchOps.runningApps(keywords: keywords, caseSensitive: caseSensitive)
                return ["id": reqId, "ok": true, "result": ["apps": apps]]
            } catch let err as HelperError {
                return ["id": reqId, "ok": false, "error": err.code]
            } catch {
                return ["id": reqId, "ok": false, "error": "running_apps_failed"]
            }

        case "open_files":
            let rawPids = (req["pids"] as? [NSNumber]) ?? []
            let pids = rawPids.map { Int32($0.int32Value) }.filter { $0 > 0 }
            let extensions = Set(((req["extensions"] as? [String]) ?? []).map { $0.lowercased() })
            let allowedPrefixes = ((req["allowedPrefixes"] as? [String]) ?? []).filter { $0.hasPrefix("/") }
            let excludedSubstrings = ((req["excludedSubstrings"] as? [String]) ?? []).filter { !$0.isEmpty }
            let openResult = WatchOps.openFiles(
                pids: pids,
                extensions: extensions,
                allowedPrefixes: allowedPrefixes,
                excludedSubstrings: excludedSubstrings
            )
            return ["id": reqId, "ok": true, "result": openResult]

        case "read_last_used_xattr":
            let paths = (req["paths"] as? [String]) ?? []
            let xattrResult = WatchOps.readLastUsedXattrs(paths: paths)
            return ["id": reqId, "ok": true, "result": xattrResult]

        case "md_item_attrs":
            guard let paths = req["paths"] as? [String],
                  let attributes = req["attributes"] as? [String] else {
                return ["id": reqId, "ok": false, "error": "invalid_md_item_request"]
            }
            do {
                let mdResult = try WatchOps.mdItemAttributes(paths: paths, attributes: attributes)
                return ["id": reqId, "ok": true, "result": mdResult]
            } catch let err as HelperError {
                return ["id": reqId, "ok": false, "error": err.code]
            } catch {
                return ["id": reqId, "ok": false, "error": "md_item_attrs_failed"]
            }

        default:
            return ["id": reqId, "ok": false, "error": "unknown_op"]
        }
    }

    static func writeResponse(_ obj: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: obj),
              var str = String(data: data, encoding: .utf8) else {
            writeLine("{\"id\":null,\"ok\":false,\"error\":\"encode_failed\"}\n")
            return
        }
        str.append("\n")
        writeLine(str)
    }

    // One lock for every response line: concurrent workers never interleave bytes.
    static func writeLine(_ line: String) {
        stdoutLock.lock()
        fputs(line, stdout)
        fflush(stdout)
        stdoutLock.unlock()
    }
}

struct HelperError: Error {
    let code: String
    init(_ code: String) { self.code = code }
}
