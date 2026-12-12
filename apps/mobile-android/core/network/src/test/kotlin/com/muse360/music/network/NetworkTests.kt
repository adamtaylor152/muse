package com.muse360.music.network

import com.muse360.music.model.MuseSseMessage
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class NetworkTests {

    @Test
    fun sseParserHandlesConnectCommandsAnnouncementsAndJam() {
        val upd = MuseSseParser.parse("music-connect", """{"kind":"players-updated"}""")
        assertEquals(MuseSseMessage.PlayersUpdated, upd)

        val cmd = MuseSseParser.parse(
            "music-connect",
            """{"kind":"command","targetClientId":"android-1","fromUser":"adam","command":{"action":"pause"}}""",
        )
        assertTrue(cmd is MuseSseMessage.ConnectCommand)
        assertEquals("pause", (cmd as MuseSseMessage.ConnectCommand).command.action)

        val ann = MuseSseParser.parse(
            "music-connect",
            """{"kind":"announce","targetClientId":"android-1","text":"Dinner is ready","volume":0.8}""",
        )
        assertTrue(ann is MuseSseMessage.ConnectAnnounce)
        assertEquals("Dinner is ready", (ann as MuseSseMessage.ConnectAnnounce).announce.text)

        val jam = MuseSseParser.parse("music-jam", """{"kind":"updated","code":"MUSE42"}""")
        assertEquals(MuseSseMessage.JamUpdated("MUSE42", "updated"), jam)
    }
}
