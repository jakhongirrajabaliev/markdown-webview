import Foundation

#if canImport(UIKit)
    import UIKit
#elseif canImport(AppKit)
    import AppKit
#endif

/// A colored span of the markdown source, drawn on top of the rendered markdown.
///
/// The range is given in the **markdown source** (UTF-16 units, as in `NSString`), so the
/// caller can search the raw text and never has to know how it is rendered. The formatting
/// (headings, bold, tables, lists) stays as it is; only the text color of the range changes.
public struct MarkdownHighlight: Equatable {
    /// UTF-16 range in the markdown source.
    public let range: NSRange
    /// CSS color used in light mode, e.g. `"#ff3b30"`.
    public let color: String
    /// CSS color used in dark mode. `nil` uses `color` in both modes.
    public let darkColor: String?

    public init(range: NSRange, color: String, darkColor: String? = nil) {
        self.range = range
        self.color = color
        self.darkColor = darkColor
    }

    #if canImport(UIKit)
        /// Uses the light and dark variants of a dynamic `UIColor`.
        public init(range: NSRange, color: UIColor) {
            self.init(
                range: range,
                color: color.resolvedColor(with: .init(userInterfaceStyle: .light)).cssColor,
                darkColor: color.resolvedColor(with: .init(userInterfaceStyle: .dark)).cssColor)
        }
    #endif
}

#if canImport(UIKit)
    extension UIColor {
        var cssColor: String {
            var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
            guard getRed(&r, green: &g, blue: &b, alpha: &a) else { return "inherit" }
            let byte: (CGFloat) -> Int = { Int((min(max($0, 0), 1) * 255).rounded()) }
            return "rgba(\(byte(r)), \(byte(g)), \(byte(b)), \(Double(a)))"
        }
    }
#endif

/// Puts invisible markers around the highlighted ranges of a markdown source.
///
/// markdown-it renders the markers as ordinary characters, and the page script turns each
/// marker pair into `<span class="mdwv-hl">`. Markers are private-use characters, so they
/// never collide with markdown syntax.
enum MarkdownHighlightMarkers {
    /// Closes the open highlight.
    static let end: UInt16 = 0xE000
    /// `start + index` opens the highlight with that index.
    static let start: UInt16 = 0xE100
    /// Last usable private-use code unit.
    static let last: UInt16 = 0xF8FF

    static var maxCount: Int { Int(last - start) + 1 }

    /// Removes every marker from `text` (used on text that comes back from the page).
    static func strip(_ text: String) -> String {
        let units = text.utf16.filter { $0 != end && !($0 >= start && $0 <= last) }
        return String(utf16CodeUnits: units, count: units.count)
    }

    static func containsMarkers(_ text: String) -> Bool {
        text.utf16.contains { $0 == end || ($0 >= start && $0 <= last) }
    }

    /// Returns `markdown` with markers inserted around each valid highlight.
    /// Highlights that are empty, out of bounds or overlap an earlier one are skipped.
    static func annotate(_ markdown: String, with highlights: [MarkdownHighlight]) -> String {
        guard !highlights.isEmpty, !containsMarkers(markdown) else { return markdown }
        let source = markdown as NSString
        let length = source.length

        let ordered = highlights.enumerated()
            .filter { index, highlight in
                index < maxCount && highlight.range.location != NSNotFound
                    && highlight.range.length > 0
                    && highlight.range.location >= 0 && NSMaxRange(highlight.range) <= length
            }
            .sorted { $0.element.range.location < $1.element.range.location }

        var units: [UInt16] = []
        units.reserveCapacity(length + ordered.count * 2)
        var cursor = 0
        for (index, highlight) in ordered {
            var location = highlight.range.location
            let upperBound = NSMaxRange(highlight.range)
            guard location >= cursor else { continue }
            // A marker in front of "# ", "- ", "1. " or "> " would turn the block into plain text.
            location = skipBlockSyntax(in: source, from: location, upTo: upperBound)
            guard location < upperBound else { continue }

            append(source, from: cursor, to: location, into: &units)
            units.append(start + UInt16(index))
            append(source, from: location, to: upperBound, into: &units)
            units.append(end)
            cursor = upperBound
        }
        append(source, from: cursor, to: length, into: &units)
        return String(utf16CodeUnits: units, count: units.count)
    }

    private static func append(_ source: NSString, from: Int, to: Int, into units: inout [UInt16]) {
        guard to > from else { return }
        var buffer = [UInt16](repeating: 0, count: to - from)
        source.getCharacters(&buffer, range: NSRange(location: from, length: to - from))
        units.append(contentsOf: buffer)
    }

    private static let blockSyntax = try? NSRegularExpression(
        pattern: #"^[ \t]*(?:(?:#{1,6}|[-*+]|\d{1,9}[.)])[ \t]+|>[ \t]*)+"#)

    /// When `location` is the first visible character of its line, moves it past the block
    /// markers of that line (heading, list item, quote).
    private static func skipBlockSyntax(in source: NSString, from location: Int, upTo limit: Int) -> Int {
        let lineStart = source.lineRange(for: NSRange(location: location, length: 0)).location
        let leading = source.substring(with: NSRange(location: lineStart, length: location - lineStart))
        guard leading.allSatisfy({ $0 == " " || $0 == "\t" }) else { return location }
        let searchRange = NSRange(location: lineStart, length: limit - lineStart)
        guard let match = blockSyntax?.firstMatch(
            in: source as String, options: .anchored, range: searchRange)
        else { return location }
        return max(location, NSMaxRange(match.range))
    }
}
