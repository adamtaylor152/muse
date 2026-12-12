package com.muse360.music.model

data class LrcWord(
    val timeSec: Double,
    val text: String,
)

data class LrcLine(
    val id: Int,
    val timeSec: Double,
    val text: String,
    val words: List<LrcWord>? = null,
)

object LyricsParser {
    private val lineTimeRegex = Regex("""\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?]""")
    private val wordTimeRegex = Regex("""<(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?>""")
    private val offsetRegex = Regex("""\[offset:\s*([+-]?\d+)\s*]""", RegexOption.IGNORE_CASE)

    fun parseOffsetMs(raw: String?): Int {
        if (raw.isNullOrBlank()) return 0
        val match = offsetRegex.find(raw) ?: return 0
        return match.groupValues[1].toIntOrNull()?.coerceIn(-15_000, 15_000) ?: 0
    }

    fun parse(raw: String?): List<LrcLine> {
        if (raw.isNullOrBlank()) return emptyList()
        val parsed = mutableListOf<Pair<Double, Pair<String, List<LrcWord>?>>>()

        for (rawLine in raw.lines()) {
            val matches = lineTimeRegex.findAll(rawLine).toList()
            if (matches.isEmpty()) continue
            val lastEnd = matches.last().range.last + 1
            val remainder = rawLine.substring(lastEnd).trim()
            if (remainder.isEmpty()) continue

            val wordMatches = wordTimeRegex.findAll(remainder).toList()
            val words: List<LrcWord>?
            val cleanText: String
            if (wordMatches.isNotEmpty()) {
                val list = mutableListOf<LrcWord>()
                for (i in wordMatches.indices) {
                    val wm = wordMatches[i]
                    val start = wm.range.last + 1
                    val end = if (i + 1 < wordMatches.size) wordMatches[i + 1].range.first else remainder.length
                    val seg = remainder.substring(start, end)
                    if (seg.isNotEmpty()) {
                        list += LrcWord(toSeconds(wm.groupValues[1], wm.groupValues[2], wm.groupValues[3]), seg)
                    }
                }
                words = list.takeIf { it.isNotEmpty() }
                cleanText = list.joinToString("") { it.text }.trim()
            } else {
                words = null
                cleanText = remainder
            }

            if (cleanText.isEmpty()) continue
            for (m in matches) {
                val sec = toSeconds(m.groupValues[1], m.groupValues[2], m.groupValues[3])
                parsed += sec to (cleanText to words)
            }
        }

        return parsed
            .sortedBy { it.first }
            .mapIndexed { idx, (time, pair) ->
                LrcLine(id = idx, timeSec = time, text = pair.first, words = pair.second)
            }
    }

    fun activeLineIndex(lines: List<LrcLine>, positionSec: Double, offsetMs: Int = 0): Int? {
        if (lines.isEmpty()) return null
        val adjusted = positionSec + offsetMs / 1000.0
        var active: Int? = null
        for (line in lines) {
            if (line.timeSec <= adjusted) active = line.id else break
        }
        return active
    }

    private fun toSeconds(minStr: String, secStr: String, fracStr: String): Double {
        val m = minStr.toDoubleOrNull() ?: 0.0
        val s = secStr.toDoubleOrNull() ?: 0.0
        val frac = when (fracStr.length) {
            1 -> (fracStr.toDoubleOrNull() ?: 0.0) / 10.0
            2 -> (fracStr.toDoubleOrNull() ?: 0.0) / 100.0
            3 -> (fracStr.toDoubleOrNull() ?: 0.0) / 1000.0
            else -> 0.0
        }
        return m * 60.0 + s + frac
    }
}
