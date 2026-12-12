package com.muse360.music.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.MusicNote
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil3.compose.AsyncImage
import kotlin.math.abs

object MuseColors {
    val Brand = Color(0xFF1DB954)
    val Background = Color(0xFF07090C)
    val Surface = Color(0xFF11151B)
    val SurfaceElevated = Color(0xFF192029)
    val SecondaryText = Color(0xFF9AA5B1)
    val HiResGold = Color(0xFFF5C542)
    val SweetFadeCyan = Color(0xFF38BDF8)

    private val accents = listOf(
        Color(0xFF1DB954),
        Color(0xFF38BDF8),
        Color(0xFFA855F7),
        Color(0xFFF59E0B),
        Color(0xFFEC4899),
        Color(0xFF14B8A6),
    )

    fun accentFor(seed: String): Color = accents[abs(seed.hashCode()) % accents.size]

    fun formatClock(seconds: Double): String {
        val total = seconds.toInt().coerceAtLeast(0)
        val m = total / 60
        val s = total % 60
        return "%d:%02d".format(m, s)
    }
}

private val MuseDarkScheme = darkColorScheme(
    primary = MuseColors.Brand,
    onPrimary = Color.Black,
    background = MuseColors.Background,
    onBackground = Color.White,
    surface = MuseColors.Surface,
    onSurface = Color.White,
    surfaceVariant = MuseColors.SurfaceElevated,
    onSurfaceVariant = MuseColors.SecondaryText,
)

@Composable
fun MuseTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = MuseDarkScheme, content = content)
}

@Composable
fun ArtworkBox(
    url: String?,
    seed: String,
    size: Dp,
    cornerRadius: Dp = 10.dp,
    modifier: Modifier = Modifier,
) {
    val accent = MuseColors.accentFor(seed)
    Box(
        modifier = modifier
            .size(size)
            .clip(RoundedCornerShape(cornerRadius))
            .background(
                Brush.linearGradient(listOf(accent.copy(alpha = 0.42f), MuseColors.SurfaceElevated)),
            ),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = Icons.Rounded.MusicNote,
            contentDescription = null,
            tint = Color.White.copy(alpha = 0.55f),
            modifier = Modifier.size(size * 0.42f),
        )
        if (!url.isNullOrBlank()) {
            AsyncImage(
                model = url,
                contentDescription = null,
                contentScale = ContentScale.Crop,
                modifier = Modifier.matchParentSize(),
            )
        }
    }
}

@Composable
fun QualityBadgePill(
    text: String,
    isHiRes: Boolean = false,
    isLossless: Boolean = false,
) {
    val fg = when {
        isHiRes -> MuseColors.HiResGold
        isLossless -> MuseColors.Brand
        else -> MuseColors.SecondaryText
    }
    Text(
        text = text,
        color = fg,
        fontSize = 10.sp,
        fontWeight = FontWeight.Bold,
        modifier = Modifier
            .clip(RoundedCornerShape(99.dp))
            .background(fg.copy(alpha = 0.16f))
            .padding(horizontal = 7.dp, vertical = 2.dp),
    )
}
