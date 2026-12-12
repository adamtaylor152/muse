package com.muse360.music.database

import com.muse360.music.network.MuseApiClient

class DeltaSyncEngine(
    private val api: MuseApiClient,
    private val store: SQLiteLibraryStore,
) {
    suspend fun syncNow(): Int {
        var cursor = store.getCursor()
        var pages = 0
        do {
            val page = api.fetchDeltaSync(cursor = cursor, limit = 500)
            store.applyDelta(page)
            cursor = page.nextCursor
            pages += 1
        } while (page.hasMore && pages < 50)
        flushOutbox()
        return pages
    }

    suspend fun flushOutbox(): Int {
        val pending = store.fetchPendingScrobbles(50)
        if (pending.isEmpty()) return 0
        return runCatching {
            api.submitScrobbleBatch(pending)
            store.deleteScrobbles(pending.map { it.playId })
            pending.size
        }.getOrDefault(0)
    }
}
