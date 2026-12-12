import Foundation

public struct LrcWord: Sendable, Equatable, Identifiable {
    public let id: Int
    public let timeSec: Double
    public let endSec: Double?
    public let text: String

    public init(id: Int, timeSec: Double, endSec: Double? = nil, text: String) {
        self.id = id
        self.timeSec = timeSec
        self.endSec = endSec
        self.text = text
    }
}

public struct LrcLine: Sendable, Equatable, Identifiable {
    public let id: Int
    public let timeSec: Double
    public let endSec: Double?
    public let text: String
    public let words: [LrcWord]?

    public init(id: Int, timeSec: Double, endSec: Double? = nil, text: String, words: [LrcWord]? = nil) {
        self.id = id
        self.timeSec = timeSec
        self.endSec = endSec
        self.text = text
        self.words = words
    }
}

/// Parses standard LRC (`[mm:ss.xx]`) and Enhanced word-by-word ELRC (`<mm:ss.xx>`) lyrics plus `[offset:±ms]`.
public enum LyricsParser {
    private static let offsetRegex = try! NSRegularExpression(pattern: "\\[offset:\\s*([+-]?\\d+)\\s*\\]", options: .caseInsensitive)
    private static let lineTagRegex = try! NSRegularExpression(pattern: "\\[(\\d{1,3}):(\\d{2})(?:\\.(\\d{1,3}))?\\]")
    private static let wordTagRegex = try! NSRegularExpression(pattern: "<(\\d{1,3}):(\\d{2})(?:\\.(\\d{1,3}))?>")

    public static func parseOffsetMs(_ raw: String?) -> Int {
        guard let raw, !raw.isEmpty else { return 0 }
        let range = NSRange(raw.startIndex..<raw.endIndex, in: raw)
        guard let match = offsetRegex.firstMatch(in: raw, range: range),
              let numRange = Range(match.range(at: 1), in: raw),
              let val = Int(raw[numRange]) else {
            return 0
        }
        return max(-15_000, min(15_000, val))
    }

    public static func parse(_ raw: String?) -> [LrcLine] {
        guard let raw, !raw.isEmpty else { return [] }
        var temp: [(timeSec: Double, text: String, words: [LrcWord]?)] = []

        for rawLine in raw.components(separatedBy: .newlines) {
            let nsLine = rawLine as NSString
            let fullRange = NSRange(location: 0, length: nsLine.length)
            let matches = lineTagRegex.matches(in: rawLine, range: fullRange)
            guard !matches.isEmpty else { continue }

            var times: [Double] = []
            for m in matches {
                let mins = Double(nsLine.substring(with: m.range(at: 1))) ?? 0
                let secs = Double(nsLine.substring(with: m.range(at: 2))) ?? 0
                let fracStr = m.range(at: 3).location != NSNotFound ? nsLine.substring(with: m.range(at: 3)) : ""
                let ms = fracStr.isEmpty ? 0 : (Double(fracStr.padding(toLength: 3, withPad: "0", startingAt: 0)) ?? 0)
                times.append(mins * 60.0 + secs + ms / 1000.0)
            }

            let stripped = lineTagRegex.stringByReplacingMatches(in: rawLine, range: fullRange, withTemplate: "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !stripped.isEmpty else { continue }

            for t in times {
                let (plain, words) = parseElrcWords(stripped, lineTimeSec: t)
                if !plain.isEmpty {
                    temp.append((t, plain, words))
                }
            }
        }

        temp.sort { $0.timeSec < $1.timeSec }

        var result: [LrcLine] = []
        for idx in temp.indices {
            let item = temp[idx]
            let nextTime = (idx + 1 < temp.count) ? temp[idx + 1].timeSec : nil
            var adjustedWords = item.words
            if var words = adjustedWords, !words.isEmpty, words[words.count - 1].endSec == nil, let nextTime {
                let last = words[words.count - 1]
                words[words.count - 1] = LrcWord(id: last.id, timeSec: last.timeSec, endSec: nextTime, text: last.text)
                adjustedWords = words
            }
            result.append(LrcLine(id: idx, timeSec: item.timeSec, endSec: nextTime, text: item.text, words: adjustedWords))
        }
        return result
    }

    private static func parseElrcWords(_ text: String, lineTimeSec: Double) -> (String, [LrcWord]?) {
        let ns = text as NSString
        let matches = wordTagRegex.matches(in: text, range: NSRange(location: 0, length: ns.length))
        guard !matches.isEmpty else {
            return (text.trimmingCharacters(in: .whitespacesAndNewlines), nil)
        }

        var words: [LrcWord] = []
        var cursor = 0
        var curTime = lineTimeSec
        var terminalTime: Double?

        for m in matches {
            let mins = Double(ns.substring(with: m.range(at: 1))) ?? 0
            let secs = Double(ns.substring(with: m.range(at: 2))) ?? 0
            let fracStr = m.range(at: 3).location != NSNotFound ? ns.substring(with: m.range(at: 3)) : ""
            let ms = fracStr.isEmpty ? 0 : (Double(fracStr.padding(toLength: 3, withPad: "0", startingAt: 0)) ?? 0)
            let tagTime = mins * 60.0 + secs + ms / 1000.0

            if m.range.location > cursor {
                let chunk = ns.substring(with: NSRange(location: cursor, length: m.range.location - cursor))
                if !chunk.trimmingCharacters(in: .whitespaces).isEmpty || !words.isEmpty {
                    words.append(LrcWord(id: words.count, timeSec: curTime, endSec: tagTime, text: chunk))
                }
            }
            curTime = tagTime
            terminalTime = tagTime
            cursor = m.range.location + m.range.length
        }

        if cursor < ns.length {
            let tail = ns.substring(from: cursor)
            if !tail.trimmingCharacters(in: .whitespaces).isEmpty {
                words.append(LrcWord(id: words.count, timeSec: curTime, endSec: nil, text: tail))
            }
        } else if !words.isEmpty, let terminalTime, words[words.count - 1].endSec == nil {
            let last = words[words.count - 1]
            words[words.count - 1] = LrcWord(id: last.id, timeSec: last.timeSec, endSec: terminalTime, text: last.text)
        }

        let plain = words.map(\.text).joined().replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return (plain, words.isEmpty ? nil : words)
    }

    public static func activeLineIndex(in lines: [LrcLine], at positionSec: Double, offsetMs: Int = 0) -> Int? {
        let adjusted = positionSec + Double(offsetMs) / 1000.0
        guard !lines.isEmpty else { return nil }
        var idx: Int?
        for (i, line) in lines.enumerated() {
            if line.timeSec <= adjusted + 0.05 {
                idx = i
            } else {
                break
            }
        }
        return idx
    }
}
