package com.muse360.music.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.widget.RemoteViews
import com.muse360.music.MainActivity
import com.muse360.music.MuseApplication
import com.muse360.music.R

/**
 * Home Screen Now Playing Widget with live Play/Pause, Next, Previous, and Open App controls.
 */
class MuseWidgetProvider : AppWidgetProvider() {

    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        updateAllWidgets(context)
    }

    override fun onReceive(context: Context, intent: Intent) {
        super.onReceive(context, intent)
        val appState = (context.applicationContext as? MuseApplication)?.appState ?: return
        when (intent.action) {
            ACTION_PLAY_PAUSE -> appState.player.togglePlayPause()
            ACTION_NEXT -> appState.player.nextTrack(manual = true)
            ACTION_PREV -> appState.player.previousTrack()
            else -> return
        }
        updateAllWidgets(context)
    }

    companion object {
        const val ACTION_PLAY_PAUSE = "com.muse360.music.widget.PLAY_PAUSE"
        const val ACTION_NEXT = "com.muse360.music.widget.NEXT"
        const val ACTION_PREV = "com.muse360.music.widget.PREV"

        fun updateAllWidgets(context: Context) {
            val mgr = AppWidgetManager.getInstance(context)
            val ids = mgr.getAppWidgetIds(ComponentName(context, MuseWidgetProvider::class.java))
            if (ids.isEmpty()) return

            val appState = (context.applicationContext as? MuseApplication)?.appState
            val audio = appState?.player?.state?.value
            val item = audio?.currentItem

            val views = RemoteViews(context.packageName, R.layout.muse_widget)
            views.setTextViewText(R.id.widget_badge, audio?.signalPath?.sourceLabel?.takeIf { it != "Idle" } ?: "MUSE MUSIC")
            views.setTextViewText(R.id.widget_title, item?.title ?: "Ready to play")
            views.setTextViewText(R.id.widget_artist, item?.subtitle ?: "Tap to open Muse Music")
            views.setTextViewText(R.id.widget_play_pause, if (audio?.isPlaying == true) "⏸" else "▶")

            val openIntent = PendingIntent.getActivity(
                context,
                0,
                Intent(context, MainActivity::class.java),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            views.setOnClickPendingIntent(R.id.widget_root, openIntent)
            views.setOnClickPendingIntent(R.id.widget_play_pause, actionIntent(context, ACTION_PLAY_PAUSE, 1))
            views.setOnClickPendingIntent(R.id.widget_next, actionIntent(context, ACTION_NEXT, 2))
            views.setOnClickPendingIntent(R.id.widget_prev, actionIntent(context, ACTION_PREV, 3))

            for (id in ids) mgr.updateAppWidget(id, views)
        }

        private fun actionIntent(context: Context, action: String, reqCode: Int): PendingIntent =
            PendingIntent.getBroadcast(
                context,
                reqCode,
                Intent(context, MuseWidgetProvider::class.java).setAction(action),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
    }
}
