import CoreText
import Foundation

// Keep the registry wire format identical to the JXA fallback. Enumerate
// descriptors, not just file URLs: collections can expose many different faces.
enum FontOps {
    private enum Failure: Error { case invalid, limit }
    private static let maxRecords = 20_000
    private static let maxNames = 2_000

    private struct Registry {
        var remaining = maxRecords
        var bytesLeft = 16 * 1024 * 1024

        mutating func rows(_ matches: CFArray, exact: String? = nil) throws -> [[String]] {
            let count = CFArrayGetCount(matches)
            guard count <= remaining, exact == nil || count <= 64,
                  let descriptors = matches as? [CTFontDescriptor] else { throw Failure.limit }
            remaining -= count
            var rows = [[String]]()
            for descriptor in descriptors {
                func text(_ key: CFString) -> String {
                    guard let value = CTFontDescriptorCopyAttribute(descriptor, key) as? String,
                          value.utf16.count <= 255 else { return "" }
                    return value
                }
                let name = text(kCTFontNameAttribute)
                if let requested = exact, !name.utf8.elementsEqual(requested.utf8) { continue }
                guard !name.isEmpty,
                      let url = CTFontDescriptorCopyAttribute(descriptor, kCTFontURLAttribute) as? URL,
                      url.isFileURL else { continue }
                // Preserve the actual path for the caller's link and location checks.
                let path = url.path
                guard path.hasPrefix("/"), path.utf16.count <= 4096, !path.utf8.contains(0) else { continue }
                let row = [name, text(kCTFontFamilyNameAttribute), text(kCTFontStyleNameAttribute), path]
                bytesLeft -= row.reduce(16) { $0 + $1.utf8.count }
                guard bytesLeft >= 0 else { throw Failure.limit }
                rows.append(row)
            }
            return rows.sorted { left, right in
                for i in left.indices where !left[i].utf8.elementsEqual(right[i].utf8) {
                    return left[i].utf8.lexicographicallyPrecedes(right[i].utf8)
                }
                return false
            }
        }
    }

    static func listFonts() throws -> [String: Any] {
        let collection = CTFontCollectionCreateFromAvailableFonts(nil)
        guard let matches = CTFontCollectionCreateMatchingFontDescriptors(collection) else { throw Failure.invalid }
        var registry = Registry()
        return ["mode": "list", "rows": try registry.rows(matches)]
    }

    static func resolveFonts(_ names: [String]) throws -> [String: Any] {
        guard names.count <= maxNames else { throw Failure.limit }
        var registry = Registry()
        var results = [String: [[String]]]()
        let mandatory = NSSet(object: kCTFontNameAttribute) as CFSet
        for name in names {
            guard !name.isEmpty, name.utf16.count <= 255, !name.utf8.contains(0),
                  results[name] == nil else { throw Failure.invalid }
            let attributes = [kCTFontNameAttribute as String: name] as CFDictionary
            let descriptor = CTFontDescriptorCreateWithAttributes(attributes)
            if let matches = CTFontDescriptorCreateMatchingFontDescriptors(descriptor, mandatory) {
                results[name] = try registry.rows(matches, exact: name)
            } else {
                results[name] = []
            }
        }
        return ["mode": "resolve", "results": results]
    }
}
