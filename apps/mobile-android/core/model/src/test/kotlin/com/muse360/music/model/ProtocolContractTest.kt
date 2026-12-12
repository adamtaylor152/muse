package com.muse360.music.model

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class ProtocolContractTest {

    private fun fixtureFile(name: String): File {
        val candidates = listOf(
            File("../../../../packages/music-protocol/fixtures/$name"),
            File("../../../packages/music-protocol/fixtures/$name"),
            File("../../packages/music-protocol/fixtures/$name"),
        )
        return candidates.firstOrNull { it.exists() }
            ?: error("Could not locate golden fixture $name from ${File(".").absolutePath}")
    }

    @Test
    fun goldenFixturesDecodeCleanlyFromSharedMusicProtocol() {
        val discovery = MuseJson.decodeFromString<ServerDiscoveryInfo>(fixtureFile("server-discovery.json").readText())
        assertEquals(MUSIC_PROTOCOL_VERSION, discovery.protocolVersion)
        assertEquals("Home Muse Server", discovery.serverName)
        assertTrue(discovery.authMethods.local)

        val auth = MuseJson.decodeFromString<MobileAuthSessionResponse>(fixtureFile("mobile-auth-session.json").readText())
        assertEquals(MobilePlatform.IOS, auth.platform)
        assertEquals("adam", auth.user?.username)

        val delta = MuseJson.decodeFromString<MusicDeltaSyncResponse>(fixtureFile("delta-sync-page.json").readText())
        assertEquals("delta", delta.mode)
        assertTrue(delta.tracks.isNotEmpty())
        assertTrue(delta.albums.isNotEmpty())
        assertTrue(delta.playlists.isNotEmpty())
        assertTrue(delta.radioStations.isNotEmpty())

        val manifest = MuseJson.decodeFromString<BatchOfflineManifestResponse>(fixtureFile("batch-offline-manifest.json").readText())
        assertEquals(MobileStreamProfile.HIGH, manifest.profile)
        assertEquals(1, manifest.bundles.size)
        assertEquals(1, manifest.uniqueTracks.size)

        val tree = MuseJson.decodeFromString<AutomotiveTreeResponse>(fixtureFile("automotive-tree.json").readText())
        assertEquals("root", tree.parentId)
        assertEquals(5, tree.nodes.size)
    }

    @Test
    fun pairingUriRoundTripAndValidation() {
        val parsed = PairingUriParser.parse("musemusic://pair?v=1&code=ab12cd&lan=http%3A%2F%2F192.168.1.50%3A4000&public=https%3A%2F%2Fmusic.example.com&name=Home")
        assertNotNull(parsed)
        assertEquals("AB12CD", parsed!!.code)
        assertEquals("http://192.168.1.50:4000", parsed.lanUrl)
        assertEquals("https://music.example.com", parsed.publicUrl)
        assertEquals("Home", parsed.serverName)

        assertNull(PairingUriParser.parse("https://evil.example.com/pair?code=ABC123"))
        assertNull(PairingUriParser.parse("musemusic://pair?code=AB"))
    }

    @Test
    fun enhancedElrcKaraokeAndOffsetParsing() {
        val raw = """
            [offset:-250]
            [00:01.00]<00:01.00>Waiting <00:01.50>in <00:01.80>a <00:02.00>car
            [00:04.50]Waiting for a ride in the dark
        """.trimIndent()
        assertEquals(-250, LyricsParser.parseOffsetMs(raw))
        val lines = LyricsParser.parse(raw)
        assertEquals(2, lines.size)
        assertEquals("Waiting in a car", lines[0].text)
        assertEquals(4, lines[0].words?.size)
        assertEquals(0, LyricsParser.activeLineIndex(lines, 2.0, 0))
        assertEquals(1, LyricsParser.activeLineIndex(lines, 5.0, 0))
    }

    @Test
    fun equalizerClampingEbuR128AndSweetFadesMath() {
        val eq = EqualizerConfig().withBand(0, 20.0).withBand(9, -20.0)
        assertEquals(12.0, eq.gainsDb[0], 0.001)
        assertEquals(-12.0, eq.gainsDb[9], 0.001)
        assertEquals(EqPreset.CUSTOM, eq.preset)

        val analysis = SyncAudioAnalysisDto(trackLufs = -22.0, trackGainDb = 8.0, trackPeakDb = -2.0, outroStartSec = 195.0, introEndSec = 3.0)
        // Raw gain +8 dB exceeds -1.0 - (-2.0) = +1.0 dB headroom, so true-peak clamp limits to +1.0 dB
        val safeGain = EqualizerConfig.computeLoudnessGainDb(LoudnessNormalizeMode.TRACK, analysis, false)
        assertEquals(1.0, safeGain, 0.001)

        val plan = SweetFadesCalculator.plan(CrossfadeMode.SWEET, 200.0, analysis, analysis, isSameAlbumSequential = false)
        assertNotNull(plan)
        assertEquals(195.0, plan!!.triggerAtSec, 0.01)
        assertNull(SweetFadesCalculator.plan(CrossfadeMode.SWEET, 200.0, analysis, analysis, isSameAlbumSequential = true))

        val (outG, inG) = SweetFadesCalculator.equalPowerGains(0.5)
        assertEquals(1.0f, outG * outG + inG * inG, 0.001f)
    }

    @Test
    fun playbackQueueMoveAndRemove() {
        val t1 = PlayableItem.Track(SyncTrackDto(fileId = "1", workId = "w1", title = "A", artistName = "X"))
        val t2 = PlayableItem.Track(SyncTrackDto(fileId = "2", workId = "w1", title = "B", artistName = "X"))
        val t3 = PlayableItem.Track(SyncTrackDto(fileId = "3", workId = "w1", title = "C", artistName = "X"))
        var q = PlaybackQueueState(items = listOf(t1, t2, t3), currentIndex = 0)
        assertEquals(1, q.nextIndex(manual = true))
        q = q.move(0, 2)
        assertEquals(2, q.currentIndex)
        val (afterRemove, removedCur) = q.removeAt(2)
        assertTrue(removedCur)
        assertEquals(1, afterRemove.currentIndex)
        assertFalse(afterRemove.items.isEmpty())
    }
}
