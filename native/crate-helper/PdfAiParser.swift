import Darwin
import Foundation
import zlib

// Fast native PDF / Adobe Illustrator (.ai) / InDesign (.indd) linked-asset extractor.
// Combines:
//   1. Streaming raw-byte path scan (matching Crate's exact linked-asset grammar)
//   2. XMP metadata packet extraction (<stRef:filePath>, LinkResourceURI="...")
//   3. Selective FlateDecode PDF stream decompression (skipping /Subtype /Image
//      pixel streams), recovering compressed Illustrator links even when
//      Illustrator is closed!

enum PdfAiParser {
    private static let maxFileBytes: Int64 = 256 * 1024 * 1024
    private static let maxSingleStreamOut = 8 * 1024 * 1024
    private static let maxTotalInflatedOut = 64 * 1024 * 1024
    private static let maxStreamsToInflate = 512
    private static let maxReferenceCount = 10_000
    private static let maxReferenceBytes = 16 * 1024 * 1024

    // Exact base Quick Package AI supported extensions (matches parsers/ai.js).
    // Excludes web-font (.woff2/.woff), installable-font, and video extensions.
    private static let allowedExtensions: Set<String> = [
        "jpg", "jpeg", "png", "gif", "webp", "svg", "pdf", "eps", "ai", "psd", "psb",
        "tiff", "tif", "afdesign", "afphoto", "afpub", "indd", "idml", "sketch", "fig",
    ]
    private static let maxPathLength = 4096

    // Random access for the lexical scanner. Keep absolute offsets across page
    // boundaries, including in comments, strings and stream dictionaries.
    private final class Reader {
        let fd: Int32
        let count: Int
        private var page = Data()
        private var start = 0
        private(set) var failed = false

        init(_ fd: Int32, _ count: Int) {
            self.fd = fd
            self.count = count
        }

        func read(_ offset: Int, _ length: Int) throws -> Data {
            guard offset >= 0, length >= 0, offset <= count, length <= count - offset else {
                throw HelperError("pdf_ai_read_failed")
            }
            var data = Data(count: length)
            try data.withUnsafeMutableBytes { (raw: UnsafeMutableRawBufferPointer) in
                var done = 0
                while done < length {
                    let size = Darwin.pread(fd, raw.baseAddress!.advanced(by: done), length - done, off_t(offset + done))
                    if size < 0 && errno == EINTR { continue }
                    guard size > 0 else { throw HelperError("pdf_ai_read_failed") }
                    done += size
                }
            }
            return data
        }

        subscript(index: Int) -> UInt8 {
            if index < start || index >= start + page.count {
                guard !failed, index >= 0, index < count else { failed = true; return 0 }
                start = index
                do { page = try read(index, min(65536, count - index)) }
                catch { failed = true; page = Data(); return 0 }
            }
            return page[index - start]
        }
    }

    private static func checkSource(_ fd: Int32, _ path: String, _ opened: stat) throws {
        func same(_ s: stat) -> Bool {
            (s.st_mode & S_IFMT) == S_IFREG && s.st_dev == opened.st_dev &&
            s.st_ino == opened.st_ino && s.st_size == opened.st_size &&
            s.st_mtimespec.tv_sec == opened.st_mtimespec.tv_sec &&
            s.st_mtimespec.tv_nsec == opened.st_mtimespec.tv_nsec &&
            s.st_ctimespec.tv_sec == opened.st_ctimespec.tv_sec &&
            s.st_ctimespec.tv_nsec == opened.st_ctimespec.tv_nsec
        }
        var pinned = stat(), live = stat()
        guard fstat(fd, &pinned) == 0, lstat(path, &live) == 0, same(pinned), same(live) else {
            throw HelperError("asset_baseline_source_changed")
        }
    }

    // Match the PSD receipt and preserve nanoseconds across JSON. Size stays numeric.
    private static func nanos(_ time: timespec) throws -> String {
        let (seconds, overflow) = Int64(time.tv_sec).multipliedReportingOverflow(by: 1_000_000_000)
        let (ns, carry) = seconds.addingReportingOverflow(Int64(time.tv_nsec))
        if overflow || carry { throw HelperError("pdf_ai_stat_failed") }
        return String(ns)
    }

    static func parse(
        filePath: String,
        includeDigest: Bool,
        decompressStreams: Bool,
        maxFileBytes: Int64? = nil
    ) throws -> [String: Any] {
        let fd = Darwin.open(filePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        if fd < 0 {
            if errno == ELOOP { throw HelperError("pdf_ai_symlink") }
            throw HelperError("pdf_ai_open_failed")
        }
        defer { Darwin.close(fd) }

        var st = stat()
        if fstat(fd, &st) != 0 { throw HelperError("pdf_ai_stat_failed") }
        if (st.st_mode & S_IFMT) != S_IFREG { throw HelperError("pdf_ai_not_file") }
        let fileSize = Int64(st.st_size)
        let effectiveMaxFileBytes = maxFileBytes.map { min($0, Self.maxFileBytes) } ?? Self.maxFileBytes
        if fileSize > effectiveMaxFileBytes { throw HelperError("pdf_ai_too_large") }

        try checkSource(fd, filePath, st)
        do {
            let reader = Reader(fd, Int(fileSize))
            let result = try scan(filePath, reader, st, includeDigest, decompressStreams)
            try checkSource(fd, filePath, st)
            return result
        } catch {
            try checkSource(fd, filePath, st)
            throw error
        }
    }

    private static func scan(_ filePath: String, _ reader: Reader, _ st: stat,
                             _ includeDigest: Bool, _ decompressStreams: Bool) throws -> [String: Any] {
        let fileSize = Int64(st.st_size)
        var rawPaths = Set<String>()
        var foundOrder: [String] = []
        var foundSet = Set<String>()
        var chargedReferenceCount = 0
        var chargedReferenceBytes = 0
        var compressedStreamsScanned = 0
        var compressedHits = 0
        var issues: [String] = []

        func recordPath(_ raw: String, chargeRepeats: Bool, fromCompressed: Bool = false) throws {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, trimmed != filePath else { return }
            let byteCount = trimmed.utf8.count
            guard byteCount <= maxPathLength else { return }
            let isNew = !foundSet.contains(trimmed)
            // A first raw occurrence replaces any prior XMP/inflated charge.
            if isNew || (chargeRepeats && rawPaths.contains(trimmed)) {
                chargedReferenceCount += 1
                chargedReferenceBytes += byteCount
                if chargedReferenceCount > maxReferenceCount || chargedReferenceBytes > maxReferenceBytes {
                    throw HelperError("pdf_ai_reference_limit")
                }
            }
            if chargeRepeats { rawPaths.insert(trimmed) }
            if isNew {
                foundSet.insert(trimmed)
                foundOrder.append(trimmed)
                if fromCompressed { compressedHits += 1 }
            }
        }

        // Only skip payloads whose boundaries the PDF scanner validated.
        var images: [Range<Int>] = []
        if decompressStreams {
            try scanFlateDecodeStreams(bytes: reader, images: &images, streamsScanned: &compressedStreamsScanned,
                                       issues: &issues) { inflated, objectStream in
                try inflated.withUnsafeBytes { ibuf in
                    let ib = ibuf.bindMemory(to: UInt8.self)
                    func compressed(_ path: String) throws {
                        try recordPath(path, chargeRepeats: false, fromCompressed: true)
                    }
                    try scanRawPaths(bytes: ib, onMatch: compressed)
                    try scanXmpAndUris(bytes: ib, onMatch: compressed)
                    if objectStream { try scanFileSpecs(inflated, onMatch: compressed) }
                }
            }
            if reader.failed { throw HelperError("pdf_ai_read_failed") }
        }

        // A match belongs to the window containing its start. Look ahead for
        // the entire path plus tag and extension terminator, without charging
        // overlapping bytes twice. Keep nested /Users/ segments across cuts.
        var cursor = 0
        for image in images + [reader.count..<reader.count] {
            var inPath = false, afterSeparator = false
            while cursor < image.lowerBound {
                let owned = min(2 * 1024 * 1024, image.lowerBound - cursor)
                let window = try reader.read(cursor, min(owned + 8192, image.lowerBound - cursor))
                try window.withUnsafeBytes { raw in
                    let bytes = raw.bindMemory(to: UInt8.self)
                    inPath = try scanRawPaths(bytes: bytes, owned: owned, continuing: inPath, afterSeparator: afterSeparator) {
                        try recordPath($0, chargeRepeats: true)
                    }
                    afterSeparator = isSegmentBoundarySeparator(bytes[owned - 1])
                    try scanXmpAndUris(bytes: bytes, owned: owned) { try recordPath($0, chargeRepeats: false) }
                }
                cursor += owned
            }
            cursor = image.upperBound
        }

        var result: [String: Any] = [
            "paths": foundOrder,
            "compressedStreamsScanned": compressedStreamsScanned,
            "compressedHits": compressedHits,
            "incomplete": !issues.isEmpty,
            "issues": issues,
            "sourceIdentity": [
                "dev": String(st.st_dev),
                "ino": String(st.st_ino),
                "size": fileSize,
                "mtimeNs": try nanos(st.st_mtimespec),
                "ctimeNs": try nanos(st.st_ctimespec),
            ],
        ]
        if includeDigest {
            result["sourceDigest"] = try PackageOps.computeSha256FromFd(fd: reader.fd, fileSize: fileSize)
        }
        return result
    }

    @inline(__always)
    private static func isDelimiter(_ b: UInt8) -> Bool {
        // Exact base 00c5e92 delimiter set: \x00-\x1f, '"', '\'', \x7f, '<', '>', '|', '*', '?'
        return b < 0x20 || b == 0x22 || b == 0x27 || b == 0x7F
            || b == 0x3C || b == 0x3E || b == 0x7C || b == 0x2A || b == 0x3F
    }

    @inline(__always)
    private static func isAsciiAlnum(_ b: UInt8) -> Bool {
        return (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5A) || (b >= 0x61 && b <= 0x7A)
    }

    @inline(__always)
    private static func isSegmentBoundarySeparator(_ b: UInt8) -> Bool {
        // Exclude ')' and ']' so folder paths like `/Users/me/Archive (old)/Users/jo/a.png`
        // stay intact; adjacent PDF strings `(/Users/a.png)(/Users/b.png)` still split on '('.
        return b == 0x20 || b == 0x09 || b == 0x2C || b == 0x3B
            || b == 0x28 || b == 0x5B
    }

    @inline(__always)
    private static func matchUsersOrVolumesPrefix(_ bytes: UnsafeBufferPointer<UInt8>, _ idx: Int, _ limit: Int) -> Int {
        guard bytes[idx] == 0x2F else { return 0 }
        if idx + 7 <= limit
            && (bytes[idx + 1] == 0x55 || bytes[idx + 1] == 0x75)
            && (bytes[idx + 2] == 0x73 || bytes[idx + 2] == 0x53)
            && (bytes[idx + 3] == 0x65 || bytes[idx + 3] == 0x45)
            && (bytes[idx + 4] == 0x72 || bytes[idx + 4] == 0x52)
            && (bytes[idx + 5] == 0x73 || bytes[idx + 5] == 0x53)
            && bytes[idx + 6] == 0x2F {
            return 7
        }
        if idx + 9 <= limit
            && (bytes[idx + 1] == 0x56 || bytes[idx + 1] == 0x76)
            && (bytes[idx + 2] == 0x6F || bytes[idx + 2] == 0x4F)
            && (bytes[idx + 3] == 0x6C || bytes[idx + 3] == 0x4C)
            && (bytes[idx + 4] == 0x75 || bytes[idx + 4] == 0x55)
            && (bytes[idx + 5] == 0x6D || bytes[idx + 5] == 0x4D)
            && (bytes[idx + 6] == 0x65 || bytes[idx + 6] == 0x45)
            && (bytes[idx + 7] == 0x73 || bytes[idx + 7] == 0x53)
            && bytes[idx + 8] == 0x2F {
            return 9
        }
        return 0
    }

    // Strictly O(N) byte scanner matching parsers/ai.js's scanQuickAiRawPaths identically:
    // maximal delimiter-free runs -> streaming /Users/ & /Volumes/ segments (preserving nested
    // /Volumes/<disk>/Users/...) -> backwards scan for LAST whole supported extension.
    @discardableResult
    private static func scanRawPaths(bytes: UnsafeBufferPointer<UInt8>, owned: Int = Int.max,
                                     continuing: Bool = false, afterSeparator: Bool = false,
                                     onMatch: (String) throws -> Void) throws -> Bool {
        let n = bytes.count
        var carry = false

        func processSegment(segStart: Int, prefixLen: Int, segEnd: Int) throws {
            let cappedEnd = min(segEnd, segStart + maxPathLength)
            if cappedEnd <= segStart + prefixLen { return }

            var pos = cappedEnd - 1
            while pos >= segStart + prefixLen {
                if bytes[pos] == 0x2E { // '.'
                    let extStart = pos + 1
                    var extEnd = extStart
                    while extEnd < segEnd && extEnd - extStart <= 9 && isAsciiAlnum(bytes[extEnd]) {
                        extEnd += 1
                    }
                    if extEnd > extStart && extEnd <= cappedEnd && extEnd - extStart <= 8 {
                        if extEnd < segEnd && isAsciiAlnum(bytes[extEnd]) {
                            pos -= 1
                            continue
                        }
                        var extStr = ""
                        extStr.reserveCapacity(extEnd - extStart)
                        for k in extStart..<extEnd {
                            let c = bytes[k]
                            let lc = (c >= 0x41 && c <= 0x5A) ? (c + 32) : c
                            extStr.append(Character(UnicodeScalar(lc)))
                        }
                        if allowedExtensions.contains(extStr) {
                            let slice = UnsafeBufferPointer(rebasing: bytes[segStart..<extEnd])
                            // Decode lossily with U+FFFD to match Node Buffer.toString('utf8')
                            // so non-UTF-8 bytes (e.g. MacRoman) are never silently dropped.
                            try onMatch(String(decoding: slice, as: UTF8.self))
                            break
                        }
                    }
                }
                pos -= 1
            }
        }

        var i = 0
        while i < min(n, owned) {
            while i < n && isDelimiter(bytes[i]) { i += 1 }
            let runStart = i
            while i < n && !isDelimiter(bytes[i]) { i += 1 }
            let runEnd = i
            if runStart >= owned { break }

            // An existing segment can span an arbitrarily long delimiter-free
            // run. Carry only its presence, since its start was already scanned.
            var hasCurrent = continuing && runStart == 0
            var curStart = -1
            var curPrefixLen = 0
            var p = runStart
            while p < runEnd - 7 {
                let prefixLen = matchUsersOrVolumesPrefix(bytes, p, runEnd)
                let separated = p == 0 ? afterSeparator : isSegmentBoundarySeparator(bytes[p - 1])
                if prefixLen > 0 && (!hasCurrent || separated) {
                    if curStart >= 0 {
                        try processSegment(segStart: curStart, prefixLen: curPrefixLen, segEnd: p)
                    }
                    // A separator in the lookahead ends this segment but the
                    // next window owns the following path.
                    if p >= owned { curStart = -1; break }
                    hasCurrent = true
                    curStart = p
                    curPrefixLen = prefixLen
                    p += prefixLen
                } else {
                    p += 1
                }
            }
            if runEnd >= owned { carry = hasCurrent }
            if curStart >= 0 {
                try processSegment(segStart: curStart, prefixLen: curPrefixLen, segEnd: runEnd)
            }
        }
        return carry
    }

    // Extract XMP <stRef:filePath>...</stRef:filePath> and LinkResourceURI="..." values.
    private static func scanXmpAndUris(bytes: UnsafeBufferPointer<UInt8>, owned: Int = Int.max, onMatch: (String) throws -> Void) rethrows {
        let markers: [[UInt8]] = [
            Array("stRef:filePath>".utf8),
            Array("stRef:filePath=\"".utf8),
            Array("LinkResourceURI=\"".utf8),
        ]
        let n = bytes.count
        for (idx, marker) in markers.enumerated() {
            let mLen = marker.count
            guard n > mLen + 4 else { continue }
            var i = 0
            while i < owned && i <= n - mLen {
                if bytes[i] == marker[0] {
                    var eq = true
                    for j in 1..<mLen {
                        if bytes[i + j] != marker[j] { eq = false; break }
                    }
                    if eq {
                        let start = i + mLen
                        let stopByte: UInt8 = (idx == 0) ? 0x3C : 0x22 // '<' or '"'
                        var end = start
                        let limit = min(n, start + maxPathLength + 1)
                        while end < limit && bytes[end] != stopByte { end += 1 }
                        if end > start && end < limit {
                            let slice = UnsafeBufferPointer(rebasing: bytes[start..<end])
                            var val = String(decoding: slice, as: UTF8.self)
                            val = decodeXmlEntities(val)
                            if let local = normalizeLocalPathOrFileUri(val) {
                                try onMatch(local)
                            }
                        }
                        i = end + 1
                        continue
                    }
                }
                i += 1
            }
        }
    }

    private static func decodeXmlEntities(_ s: String) -> String {
        if !s.contains("&") { return s }
        var out = ""
        out.reserveCapacity(s.count)
        let chars = Array(s)
        var i = 0
        while i < chars.count {
            if chars[i] == "&" {
                var semi = i + 1
                let limit = min(chars.count, i + 12)
                while semi < limit && chars[semi] != ";" { semi += 1 }
                if semi < limit && chars[semi] == ";" {
                    let entity = String(chars[(i + 1)..<semi])
                    var replacement: String? = nil
                    switch entity.lowercased() {
                    case "amp": replacement = "&"
                    case "quot": replacement = "\""
                    case "apos": replacement = "'"
                    case "lt": replacement = "<"
                    case "gt": replacement = ">"
                    default:
                        if entity.hasPrefix("#") {
                            let body = entity.dropFirst(1)
                            let scalarVal: UInt32?
                            if body.hasPrefix("x") || body.hasPrefix("X") {
                                scalarVal = UInt32(body.dropFirst(1), radix: 16)
                            } else {
                                scalarVal = UInt32(body, radix: 10)
                            }
                            if let v = scalarVal, v > 0, v <= 0x10FFFF, !(v >= 0xD800 && v <= 0xDFFF),
                               let scalar = UnicodeScalar(v) {
                                replacement = String(scalar)
                            }
                        }
                    }
                    if let r = replacement {
                        out.append(r)
                        i = semi + 1
                        continue
                    }
                }
            }
            out.append(chars[i])
            i += 1
        }
        return out
    }

    private static func isSupportedPathExtension(_ path: String) -> Bool {
        guard path.utf8.count <= maxPathLength else { return false }
        guard let dot = path.lastIndex(of: ".") else { return false }
        if let slash = path.lastIndex(of: "/"), dot <= slash { return false }
        let ext = String(path[path.index(after: dot)...]).lowercased()
        return allowedExtensions.contains(ext)
    }

    private static func normalizeLocalPathOrFileUri(_ raw: String) -> String? {
        var path = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while path.hasSuffix("\0") { path.removeLast() }
        if path.isEmpty || path.unicodeScalars.contains(where: { $0.value < 0x20 }) { return nil }
        if path.lowercased().hasPrefix("file:") {
            var rest = String(path.dropFirst(5))
            var hasEmptyAuthority = false
            if rest.hasPrefix("//") {
                let afterAuthorityStart = rest.index(rest.startIndex, offsetBy: 2)
                guard let slashIdx = rest[afterAuthorityStart...].firstIndex(of: "/") else { return nil }
                let host = String(rest[afterAuthorityStart..<slashIdx])
                if !host.isEmpty && host.lowercased() != "localhost" { return nil }
                hasEmptyAuthority = host.isEmpty
                rest = String(rest[slashIdx...])
            }
            guard rest.hasPrefix("/") else { return nil }
            if hasEmptyAuthority && rest.hasPrefix("//") && !rest.hasPrefix("///") {
                rest = String(rest.dropFirst(1))
            }
            let decoded = rest.removingPercentEncoding ?? rest
            if decoded.count <= 1 || !decoded.hasPrefix("/") || decoded.hasPrefix("//") ||
                decoded.unicodeScalars.contains(where: { $0.value < 0x20 }) {
                return nil
            }
            path = decoded
        }
        guard (path.hasPrefix("/Users/") || path.hasPrefix("/Volumes/")),
              isSupportedPathExtension(path) else {
            return nil
        }
        return path
    }

    private static func white(_ b: UInt8) -> Bool {
        b == 0 || b == 9 || b == 10 || b == 12 || b == 13 || b == 32
    }

    // Tokenize bounded structural reads only. Never search inside a PDF string
    // for keys, references or an object header.
    private struct Cursor {
        let data: Data
        var pos = 0

        mutating func skip() {
            while pos < data.count {
                if white(data[pos]) { pos += 1 }
                else if data[pos] == 37 {
                    while pos < data.count && data[pos] != 10 && data[pos] != 13 { pos += 1 }
                } else { break }
            }
        }

        mutating func token() -> String? {
            skip()
            guard pos < data.count else { return nil }
            let start = pos
            let b = data[pos]
            pos += 1
            if b == 60 || b == 62 {
                if pos < data.count && data[pos] == b { pos += 1 }
                else if b == 60 {
                    while pos < data.count && data[pos] != 62 { pos += 1 }
                    if pos < data.count { pos += 1 }
                    return "<>"
                }
            } else if b == 40 {
                var depth = 1
                while pos < data.count && depth > 0 {
                    let c = data[pos]
                    pos += 1
                    if c == 92 && pos < data.count { pos += 1 }
                    else if c == 40 { depth += 1 }
                    else if c == 41 { depth -= 1 }
                }
                return "()"
            } else if b != 91 && b != 93 && b != 41 {
                while pos < data.count {
                    let c = data[pos]
                    if white(c) || c == 37 || c == 40 || c == 41 || c == 47 ||
                        c == 60 || c == 62 || c == 91 || c == 93 { break }
                    pos += 1
                }
            }
            guard pos - start <= 64 else { return "" }
            return String(decoding: data[start..<pos], as: UTF8.self)
        }

        mutating func number() -> Int? {
            guard let t = token(), let value = Int(t), (0...Int(Int32.max)).contains(value) else { return nil }
            return value
        }

        // Only top-level keys count. DecodeParms is the sole nested dictionary
        // whose contents affect cross-reference row decoding.
        mutating func dictionary() -> [String: [String]]? {
            guard token() == "<<" else { return nil }
            var fields: [String: [String]] = [:]
            let start = pos
            var depth = 1
            var key = ""
            var parameters = false
            while pos - start <= 65536, let t = token() {
                if t == "<<" {
                    if depth == 1 { parameters = key == "/DecodeParms" }
                    depth += 1
                } else if t == ">>" {
                    depth -= 1
                    if depth == 0 { return fields }
                    if depth == 1 { key = ""; parameters = false }
                } else if depth == 1 || (depth == 2 && parameters) {
                    // /XRefStm must be a scalar offset even for a one-element array.
                    if depth == 1 && key == "/XRefStm" && t == "[" { return nil }
                    if t == "[" || t == "]" { continue }
                    if t.hasPrefix("/") && !(["/Type", "/Filter"].contains(key) && fields[key]?.isEmpty == true) {
                        key = t
                        fields[key] = []
                    } else if !key.isEmpty {
                        fields[key, default: []].append(t)
                    }
                }
            }
            return nil
        }
    }

    private static func scanFileSpecs(_ data: Data, onMatch: (String) throws -> Void) throws {
        var cursor = Cursor(data: data)
        while let key = cursor.token() {
            guard key == "/F" || key == "/UF" else { continue }
            cursor.skip()
            let start = cursor.pos
            guard let token = cursor.token(), token == "()" || token == "<>",
                  cursor.pos - start <= maxPathLength * 8 + 10, cursor.pos >= start + 2 else { continue }
            let end = cursor.pos - 1
            var decoded: [UInt8] = []
            var i = start + 1
            if token == "<>" {
                guard data[end] == 62 else { continue }
                var high: UInt8?
                while i < end {
                    let b = data[i]
                    i += 1
                    if white(b) { continue }
                    let digit: UInt8
                    switch b {
                    case 48...57: digit = b - 48
                    case 65...70: digit = b - 55
                    case 97...102: digit = b - 87
                    default: decoded.removeAll(); high = nil; i = end; continue
                    }
                    if let h = high { decoded.append(h * 16 + digit); high = nil }
                    else { high = digit }
                }
                if let h = high { decoded.append(h * 16) }
            } else {
                guard data[end] == 41 else { continue }
                while i < end {
                    var b = data[i]
                    i += 1
                    if b == 92 && i < end {
                        b = data[i]
                        i += 1
                        switch b {
                        case 48...55:
                            var value = Int(b - 48)
                            for _ in 0..<2 {
                                guard i < end && (48...55).contains(data[i]) else { break }
                                value = value * 8 + Int(data[i] - 48)
                                i += 1
                            }
                            b = UInt8(truncatingIfNeeded: value)
                        case 10: continue
                        case 13:
                            if i < end && data[i] == 10 { i += 1 }
                            continue
                        case 110: b = 10
                        case 114: b = 13
                        case 116: b = 9
                        case 98: b = 8
                        case 102: b = 12
                        default: break
                        }
                    }
                    decoded.append(b)
                }
            }
            let name = decoded.starts(with: [254, 255])
                ? String(bytes: decoded.dropFirst(2), encoding: .utf16BigEndian)
                : String(bytes: decoded, encoding: .utf8)
            if let name = name, let path = normalizeLocalPathOrFileUri(name) { try onMatch(path) }
        }
    }

    private struct XRef {
        // Free and compressed entries also shadow older revisions.
        var entries: [Int: (kind: Int, value: Int, generation: Int)] = [:]
        var sections = Set<Int>()
        var containers = Set<Int>()

        func length(_ id: Int, _ gen: Int, _ reader: Reader) throws -> Int? {
            guard let entry = entries[id], entry.kind == 1, entry.generation == gen else { return nil }
            var c = Cursor(data: try reader.read(entry.value, min(256, reader.count - entry.value)))
            guard c.number() == id, c.number() == gen, c.token() == "obj",
                  let length = c.number(), c.token() == "endobj" else { return nil }
            return length
        }
    }

    private static func decodeRows(_ input: Data, width: Int, rows: Int, predictor: Int) -> Data? {
        if predictor == 1 { return input.count == rows * width ? input : nil }
        guard (10...15).contains(predictor), input.count == rows * (width + 1) else { return nil }
        var out = Data(count: rows * width)
        for row in 0..<rows {
            let start = row * (width + 1)
            let filter = input[start]
            for column in 0..<width {
                let at = row * width + column
                let left = column == 0 ? 0 : Int(out[at - 1])
                let up = row == 0 ? 0 : Int(out[at - width])
                let corner = column == 0 || row == 0 ? 0 : Int(out[at - width - 1])
                let delta: Int
                switch filter {
                case 0: delta = 0
                case 1: delta = left
                case 2: delta = up
                case 3: delta = (left + up) / 2
                case 4:
                    let p = left + up - corner
                    let a = abs(p - left), b = abs(p - up), c = abs(p - corner)
                    delta = a <= b && a <= c ? left : (b <= c ? up : corner)
                default: return nil
                }
                out[at] = input[start + column + 1] &+ UInt8(delta)
            }
        }
        return out
    }

    private static func readXRef(_ reader: Reader, attempts: inout Int, total: inout Int,
                                 issues: inout [String]) throws -> XRef? {
        let tail = try reader.read(max(0, reader.count - 65536), min(reader.count, 65536))
        guard let marker = tail.range(of: Data("startxref".utf8), options: .backwards) else { return nil }
        var footer = Cursor(data: tail, pos: marker.upperBound)
        guard let first = footer.number() else { return nil }
        var index = XRef()
        var remaining = 100_000
        func section(_ offset: Int) throws -> Cursor? {
            guard offset >= 0, offset < reader.count else { return nil }
            guard index.sections.insert(offset).inserted else { issues.append("xref-cycle"); return nil }
            guard index.sections.count <= 16 else { issues.append("xref-section-limit"); return nil }
            return Cursor(data: try reader.read(offset, min(65536, reader.count - offset)))
        }
        var next: Int? = first
        while let offset = next {
            guard var c = try section(offset) else { return nil }
            var trailer: [String: [String]]?
            var streamOffset: Int? = offset
            var free: [Int: (kind: Int, value: Int, generation: Int)] = [:]
            if c.token() == "xref" {
                // Classic entries are 20 bytes, plus bounded subsection headers.
                let headerEnd = c.pos
                c = Cursor(data: try reader.read(offset, min(4 * 1024 * 1024, reader.count - offset)), pos: headerEnd)
                while true {
                    guard let token = c.token() else { return nil }
                    if token == "trailer" { break }
                    guard let base = Int(token), (0...Int(Int32.max)).contains(base),
                          let count = c.number(), count > 0 else { return nil }
                    guard count <= remaining else { issues.append("xref-entry-limit"); return nil }
                    remaining -= count
                    for id in base..<(base + count) {
                        guard let position = c.number(), let gen = c.number(), let flag = c.token(),
                              flag == "f" || (flag == "n" && position < reader.count) else { return nil }
                        // A hybrid stream can replace this revision's free placeholders,
                        // but never a newer entry or an in-use classic entry.
                        if index.entries[id] == nil {
                            if flag == "n" { index.entries[id] = (1, position, gen) }
                            else { free[id] = (0, position, gen) }
                        }
                    }
                }
                guard let fields = c.dictionary() else { return nil }
                trailer = fields
                streamOffset = nil
                if let supplement = fields["/XRefStm"] {
                    guard supplement.count == 1, let target = Int(supplement[0]),
                          let header = try section(target) else { return nil }
                    streamOffset = target
                    c = header
                }
            }
            if let streamOffset = streamOffset {
                c.pos = 0
                guard c.number() != nil, c.number() != nil, c.token() == "obj",
                      let dict = c.dictionary(), dict["/Type"] == ["/XRef"], c.token() == "stream" else { return nil }
                // Only a standalone stream supplies /Prev. Hybrid revisions
                // follow the classic trailer after merging both sections.
                if trailer == nil { trailer = dict }
                func numbers(_ key: String) -> [Int]? {
                    guard let list = dict[key] else { return nil }
                    let values = list.compactMap { Int($0) }
                    guard values.count == list.count, values.allSatisfy({ (0...Int(Int32.max)).contains($0) }) else { return nil }
                    return values
                }
                guard let widths = numbers("/W"), widths.count == 3, widths.allSatisfy({ $0 <= 8 }),
                      let size = numbers("/Size")?.first, let length = numbers("/Length")?.first,
                      length <= 16 * 1024 * 1024 else { return nil }
                let width = widths.reduce(0, +)
                let ranges = dict["/Index"] == nil ? [0, size] : (numbers("/Index") ?? [])
                guard width > 0, !ranges.isEmpty, ranges.count % 2 == 0 else { return nil }
                var rows = 0
                for i in stride(from: 0, to: ranges.count, by: 2) {
                    rows += ranges[i + 1]
                    guard rows <= remaining else { issues.append("xref-entry-limit"); return nil }
                }
                remaining -= rows
                if c.pos < c.data.count && c.data[c.pos] == 13 { c.pos += 1 }
                guard c.pos < c.data.count, c.data[c.pos] == 10 else { return nil }
                let start = streamOffset + c.pos + 1
                guard length <= reader.count - start else { return nil }
                var end = Cursor(data: try reader.read(start + length, min(32, reader.count - start - length)))
                guard end.token() == "endstream" else { return nil }
                let input: Data
                if dict["/Filter"] == ["/FlateDecode"] {
                    guard attempts < maxStreamsToInflate, total < maxTotalInflatedOut else { return nil }
                    attempts += 1
                    let result = try inflateZlibBounded(reader, start, length, min(maxSingleStreamOut, maxTotalInflatedOut - total))
                    total += result.produced
                    guard let decoded = result.data else { issues.append("flate-stream-budget-or-decode"); return nil }
                    input = decoded
                } else {
                    guard dict["/Filter"] == nil, length <= rows * (width + 1) else { return nil }
                    input = try reader.read(start, length)
                }
                let predictor = dict["/Predictor"] == nil ? 1 : (numbers("/Predictor")?.first ?? -1)
                if predictor != 1 {
                    guard (numbers("/Columns")?.first ?? width) == width,
                          (numbers("/Colors")?.first ?? 1) == 1,
                          (numbers("/BitsPerComponent")?.first ?? 8) == 8 else { return nil }
                }
                guard let data = decodeRows(input, width: width, rows: rows, predictor: predictor) else { return nil }
                var pos = 0
                func field(_ bytes: Int, _ fallback: Int = 0) -> Int? {
                    if bytes == 0 { return fallback }
                    var value = 0
                    for _ in 0..<bytes {
                        value = value * 256 + Int(data[pos])
                        pos += 1
                        if value > Int(Int32.max) { return nil }
                    }
                    return value
                }
                for i in stride(from: 0, to: ranges.count, by: 2) {
                    for id in ranges[i]..<(ranges[i] + ranges[i + 1]) {
                        guard let kind = field(widths[0], 1), kind <= 2, let value = field(widths[1]),
                              let gen = field(widths[2]), kind != 1 || value < reader.count else { return nil }
                        if index.entries[id] == nil { index.entries[id] = (kind, value, gen) }
                    }
                }
            }
            // Remaining free entries must shadow objects in older revisions.
            for (id, entry) in free where index.entries[id] == nil { index.entries[id] = entry }
            next = nil
            if let prev = trailer?["/Prev"] {
                guard prev.count == 1, let value = Int(prev[0]), value >= 0 else { return nil }
                next = value
            }
        }
        for (id, entry) in index.entries {
            if entry.kind == 2 {
                guard let container = index.entries[entry.value], container.kind == 1 else { return nil }
                index.containers.insert(container.value)
            } else if entry.kind == 1 {
                var header = Cursor(data: try reader.read(entry.value, min(64, reader.count - entry.value)))
                guard header.number() == id, header.number() == entry.generation, header.token() == "obj" else {
                    issues.append("xref-object-mismatch")
                    return nil
                }
            }
        }
        return index
    }

    // Locate `FlateDecode` streams (skipping `/Subtype /Image`), inflate with strict
    // memory caps via native zlib, and invoke `onInflated`.
    private static func scanFlateDecodeStreams(
        bytes: Reader,
        images: inout [Range<Int>],
        streamsScanned: inout Int,
        issues: inout [String],
        onInflated: (Data, Bool) throws -> Void
    ) throws {
        let streamToken = Array("stream".utf8)
        let endstreamToken = Array("endstream".utf8)
        let flateToken = Array("/FlateDecode".utf8)
        let subtypeToken = Array("/Subtype".utf8)
        let imageToken = Array("/Image".utf8)
        let lengthToken = Array("/Length".utf8)
        let maxStreamDictBytes = 65536
        let maxDictNestingDepth = 32
        let maxFlateCompressedBytes = 16 * 1024 * 1024
        var n = bytes.count
        var streamAttempts = 0
        var totalInflated = 0
        var noEndstreamBefore = 0
        let index = try readXRef(bytes, attempts: &streamAttempts, total: &totalInflated, issues: &issues)
        let offsets = index?.entries.values.compactMap { $0.kind == 1 ? $0.value : nil }.sorted() ?? []
        var object = 0

        func recordIssue(_ code: String) {
            if !issues.contains(code) { issues.append(code) }
        }

        func isPdfWhitespace(_ b: UInt8) -> Bool {
            return b == 0x20 || b == 0x09 || b == 0x0A || b == 0x0D || b == 0x00 || b == 0x0C
        }

        func isPdfDelimiterOrWhitespace(_ b: UInt8) -> Bool {
            if isPdfWhitespace(b) { return true }
            switch b {
            case 0x28, 0x29, 0x3C, 0x3E, 0x5B, 0x5D, 0x7B, 0x7D, 0x2F, 0x25:
                // ( ) < > [ ] { } / %
                return true
            default:
                return false
            }
        }

        func matchesAt(_ pos: Int, _ needle: [UInt8], limit: Int) -> Bool {
            if pos < 0 || pos + needle.count > limit { return false }
            for k in 0..<needle.count {
                if bytes[pos + k] != needle[k] { return false }
            }
            return true
        }

        func skipWsAndComments(_ pos: Int, limit: Int) -> Int {
            var q = pos
            while q < limit {
                let b = bytes[q]
                if isPdfWhitespace(b) {
                    q += 1
                    continue
                }
                if b == 0x25 { // '%' comment ending on CR, LF, or CRLF
                    q += 1
                    while q < limit && bytes[q] != 0x0A && bytes[q] != 0x0D {
                        q += 1
                    }
                    if q < limit {
                        if bytes[q] == 0x0D && q + 1 < limit && bytes[q + 1] == 0x0A {
                            q += 2
                        } else {
                            q += 1
                        }
                    }
                    continue
                }
                break
            }
            return q
        }

        func inspectStreamDictionary(_ range: Range<Int>) throws -> (isFlate: Bool, isImage: Bool, resolvedLength: Int?, objectStream: Bool) {
            if range.count < 4 { return (false, false, nil, false) }
            var p = range.lowerBound + 2
            let limit = range.upperBound - 2
            var dictDepth = 0
            var arrayDepth = 0
            var isFlate = false
            var isImage = false
            var objectStream = false
            var resolvedLength: Int? = nil
            var inspectedLength = false

            while p < limit {
                let b = bytes[p]
                if isPdfWhitespace(b) {
                    p += 1
                    continue
                }
                if b == 0x25 { // '%' comment
                    p = skipWsAndComments(p, limit: limit)
                    continue
                }
                if b == 0x28 { // '(' literal string
                    var parenDepth = 1
                    p += 1
                    while p < limit && parenDepth > 0 {
                        let c = bytes[p]
                        if c == 0x5C {
                            p += (p + 1 < limit) ? 2 : 1
                        } else if c == 0x28 {
                            parenDepth += 1
                            p += 1
                        } else if c == 0x29 {
                            parenDepth -= 1
                            p += 1
                        } else {
                            p += 1
                        }
                    }
                    continue
                }
                if b == 0x3C && p + 1 < limit && bytes[p + 1] == 0x3C {
                    dictDepth += 1
                    p += 2
                    continue
                }
                if b == 0x3C { // hex string `<...>`
                    p += 1
                    while p < limit && bytes[p] != 0x3E {
                        p += 1
                    }
                    if p < limit && bytes[p] == 0x3E {
                        p += 1
                    }
                    continue
                }
                if b == 0x3E && p + 1 < limit && bytes[p + 1] == 0x3E {
                    if dictDepth > 0 { dictDepth -= 1 }
                    p += 2
                    continue
                }
                if dictDepth == 0 {
                    if b == 0x5B { // '['
                        arrayDepth += 1
                        p += 1
                        continue
                    }
                    if b == 0x5D { // ']'
                        if arrayDepth > 0 { arrayDepth -= 1 }
                        p += 1
                        continue
                    }
                    if b == 0x2F { // PDF name token
                        var nameEnd = p + 1
                        while nameEnd < limit && !isPdfDelimiterOrWhitespace(bytes[nameEnd]) {
                            nameEnd += 1
                        }
                        let nameLen = nameEnd - p
                        if arrayDepth == 0 && nameLen == 5 && matchesAt(p, Array("/Type".utf8), limit: nameEnd) {
                            let value = skipWsAndComments(nameEnd, limit: limit)
                            objectStream = matchesAt(value, Array("/ObjStm".utf8), limit: limit) &&
                                (value + 7 == limit || isPdfDelimiterOrWhitespace(bytes[value + 7]))
                        }
                        if nameLen == flateToken.count && matchesAt(p, flateToken, limit: nameEnd) {
                            isFlate = true
                            p = nameEnd
                            continue
                        }
                        if arrayDepth == 0 && nameLen == subtypeToken.count && matchesAt(p, subtypeToken, limit: nameEnd) {
                            let valStart = skipWsAndComments(nameEnd, limit: limit)
                            if matchesAt(valStart, imageToken, limit: limit) {
                                let imgEnd = valStart + imageToken.count
                                if imgEnd == limit || isPdfDelimiterOrWhitespace(bytes[imgEnd]) {
                                    isImage = true
                                    p = imgEnd
                                    continue
                                }
                            }
                            p = nameEnd
                            continue
                        }
                        if arrayDepth == 0 && !inspectedLength && nameLen == lengthToken.count && matchesAt(p, lengthToken, limit: nameEnd) {
                            inspectedLength = true
                            var q = skipWsAndComments(nameEnd, limit: limit)
                            var val = 0
                            var digits = 0
                            while q < limit && bytes[q] >= 0x30 && bytes[q] <= 0x39 {
                                let d = Int(bytes[q] - 0x30)
                                if val > (Int(Int32.max) - d) / 10 {
                                    val = -1
                                    break
                                }
                                val = val * 10 + d
                                digits += 1
                                q += 1
                            }
                            if digits > 0 && val >= 0 && (q == limit || isPdfDelimiterOrWhitespace(bytes[q])) {
                                let nextTok = skipWsAndComments(q, limit: limit)
                                if nextTok < limit && bytes[nextTok] >= 48 && bytes[nextTok] <= 57 {
                                    if let index = index {
                                        var ref = Cursor(data: try bytes.read(nextTok, limit - nextTok))
                                        if let gen = ref.number(), ref.token() == "R" {
                                            resolvedLength = try index.length(val, gen, bytes)
                                        }
                                    }
                                } else { resolvedLength = val }
                            }
                            p = nameEnd
                            continue
                        }
                        p = nameEnd
                        continue
                    }
                }
                p += 1
            }
            return (isFlate, isImage, resolvedLength, objectStream)
        }

        // Single-pass monotonic forward lexical scan over the file. Carries dictionary,
        // string, hex-string, and comment state forward without backward lookback windows
        // or retry heuristics, guaranteeing strictly O(N) scanning and jumping over each
        // resolved stream payload to `endstream`.
        var p = 0
        var dictDepth = 0
        var outerDictStart = -1
        var depthOverflow = false
        var lastClosedTopDict: Range<Int>? = nil
        var tokenAfterLastClosedDict = true
        var malformedDictBeforeStream = false

        // With an index, start at each current object and never tokenize
        // gaps, retired objects or the XRef streams already read above.
        if !offsets.isEmpty { n = 0 }
        streamScanLoop: while p < n || object < offsets.count {
            if bytes.failed { throw HelperError("pdf_ai_read_failed") }
            if p >= n {
                p = offsets[object]
                object += 1
                n = object < offsets.count ? offsets[object] : bytes.count
                dictDepth = 0
                lastClosedTopDict = nil
                tokenAfterLastClosedDict = true
                malformedDictBeforeStream = false
                if index?.sections.contains(p) == true { p = n; continue }
            }
            let b = bytes[p]
            if isPdfWhitespace(b) {
                p += 1
                continue
            }
            // PDF comment: `%` through CR, LF, or CRLF (ignored without disturbing preceding dict state)
            if b == 0x25 {
                p = skipWsAndComments(p, limit: n)
                continue
            }
            // PDF literal string: `(` ... `)` with `\` escapes and balanced nested parens
            if b == 0x28 {
                if dictDepth == 0 {
                    tokenAfterLastClosedDict = true
                    malformedDictBeforeStream = false
                }
                var parenDepth = 1
                var sawStreamInString = false
                p += 1
                while p < n && parenDepth > 0 {
                    let c = bytes[p]
                    if c == 0x5C {
                        p += (p + 1 < n) ? 2 : 1
                    } else if c == 0x28 {
                        parenDepth += 1
                        p += 1
                    } else if c == 0x29 {
                        parenDepth -= 1
                        p += 1
                    } else {
                        if !sawStreamInString && c == streamToken[0] && matchesAt(p, streamToken, limit: n) {
                            let after = p + streamToken.count
                            if after < n && (bytes[after] == 0x0A || (bytes[after] == 0x0D && after + 1 < n && bytes[after + 1] == 0x0A)) {
                                sawStreamInString = true
                            }
                        }
                        p += 1
                    }
                }
                if parenDepth > 0 && (dictDepth > 0 || sawStreamInString) {
                    recordIssue("flate-stream-dict-unbounded")
                }
                continue
            }
            // Dictionary open `<<`
            if b == 0x3C && p + 1 < n && bytes[p + 1] == 0x3C {
                if dictDepth == 0 {
                    outerDictStart = p
                    depthOverflow = false
                    tokenAfterLastClosedDict = true
                    malformedDictBeforeStream = false
                }
                dictDepth += 1
                if dictDepth > maxDictNestingDepth {
                    depthOverflow = true
                }
                p += 2
                continue
            }
            // Hex string `<...>` (single `<`, distinct from `<<`; closes on first single `>`)
            if b == 0x3C {
                if dictDepth == 0 {
                    tokenAfterLastClosedDict = true
                    malformedDictBeforeStream = false
                }
                p += 1
                while p < n && bytes[p] != 0x3E {
                    p += 1
                }
                if p < n && bytes[p] == 0x3E {
                    p += 1
                } else if dictDepth > 0 {
                    recordIssue("flate-stream-dict-unbounded")
                }
                continue
            }
            // Dictionary close `>>`
            if b == 0x3E && p + 1 < n && bytes[p + 1] == 0x3E {
                if dictDepth > 0 {
                    dictDepth -= 1
                    if dictDepth == 0 {
                        let dictClose = p + 2
                        if depthOverflow || (dictClose - outerDictStart) > maxStreamDictBytes {
                            lastClosedTopDict = nil
                            malformedDictBeforeStream = true
                            tokenAfterLastClosedDict = false
                        } else {
                            lastClosedTopDict = outerDictStart..<dictClose
                            malformedDictBeforeStream = false
                            tokenAfterLastClosedDict = false
                        }
                    }
                } else {
                    lastClosedTopDict = nil
                    malformedDictBeforeStream = true
                    tokenAfterLastClosedDict = false
                }
                p += 2
                continue
            }
            // PDF name token `/...` (consume full name so `/stream\n` is never mistaken for `stream\n`)
            if b == 0x2F {
                if dictDepth == 0 {
                    tokenAfterLastClosedDict = true
                    malformedDictBeforeStream = false
                }
                p += 1
                while p < n && !isPdfDelimiterOrWhitespace(bytes[p]) {
                    p += 1
                }
                continue
            }
            // Other single-byte PDF delimiter (`[`, `]`, `{`, `}`, stray `)` / `>`)
            if isPdfDelimiterOrWhitespace(b) {
                if dictDepth == 0 {
                    tokenAfterLastClosedDict = true
                    malformedDictBeforeStream = false
                }
                p += 1
                continue
            }

            // Regular PDF token (keyword, number, identifier)
            let tokStart = p
            while p < n && !isPdfDelimiterOrWhitespace(bytes[p]) {
                p += 1
            }
            let tokEnd = p
            if !offsets.isEmpty && tokEnd - tokStart == 6 && matchesAt(tokStart, Array("endobj".utf8), limit: n) {
                p = n
                continue
            }
            if tokEnd - tokStart == streamToken.count && matchesAt(tokStart, streamToken, limit: tokEnd) {
                var dataStart = tokEnd
                var validLineBreak = false
                if dataStart < n && bytes[dataStart] == 0x0A {
                    dataStart += 1; validLineBreak = true
                } else if dataStart + 1 < n && bytes[dataStart] == 0x0D && bytes[dataStart + 1] == 0x0A {
                    dataStart += 2; validLineBreak = true
                }
                if validLineBreak {
                    if dictDepth > 0 {
                        // Unclosed dictionary immediately at a stream candidate -> fail closed
                        recordIssue("flate-stream-dict-unbounded")
                        dictDepth = 0
                        outerDictStart = -1
                        depthOverflow = false
                        lastClosedTopDict = nil
                        malformedDictBeforeStream = false
                        tokenAfterLastClosedDict = true
                        p = dataStart
                        continue streamScanLoop
                    }
                    if !tokenAfterLastClosedDict, let dictRange = lastClosedTopDict {
                        lastClosedTopDict = nil
                        malformedDictBeforeStream = false
                        tokenAfterLastClosedDict = true
                        let dictInfo = try inspectStreamDictionary(dictRange)
                        let isFlate = dictInfo.isFlate
                        let isImage = dictInfo.isImage

                        // Prefer validated /Length from this stream's own dictionary so
                        // exact compressed bytes (including any trailing CR/LF checksum bytes)
                        // are preserved without scanning inside compressed payload data.
                        var compEnd = -1
                        var endstreamEnd = -1
                        var validatedLength = false
                        if let length = dictInfo.resolvedLength,
                           length <= n - dataStart {
                            let expectedEnd = dataStart + length
                            var esPos = expectedEnd
                            let esWsLimit = min(n, expectedEnd + 8)
                            while esPos < esWsLimit && isPdfWhitespace(bytes[esPos]) {
                                esPos += 1
                            }
                            let afterEnd = esPos + endstreamToken.count
                            if matchesAt(esPos, endstreamToken, limit: n) &&
                                (afterEnd == n || isPdfDelimiterOrWhitespace(bytes[afterEnd])) {
                                compEnd = expectedEnd
                                endstreamEnd = esPos + endstreamToken.count
                                validatedLength = true
                            }
                        }

                        if !validatedLength && !(isFlate && !isImage) {
                            // Uninflated stream (e.g. /Subtype /Image or non-Flate binary stream)
                            // without a validated /Length: raw endstream search is ambiguous
                            // against binary payload bytes or a later stream's terminator. Fail closed.
                            recordIssue("flate-endstream-unbounded")
                            break streamScanLoop
                        }

                        if compEnd < 0 {
                            // Flate non-image stream with unresolved or mismatched /Length:
                            // locate matching endstream without rescanning ranges proven to contain
                            // none, and pass the unstripped range to zlib (which stops at Z_STREAM_END
                            // and lets us verify only trailing PDF whitespace precedes endstream).
                            var endPos = max(dataStart, noEndstreamBefore)
                            let searchLimit = min(n - endstreamToken.count, dataStart + maxFlateCompressedBytes + 8)
                            var foundEnd = -1
                            while endPos <= searchLimit {
                                if bytes[endPos] == endstreamToken[0] {
                                    var m = true
                                    for k in 1..<endstreamToken.count {
                                        if bytes[endPos + k] != endstreamToken[k] { m = false; break }
                                    }
                                    if m { foundEnd = endPos; break }
                                }
                                endPos += 1
                            }
                            if foundEnd < 0 {
                                noEndstreamBefore = max(noEndstreamBefore, searchLimit + 1)
                            } else {
                                compEnd = foundEnd
                                endstreamEnd = foundEnd + endstreamToken.count
                            }
                        }

                        if compEnd >= dataStart && endstreamEnd > compEnd {
                            if isImage && index != nil {
                                images.append(dataStart..<compEnd)
                            }
                            let objectStream = dictInfo.objectStream ||
                                (object > 0 && index?.containers.contains(offsets[object - 1]) == true)
                            if objectStream && !isFlate && !isImage {
                                let length = compEnd - dataStart
                                if length <= maxSingleStreamOut && length <= maxTotalInflatedOut - totalInflated &&
                                    streamAttempts < maxStreamsToInflate {
                                    totalInflated += length
                                    streamAttempts += 1
                                    try onInflated(bytes.read(dataStart, length), true)
                                } else { recordIssue("flate-stream-budget-or-decode") }
                            }
                            if isFlate && !isImage {
                                if streamAttempts >= maxStreamsToInflate {
                                    recordIssue("flate-stream-count-limit")
                                    break streamScanLoop
                                }
                                if totalInflated >= maxTotalInflatedOut {
                                    recordIssue("flate-total-output-limit")
                                    break streamScanLoop
                                }
                                let compLen = compEnd - dataStart
                                if compLen > maxFlateCompressedBytes + (validatedLength ? 0 : 8) {
                                    streamAttempts += 1
                                    recordIssue("flate-stream-budget-or-decode")
                                } else if compLen > 2 {
                                    streamAttempts += 1
                                    let budget = min(maxSingleStreamOut, maxTotalInflatedOut - totalInflated)
                                    let inflateResult = try inflateZlibBounded(bytes, dataStart, compLen, budget)
                                    totalInflated += inflateResult.produced
                                    if let inflated = inflateResult.data {
                                        var boundaryOk = true
                                        if !validatedLength {
                                            let tailStart = dataStart + inflateResult.consumed
                                            boundaryOk = (compEnd - tailStart) <= 8
                                            if boundaryOk {
                                                for k in tailStart..<compEnd {
                                                    if !isPdfWhitespace(bytes[k]) {
                                                        boundaryOk = false
                                                        break
                                                    }
                                                }
                                            }
                                        }
                                        if !boundaryOk {
                                            recordIssue("flate-endstream-unbounded")
                                            break streamScanLoop
                                        }
                                        if inflateResult.consumed > maxFlateCompressedBytes {
                                            recordIssue("flate-stream-budget-or-decode")
                                        } else {
                                            streamsScanned += 1
                                            try onInflated(inflated, objectStream)
                                        }
                                    } else {
                                        recordIssue("flate-stream-budget-or-decode")
                                    }
                                    if totalInflated >= maxTotalInflatedOut {
                                        recordIssue("flate-total-output-limit")
                                        break streamScanLoop
                                    }
                                }
                            }
                            p = offsets.isEmpty ? endstreamEnd : n
                            continue streamScanLoop
                        } else {
                            // Unbounded stream boundary: fail closed rather than tokenizing
                            // raw binary stream payload bytes.
                            recordIssue("flate-endstream-unbounded")
                            break streamScanLoop
                        }
                    }
                    if !tokenAfterLastClosedDict && malformedDictBeforeStream {
                        recordIssue("flate-stream-dict-unbounded")
                        lastClosedTopDict = nil
                        malformedDictBeforeStream = false
                        tokenAfterLastClosedDict = true
                        p = dataStart
                        continue streamScanLoop
                    }
                }
            }

            if dictDepth == 0 {
                tokenAfterLastClosedDict = true
                malformedDictBeforeStream = false
            }
        }
    }

    // Feed zlib a page at a time. Keep both pointers inside their buffer
    // lifetimes and charge produced bytes even when the stream fails.
    private static func inflateZlibBounded(_ reader: Reader, _ start: Int, _ length: Int, _ maxOut: Int)
        throws -> (data: Data?, produced: Int, consumed: Int) {
        var stream = z_stream()
        guard inflateInit_(&stream, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size)) == Z_OK else { return (nil, 0, 0) }
        defer { inflateEnd(&stream) }
        var output = Data()
        var consumed = 0
        var chunk = [UInt8](repeating: 0, count: 65536)
        while consumed < length {
            let input = try reader.read(start + consumed, min(65536, length - consumed))
            let status = input.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> Int32 in
                stream.next_in = UnsafeMutablePointer(mutating: raw.bindMemory(to: UInt8.self).baseAddress)
                stream.avail_in = uInt(input.count)
                repeat {
                    let limit = min(65536, maxOut - output.count + 1)
                    let code = chunk.withUnsafeMutableBytes { (buf: UnsafeMutableRawBufferPointer) -> Int32 in
                        stream.next_out = buf.bindMemory(to: UInt8.self).baseAddress
                        stream.avail_out = uInt(limit)
                        return zlib.inflate(&stream, Z_NO_FLUSH)
                    }
                    output.append(chunk, count: limit - Int(stream.avail_out))
                    if output.count > maxOut { return Z_MEM_ERROR }
                    if code == Z_BUF_ERROR && stream.avail_in == 0 { return Z_OK }
                    if code != Z_OK { return code }
                } while stream.avail_in > 0 || stream.avail_out == 0
                return Z_OK
            }
            consumed += input.count - Int(stream.avail_in)
            if status == Z_STREAM_END { return (output, output.count, consumed) }
            if status != Z_OK { break }
        }
        return (nil, output.count, consumed)
    }
}
