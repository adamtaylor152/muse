package com.muse360.music.sync

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.muse360.music.MuseApplication
import java.util.concurrent.TimeUnit

/**
 * WorkManager periodic background worker keeping the local SQLite library replica synced
 * and flushing offline scrobble outbox entries automatically on reconnect.
 */
class MuseSyncWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val app = applicationContext as? MuseApplication ?: return Result.success()
        val session = app.appState.apiClient.currentSession() ?: return Result.success()
        if (session.accessToken.isBlank()) return Result.success()
        return if (app.appState.syncNowSuspending()) Result.success() else Result.retry()
    }

    companion object {
        private const val UNIQUE_NAME = "muse_periodic_delta_sync"

        fun schedule(context: Context, wifiOnly: Boolean = false) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(if (wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED)
                .build()
            val req = PeriodicWorkRequestBuilder<MuseSyncWorker>(6, TimeUnit.HOURS)
                .setConstraints(constraints)
                .build()
            WorkManager.getInstance(context.applicationContext)
                .enqueueUniquePeriodicWork(UNIQUE_NAME, ExistingPeriodicWorkPolicy.UPDATE, req)
        }

        fun cancel(context: Context) {
            WorkManager.getInstance(context.applicationContext).cancelUniqueWork(UNIQUE_NAME)
        }
    }
}
