package com.muse360.music.database

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import java.nio.file.Files

class OfflineDownloadManagerTest {
    @Test
    fun storesLocalTracksAndEnforcesRollingLruStorageBudget() = runBlocking {
        val dir = Files.createTempDirectory("muse-offline-test").toFile()
        try {
            val mgr = OfflineDownloadManager(dir)
            mgr.maxStorageBytes = 100
            mgr.storeLocalTrack("t1", ByteArray(60) { 1 }, etag = "e1")
            Thread.sleep(5)
            mgr.storeLocalTrack("t2", ByteArray(60) { 2 }, etag = "e2")

            // Rolling budget (100 bytes) evicts oldest unpinned track t1
            assertNull(mgr.localAudioFile("t1"))
            assertNotNull(mgr.localAudioFile("t2"))
            assertEquals(60L, mgr.totalUsedBytes())
        } finally {
            dir.deleteRecursively()
        }
    }
}
