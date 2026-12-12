package com.muse360.music

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import com.muse360.music.ui.MuseMainScreen
import com.muse360.music.ui.MuseTheme
import com.muse360.music.ui.OnboardingScreen

class MainActivity : ComponentActivity() {
    private val appState: MuseAppState
        get() = (application as MuseApplication).appState

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        handleIntent(intent)

        setContent {
            MuseTheme {
                val ui by appState.uiState.collectAsState()
                if (ui.isSignedIn) {
                    MuseMainScreen(appState = appState)
                } else {
                    OnboardingScreen(appState = appState)
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIntent(intent)
    }

    private fun handleIntent(intent: Intent?) {
        val data = intent?.dataString ?: return
        appState.handleDeepLink(data)
    }
}
