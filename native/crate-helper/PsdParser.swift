import Darwin
import Foundation
import CryptoKit

// Seek-based PSD/PSB metadata & linked-asset parser.
// Reads ONLY header, resources 1060/1075, and layer/global link & media descriptors
// (lnk2/lnk3/lnkD/lnkE, PlLd/SoLd, PxSc), seeking directly past all pixel
// channels and the merged composite image data unless hashing was requested.

enum PsdParser {
    private static let maxBlocks = 8192
    private static let maxLayers = 8192
    private static let maxRecords = 8192
    private static let maxDescriptorBytes = 256 * 1024

    // Adobe File Formats, Additional layer information. The signature alone
    // does not determine the width in PSB files written by Photoshop.
    private static let largeKeys: Set<String> = [
        "LMsk", "Lr16", "Lr32", "Layr", "Mt16", "Mt32", "Mtrn", "Alph",
        "FMsk", "lnk2", "FEid", "FXid", "PxSD",
    ]

    // Classic Alias Manager record, not a bookmark. Never ask Finder to
    // resolve one (that can mount volumes). Reject malformed tag boundaries.
    private static func aliasPath(_ bytes: ArraySlice<UInt8>) -> String? {
        let b = Array(bytes)
        func word(_ i: Int) -> Int { Int(b[i]) * 256 + Int(b[i + 1]) }
        guard b.count >= 8, word(4) <= b.count, [2, 3].contains(word(6)) else { return nil }
        let end = word(4)
        var pos = word(6) == 2 ? 150 : 54
        var fields: [Int: String] = [:]
        for _ in 0..<256 {
            guard pos + 4 <= end else { return nil }
            let tag = word(pos), length = word(pos + 2)
            pos += 4
            guard pos + length + length % 2 <= end else { return nil }
            if tag == 65535 {
                guard length == 0 else { return nil }
                let mount = fields[19] ?? ""
                if !mount.isEmpty && (!mount.hasPrefix("/") || mount.hasPrefix("//")) { return nil }
                if let path = fields[18], !path.isEmpty, !path.hasPrefix("//") {
                    if mount.isEmpty { return path.hasPrefix("/") ? path : nil }
                    let root = mount == "/" ? "" : mount
                    return root + (path.hasPrefix("/") ? path : "/" + path)
                }
                guard let carbon = fields[2] else { return nil }
                var parts = carbon.components(separatedBy: ":")
                guard parts.count >= 2 else { return nil }
                let volume = fields[15] ?? parts[0]
                parts.removeFirst()
                if let name = fields[14] { parts[parts.count - 1] = name }
                guard ([volume] + parts).allSatisfy({ !$0.isEmpty && !$0.contains("/") && $0 != ".." && $0 != "." }) else { return nil }
                let root = mount.isEmpty ? "/Volumes/" + volume : mount
                return (root == "/" ? "" : root) + "/" + parts.joined(separator: "/")
            }
            let value = b[pos..<(pos + length)]
            switch tag {
            case 14, 15:
                guard length >= 2, word(pos) * 2 == length - 2 else { return nil }
                fields[tag] = String(bytes: value.dropFirst(2), encoding: .utf16BigEndian)
            case 18, 19:
                fields[tag] = String(bytes: value, encoding: .utf8)
            case 2:
                fields[tag] = String(bytes: value, encoding: .macOSRoman)?.replacingOccurrences(of: ":\0", with: ":")
            default: break
            }
            pos += length + length % 2
        }
        return nil
    }

    // Only XMP ingredient resource references are file candidates. Ignore
    // history, thumbnails, arbitrary string values and external entities.
    private final class Ingredients: NSObject, XMLParserDelegate {
        var paths: [String] = []
        private var depth = 0
        private var ingredientsDepth: Int?
        private var text: String?

        func parser(_ parser: XMLParser, didStartElement elementName: String, namespaceURI: String?,
                    qualifiedName qName: String?, attributes attributeDict: [String: String] = [:]) {
            depth += 1
            if depth > 64 || paths.count >= 1024 { parser.abortParsing(); return }
            if elementName == "xmpMM:Ingredients" { ingredientsDepth = depth }
            guard ingredientsDepth != nil else { return }
            if let path = attributeDict["stRef:filePath"] { paths.append(path) }
            if elementName == "stRef:filePath" { text = "" }
        }

        func parser(_ parser: XMLParser, foundCharacters string: String) { text?.append(string) }

        func parser(_ parser: XMLParser, didEndElement elementName: String, namespaceURI: String?, qualifiedName qName: String?) {
            if elementName == "stRef:filePath", let value = text { paths.append(value); text = nil }
            if depth == ingredientsDepth { ingredientsDepth = nil }
            depth -= 1
        }

        static func read(_ bytes: [UInt8]) -> [String] {
            guard let xml = String(bytes: bytes, encoding: .utf8), !xml.contains("<!DOCTYPE"), !bytes.contains(0) else { return [] }
            let parser = XMLParser(data: Data(bytes))
            let delegate = Ingredients()
            parser.shouldResolveExternalEntities = false
            parser.externalEntityResolvingPolicy = .never
            parser.delegate = delegate
            return parser.parse() ? delegate.paths : []
        }
    }

    final class SeekReader {
        let fd: Int32
        let fileSize: Int64
        var offset: Int64 = 0
        private var buf = [UInt8](repeating: 0, count: 65536)
        private var bufStart: Int64 = -1
        private var bufLen: Int = 0

        init(fd: Int32, fileSize: Int64) {
            self.fd = fd
            self.fileSize = fileSize
        }

        func seek(to pos: Int64) throws {
            if pos < 0 || pos > fileSize { throw HelperError("psd_framing_bounds") }
            offset = pos
        }

        func skip(_ n: Int64, end: Int64) throws {
            if n < 0 || offset > end || n > end - offset { throw HelperError("psd_framing_bounds") }
            offset += n
        }

        private func ensureBuffered(_ count: Int) throws {
            if bufStart >= 0 && offset >= bufStart && (offset + Int64(count)) <= (bufStart + Int64(bufLen)) {
                return
            }
            let remaining = fileSize - offset
            if remaining < Int64(count) { throw HelperError("psd_framing_bounds") }
            let toRead = Int(min(Int64(buf.count), remaining))
            var totalRead = 0
            while totalRead < toRead {
                let r = buf.withUnsafeMutableBytes { raw -> Int in
                    let base = raw.baseAddress!.advanced(by: totalRead)
                    return Darwin.pread(fd, base, toRead - totalRead, off_t(offset + Int64(totalRead)))
                }
                if r <= 0 { throw HelperError("psd_read_error") }
                totalRead += r
            }
            bufStart = offset
            bufLen = totalRead
        }

        func readU8(end: Int64) throws -> UInt8 {
            if end - offset < 1 { throw HelperError("psd_framing_bounds") }
            try ensureBuffered(1)
            let v = buf[Int(offset - bufStart)]
            offset += 1
            return v
        }

        func readU16(end: Int64) throws -> UInt16 {
            if end - offset < 2 { throw HelperError("psd_framing_bounds") }
            try ensureBuffered(2)
            let i = Int(offset - bufStart)
            offset += 2
            return (UInt16(buf[i]) << 8) | UInt16(buf[i + 1])
        }

        func readI16(end: Int64) throws -> Int16 {
            return Int16(bitPattern: try readU16(end: end))
        }

        func readU32(end: Int64) throws -> UInt32 {
            if end - offset < 4 { throw HelperError("psd_framing_bounds") }
            try ensureBuffered(4)
            let i = Int(offset - bufStart)
            offset += 4
            return (UInt32(buf[i]) << 24)
                | (UInt32(buf[i + 1]) << 16)
                | (UInt32(buf[i + 2]) << 8)
                | UInt32(buf[i + 3])
        }

        func readU64(end: Int64) throws -> Int64 {
            let hi = try readU32(end: end)
            let lo = try readU32(end: end)
            let val = (UInt64(hi) << 32) | UInt64(lo)
            if val > UInt64(Int64.max) { throw HelperError("psd_framing_bounds") }
            return Int64(val)
        }

        func readAscii(_ count: Int, end: Int64) throws -> String {
            let bytes = try readBytes(count, end: end)
            return String(bytes: bytes, encoding: .isoLatin1) ?? ""
        }

        func readBytes(_ count: Int, end: Int64) throws -> [UInt8] {
            if count < 0 || Int64(count) > end - offset { throw HelperError("psd_framing_bounds") }
            if count == 0 { return [] }
            if count <= buf.count {
                try ensureBuffered(count)
                let i = Int(offset - bufStart)
                let out = Array(buf[i..<(i + count)])
                offset += Int64(count)
                return out
            }
            var out = [UInt8](repeating: 0, count: count)
            var total = 0
            while total < count {
                let r = out.withUnsafeMutableBytes { raw -> Int in
                    Darwin.pread(fd, raw.baseAddress!.advanced(by: total), count - total, off_t(offset + Int64(total)))
                }
                if r <= 0 { throw HelperError("psd_read_error") }
                total += r
            }
            offset += Int64(count)
            return out
        }

        func readUnicodeString(end: Int64) throws -> String {
            let units = Int(try readU32(end: end))
            if units > 32768 { throw HelperError("psd_coverage_limit") }
            if units == 0 { return "" }
            let raw = try readBytes(units * 2, end: end)
            var utf16 = [UInt16]()
            utf16.reserveCapacity(units)
            for idx in 0..<units {
                let ch = (UInt16(raw[idx * 2]) << 8) | UInt16(raw[idx * 2 + 1])
                if ch == 0 && idx == units - 1 { break }
                utf16.append(ch)
            }
            return String(utf16CodeUnits: utf16, count: utf16.count)
        }

        func readSection32(end: Int64) throws -> Int64 {
            let size = Int64(try readU32(end: end))
            if size < 0 || size > end - offset { throw HelperError("psd_framing_bounds") }
            return offset + size
        }

        func readSectionLen(isPsb: Bool, end: Int64) throws -> Int64 {
            let size = isPsb ? try readU64(end: end) : Int64(try readU32(end: end))
            if size < 0 || size > end - offset { throw HelperError("psd_framing_bounds") }
            return offset + size
        }
    }

    // Minimal bounded Adobe Action Descriptor reader for extracting string fields
    // (fullPath, originalPath, relPath, Nm  , etc.) from lnk2/lnk3/PxSc/1075 blocks.
    struct DescriptorReader {
        let bytes: [UInt8]
        var pos: Int = 0
        var entriesLeft = 8192
        var classedReferences = false

        mutating func consume(_ count: Int) throws {
            guard count <= entriesLeft else { throw HelperError("psd_descriptor_bounds") }
            entriesLeft -= count
        }

        mutating func readU8() throws -> UInt8 {
            if pos + 1 > bytes.count { throw HelperError("psd_descriptor_bounds") }
            defer { pos += 1 }
            return bytes[pos]
        }

        mutating func readU32() throws -> UInt32 {
            if pos + 4 > bytes.count { throw HelperError("psd_descriptor_bounds") }
            let v = (UInt32(bytes[pos]) << 24)
                | (UInt32(bytes[pos + 1]) << 16)
                | (UInt32(bytes[pos + 2]) << 8)
                | UInt32(bytes[pos + 3])
            pos += 4
            return v
        }

        mutating func readI32() throws -> Int32 {
            return Int32(bitPattern: try readU32())
        }

        mutating func skip(_ n: Int) throws {
            if n < 0 || pos + n > bytes.count { throw HelperError("psd_descriptor_bounds") }
            pos += n
        }

        mutating func readAscii(_ n: Int) throws -> String {
            if n < 0 || pos + n > bytes.count { throw HelperError("psd_descriptor_bounds") }
            let s = String(bytes: bytes[pos..<(pos + n)], encoding: .isoLatin1) ?? ""
            pos += n
            return s
        }

        mutating func readId() throws -> String {
            let len = Int(try readU32())
            if len == 0 {
                return try readAscii(4)
            }
            if len > 4096 { throw HelperError("psd_descriptor_bounds") }
            return try readAscii(len)
        }

        mutating func readUnicodeString() throws -> String {
            let units = Int(try readU32())
            if units > 32768 || pos + units * 2 > bytes.count { throw HelperError("psd_descriptor_bounds") }
            if units == 0 { return "" }
            var utf16 = [UInt16]()
            utf16.reserveCapacity(units)
            for idx in 0..<units {
                let off = pos + idx * 2
                let ch = (UInt16(bytes[off]) << 8) | UInt16(bytes[off + 1])
                if ch == 0 && idx == units - 1 { break }
                utf16.append(ch)
            }
            pos += units * 2
            return String(utf16CodeUnits: utf16, count: utf16.count)
        }

        mutating func readVersionAndDescriptor() throws -> [String: Any] {
            let version = try readU32()
            if version != 16 { throw HelperError("psd_descriptor_version") }
            return try readDescriptor(depth: 0)
        }

        mutating func readDescriptor(depth: Int) throws -> [String: Any] {
            if depth > 16 { throw HelperError("psd_descriptor_depth") }
            _ = try readUnicodeString() // class name
            _ = try readId() // class id
            let count = Int(try readU32())
            if count > 2048 { throw HelperError("psd_descriptor_bounds") }
            try consume(count)
            var out: [String: Any] = [:]
            for _ in 0..<count {
                let key = try readId()
                let value = try readOSTypeValue(depth: depth + 1)
                if let v = value {
                    out[key] = v
                }
            }
            return out
        }

        mutating func readOSTypeValue(depth: Int) throws -> Any? {
            if depth > 16 { throw HelperError("psd_descriptor_depth") }
            let type = try readAscii(4)
            switch type {
            case "Objc", "GlbO":
                return try readDescriptor(depth: depth + 1)
            case "VlLs":
                let count = Int(try readU32())
                if count > 4096 { throw HelperError("psd_descriptor_bounds") }
                try consume(count)
                var arr: [Any] = []
                for _ in 0..<count {
                    if let item = try readOSTypeValue(depth: depth + 1) {
                        arr.append(item)
                    }
                }
                return arr
            case "TEXT":
                return try readUnicodeString()
            case "UntF":
                try skip(4 + 8)
                return nil
            case "ObAr":
                _ = try readU32()
                _ = try readUnicodeString()
                _ = try readId()
                let count = Int(try readU32())
                try consume(count)
                for _ in 0..<count {
                    _ = try readId()
                    guard try readAscii(4) == "UnFl" else { throw HelperError("psd_descriptor_array_type") }
                    try skip(4) // units; array values are doubles
                    let values = Int(try readU32())
                    try consume(values)
                    try skip(values * 8)
                }
                return nil
            case "UnFl", "doub":
                try skip(8)
                return nil
            case "bool":
                return (try readU8()) != 0
            case "long":
                return Int(try readI32())
            case "comp":
                try skip(8)
                return nil
            case "enum":
                _ = try readId()
                return try readId()
            case "type", "GlbC":
                _ = try readUnicodeString()
                return try readId()
            case "alis", "tdta", "raw ", "Pth ":
                let len = Int(try readU32())
                if len < 0 || len > maxDescriptorBytes { throw HelperError("psd_descriptor_bounds") }
                let start = pos
                try skip(len)
                if type == "alis" { return PsdParser.aliasPath(bytes[start..<pos]) }
                return nil
            case "obj ":
                let count = Int(try readU32())
                if count > 256 { throw HelperError("psd_descriptor_bounds") }
                try consume(count)
                for _ in 0..<count {
                    let refType = try readAscii(4)
                    switch refType {
                    case "prop":
                        _ = try readUnicodeString(); _ = try readId(); _ = try readId()
                    case "Clss":
                        _ = try readUnicodeString(); _ = try readId()
                    case "Enmr":
                        _ = try readUnicodeString(); _ = try readId(); _ = try readId(); _ = try readId()
                    case "rele":
                        _ = try readUnicodeString(); _ = try readId(); try skip(4)
                    case "Idnt", "indx":
                        if classedReferences { _ = try readUnicodeString(); _ = try readId() }
                        _ = try readI32()
                    case "name":
                        _ = try readUnicodeString(); _ = try readId()
                        _ = try readUnicodeString()
                    default:
                        throw HelperError("psd_descriptor_ref_type")
                    }
                }
                return nil
            default:
                throw HelperError("psd_descriptor_type_\(type)")
            }
        }
    }

    private static let extractionLimit: Int64 = 300 * 1024 * 1024

    // Round-trip the parts of stat that cannot be safely represented by JS
    // numbers as decimal strings, including APFS inode and nanosecond times.
    private static func identity(_ st: stat) throws -> [String: Any] {
        func nanos(_ time: timespec) throws -> String {
            let (sec, overflow) = Int64(time.tv_sec).multipliedReportingOverflow(by: 1_000_000_000)
            let (ns, carry) = sec.addingReportingOverflow(Int64(time.tv_nsec))
            if overflow || carry { throw HelperError("asset_baseline_source_stat_failed") }
            return String(ns)
        }
        return [
            "dev": String(st.st_dev), "ino": String(st.st_ino), "size": Int64(st.st_size),
            "mtimeNs": try nanos(st.st_mtimespec), "ctimeNs": try nanos(st.st_ctimespec),
        ]
    }

    private static func verifySource(_ fd: Int32, _ path: String, _ expected: [String: Any]) throws {
        var pinned = stat(), live = stat()
        guard fstat(fd, &pinned) == 0, lstat(path, &live) == 0,
              pinned.st_mode & S_IFMT == S_IFREG, live.st_mode & S_IFMT == S_IFREG,
              try NSDictionary(dictionary: identity(pinned)).isEqual(to: expected),
              try NSDictionary(dictionary: identity(live)).isEqual(to: expected)
        else { throw HelperError("asset_baseline_source_changed") }
    }

    private static func stream(_ fd: Int32, offset: Int64, length: Int64, to destination: Int32? = nil) throws -> String {
        var hasher = SHA256()
        var buffer = [UInt8](repeating: 0, count: Int(min(length, 1024 * 1024)))
        var done: Int64 = 0
        while done < length {
            let count = min(buffer.count, Int(length - done))
            let n = buffer.withUnsafeMutableBytes { raw in
                Darwin.pread(fd, raw.baseAddress!, count, offset + done)
            }
            if n < 0 && errno == EINTR { continue }
            guard n > 0 else { throw HelperError("psd_read_error") }
            hasher.update(data: buffer[0..<n])
            if let output = destination {
                var written = 0
                while written < n {
                    let sent = buffer.withUnsafeBytes { raw in
                        Darwin.write(output, raw.baseAddress!.advanced(by: written), n - written)
                    }
                    if sent < 0 && errno == EINTR { continue }
                    guard sent > 0 else { throw HelperError("psd_write_error") }
                    written += sent
                }
            }
            done += Int64(n)
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    // The helper's serial heavy queue owns this bounded, one-source index.
    // A cold helper can reconstruct it. Never accept arbitrary source ranges.
    private static var lastSlices: (identity: [String: Any], lengths: [Int64: Int64])?

    static func extractEmbedded(_ req: [String: Any]) throws -> [String: Any] {
        func safePath(_ path: String) -> Bool {
            path.hasPrefix("/") && !path.contains("\0") &&
                !path.split(separator: "/", omittingEmptySubsequences: false).dropFirst().contains { $0.isEmpty || $0 == "." || $0 == ".." }
        }
        guard let path = req["filePath"] as? String, safePath(path),
              let expected = req["sourceIdentity"] as? [String: Any],
              let parent = req["destDir"] as? String, safePath(parent),
              let dev = req["parentDev"] as? String, let ino = req["parentIno"] as? String,
              let leaf = req["leafName"] as? String, !leaf.isEmpty, leaf != ".", leaf != "..",
              !leaf.contains("/"), !leaf.contains("\0"), leaf.utf8.count <= 255,
              let rawOffset = req["dataOffset"], let offset = CrateHelperMain.parsePositiveInt64(rawOffset),
              let size = req["byteLength"] as? NSNumber, CFGetTypeID(size) != CFBooleanGetTypeID(),
              size.int64Value >= 0, size.doubleValue == Double(size.int64Value),
              let rawLimit = req["maxFileBytes"], let limit = CrateHelperMain.parsePositiveInt64(rawLimit),
              limit <= extractionLimit, size.int64Value <= limit
        else { throw HelperError("psd_invalid_extraction") }
        let length = size.int64Value
        // Both paths have already been canonicalized by the client. Pin
        // each directory component, including the source's ancestors.
        func openDirectory(_ components: [Substring]) throws -> Int32 {
            var dir = Darwin.open("/", O_RDONLY | O_DIRECTORY)
            guard dir >= 0 else { throw HelperError("psd_invalid_parent") }
            for part in components {
                let next = Darwin.openat(dir, String(part), O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
                Darwin.close(dir)
                guard next >= 0 else { throw HelperError("psd_invalid_parent") }
                dir = next
            }
            return dir
        }
        let sourceParts = path.split(separator: "/")
        guard let sourceName = sourceParts.last else { throw HelperError("psd_invalid_extraction") }
        let sourceDir = try openDirectory(Array(sourceParts.dropLast()))
        defer { Darwin.close(sourceDir) }
        let fd = Darwin.openat(sourceDir, String(sourceName), O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        guard fd >= 0 else { throw HelperError("asset_baseline_source_open_failed") }
        defer { Darwin.close(fd) }
        try verifySource(fd, path, expected)
        var source = stat()
        guard fstat(fd, &source) == 0, source.st_size <= limit,
              offset <= source.st_size, length <= source.st_size - offset else { throw HelperError("psd_framing_bounds") }
        if !(lastSlices.map { NSDictionary(dictionary: $0.identity).isEqual(to: expected) } ?? false) {
            _ = try parse(filePath: path, includeDigest: false, maxFileBytes: limit)
        }
        guard let index = lastSlices, NSDictionary(dictionary: index.identity).isEqual(to: expected),
              index.lengths[offset] == length else { throw HelperError("psd_invalid_slice") }

        func openParent() throws -> Int32 {
            let dir = try openDirectory(parent.split(separator: "/"))
            var st = stat()
            guard fstat(dir, &st) == 0, String(st.st_dev) == dev, String(st.st_ino) == ino,
                  st.st_uid == geteuid(), st.st_mode & 0o022 == 0 else {
                Darwin.close(dir)
                throw HelperError("psd_invalid_parent")
            }
            return dir
        }
        let dir = try openParent()
        defer { Darwin.close(dir) }
        let output = Darwin.openat(dir, leaf, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode_t(0o600))
        guard output >= 0 else { throw HelperError("psd_create_failed") }
        var opened = stat(), finished = false
        func stillOwned() -> Bool {
            var live = stat()
            return fstatat(dir, leaf, &live, AT_SYMLINK_NOFOLLOW) == 0 &&
                live.st_dev == opened.st_dev && live.st_ino == opened.st_ino && live.st_mode & S_IFMT == S_IFREG
        }
        defer {
            if !finished && stillOwned() { _ = unlinkat(dir, leaf, 0) }
            Darwin.close(output)
        }
        guard fstat(output, &opened) == 0, opened.st_mode & S_IFMT == S_IFREG,
              opened.st_uid == geteuid(), opened.st_nlink == 1, opened.st_mode & 0o777 == 0o600,
              stillOwned() else { throw HelperError("psd_output_changed") }
        let digest = try stream(fd, offset: offset, length: length, to: output)
        try verifySource(fd, path, expected)
        Darwin.close(try openParent())
        var after = stat()
        guard fstat(output, &after) == 0, after.st_nlink == 1, after.st_size == length,
              after.st_mode & 0o777 == 0o600, stillOwned() else { throw HelperError("psd_output_changed") }
        if let expectedDigest = req["expectedDigest"], (expectedDigest as? String) != digest {
            throw HelperError("psd_digest_mismatch")
        }
        let outputIdentity = try identity(after)
        finished = true
        return ["sha256": digest, "outputIdentity": outputIdentity, "size": length]
    }

    static func parse(filePath: String, includeDigest: Bool, maxFileBytes: Int64? = nil,
                      includeEmbeddedDigests: Bool = false) throws -> [String: Any] {
        guard !filePath.contains("\0") else { throw HelperError("asset_baseline_source_open_failed") }
        let fd = Darwin.open(filePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        if fd < 0 {
            if errno == ELOOP { throw HelperError("asset_baseline_source_symlink") }
            throw HelperError("asset_baseline_source_open_failed")
        }
        defer { Darwin.close(fd) }

        var st = stat()
        if fstat(fd, &st) != 0 { throw HelperError("asset_baseline_source_stat_failed") }
        if (st.st_mode & S_IFMT) != S_IFREG { throw HelperError("asset_baseline_source_not_file") }

        let sourceIdentity = try identity(st)
        let fileSize = Int64(st.st_size)
        if (includeEmbeddedDigests && fileSize > extractionLimit) || (maxFileBytes.map { fileSize > $0 } ?? false) {
            throw HelperError("psd_too_large")
        }
        let reader = SeekReader(fd: fd, fileSize: fileSize)

        // Section 1: File Header (26 bytes)
        let sig = try reader.readAscii(4, end: fileSize)
        if sig != "8BPS" { throw HelperError("psd_invalid_signature") }
        let version = try reader.readU16(end: fileSize)
        if version != 1 && version != 2 { throw HelperError("psd_unsupported_version") }
        let isPsb = (version == 2)
        try reader.skip(6, end: fileSize) // reserved
        let channels = try reader.readU16(end: fileSize)
        let height = try reader.readU32(end: fileSize)
        let width = try reader.readU32(end: fileSize)
        let depth = try reader.readU16(end: fileSize)
        let colorMode = try reader.readU16(end: fileSize)
        let maxDimension: UInt32 = isPsb ? 300_000 : 30_000
        guard width <= maxDimension, height <= maxDimension else { throw HelperError("Invalid size: \(width)x\(height)") }
        guard channels <= 16 else { throw HelperError("psd_unsupported_channels") }
        guard [1, 8, 16, 32].contains(depth) else { throw HelperError("psd_unsupported_depth") }

        // Section 2: Color Mode Data — seek right past it!
        let colorEnd = try reader.readSection32(end: fileSize)
        try reader.seek(to: colorEnd)

        var linkedPaths: [String] = []
        var linkedRecords: [[String: Any]] = []
        var embeddedRecords: [[String: Any]] = []
        var slices: [Int64: Int64] = [:]
        var mediaPaths: [String] = []
        var xmpPaths: [String] = []
        var readXmp = false
        var metadataBytes = 0
        var issues: [String] = []
        var blockCount = 0
        var layerTotal = 0
        var recordCount = 0

        func countMetadata(_ bytes: Int) throws {
            metadataBytes += bytes
            if metadataBytes > 4 * 1024 * 1024 { throw HelperError("psd_coverage_limit") }
        }

        func appendIssue(_ code: String) {
            if !issues.contains(code) {
                issues.append(code)
            }
        }

        func normalizeLocalPath(_ raw: String?) -> String? {
            guard let raw = raw else { return nil }
            // Strip only trailing NUL padding from Photoshop UTF-16BE descriptors.
            // Never trim whitespace or invisible characters (trailing spaces, U+200B)
            // because they are valid literal macOS filename characters.
            var stripped = raw
            while stripped.unicodeScalars.last == UnicodeScalar(0) {
                stripped.unicodeScalars.removeLast()
            }
            if stripped.isEmpty { return nil }
            if stripped.unicodeScalars.contains(where: { $0.value < 0x20 }) { return nil }
            if stripped.lowercased().hasPrefix("file:") {
                var rest = String(stripped.dropFirst(5))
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
                return decoded
            }
            return stripped.hasPrefix("/") && !stripped.hasPrefix("//") && stripped.count > 1 ? stripped : nil
        }

        func resolveLink(_ desc: [String: Any]) -> String? {
            let full = normalizeLocalPath(desc["fullPath"] as? String)
            var candidates = [full]
            if let raw = desc["relPath"] as? String, !raw.isEmpty,
               !raw.hasPrefix("/"), !raw.contains(":"), !raw.contains("\\"),
               !raw.unicodeScalars.contains(where: { $0.value < 32 }) {
                let parent = URL(fileURLWithPath: filePath).deletingLastPathComponent()
                candidates.append(normalizeLocalPath(parent.appendingPathComponent(raw).standardized.path))
            }
            candidates.append(normalizeLocalPath(desc["originalPath"] as? String))
            candidates.append(normalizeLocalPath(desc["alis"] as? String))
            let paths = candidates.compactMap { $0 }
            if paths.count > 1, let existing = paths.first(where: { FileManager.default.fileExists(atPath: $0) }) {
                return existing
            }
            return full ?? normalizeLocalPath(desc["originalPath"] as? String) ?? paths.first
        }

        func walkMediaDescriptor(desc: [String: Any], carrier: String) {
            if let frameReader = desc["frameReader"] as? [String: Any],
               let lnk = frameReader["Lnk "] as? [String: Any],
               let fp = resolveLink(lnk) {
                mediaPaths.append(fp)
            }
            if carrier == "1075",
               let groupWrap = desc["audioClipGroupList"] as? [String: Any],
               let groups = groupWrap["audioClipGroupList"] as? [[String: Any]] {
                for group in groups {
                    if let clips = group["audioClipList"] as? [[String: Any]] {
                        for clip in clips {
                            if let fr = clip["frameReader"] as? [String: Any],
                               let lnk = fr["Lnk "] as? [String: Any],
                               let fp = resolveLink(lnk) {
                                mediaPaths.append(fp)
                            }
                        }
                    }
                }
            }
        }

        func parseLinkBlock(end: Int64, carrier: String, layerIndex: Int?) throws {
            while reader.offset < end {
                recordCount += 1
                if recordCount > maxRecords {
                    throw HelperError("psd_coverage_limit")
                }
                let size = try reader.readU64(end: end)
                if size < 0 || size > end - reader.offset { throw HelperError("psd_framing_bounds") }
                let recordEnd = reader.offset + size
                let type = try reader.readAscii(4, end: recordEnd)
                let recVersion = try reader.readU32(end: recordEnd)
                let idLen = Int(try reader.readU8(end: recordEnd))
                let id = try reader.readAscii(idLen, end: recordEnd)

                if !(1...8).contains(recVersion) { appendIssue("unsupported-link-form") }
                if type == "liFD" || type == "liFE" || type == "liFA" {
                    let fileName = try reader.readUnicodeString(end: recordEnd)
                    try reader.skip(8, end: recordEnd) // fileType + creator
                    let dataSize = try reader.readU64(end: recordEnd)
                    let hasOpenDesc = try reader.readU8(end: recordEnd)

                    guard hasOpenDesc <= 1 else { throw HelperError("psd_descriptor_bounds") }
                    let descriptorStart = reader.offset
                    func readDescriptorFromStream(classed: Bool) throws -> [String: Any] {
                        let limit = Int(min(Int64(maxDescriptorBytes), recordEnd - reader.offset))
                        let start = reader.offset
                        var count = min(4096, limit)
                        while true {
                            try reader.seek(to: start)
                            let raw = try reader.readBytes(count, end: recordEnd)
                            var dr = DescriptorReader(bytes: raw, classedReferences: classed)
                            do {
                                let value = try dr.readVersionAndDescriptor()
                                try reader.seek(to: start + Int64(dr.pos))
                                return value
                            } catch let error as HelperError where error.code == "psd_descriptor_bounds" && count < limit {
                                count = min(count * 2, limit)
                            }
                        }
                    }

                    // An optional file-open descriptor has no length prefix.
                    // Prefer exact layouts when recovering the unprefixed open
                    // descriptor. Never search embedded bytes for a signature.
                    typealias Layout = (descriptor: [String: Any], dataOffset: Int64, fileSize: Int64)
                    let permitsTrailer = recVersion == 8 || (type == "liFD" && recVersion == 2)
                    func readLayout(classed: Bool, missingOpen: Bool = false) throws -> Layout {
                        try reader.seek(to: descriptorStart)
                        var desc: [String: Any] = [:]
                        if hasOpenDesc == 1 && !missingOpen {
                            desc = try readDescriptorFromStream(classed: classed)
                        }
                        if type == "liFE" {
                            let link = try readDescriptorFromStream(classed: classed)
                            if missingOpen && !["fullPath", "relPath", "originalPath", "alis"].contains(where: { link[$0] is String }) {
                                throw HelperError("psd_descriptor_bounds")
                            }
                            desc.merge(link) { _, new in new }
                        }
                        let payload = reader.offset
                        var fileSize: Int64 = 0
                        if type == "liFE" {
                            if recVersion > 3 { try reader.skip(16, end: recordEnd) }
                            fileSize = try reader.readU64(end: recordEnd)
                        } else if type == "liFD" {
                            try reader.skip(dataSize, end: recordEnd)
                        } else {
                            try reader.skip(8, end: recordEnd)
                        }
                        if recVersion >= 5 { _ = try reader.readUnicodeString(end: recordEnd) }
                        if recVersion >= 6 { try reader.skip(8, end: recordEnd) }
                        if recVersion >= 7 { try reader.skip(1, end: recordEnd) }
                        if type == "liFE" && recVersion == 2 { try reader.skip(fileSize, end: recordEnd) }
                        // Photoshop v8 and older v2 embedded objects can carry
                        // opaque bytes after the known fields. The enclosing
                        // length bounds them and dataSize alone bounds the slice.
                        guard reader.offset == recordEnd || permitsTrailer else { throw HelperError("psd_link_tail") }
                        return (desc, payload, fileSize)
                    }
                    func findLayout() throws -> Layout? {
                        if hasOpenDesc == 0 && type != "liFE" { return try readLayout(classed: false) }
                        var extended: Layout?
                        let forms: [(classed: Bool, missingOpen: Bool)] = [(false, false), (true, false), (false, true)]
                        for form in forms {
                            if form.missingOpen && (type != "liFE" || hasOpenDesc != 1) { continue }
                            do {
                                let candidate = try readLayout(classed: form.classed, missingOpen: form.missingOpen)
                                if reader.offset == recordEnd { return candidate }
                                if extended == nil { extended = candidate }
                            } catch let error as HelperError where error.code != "psd_read_error" && error.code != "psd_coverage_limit" {
                                continue
                            }
                        }
                        return extended
                    }
                    guard let layout = try findLayout() else {
                        appendIssue(hasOpenDesc == 1 ? "open-descriptor-error" : "link-descriptor-error")
                        try reader.seek(to: recordEnd)
                        try reader.skip((4 - size % 4) % 4, end: end)
                        continue
                    }
                    try countMetadata(Int(layout.dataOffset - descriptorStart) + fileName.utf8.count + idLen)
                    let desc = layout.descriptor
                    if type == "liFE" {
                        let extFileSize = layout.fileSize
                        if recVersion == 2 && extFileSize > 0 { appendIssue("external-embedded-data") }
                        let resolved = resolveLink(desc)
                        if let fp = resolved { linkedPaths.append(fp) }
                        linkedRecords.append([
                            "carrier": carrier, "layerIndex": layerIndex as Any, "id": id,
                            "type": type, "version": Int(recVersion), "name": fileName,
                            "recordIndex": recordCount - 1,
                            "fullPath": resolved ?? "",
                            "declaredPath": desc["fullPath"] as? String ?? "",
                            "linkName": desc["Nm  "] as? String ?? "",
                            "originalPath": desc["originalPath"] as? String ?? "",
                            "relativePath": desc["relPath"] as? String ?? "",
                            "fileSize": extFileSize,
                        ])
                    } else if type == "liFD" {
                        let dataOffset = layout.dataOffset
                        slices[dataOffset] = dataSize
                        embeddedRecords.append([
                            "carrier": carrier,
                            "layerIndex": layerIndex as Any,
                            "id": id,
                            "type": type,
                            "version": Int(recVersion),
                            "name": fileName,
                            "recordIndex": recordCount - 1,
                            "dataOffset": dataOffset,
                            "byteLength": dataSize,
                        ])
                        if includeEmbeddedDigests {
                            embeddedRecords[embeddedRecords.count - 1]["sha256"] = try stream(fd, offset: dataOffset, length: dataSize)
                        }
                    } else {
                        let resolved = resolveLink(desc)
                        if let path = resolved { linkedPaths.append(path) }
                        linkedRecords.append([
                            "carrier": carrier,
                            "layerIndex": layerIndex as Any,
                            "id": id,
                            "type": type,
                            "version": Int(recVersion),
                            "name": fileName,
                            "recordIndex": recordCount - 1,
                            "fullPath": resolved ?? "",
                        ])
                    }
                } else {
                    appendIssue("unsupported-link-form")
                }

                try reader.seek(to: recordEnd)
                let pad = (4 - (size % 4)) % 4
                if pad > 0 && pad <= end - reader.offset {
                    try reader.skip(pad, end: end)
                }
            }
        }

        func parseAdditionalBlocks(end: Int64, layerIndex: Int?, depth: Int) throws {
            if depth > 4 { throw HelperError("psd_coverage_limit") }
            while reader.offset < end {
                // Writers pad to either two or four bytes. Consume only
                // actual zero fill, never the next signature or an unbounded gap.
                var padding = 0
                while reader.offset < end {
                    if try reader.readU8(end: end) != 0 {
                        try reader.seek(to: reader.offset - 1)
                        break
                    }
                    padding += 1
                    if padding > 3 { throw HelperError("psd_framing_bounds") }
                }
                if reader.offset == end { break }
                if end - reader.offset < 12 { throw HelperError("psd_framing_bounds") }
                blockCount += 1
                if blockCount > maxBlocks { throw HelperError("psd_coverage_limit") }
                let blockSig = try reader.readAscii(4, end: end)
                if blockSig != "8BIM" && blockSig != "8B64" {
                    appendIssue("unsupported-additional-signature")
                    break
                }
                let key = try reader.readAscii(4, end: end)
                let uses64 = blockSig == "8B64" || (isPsb && largeKeys.contains(key))
                let blockSize = uses64 ? try reader.readU64(end: end) : Int64(try reader.readU32(end: end))
                if blockSize < 0 || blockSize > end - reader.offset { throw HelperError("psd_framing_bounds") }
                let blockEnd = reader.offset + blockSize

                if key == "lnk2" || key == "lnk3" || key == "lnkD" || key == "lnkE" {
                    try parseLinkBlock(end: blockEnd, carrier: key, layerIndex: layerIndex)
                } else if key == "PxSc" {
                    if blockSize > Int64(maxDescriptorBytes) {
                        appendIssue("oversized-pxsc-descriptor")
                    } else {
                        try countMetadata(Int(blockSize))
                        let raw = try reader.readBytes(Int(blockSize), end: blockEnd)
                        var dr = DescriptorReader(bytes: raw)
                        if let desc = try? dr.readVersionAndDescriptor() {
                            walkMediaDescriptor(desc: desc, carrier: "PxSc")
                        } else {
                            appendIssue("unreadable-pxsc-descriptor")
                        }
                    }
                } else if key == "Layr" || key == "Lr16" || key == "Lr32" {
                    try parseLayerInfo(layerEnd: blockEnd, depth: depth + 1)
                }

                // Seek straight past block payload (skipping any pixel/effect/unknown data)!
                try reader.seek(to: blockEnd)
            }
        }

        func parseLayerInfo(layerEnd: Int64, depth: Int) throws {
            if layerEnd - reader.offset < 2 { return }
            let rawCount = try reader.readI16(end: layerEnd)
            let count = abs(Int(rawCount))
            layerTotal += count
            if layerTotal > maxLayers { throw HelperError("psd_coverage_limit") }

            func readBounds(end: Int64, error: String) throws {
                guard end - reader.offset >= 16 else { throw HelperError(error) }
                let top = Int64(Int32(bitPattern: try reader.readU32(end: end)))
                let left = Int64(Int32(bitPattern: try reader.readU32(end: end)))
                let bottom = Int64(Int32(bitPattern: try reader.readU32(end: end)))
                let right = Int64(Int32(bitPattern: try reader.readU32(end: end)))
                let valid = Int64(0)...Int64(maxDimension)
                guard valid.contains(bottom - top), valid.contains(right - left) else { throw HelperError(error) }
            }
            var totalChannelBytes: Int64 = 0
            for idx in 0..<count {
                try readBounds(end: layerEnd, error: "Invalid layer size")
                let chCount = Int(try reader.readU16(end: layerEnd))
                if chCount > 56 { throw HelperError("psd_unsupported_channels") }
                for _ in 0..<chCount {
                    try reader.skip(2, end: layerEnd) // channel id
                    let chLen = isPsb ? try reader.readU64(end: layerEnd) : Int64(try reader.readU32(end: layerEnd))
                    let remaining = layerEnd - reader.offset
                    if chLen < 0 || totalChannelBytes > remaining || chLen > remaining - totalChannelBytes {
                        throw HelperError("psd_framing_bounds")
                    }
                    totalChannelBytes += chLen
                }
                let blendSig = try reader.readAscii(4, end: layerEnd)
                if blendSig != "8BIM" { throw HelperError("psd_invalid_layer_signature") }
                try reader.skip(8, end: layerEnd) // blend mode + opacity + clipping + flags + filler
                let extraEnd = try reader.readSection32(end: layerEnd)
                if reader.offset == extraEnd { continue }
                let maskDataEnd = try reader.readSection32(end: extraEnd)
                if reader.offset < maskDataEnd {
                    try readBounds(end: maskDataEnd, error: "Invalid mask size")
                    try reader.skip(2, end: maskDataEnd) // default colour + flags
                    if maskDataEnd - reader.offset >= 18 {
                        try reader.skip(2, end: maskDataEnd) // real mask flags + default colour
                        try readBounds(end: maskDataEnd, error: "Invalid realMask size")
                    }
                }
                try reader.seek(to: maskDataEnd)
                let blendRangeEnd = try reader.readSection32(end: extraEnd)
                try reader.seek(to: blendRangeEnd)
                let nameLen = Int(try reader.readU8(end: extraEnd))
                try reader.skip(Int64(nameLen), end: extraEnd)
                // parseAdditionalBlocks consumes up to three name pad bytes.
                try parseAdditionalBlocks(end: extraEnd, layerIndex: idx, depth: depth)
                try reader.seek(to: extraEnd)
            }
            // Seek straight past ALL layer pixel channel bytes without reading a single pixel!
            try reader.skip(totalChannelBytes, end: layerEnd)
        }

        // Section 3: Image Resources — XMP ingredients and timeline audio
        let resourcesEnd = try reader.readSection32(end: fileSize)
        while reader.offset < resourcesEnd {
            blockCount += 1
            if blockCount > maxBlocks { throw HelperError("psd_coverage_limit") }
            let rSig = try reader.readAscii(4, end: resourcesEnd)
            if rSig != "8BIM" {
                if !issues.contains("non-8bim-image-resource") { issues.append("non-8bim-image-resource") }
                break
            }
            let resId = try reader.readU16(end: resourcesEnd)
            let nameLen = Int(try reader.readU8(end: resourcesEnd))
            let namePad = (nameLen + 1) % 2
            try reader.skip(Int64(nameLen + namePad), end: resourcesEnd)
            let resSize = Int64(try reader.readU32(end: resourcesEnd))
            if resSize < 0 || resSize > resourcesEnd - reader.offset { throw HelperError("psd_framing_bounds") }
            let resEnd = reader.offset + resSize
            if resId == 1060 && resSize <= Int64(maxDescriptorBytes) && !readXmp {
                readXmp = true
                let raw = try reader.readBytes(Int(resSize), end: resEnd)
                xmpPaths = Ingredients.read(raw).compactMap(normalizeLocalPath)
            }
            if resId == 1075 {
                if resSize > Int64(maxDescriptorBytes) {
                    if !issues.contains("oversized-resource-1075") { issues.append("oversized-resource-1075") }
                } else {
                    try countMetadata(Int(resSize))
                    let raw = try reader.readBytes(Int(resSize), end: resEnd)
                    var dr = DescriptorReader(bytes: raw)
                    do {
                        let desc = try dr.readVersionAndDescriptor()
                        walkMediaDescriptor(desc: desc, carrier: "1075")
                    } catch {
                        if !issues.contains("unreadable-resource-1075") { issues.append("unreadable-resource-1075") }
                    }
                }
            }
            try reader.seek(to: resEnd)
            if (resSize % 2) == 1 && reader.offset < resourcesEnd {
                try reader.skip(1, end: resourcesEnd)
            }
        }
        try reader.seek(to: resourcesEnd)

        // Section 4: Layer & Mask Information
        let maskSectionEnd = try reader.readSectionLen(isPsb: isPsb, end: fileSize)
        if reader.offset < maskSectionEnd {
            let layerInfoEnd = try reader.readSectionLen(isPsb: isPsb, end: maskSectionEnd)
            let layerStart = reader.offset
            if reader.offset < layerInfoEnd {
                try parseLayerInfo(layerEnd: layerInfoEnd, depth: 0)
            }
            try reader.seek(to: layerInfoEnd)
            let pad = (layerInfoEnd - layerStart) % 2
            if pad > 0 && pad <= maskSectionEnd - reader.offset {
                try reader.skip(pad, end: maskSectionEnd)
            }
            if reader.offset < maskSectionEnd {
                let globalMaskEnd = try reader.readSection32(end: maskSectionEnd)
                try reader.seek(to: globalMaskEnd)
                if reader.offset < maskSectionEnd {
                    try parseAdditionalBlocks(end: maskSectionEnd, layerIndex: nil, depth: 0)
                }
            }
        }
        // Section 5 (Merged Composite Image Data) is NEVER read!

        if linkedPaths.isEmpty {
            linkedPaths = xmpPaths
        }
        var result: [String: Any] = [
            "format": isPsb ? "psb" : "psd",
            "version": Int(version),
            "width": Int(width),
            "height": Int(height),
            "channels": Int(channels),
            "bitsPerChannel": Int(depth),
            "colorMode": Int(colorMode),
            "linkedPaths": linkedPaths,
            "mediaPaths": mediaPaths,
            "linkedRecords": linkedRecords,
            "embeddedRecords": embeddedRecords,
            "issues": issues,
            "incomplete": !issues.isEmpty,
            "sourceIdentity": sourceIdentity,
        ]
        if includeDigest {
            result["sourceDigest"] = try PackageOps.computeSha256FromFd(fd: fd, fileSize: fileSize)
        }
        try verifySource(fd, filePath, sourceIdentity)
        lastSlices = issues.isEmpty ? (sourceIdentity, slices) : nil
        return result
    }
}
