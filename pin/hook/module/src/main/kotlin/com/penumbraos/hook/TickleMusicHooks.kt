package com.penumbraos.hook

import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Parcelable
import android.util.Log
import com.penumbraos.stockaibus.contract.StockSymbols
import de.robv.android.xposed.XC_MethodHook
import de.robv.android.xposed.XposedBridge
import java.lang.ref.WeakReference
import java.nio.charset.StandardCharsets
import java.time.Instant
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

/**
 * Deeply hooks `humane.experience.tickle.ui.music.MusicScroller` and publishes
 * live playback state from `humane.experience.music.playback.MediaManager` so
 * Tickle's Music sub-experience controls real music instead of displaying 10
 * hardcoded Pulp Fiction / Kill Bill demo tracks.
 *
 * Stock references:
 * - `humane.experience.tickle.ui.music.MusicScroller` (lines 68-118, 229-284):
 *   hardcodes 10 demo `TrackItem`s and only flips `mPlayPauseButton.nextCard()`
 *   on `Finger.THUMB` without routing any playback action.
 * - `humaneinternal.system.intent.actions.media.*`: `PauseMusicAction`,
 *   `ResumeMusicAction`, `NextTrackAction`, `PreviousTrackAction`,
 *   `PlayFeaturedMusicAction`, `PlayFavoriteTracksAction`, `PlayMusicAction`.
 * - `humane.experience.music.playback.MediaManager` (`initializeSharedInstance`,
 *   `flush`, `isPlaying`, `mediaQueue`) and
 *   `humane.system.ExperienceActionRouter.routeMusicIsPlaying(boolean, boolean)`.
 * - Stock manifests of both `humane.experience.music` and `humane.experience.tickle`
 *   declare `humane.permission.RECEIVE_SIGNATURE_BROADCAST`.
 *
 * INFERRED: Signature-permission-guarded broadcast protocol between
 * `humane.experience.music` and `humane.experience.tickle` carrying only
 * bounded playback display metadata (never credentials, IDs, or stream URLs).
 */

internal data class TickleMusicTrack(
    val title: String,
    val album: String,
    val artists: List<String>,
)

internal data class TickleMusicSnapshot(
    val isPlaying: Boolean,
    val currentIndex: Int,
    val tracks: List<TickleMusicTrack>,
)

internal enum class TickleMusicEntryKind {
    ACTIVE_TRACK,
    QUEUE_TRACK,
    PLAY_FEATURED,
    PLAY_FAVORITES,
    OPEN_MUSIC,
}

internal data class TickleMusicEntry(
    val title: String,
    val album: String,
    val artists: List<String>,
    val kind: TickleMusicEntryKind,
)

internal sealed interface TickleMusicCommand {
    object Pause : TickleMusicCommand
    object Resume : TickleMusicCommand
    object NextTrack : TickleMusicCommand
    object PreviousTrack : TickleMusicCommand
    data class PlayTrack(val title: String, val artist: String?) : TickleMusicCommand
    object PlayFeatured : TickleMusicCommand
    object PlayFavorites : TickleMusicCommand
    object LaunchMusicApp : TickleMusicCommand
    object None : TickleMusicCommand
}

internal object TickleMusicSnapshotCodec {
    const val ACTION_MUSIC_SNAPSHOT = "com.penumbraos.action.TICKLE_MUSIC_SNAPSHOT"
    const val ACTION_REQUEST_MUSIC_STATE = "com.penumbraos.action.TICKLE_REQUEST_MUSIC_STATE"
    const val EXTRA_PAYLOAD = "payload"
    const val SIGNATURE_PERMISSION = "humane.permission.RECEIVE_SIGNATURE_BROADCAST"
    const val MAX_TRACKS = 10
    const val MAX_ARTISTS_PER_TRACK = 4
    const val MAX_FIELD_CHARS = 160
    const val MAX_PAYLOAD_BYTES = 32 * 1024

    fun sanitizeText(raw: String?): String {
        if (raw == null) return ""
        val cleaned = buildString(raw.length.coerceAtMost(MAX_FIELD_CHARS)) {
            for (ch in raw) {
                if (length >= MAX_FIELD_CHARS) break
                if (ch >= ' ' && ch != '\u007f') append(ch)
            }
        }
        return cleaned.trim()
    }

    fun encode(snapshot: TickleMusicSnapshot): String {
        val cappedTracks = snapshot.tracks.take(MAX_TRACKS)
        val safeIndex = if (cappedTracks.isEmpty()) {
            0
        } else {
            snapshot.currentIndex.coerceIn(0, cappedTracks.lastIndex)
        }
        val tracksJson = JSONArray()
        for (track in cappedTracks) {
            val artistsJson = JSONArray()
            track.artists
                .map(::sanitizeText)
                .filter(String::isNotEmpty)
                .take(MAX_ARTISTS_PER_TRACK)
                .forEach { artistsJson.put(it) }
            tracksJson.put(
                JSONObject()
                    .put("title", sanitizeText(track.title))
                    .put("album", sanitizeText(track.album))
                    .put("artists", artistsJson),
            )
        }
        return JSONObject()
            .put("isPlaying", snapshot.isPlaying)
            .put("currentIndex", safeIndex)
            .put("tracks", tracksJson)
            .toString()
    }

    fun parse(payload: String?): TickleMusicSnapshot? {
        if (payload.isNullOrBlank()) return null
        if (payload.toByteArray(StandardCharsets.UTF_8).size > MAX_PAYLOAD_BYTES) return null
        return try {
            val root = JSONObject(payload)
            val isPlaying = root.optBoolean("isPlaying", false)
            val tracksArray = root.optJSONArray("tracks") ?: JSONArray()
            val tracks = ArrayList<TickleMusicTrack>(tracksArray.length().coerceAtMost(MAX_TRACKS))
            val count = tracksArray.length().coerceAtMost(MAX_TRACKS)
            for (i in 0 until count) {
                val obj = tracksArray.optJSONObject(i) ?: continue
                val title = sanitizeText(obj.optString("title", ""))
                if (title.isEmpty()) continue
                val album = sanitizeText(obj.optString("album", ""))
                val artistsArray = obj.optJSONArray("artists") ?: JSONArray()
                val artists = ArrayList<String>()
                val artistCount = artistsArray.length().coerceAtMost(MAX_ARTISTS_PER_TRACK)
                for (j in 0 until artistCount) {
                    val artist = sanitizeText(artistsArray.optString(j, ""))
                    if (artist.isNotEmpty()) artists.add(artist)
                }
                if (artists.isEmpty()) artists.add("Unknown artist")
                tracks.add(TickleMusicTrack(title = title, album = album, artists = artists))
            }
            val currentIndex = if (tracks.isEmpty()) {
                0
            } else {
                root.optInt("currentIndex", 0).coerceIn(0, tracks.lastIndex)
            }
            TickleMusicSnapshot(isPlaying = isPlaying, currentIndex = currentIndex, tracks = tracks)
        } catch (_: Throwable) {
            null
        }
    }
}

internal fun buildTickleMusicEntries(snapshot: TickleMusicSnapshot?): List<TickleMusicEntry> {
    val openMusic = TickleMusicEntry(
        title = "Open Music",
        album = "",
        artists = listOf("Full player & queue"),
        kind = TickleMusicEntryKind.OPEN_MUSIC,
    )
    if (snapshot == null || snapshot.tracks.isEmpty()) {
        return listOf(
            TickleMusicEntry(
                title = "Play Featured",
                album = "",
                artists = listOf("Your music service"),
                kind = TickleMusicEntryKind.PLAY_FEATURED,
            ),
            TickleMusicEntry(
                title = "Play Favorites",
                album = "",
                artists = listOf("Your saved tracks"),
                kind = TickleMusicEntryKind.PLAY_FAVORITES,
            ),
            openMusic,
        )
    }

    val safeIndex = snapshot.currentIndex.coerceIn(0, snapshot.tracks.lastIndex)
    val result = ArrayList<TickleMusicEntry>(snapshot.tracks.size + 1)
    snapshot.tracks.forEachIndexed { index, track ->
        result.add(
            TickleMusicEntry(
                title = track.title,
                album = track.album,
                artists = track.artists,
                kind = if (index == safeIndex) {
                    TickleMusicEntryKind.ACTIVE_TRACK
                } else {
                    TickleMusicEntryKind.QUEUE_TRACK
                },
            ),
        )
    }
    result.add(openMusic)
    return result
}

internal fun resolveMusicThumbCommand(
    entry: TickleMusicEntry?,
    isCurrentlyPlaying: Boolean,
): TickleMusicCommand = when (entry?.kind) {
    TickleMusicEntryKind.ACTIVE_TRACK -> if (isCurrentlyPlaying) {
        TickleMusicCommand.Pause
    } else {
        TickleMusicCommand.Resume
    }
    TickleMusicEntryKind.QUEUE_TRACK -> TickleMusicCommand.PlayTrack(
        title = entry.title,
        artist = entry.artists.firstOrNull()?.takeIf { it.isNotBlank() && it != "Unknown artist" },
    )
    TickleMusicEntryKind.PLAY_FEATURED -> TickleMusicCommand.PlayFeatured
    TickleMusicEntryKind.PLAY_FAVORITES -> TickleMusicCommand.PlayFavorites
    TickleMusicEntryKind.OPEN_MUSIC -> TickleMusicCommand.LaunchMusicApp
    null -> TickleMusicCommand.None
}

internal fun resolveMusicStepCommand(
    from: TickleMusicEntry?,
    to: TickleMusicEntry?,
    delta: Int,
    wasLongPress: Boolean,
): TickleMusicCommand {
    if (wasLongPress || from == null || to == null) return TickleMusicCommand.None
    val fromIsTrack = from.kind == TickleMusicEntryKind.ACTIVE_TRACK ||
        from.kind == TickleMusicEntryKind.QUEUE_TRACK
    val toIsTrack = to.kind == TickleMusicEntryKind.ACTIVE_TRACK ||
        to.kind == TickleMusicEntryKind.QUEUE_TRACK
    if (!fromIsTrack || !toIsTrack) return TickleMusicCommand.None
    return when {
        delta > 0 -> TickleMusicCommand.NextTrack
        delta < 0 -> TickleMusicCommand.PreviousTrack
        else -> TickleMusicCommand.None
    }
}

internal fun shouldAdvancePlayPauseStack(
    showingPauseIcon: Boolean,
    isPlaying: Boolean,
): Boolean = showingPauseIcon != isPlaying

/**
 * Installed inside `humane.experience.music` by [MusicHooks]. Publishes real
 * queue/playback state snapshots to `humane.experience.tickle` guarded by
 * `humane.permission.RECEIVE_SIGNATURE_BROADCAST`.
 */
object TickleMusicStatePublisher {
    private const val TAG = "LumaCompatibility"

    @Volatile
    private var installed = false
    @Volatile
    private var receiverRegistered = false
    @Volatile
    private var musicContext: Context? = null
    @Volatile
    private var mediaManagerClassRef: Class<*>? = null

    @Synchronized
    fun install(cl: ClassLoader) {
        if (installed) return
        try {
            val mediaManagerClass = cl.loadClass("humane.experience.music.playback.MediaManager")
            mediaManagerClassRef = mediaManagerClass
            val experienceAiAccessClass = cl.loadClass("humane.system.ExperienceAiAccess")

            HookUtils.hookMethodAfter(
                mediaManagerClass,
                "initializeSharedInstance",
                arrayOf(Context::class.java, experienceAiAccessClass),
            ) { param ->
                val ctx = (param.args.getOrNull(0) as? Context)?.applicationContext ?: return@hookMethodAfter
                musicContext = ctx
                registerRefreshReceiver(ctx)
                publishCurrentState()
            }

            HookUtils.hookMethodAfter(
                mediaManagerClass,
                "flush",
                emptyArray(),
            ) {
                publishCurrentState()
            }

            val routerClass = cl.loadClass("humane.system.ExperienceActionRouter")
            HookUtils.hookMethodAfter(
                routerClass,
                "routeMusicIsPlaying",
                arrayOf(Boolean::class.javaPrimitiveType!!, Boolean::class.javaPrimitiveType!!),
            ) {
                publishCurrentState()
            }

            val queueClass = cl.loadClass("humane.experience.music.playback.queue.MediaQueue")
            HookUtils.hookMethodAfter(
                queueClass,
                "addToUpNextQueue",
                arrayOf(List::class.java),
            ) {
                publishCurrentState()
            }

            installed = true
            Log.w(TAG, "  TickleMusicStatePublisher installed in Music process")
        } catch (t: Throwable) {
            Log.w(TAG, "  TickleMusicStatePublisher unavailable: ${t.javaClass.simpleName}")
        }
    }

    @Suppress("UnspecifiedRegisterReceiverFlag")
    @Synchronized
    private fun registerRefreshReceiver(context: Context) {
        if (receiverRegistered) return
        try {
            val filter = IntentFilter(TickleMusicSnapshotCodec.ACTION_REQUEST_MUSIC_STATE)
            val receiver = object : BroadcastReceiver() {
                override fun onReceive(ctx: Context?, intent: Intent?) {
                    if (intent?.action == TickleMusicSnapshotCodec.ACTION_REQUEST_MUSIC_STATE) {
                        publishCurrentState()
                    }
                }
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                context.registerReceiver(
                    receiver,
                    filter,
                    TickleMusicSnapshotCodec.SIGNATURE_PERMISSION,
                    null,
                    Context.RECEIVER_EXPORTED,
                )
            } else {
                context.registerReceiver(
                    receiver,
                    filter,
                    TickleMusicSnapshotCodec.SIGNATURE_PERMISSION,
                    null,
                )
            }
            receiverRegistered = true
        } catch (t: Throwable) {
            Log.w(TAG, "  TickleMusicStatePublisher receiver registration failed: ${t.javaClass.simpleName}")
        }
    }

    private fun publishCurrentState() {
        val ctx = musicContext ?: return
        val managerClass = mediaManagerClassRef ?: return
        runCatching {
            val manager = managerClass.getMethod("sharedInstance").invoke(null) ?: return
            val isPlaying = managerClass.getMethod("isPlaying").invoke(manager) as? Boolean ?: false
            val queue = managerClass.getMethod("mediaQueue").invoke(manager) ?: return

            val tracks = ArrayList<TickleMusicTrack>()
            val currentItem = queue.javaClass.getMethod("currentMediaItem").invoke(queue)
            if (currentItem != null) {
                extractTrack(currentItem)?.let { tracks.add(it) }
            }
            val upNext = queue.javaClass.getMethod("getUpNextMediaItems").invoke(queue) as? List<*>
            if (upNext != null) {
                for (item in upNext) {
                    if (tracks.size >= TickleMusicSnapshotCodec.MAX_TRACKS) break
                    if (item != null) extractTrack(item)?.let { tracks.add(it) }
                }
            }

            val payload = TickleMusicSnapshotCodec.encode(
                TickleMusicSnapshot(
                    isPlaying = isPlaying,
                    currentIndex = 0,
                    tracks = tracks,
                ),
            )
            val broadcast = Intent(TickleMusicSnapshotCodec.ACTION_MUSIC_SNAPSHOT)
                .setPackage(StockSymbols.Tickle.PACKAGE)
                .putExtra(TickleMusicSnapshotCodec.EXTRA_PAYLOAD, payload)
            ctx.sendBroadcast(broadcast, TickleMusicSnapshotCodec.SIGNATURE_PERMISSION)
        }
    }

    private fun extractTrack(mediaItem: Any): TickleMusicTrack? {
        val title = runCatching {
            mediaItem.javaClass.getMethod("getTitle").invoke(mediaItem) as? String
        }.getOrNull()?.let(TickleMusicSnapshotCodec::sanitizeText).orEmpty()
        if (title.isEmpty()) return null
        val album = runCatching {
            mediaItem.javaClass.getMethod("getAlbumName").invoke(mediaItem) as? String
        }.getOrNull()?.let(TickleMusicSnapshotCodec::sanitizeText).orEmpty()
        val rawArtists = runCatching {
            mediaItem.javaClass.getMethod("getArtistNames").invoke(mediaItem) as? List<*>
        }.getOrNull().orEmpty()
        val artists = rawArtists.mapNotNull { (it as? String)?.let(TickleMusicSnapshotCodec::sanitizeText) }
            .filter(String::isNotEmpty)
            .ifEmpty { listOf("Unknown artist") }
        return TickleMusicTrack(title = title, album = album, artists = artists)
    }
}

/**
 * Installed inside `humane.experience.tickle` by [TickleHooks]. Replaces the
 * hardcoded Pulp Fiction demo track list in `MusicScroller` with live playback
 * controls and real queue data from [TickleMusicStatePublisher].
 */
object TickleMusicHooks {
    private const val TAG = "LumaCompatibility"
    private const val STOCK_ACTION_INTENT = "humane.intent.action.ACTION"
    private const val STOCK_ACTION_EXTRA = "a"
    private const val MAX_ATTEMPTS = 60
    private const val RETRY_MS = 250L
    private const val LONG_PRESS_THRESHOLD_MS = 500L
    private const val TRACK_INFO_HEIGHT = 120.0f

    private val MUSIC_COMPONENT = ComponentName(
        StockSymbols.Music.PACKAGE,
        StockSymbols.ExperienceRuntime.HUMANE_EXPERIENCE_ACTIVITY,
    )

    private val mainHandler = Handler(Looper.getMainLooper())
    private val stateLock = Any()

    @Volatile
    private var onCreateHooked = false
    @Volatile
    private var installed = false
    @Volatile
    private var receiverRegistered = false
    @Volatile
    private var tickleClassLoader: ClassLoader? = null
    @Volatile
    private var latestSnapshot: TickleMusicSnapshot? = null

    private var activeScrollerRef: WeakReference<Any>? = null
    private var activeEntries: List<TickleMusicEntry> = buildTickleMusicEntries(null)
    private var pendingStepOriginIndex: Int? = null
    private var pendingStepStartMs: Long = 0L

    @Synchronized
    fun install(classLoader: ClassLoader) {
        if (onCreateHooked || installed) return
        try {
            val appClass =
                classLoader.loadClass(StockSymbols.ExperienceRuntime.EXPERIENCE_APPLICATION_CLASS)
            HookUtils.hookMethodAfter(appClass, "onCreate", emptyArray()) { param ->
                val application = param.thisObject as? android.app.Application
                val appContext = application?.applicationContext
                if (appContext != null) {
                    registerSnapshotReceiver(appContext)
                }
                installHooks(application?.classLoader ?: classLoader, attempt = 0)
            }
            onCreateHooked = true
        } catch (t: Throwable) {
            Log.e(TAG, "  TickleMusicHooks: failed to hook onCreate", t)
        }
    }

    @Suppress("UnspecifiedRegisterReceiverFlag")
    @Synchronized
    private fun registerSnapshotReceiver(context: Context) {
        if (receiverRegistered) return
        val isTickle = context.packageName == StockSymbols.Tickle.PACKAGE
        if (!isTickle) return
        try {
            val filter = IntentFilter(TickleMusicSnapshotCodec.ACTION_MUSIC_SNAPSHOT)
            val receiver = object : BroadcastReceiver() {
                override fun onReceive(ctx: Context?, intent: Intent?) {
                    if (intent?.action != TickleMusicSnapshotCodec.ACTION_MUSIC_SNAPSHOT) return
                    val parsed = TickleMusicSnapshotCodec.parse(
                        intent.getStringExtra(TickleMusicSnapshotCodec.EXTRA_PAYLOAD),
                    ) ?: return
                    latestSnapshot = parsed
                    mainHandler.post {
                        val scroller = synchronized(stateLock) { activeScrollerRef?.get() }
                        val cl = tickleClassLoader
                        if (scroller != null && cl != null) {
                            applySnapshotToScroller(cl, scroller, parsed)
                        }
                    }
                }
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                context.registerReceiver(
                    receiver,
                    filter,
                    TickleMusicSnapshotCodec.SIGNATURE_PERMISSION,
                    null,
                    Context.RECEIVER_EXPORTED,
                )
            } else {
                context.registerReceiver(
                    receiver,
                    filter,
                    TickleMusicSnapshotCodec.SIGNATURE_PERMISSION,
                    null,
                )
            }
            receiverRegistered = true
        } catch (t: Throwable) {
            Log.w(TAG, "  TickleMusicHooks: snapshot receiver registration failed: ${t.javaClass.simpleName}")
        }
    }

    private fun requestMusicStateSnapshot(context: Context) {
        runCatching {
            val request = Intent(TickleMusicSnapshotCodec.ACTION_REQUEST_MUSIC_STATE)
                .setPackage(StockSymbols.Music.PACKAGE)
            context.sendBroadcast(request, TickleMusicSnapshotCodec.SIGNATURE_PERMISSION)
        }
    }

    private fun installHooks(cl: ClassLoader, attempt: Int) {
        if (installed) return
        if (attempt == 0) {
            val isTickle = try {
                cl.loadClass("humane.experience.tickle.ui.home.HomeInteractor")
                true
            } catch (_: ClassNotFoundException) {
                false
            }
            if (!isTickle) {
                installed = true
                return
            }
        }
        val scrollerClass = try {
            cl.loadClass("humane.experience.tickle.ui.music.MusicScroller")
        } catch (_: ClassNotFoundException) {
            if (attempt < MAX_ATTEMPTS) {
                mainHandler.postDelayed({ installHooks(cl, attempt + 1) }, RETRY_MS)
            }
            return
        }

        try {
            tickleClassLoader = cl
            val soundPlayerClass = cl.loadClass("humane.system.SystemSoundPlayer")
            val fingerClass = cl.loadClass("humane.experience.tickle.gesture.Finger")

            // 1. Replace hardcoded Pulp Fiction demo tracks right after MusicScroller.<init>.
            HookUtils.hookConstructorAfter(
                scrollerClass,
                arrayOf(soundPlayerClass, Context::class.java),
            ) { param ->
                val scroller = param.thisObject ?: return@hookConstructorAfter
                val context = param.args.getOrNull(1) as? Context ?: return@hookConstructorAfter
                synchronized(stateLock) {
                    activeScrollerRef = WeakReference(scroller)
                }
                applySnapshotToScroller(cl, scroller, latestSnapshot, context)
                requestMusicStateSnapshot(context)
            }

            // 2. Refresh snapshot whenever MusicInteractor becomes active.
            runCatching {
                val musicInteractorClass = cl.loadClass("humane.experience.tickle.ui.music.MusicInteractor")
                val tickleInteractorClass = cl.loadClass("humane.experience.tickle.ui.TickleInteractor")
                HookUtils.hookMethodAfter(tickleInteractorClass, "didBecomeActive", emptyArray()) { param ->
                    if (!musicInteractorClass.isInstance(param.thisObject)) return@hookMethodAfter
                    val scroller = synchronized(stateLock) { activeScrollerRef?.get() } ?: return@hookMethodAfter
                    val context = readTickleContext(scroller) ?: return@hookMethodAfter
                    requestMusicStateSnapshot(context)
                    syncPlayPauseIcon(scroller, isMusicCurrentlyPlaying(context))
                }
            }

            // 3. Wire real playback actions on MusicScroller.onStart(Finger) and onEnd(Finger).
            val itemsField = scrollerClass.getDeclaredField("mItems").apply { isAccessible = true }
            val currentItemField = scrollerClass.getDeclaredField("mCurrentItem").apply { isAccessible = true }
            val soundPlayerField = scrollerClass.getDeclaredField("mSoundPlayer").apply { isAccessible = true }
            val systemSoundClass = cl.loadClass("humane.system.SystemSound")
            val volumeChangeSound = systemSoundClass.getField("VOLUME_CHANGE").get(null)

            val onStart = scrollerClass.getDeclaredMethod("onStart", fingerClass).apply { isAccessible = true }
            XposedBridge.hookMethod(onStart, object : XC_MethodHook() {
                override fun beforeHookedMethod(param: MethodHookParam) {
                    val finger = param.args.getOrNull(0) as? Enum<*> ?: return
                    val scroller = param.thisObject ?: return
                    val items = itemsField.get(scroller) as? List<*>
                    if (items.isNullOrEmpty()) {
                        param.result = null
                        return
                    }

                    when (finger.name) {
                        "THUMB" -> {
                            val context = readTickleContext(scroller) ?: return
                            val index = currentItemField.getInt(scroller).coerceIn(0, activeEntries.lastIndex.coerceAtLeast(0))
                            val entry = activeEntries.getOrNull(index)
                            val playing = isMusicCurrentlyPlaying(context)
                            val command = resolveMusicThumbCommand(entry, playing)
                            executeMusicCommand(cl, context, command)
                            when (command) {
                                TickleMusicCommand.Pause -> syncPlayPauseIcon(scroller, isPlaying = false)
                                TickleMusicCommand.Resume,
                                TickleMusicCommand.PlayFeatured,
                                TickleMusicCommand.PlayFavorites,
                                is TickleMusicCommand.PlayTrack,
                                -> syncPlayPauseIcon(scroller, isPlaying = true)
                                else -> Unit
                            }
                            runCatching {
                                val player = soundPlayerField.get(scroller)
                                player?.javaClass?.getMethod("playSound", systemSoundClass)
                                    ?.invoke(player, volumeChangeSound)
                            }
                            param.result = null
                        }
                        "INDEX", "PINKY" -> {
                            pendingStepOriginIndex = currentItemField.getInt(scroller)
                            pendingStepStartMs = Instant.now().toEpochMilli()
                        }
                    }
                }
            })

            val onEnd = scrollerClass.getDeclaredMethod("onEnd", fingerClass).apply { isAccessible = true }
            XposedBridge.hookMethod(onEnd, object : XC_MethodHook() {
                override fun afterHookedMethod(param: MethodHookParam) {
                    try {
                        val finger = param.args.getOrNull(0) as? Enum<*> ?: return
                        if (finger.name != "INDEX" && finger.name != "PINKY") return
                        val scroller = param.thisObject ?: return
                        val context = readTickleContext(scroller) ?: return
                        val originIndex = pendingStepOriginIndex ?: return
                        val elapsedMs = Instant.now().toEpochMilli() - pendingStepStartMs
                        pendingStepOriginIndex = null

                        val newIndex = currentItemField.getInt(scroller)
                        val delta = newIndex - originIndex
                        if (delta == 0) return
                        val wasLongPress = elapsedMs > LONG_PRESS_THRESHOLD_MS || kotlin.math.abs(delta) > 1
                        val command = resolveMusicStepCommand(
                            from = activeEntries.getOrNull(originIndex),
                            to = activeEntries.getOrNull(newIndex),
                            delta = delta,
                            wasLongPress = wasLongPress,
                        )
                        if (command != TickleMusicCommand.None) {
                            executeMusicCommand(cl, context, command)
                        }
                    } catch (t: Throwable) {
                        Log.e(TAG, "  TickleMusicHooks: onEnd step dispatch failed", t)
                    }
                }
            })

            installed = true
            Log.i(TAG, "  TickleMusicHooks installed")
        } catch (t: Throwable) {
            Log.e(TAG, "  TickleMusicHooks: install failed", t)
        }
    }

    @Suppress("UNCHECKED_CAST")
    private fun applySnapshotToScroller(
        cl: ClassLoader,
        scroller: Any,
        snapshot: TickleMusicSnapshot?,
        contextOverride: Context? = null,
    ) {
        try {
            val scrollerClass = scroller.javaClass
            val itemsField = scrollerClass.getDeclaredField("mItems").apply { isAccessible = true }
            val currentItemField = scrollerClass.getDeclaredField("mCurrentItem").apply { isAccessible = true }
            val items = itemsField.get(scroller) as? MutableList<Any> ?: return

            // Remove every existing TrackInfoView (including all 10 stock Tarantino demo items).
            val removeFromParent = cl.loadClass("humane.ui.View").getMethod("removeFromParentView")
            for (oldView in items.toList()) {
                runCatching { removeFromParent.invoke(oldView) }
            }
            items.clear()

            val entries = buildTickleMusicEntries(snapshot)
            activeEntries = entries

            val mediaItemClass = cl.loadClass("humane.experience.tickle.ui.music.MediaItem")
            val trackItemClass = cl.loadClass("humane.experience.tickle.ui.music.TrackItem")
            val trackInfoViewClass = cl.loadClass("humane.experience.tickle.ui.music.TrackInfoView")
            val rectClass = cl.loadClass("humane.ui.Rect")
            val pointClass = cl.loadClass("humane.ui.Point")
            val sizeClass = cl.loadClass("humane.ui.Size")
            val viewClass = cl.loadClass("humane.ui.View")

            val trackItemCtor = trackItemClass.getConstructor(
                String::class.java,
                String::class.java,
                List::class.java,
            )
            val trackInfoCtor = trackInfoViewClass.getConstructor(mediaItemClass)
            val addItemMethod = scrollerClass.getMethod("addItem", trackInfoViewClass, Runnable::class.java)
            val point = pointClass
                .getConstructor(Float::class.javaPrimitiveType, Float::class.javaPrimitiveType)
                .newInstance(200.0f, 0.0f)
            val size = sizeClass
                .getConstructor(Float::class.javaPrimitiveType, Float::class.javaPrimitiveType)
                .newInstance(400.0f, TRACK_INFO_HEIGHT)
            val itemFrame = rectClass.getMethod("centeredOn", pointClass, sizeClass).invoke(null, point, size)
            val setFrame = viewClass.getMethod("setFrame", rectClass)

            for (entry in entries) {
                val trackItem = trackItemCtor.newInstance(entry.title, entry.album, entry.artists)
                val infoView = trackInfoCtor.newInstance(trackItem)
                setFrame.invoke(infoView, itemFrame)
                addItemMethod.invoke(scroller, infoView, null)
            }

            val nextIndex = if (snapshot != null && snapshot.tracks.isNotEmpty()) {
                snapshot.currentIndex.coerceIn(0, (entries.size - 1).coerceAtLeast(0))
            } else {
                0
            }
            currentItemField.setInt(scroller, nextIndex)

            val updateLayout = scrollerClass.getDeclaredMethod("updateLayout", Boolean::class.javaPrimitiveType)
                .apply { isAccessible = true }
            updateLayout.invoke(scroller, false)
            runCatching {
                viewClass.getMethod("setNeedsDrawing", Boolean::class.javaPrimitiveType)
                    .invoke(scroller, true)
            }

            val context = contextOverride ?: readTickleContext(scroller)
            val isPlaying = snapshot?.isPlaying ?: (context?.let(::isMusicCurrentlyPlaying) ?: false)
            syncPlayPauseIcon(scroller, isPlaying)
        } catch (t: Throwable) {
            Log.e(TAG, "  TickleMusicHooks: failed to apply music state to scroller", t)
        }
    }

    private fun syncPlayPauseIcon(scroller: Any, isPlaying: Boolean) {
        runCatching {
            val scrollerClass = scroller.javaClass
            val playPauseStack = scrollerClass.getDeclaredField("mPlayPauseButton")
                .apply { isAccessible = true }
                .get(scroller) ?: return
            val pauseButton = scrollerClass.getDeclaredField("mPauseButton")
                .apply { isAccessible = true }
                .get(scroller)
            val currentCard = playPauseStack.javaClass.getMethod("currentCard").invoke(playPauseStack)
            val showingPause = currentCard === pauseButton
            if (shouldAdvancePlayPauseStack(showingPause, isPlaying)) {
                playPauseStack.javaClass.getMethod("nextCard").invoke(playPauseStack)
            }
        }
    }

    private fun isMusicCurrentlyPlaying(context: Context): Boolean {
        latestSnapshot?.let { return it.isPlaying }
        return runCatching {
            val audio = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
            audio?.isMusicActive == true
        }.getOrDefault(false)
    }

    private fun executeMusicCommand(cl: ClassLoader, context: Context, command: TickleMusicCommand) {
        when (command) {
            TickleMusicCommand.None -> return
            TickleMusicCommand.LaunchMusicApp -> {
                launchMusicExperience(context, actionParcel = null)
            }
            TickleMusicCommand.Pause -> {
                routeOrLaunchMusicAction(cl, context, "humaneinternal.system.intent.actions.media.PauseMusicAction")
            }
            TickleMusicCommand.Resume -> {
                routeOrLaunchMusicAction(cl, context, "humaneinternal.system.intent.actions.media.ResumeMusicAction")
            }
            TickleMusicCommand.NextTrack -> {
                routeOrLaunchMusicAction(cl, context, "humaneinternal.system.intent.actions.media.NextTrackAction")
            }
            TickleMusicCommand.PreviousTrack -> {
                routeOrLaunchMusicAction(cl, context, "humaneinternal.system.intent.actions.media.PreviousTrackAction")
            }
            TickleMusicCommand.PlayFeatured -> {
                routeOrLaunchMusicAction(cl, context, "humaneinternal.system.intent.actions.media.PlayFeaturedMusicAction")
            }
            TickleMusicCommand.PlayFavorites -> {
                routeOrLaunchMusicAction(cl, context, "humaneinternal.system.intent.actions.media.PlayFavoriteTracksAction")
            }
            is TickleMusicCommand.PlayTrack -> {
                val action = buildPlayTrackAction(cl, command.title, command.artist) ?: return
                if (!routeActionThroughCentral(cl, action)) {
                    launchMusicExperience(context, action as? Parcelable)
                }
            }
        }
    }

    private fun routeOrLaunchMusicAction(cl: ClassLoader, context: Context, actionClassName: String) {
        try {
            val actionClass = cl.loadClass(actionClassName)
            val action = actionClass.getConstructor(UUID::class.java).newInstance(UUID.randomUUID())
            if (!routeActionThroughCentral(cl, action)) {
                launchMusicExperience(context, action as? Parcelable)
            }
        } catch (t: Throwable) {
            Log.e(TAG, "  TickleMusicHooks: failed to dispatch $actionClassName", t)
        }
    }

    private fun buildPlayTrackAction(cl: ClassLoader, title: String, artist: String?): Any? = try {
        val playClass = cl.loadClass("humaneinternal.system.intent.actions.media.PlayMusicAction")
        if (!artist.isNullOrBlank()) {
            playClass.getMethod(
                "createWithTrackAndArtist",
                UUID::class.java,
                String::class.java,
                String::class.java,
            ).invoke(null, UUID.randomUUID(), title, artist)
        } else {
            playClass.getMethod(
                "createWithTrack",
                UUID::class.java,
                String::class.java,
            ).invoke(null, UUID.randomUUID(), title)
        }
    } catch (t: Throwable) {
        Log.e(TAG, "  TickleMusicHooks: failed to construct PlayMusicAction", t)
        null
    }

    private fun routeActionThroughCentral(cl: ClassLoader, action: Any): Boolean = try {
        val routerClass = cl.loadClass("humane.system.ExperienceActionRouter")
        val router = routerClass.getMethod("sharedInstance").invoke(null) ?: return false
        val baseActionClass = cl.loadClass("humaneinternal.system.intent.actions.Action")
        routerClass.getMethod("routeAction", baseActionClass).invoke(router, action)
        true
    } catch (_: Throwable) {
        false
    }

    private fun launchMusicExperience(context: Context, actionParcel: Parcelable?) {
        try {
            val intent = Intent.makeMainActivity(MUSIC_COMPONENT)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (actionParcel != null) {
                intent.action = STOCK_ACTION_INTENT
                intent.putExtra(STOCK_ACTION_EXTRA, actionParcel)
            }
            context.startActivity(intent)
        } catch (t: Throwable) {
            Log.e(TAG, "  TickleMusicHooks: failed to open Music experience", t)
        }
    }

    private fun readTickleContext(view: Any): Context? {
        var cls: Class<*>? = view.javaClass
        while (cls != null) {
            try {
                val field = cls.getDeclaredField("mContext")
                field.isAccessible = true
                return field.get(view) as? Context
            } catch (_: NoSuchFieldException) {
                cls = cls.superclass
            }
        }
        return null
    }
}
