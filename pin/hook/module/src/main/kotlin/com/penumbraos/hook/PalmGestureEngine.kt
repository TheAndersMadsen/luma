package com.penumbraos.hook

import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.hypot
import kotlin.math.roundToInt
import kotlin.math.sign
import kotlin.math.sqrt

/**
 * Pure-Kotlin 3D hand-tracking state machine for Luma Palm Gestures.
 *
 * Grounded in the stock Ai Pin hand-tracking pipeline:
 * - Stock geometry: [humane.experience.tickle.gesture.Hand] & [humane.experience.tickle.math.FingerMath]
 *   (palm center = average of keypoints 22 & 23, palm plane from keypoints 9, 13, palmCenter,
 *   fingerTouchPlane through middle/ring MCPs, thumbTouchPlane through wrist & index MCP,
 *   Laser Ink 3D mesh rectangle corners at projection3D indices 0, 32, and 792).
 * - Native HATS (`ht_v2.so`) constraints verified on Ai Pin 1.3.0:
 *   - `HandStateEstimator::IsProjectable` keeps Laser Ink active when middle+ring+pinky MCP flexion
 *     sum <= 270 deg and all-finger PIP flexion sum <= 270 deg; single- and two-finger curls stay
 *     well inside this budget.
 *   - `PinchHandler::OtherFingerFlatness` checks middle/ring/pinky curl, so curling them never
 *     conflicts with stock thumb-index pinch.
 *   - `HandTrackingSummary.{left, right}` tracks both hands simultaneously, enabling off-hand
 *     two-hand quick pinch without disturbing the primary Laser Ink palm.
 */
enum class PalmFinger(
    val index: Int,
    val rootKeypoint: Int,
    val tipKeypoint: Int,
) {
    THUMB(0, 3, 4),
    INDEX(1, 5, 8),
    MIDDLE(2, 9, 12),
    RING(3, 13, 16),
    PINKY(4, 17, 20),
}

data class Vec3(
    val x: Double,
    val y: Double,
    val z: Double,
) {
    fun isFinite(): Boolean = x.isFinite() && y.isFinite() && z.isFinite()

    operator fun plus(other: Vec3): Vec3 = Vec3(x + other.x, y + other.y, z + other.z)

    operator fun minus(other: Vec3): Vec3 = Vec3(x - other.x, y - other.y, z - other.z)

    fun scale(s: Double): Vec3 = Vec3(x * s, y * s, z * s)

    fun dot(other: Vec3): Double = (x * other.x) + (y * other.y) + (z * other.z)

    fun cross(other: Vec3): Vec3 = Vec3(
        (y * other.z) - (z * other.y),
        (z * other.x) - (x * other.z),
        (x * other.y) - (y * other.x),
    )

    fun lengthSq(): Double = dot(this)

    fun length(): Double = sqrt(lengthSq())

    fun distanceTo(other: Vec3): Double = (this - other).length()

    fun normalize(): Vec3? {
        val len = length()
        if (!len.isFinite() || len < 1e-6) return null
        return Vec3(x / len, y / len, z / len)
    }
}

data class PalmHandFrame(
    val observedAtMs: Long,
    val sourceTimestamp: Long,
    val rightHand: Boolean,
    val points: List<Vec3>,
    val projectionOrigin: Vec3? = null,
    val projectionU: Vec3? = null,
    val projectionV: Vec3? = null,
) {
    fun isValidSkeleton(): Boolean =
        points.size >= MIN_KEYPOINTS && points.all { it.isFinite() }

    /** Stock `Hand.<init>` palm center = average of keypoints 22 and 23. */
    fun palmCenter(): Vec3? {
        if (!isValidSkeleton()) return null
        val a = points[22]
        val b = points[23]
        return Vec3((a.x + b.x) * 0.5, (a.y + b.y) * 0.5, (a.z + b.z) * 0.5)
    }

    /** 3D distance from the Pin's ToF/camera origin to the palm center in millimeters. */
    fun depthMm(): Double? = palmCenter()?.length()?.takeIf { it.isFinite() }

    /** Euclidean distance between thumb tip (4) and index tip (8) in millimeters. */
    fun thumbIndexDistanceMm(): Double? {
        if (!isValidSkeleton()) return null
        return points[4].distanceTo(points[8]).takeIf { it.isFinite() }
    }

    /**
     * Signed distances in mm from each fingertip to its stock touch plane
     * (`Hand.mThumbTouchPlane` for thumb, `Hand.mFingerTouchPlane` for fingers 1..4).
     */
    fun fingerDistancesMm(): DoubleArray? {
        val center = palmCenter() ?: return null
        val wrist = points[0]
        val indexRoot = points[5]
        val middleRoot = points[9]
        val ringRoot = points[13]

        // Stock FingerMath.palmPlane(isRightHand, skeleton)
        var palmNormalRaw = (center - middleRoot).cross(center - ringRoot)
        if (!rightHand) {
            palmNormalRaw = palmNormalRaw.scale(-1.0)
        }
        val palmNormal = palmNormalRaw.normalize() ?: return null

        // Stock Hand.mFingerTouchPlane: through middleRoot, middleRoot + palmNormal, ringRoot
        val fingerPlaneNormal = palmNormal.cross(ringRoot - middleRoot).normalize() ?: return null
        // Stock Hand.mThumbTouchPlane: through wrist, wrist + palmNormal, indexRoot
        val thumbPlaneNormal = palmNormal.cross(indexRoot - wrist).normalize() ?: return null

        val out = DoubleArray(5)
        out[0] = (points[PalmFinger.THUMB.tipKeypoint] - wrist).dot(thumbPlaneNormal)
        out[1] = (points[PalmFinger.INDEX.tipKeypoint] - middleRoot).dot(fingerPlaneNormal)
        out[2] = (points[PalmFinger.MIDDLE.tipKeypoint] - middleRoot).dot(fingerPlaneNormal)
        out[3] = (points[PalmFinger.RING.tipKeypoint] - middleRoot).dot(fingerPlaneNormal)
        out[4] = (points[PalmFinger.PINKY.tipKeypoint] - middleRoot).dot(fingerPlaneNormal)
        if (out.any { !it.isFinite() }) return null
        return out
    }

    /**
     * Clockwise angle in degrees from the Laser Ink top axis (+V) to the finger root
     * projected onto the 3D Laser Ink rectangle (origin, U, V), matching `FingerMath.getAngles`.
     */
    fun fingerPolarAngleDegrees(finger: PalmFinger): Double? {
        if (!isValidSkeleton()) return null
        val origin = projectionOrigin?.takeIf { it.isFinite() } ?: return null
        val u = projectionU?.takeIf { it.isFinite() } ?: return null
        val v = projectionV?.takeIf { it.isFinite() } ?: return null
        val uLenSq = u.lengthSq()
        val vLenSq = v.lengthSq()
        if (uLenSq < 1e-6 || vLenSq < 1e-6) return null

        val delta = points[finger.rootKeypoint] - origin
        val uCoord = delta.dot(u) / uLenSq
        val vCoord = delta.dot(v) / vLenSq
        val du = uCoord - 0.5
        val dv = vCoord - 0.5
        if (!du.isFinite() || !dv.isFinite() || hypot(du, dv) < 1e-5) return null
        return Math.toDegrees(atan2(du, dv)).takeIf { it.isFinite() }
    }

    companion object {
        const val MIN_KEYPOINTS = 25
    }
}

data class PalmFeatureFlags(
    val gesturesEnabled: Boolean = false,
    val volumeDialEnabled: Boolean = false,
    val twoHandEnabled: Boolean = false,
    val customPrompt: String = "",
)

sealed class PalmAction {
    data class SimulatedPrompt(val label: String, val prompt: String) : PalmAction()
    data class StockAction(val label: String, val actionClassName: String) : PalmAction()
    object OpenTickle : PalmAction() {
        override fun toString(): String = "OpenTickle"
    }
    data class SetVolume(val volumeIndex: Int, val maxVolume: Int) : PalmAction()
}

sealed class PalmHudState {
    object Hidden : PalmHudState() {
        override fun toString(): String = "Hidden"
    }
    data class FingerCue(
        val finger: PalmFinger,
        val label: String,
        val progress: Float,
        val armed: Boolean,
        val polarAngleDeg: Double?,
    ) : PalmHudState()
    data class VolumeDial(
        val volumeIndex: Int,
        val maxVolume: Int,
        val deltaMm: Double,
    ) : PalmHudState()
    data class TwoHandCue(
        val label: String,
        val progress: Float,
        val armed: Boolean,
    ) : PalmHudState()
    data class TriggeredToast(val label: String) : PalmHudState()
}

enum class PalmSoundEvent {
    ARMED,
    TRIGGERED,
    VOLUME_TICK,
}

data class PalmStepResult(
    val hud: PalmHudState = PalmHudState.Hidden,
    val action: PalmAction? = null,
    val sound: PalmSoundEvent? = null,
)

private const val MAX_CUSTOM_PROMPT_CHARS = 200

private const val ACTION_CAPTURE_PHOTO =
    "humaneinternal.system.intent.actions.photography.CapturePhotographAction"
private const val ACTION_PAUSE_MUSIC =
    "humaneinternal.system.intent.actions.media.PauseMusicAction"
private const val ACTION_NEXT_TRACK =
    "humaneinternal.system.intent.actions.media.NextTrackAction"
private const val ACTION_PREVIOUS_TRACK =
    "humaneinternal.system.intent.actions.media.PreviousTrackAction"
private const val ACTION_FAVORITE_TRACK =
    "humaneinternal.system.intent.actions.media.SaveCurrentTrackToFavoritesAction"

fun sanitizeCustomPrompt(raw: String): String {
    if (raw.isEmpty()) return ""
    val sb = StringBuilder(raw.length)
    var lastWasSpace = true
    for (ch in raw) {
        when {
            ch == '\n' || ch == '\r' || ch == '\t' || ch.isWhitespace() -> {
                if (!lastWasSpace) {
                    sb.append(' ')
                    lastWasSpace = true
                }
            }
            Character.isISOControl(ch) -> {
                // Drop non-whitespace control characters (BEL, ESC, NUL, etc.)
            }
            else -> {
                sb.append(ch)
                lastWasSpace = false
            }
        }
    }
    return sb.toString().trim().take(MAX_CUSTOM_PROMPT_CHARS).trim()
}

fun resolveChordAction(
    chord: Set<PalmFinger>,
    musicActive: Boolean,
    customPrompt: String,
): PalmAction? {
    if (chord.isEmpty()) return null
    if (musicActive) {
        return when (chord) {
            setOf(PalmFinger.MIDDLE) -> PalmAction.StockAction("Pause", ACTION_PAUSE_MUSIC)
            setOf(PalmFinger.RING) -> PalmAction.StockAction("Next", ACTION_NEXT_TRACK)
            setOf(PalmFinger.PINKY) -> PalmAction.StockAction("Previous", ACTION_PREVIOUS_TRACK)
            setOf(PalmFinger.MIDDLE, PalmFinger.RING) ->
                PalmAction.StockAction("Favorite", ACTION_FAVORITE_TRACK)
            else -> null
        }
    }
    return when (chord) {
        setOf(PalmFinger.MIDDLE) ->
            PalmAction.SimulatedPrompt("Vision", "What am I looking at?")
        setOf(PalmFinger.RING) ->
            PalmAction.StockAction("Photo", ACTION_CAPTURE_PHOTO)
        setOf(PalmFinger.PINKY) ->
            PalmAction.OpenTickle
        setOf(PalmFinger.MIDDLE, PalmFinger.RING) -> {
            val cleaned = sanitizeCustomPrompt(customPrompt)
            if (cleaned.isNotEmpty()) {
                PalmAction.SimulatedPrompt("Custom AI", cleaned)
            } else {
                PalmAction.SimulatedPrompt("Catch Me Up", "Catch me up")
            }
        }
        else -> null
    }
}

private fun PalmAction.displayLabel(): String = when (this) {
    is PalmAction.SimulatedPrompt -> label
    is PalmAction.StockAction -> label
    PalmAction.OpenTickle -> "Tickle"
    is PalmAction.SetVolume -> "Volume"
}

class PalmGestureEngine {
    companion object {
        const val CALIBRATION_SAMPLES = 5
        const val CALIBRATION_MAX_SPREAD_MM = 3.0
        const val PALM_STABILITY_MAX_DRIFT_MM = 15.0
        const val MAX_FRAME_GAP_MS = 250L

        const val CURL_ENGAGE_MM = 12.0
        const val CURL_RELEASE_MM = 8.0
        const val SINGLE_HOLD_MS = 350L
        const val CHORD_HOLD_MS = 400L
        const val RELEASE_CONFIRM_MS = 120L
        const val SHORTCUT_COOLDOWN_MS = 600L
        const val TOAST_DURATION_MS = 900L

        const val VOLUME_DIAL_HOLD_MS = 400L
        const val VOLUME_DIAL_DEADZONE_MM = 10.0
        const val VOLUME_DIAL_MM_PER_STEP = 12.0

        const val TWO_HAND_OPEN_MM = 42.0
        const val TWO_HAND_OPEN_FRAMES = 3
        const val TWO_HAND_PINCH_MM = 24.0
        const val TWO_HAND_PINCH_HOLD_MS = 180L
        const val TWO_HAND_RELEASE_MM = 36.0
        const val TWO_HAND_COOLDOWN_MS = 1200L
    }

    private var flags = PalmFeatureFlags()

    // Primary-hand timing & identity
    private var lastObservedAtMs: Long = -1L
    private var lastSourceTimestamp: Long = -1L
    private var lastPrimaryRightHand: Boolean? = null

    // Primary calibration (5 stable open-hand frames)
    private val calibrationSamples = ArrayDeque<DoubleArray>(CALIBRATION_SAMPLES)
    private var baselineDistances: DoubleArray? = null
    private val recentPalmCenters = ArrayDeque<Vec3>(CALIBRATION_SAMPLES)

    // Latched curl state with hysteresis (12 mm engage, 8 mm release)
    private val latchedCurled = BooleanArray(5)

    // Shortcut hold / release confirmation state
    private var activeChord: Set<PalmFinger> = emptySet()
    private var chordStartMs: Long = -1L
    private var chordArmed: Boolean = false
    private var pendingAction: PalmAction? = null
    private var pendingFinger: PalmFinger? = null
    private var releaseStartMs: Long = -1L
    private var requireNeutral: Boolean = false
    private var cooldownUntilMs: Long = 0L

    // Palm Depth Volume Dial state (RING + PINKY hold)
    private var volumeDialHoldStartMs: Long = -1L
    private var volumeDialActive: Boolean = false
    private var dialBaselineDepthMm: Double = 0.0
    private var dialBaselineVolume: Int = 0
    private var dialLastVolume: Int = 0

    // Two-hand quick pinch state (off-hand while primary palm is projecting)
    private var twoHandLastObservedAtMs: Long = -1L
    private var twoHandLastSourceTs: Long = -1L
    private var twoHandOpenFrames: Int = 0
    private var twoHandPinchStartMs: Long = -1L
    private var twoHandArmed: Boolean = false
    private var twoHandCooldownUntilMs: Long = 0L

    // Post-trigger toast HUD
    private var toastLabel: String? = null
    private var toastUntilMs: Long = 0L

    fun updateFlags(newFlags: PalmFeatureFlags) {
        val wasEnabled = flags.gesturesEnabled
        val wasDial = flags.volumeDialEnabled
        val wasTwoHand = flags.twoHandEnabled
        flags = newFlags
        if (!newFlags.gesturesEnabled && wasEnabled) {
            resetAll()
            return
        }
        if (!newFlags.volumeDialEnabled && wasDial) {
            resetVolumeDial(requireNeutralAfter = false, nowMs = lastObservedAtMs)
        }
        if (!newFlags.twoHandEnabled && wasTwoHand) {
            resetTwoHand()
        }
    }

    fun resetAll() {
        resetPrimaryTracking()
        resetTwoHand()
        toastLabel = null
        toastUntilMs = 0L
        cooldownUntilMs = 0L
        twoHandCooldownUntilMs = 0L
    }

    private fun resetPrimaryTracking() {
        lastObservedAtMs = -1L
        lastSourceTimestamp = -1L
        lastPrimaryRightHand = null
        calibrationSamples.clear()
        baselineDistances = null
        recentPalmCenters.clear()
        latchedCurled.fill(false)
        clearShortcutState()
        volumeDialHoldStartMs = -1L
        volumeDialActive = false
        requireNeutral = false
    }

    private fun clearShortcutState() {
        activeChord = emptySet()
        chordStartMs = -1L
        chordArmed = false
        pendingAction = null
        pendingFinger = null
        releaseStartMs = -1L
    }

    private fun resetVolumeDial(requireNeutralAfter: Boolean, nowMs: Long) {
        volumeDialHoldStartMs = -1L
        if (volumeDialActive) {
            volumeDialActive = false
            if (requireNeutralAfter) {
                requireNeutral = true
                if (nowMs > 0L) {
                    cooldownUntilMs = maxOf(cooldownUntilMs, nowMs + SHORTCUT_COOLDOWN_MS)
                }
            }
        }
    }

    private fun resetTwoHand() {
        twoHandLastObservedAtMs = -1L
        twoHandLastSourceTs = -1L
        twoHandOpenFrames = 0
        twoHandPinchStartMs = -1L
        twoHandArmed = false
    }

    /** Called by the watchdog timer when HATS frames stop arriving while Home is active. */
    fun onWatchdog(nowMs: Long): PalmStepResult {
        if (!flags.gesturesEnabled) return PalmStepResult(PalmHudState.Hidden)
        if (lastObservedAtMs > 0L && (nowMs - lastObservedAtMs) > MAX_FRAME_GAP_MS) {
            resetPrimaryTracking()
            resetTwoHand()
        }
        return PalmStepResult(hud = activeToastOrHidden(nowMs))
    }

    fun onFrame(
        primary: PalmHandFrame?,
        secondary: PalmHandFrame?,
        projectable: Boolean,
        musicActive: Boolean,
        currentVolume: Int,
        maxVolume: Int,
    ): PalmStepResult {
        if (!flags.gesturesEnabled) {
            resetAll()
            return PalmStepResult(PalmHudState.Hidden)
        }

        if (primary == null || !projectable) {
            resetPrimaryTracking()
            resetTwoHand()
            return PalmStepResult(PalmHudState.Hidden)
        }

        val nowMs = primary.observedAtMs
        val distances = primary.fingerDistancesMm()
        val palmCenter = primary.palmCenter()
        val depthMm = primary.depthMm()
        if (distances == null || palmCenter == null || depthMm == null) {
            resetPrimaryTracking()
            resetTwoHand()
            return PalmStepResult(PalmHudState.Hidden)
        }

        // Enforce monotonic timestamps, gap ceiling, and consistent primary hand side.
        val primaryInterrupted =
            (lastObservedAtMs > 0L && (nowMs <= lastObservedAtMs || (nowMs - lastObservedAtMs) > MAX_FRAME_GAP_MS)) ||
                (lastSourceTimestamp >= 0L && primary.sourceTimestamp <= lastSourceTimestamp) ||
                (lastPrimaryRightHand != null && lastPrimaryRightHand != primary.rightHand)

        if (primaryInterrupted) {
            resetPrimaryTracking()
        }

        lastObservedAtMs = nowMs
        lastSourceTimestamp = primary.sourceTimestamp
        lastPrimaryRightHand = primary.rightHand

        // Run two-hand quick pinch tracker independently on secondary hand when enabled.
        val twoHandStep = if (flags.twoHandEnabled) {
            stepTwoHand(secondary, nowMs, musicActive)
        } else {
            resetTwoHand()
            null
        }

        // Step primary hand (calibration -> volume dial -> finger shortcuts).
        val primaryStep = stepPrimary(
            primary = primary,
            distances = distances,
            palmCenter = palmCenter,
            depthMm = depthMm,
            nowMs = nowMs,
            musicActive = musicActive,
            currentVolume = currentVolume,
            maxVolume = maxVolume,
        )

        // Volume Dial or active primary shortcut action/HUD takes precedence; otherwise surface two-hand.
        val action = primaryStep.action ?: twoHandStep?.action
        val sound = primaryStep.sound ?: twoHandStep?.sound
        val hud = when {
            primaryStep.hud is PalmHudState.VolumeDial -> primaryStep.hud
            primaryStep.hud is PalmHudState.FingerCue -> primaryStep.hud
            twoHandStep != null && twoHandStep.hud !is PalmHudState.Hidden -> twoHandStep.hud
            primaryStep.hud !is PalmHudState.Hidden -> primaryStep.hud
            else -> activeToastOrHidden(nowMs)
        }
        return PalmStepResult(hud = hud, action = action, sound = sound)
    }

    private fun stepPrimary(
        primary: PalmHandFrame,
        distances: DoubleArray,
        palmCenter: Vec3,
        depthMm: Double,
        nowMs: Long,
        musicActive: Boolean,
        currentVolume: Int,
        maxVolume: Int,
    ): PalmStepResult {
        // 1. Calibration: 5 consecutive stable open-hand frames with <= 3 mm spread.
        val base = baselineDistances
        if (base == null) {
            calibrationSamples.addLast(distances.copyOf())
            if (calibrationSamples.size > CALIBRATION_SAMPLES) {
                calibrationSamples.removeFirst()
            }
            recordPalmCenter(palmCenter)
            if (calibrationSamples.size == CALIBRATION_SAMPLES) {
                if (isCalibrationStable() && isPalmStable(palmCenter)) {
                    val avg = DoubleArray(5)
                    for (sample in calibrationSamples) {
                        for (i in 0 until 5) avg[i] += sample[i]
                    }
                    for (i in 0 until 5) avg[i] /= CALIBRATION_SAMPLES.toDouble()
                    baselineDistances = avg
                } else {
                    // Unstable moving hand: keep only latest frame and keep calibrating.
                    val latest = calibrationSamples.last()
                    calibrationSamples.clear()
                    calibrationSamples.addLast(latest)
                }
            }
            return PalmStepResult(hud = activeToastOrHidden(nowMs))
        }

        // 2. Compute positive inward curl displacement for each finger and apply hysteresis.
        val displacements = DoubleArray(5)
        for (i in 0 until 5) {
            val s = sign(base[i]).let { if (it == 0.0) 1.0 else it }
            val disp = (base[i] - distances[i]) * s
            displacements[i] = disp
            latchedCurled[i] = when {
                latchedCurled[i] -> disp >= CURL_RELEASE_MM
                else -> disp >= CURL_ENGAGE_MM
            }
        }

        val curledSet = buildSet {
            for (finger in PalmFinger.values()) {
                if (latchedCurled[finger.index]) add(finger)
            }
        }

        // 3. Active Palm Depth Volume Dial (allows intentional depth travel along Z!).
        if (volumeDialActive) {
            if (curledSet == setOf(PalmFinger.RING, PalmFinger.PINKY) && flags.volumeDialEnabled) {
                val safeMax = maxVolume.coerceAtLeast(1)
                val deltaMm = depthMm - dialBaselineDepthMm
                val steps = when {
                    abs(deltaMm) <= VOLUME_DIAL_DEADZONE_MM -> 0
                    deltaMm > 0.0 ->
                        ((deltaMm - VOLUME_DIAL_DEADZONE_MM) / VOLUME_DIAL_MM_PER_STEP).roundToInt()
                    else ->
                        ((deltaMm + VOLUME_DIAL_DEADZONE_MM) / VOLUME_DIAL_MM_PER_STEP).roundToInt()
                }
                val targetVol = (dialBaselineVolume + steps).coerceIn(0, safeMax)
                val hud = PalmHudState.VolumeDial(
                    volumeIndex = targetVol,
                    maxVolume = safeMax,
                    deltaMm = deltaMm,
                )
                return if (targetVol != dialLastVolume) {
                    dialLastVolume = targetVol
                    PalmStepResult(
                        hud = hud,
                        action = PalmAction.SetVolume(targetVol, safeMax),
                        sound = PalmSoundEvent.VOLUME_TICK,
                    )
                } else {
                    PalmStepResult(hud = hud)
                }
            } else {
                // Exiting Volume Dial (including staggered Ring/Pinky release) enters neutral-required + cooldown.
                resetVolumeDial(requireNeutralAfter = true, nowMs = nowMs)
                clearShortcutState()
                return PalmStepResult(hud = PalmHudState.Hidden)
            }
        }

        // 4. Palm stability gate outside Volume Dial: skip noisy fast-moving hand frames.
        val stable = isPalmStable(palmCenter)
        recordPalmCenter(palmCenter)
        if (!stable) {
            clearShortcutState()
            volumeDialHoldStartMs = -1L
            return PalmStepResult(hud = activeToastOrHidden(nowMs))
        }

        // 5. Waiting for full open hand after cancel or Volume Dial exit.
        if (requireNeutral) {
            if (curledSet.isEmpty()) {
                requireNeutral = false
            }
            return PalmStepResult(hud = activeToastOrHidden(nowMs))
        }

        // 6. Post-action / post-dial cooldown blocks new curls while keeping toast visible.
        if (nowMs < cooldownUntilMs) {
            clearShortcutState()
            volumeDialHoldStartMs = -1L
            return PalmStepResult(hud = activeToastOrHidden(nowMs))
        }

        // 7. Reject conflict poses: Thumb or Index curled (pinch/scroll) or >= 3 fingers (fist).
        val hasConflict =
            PalmFinger.THUMB in curledSet ||
                PalmFinger.INDEX in curledSet ||
                curledSet.size >= 3
        if (hasConflict) {
            clearShortcutState()
            volumeDialHoldStartMs = -1L
            requireNeutral = true
            return PalmStepResult(hud = PalmHudState.Hidden)
        }

        // 8. Check Palm Depth Volume Dial entry (RING + PINKY held >= 400 ms).
        if (curledSet == setOf(PalmFinger.RING, PalmFinger.PINKY)) {
            clearShortcutState()
            if (!flags.volumeDialEnabled) {
                volumeDialHoldStartMs = -1L
                return PalmStepResult(hud = activeToastOrHidden(nowMs))
            }
            if (volumeDialHoldStartMs < 0L) {
                volumeDialHoldStartMs = nowMs
            }
            val heldMs = nowMs - volumeDialHoldStartMs
            val progress = (heldMs.toFloat() / VOLUME_DIAL_HOLD_MS.toFloat()).coerceIn(0f, 1f)
            if (heldMs >= VOLUME_DIAL_HOLD_MS) {
                val safeMax = maxVolume.coerceAtLeast(1)
                val safeCur = currentVolume.coerceIn(0, safeMax)
                volumeDialActive = true
                dialBaselineDepthMm = depthMm
                dialBaselineVolume = safeCur
                dialLastVolume = safeCur
                return PalmStepResult(
                    hud = PalmHudState.VolumeDial(
                        volumeIndex = safeCur,
                        maxVolume = safeMax,
                        deltaMm = 0.0,
                    ),
                    sound = PalmSoundEvent.ARMED,
                )
            }
            return PalmStepResult(
                hud = PalmHudState.FingerCue(
                    finger = PalmFinger.RING,
                    label = "Volume",
                    progress = progress,
                    armed = false,
                    polarAngleDeg = primary.fingerPolarAngleDegrees(PalmFinger.RING),
                ),
            )
        } else {
            volumeDialHoldStartMs = -1L
        }

        // 9. Neutral open hand: either confirm an armed release (>= 120 ms) or stay idle.
        if (curledSet.isEmpty()) {
            val actionToCommit = pendingAction
            if (chordArmed && actionToCommit != null) {
                if (releaseStartMs < 0L) {
                    releaseStartMs = nowMs
                }
                val openMs = nowMs - releaseStartMs
                if (openMs >= RELEASE_CONFIRM_MS) {
                    val label = actionToCommit.displayLabel()
                    clearShortcutState()
                    cooldownUntilMs = nowMs + SHORTCUT_COOLDOWN_MS
                    toastLabel = label
                    toastUntilMs = nowMs + TOAST_DURATION_MS
                    return PalmStepResult(
                        hud = PalmHudState.TriggeredToast(label),
                        action = actionToCommit,
                        sound = PalmSoundEvent.TRIGGERED,
                    )
                }
                val cueFinger = pendingFinger ?: PalmFinger.MIDDLE
                return PalmStepResult(
                    hud = PalmHudState.FingerCue(
                        finger = cueFinger,
                        label = actionToCommit.displayLabel(),
                        progress = 1f,
                        armed = true,
                        polarAngleDeg = primary.fingerPolarAngleDegrees(cueFinger),
                    ),
                )
            }
            clearShortcutState()
            return PalmStepResult(hud = activeToastOrHidden(nowMs))
        }

        // 10. Non-empty valid shortcut chord ({MIDDLE}, {RING}, {PINKY}, {MIDDLE, RING}).
        val resolved = resolveChordAction(curledSet, musicActive, flags.customPrompt)
        if (resolved == null) {
            clearShortcutState()
            return PalmStepResult(hud = activeToastOrHidden(nowMs))
        }

        // If the wearer was in the middle of releasing an armed chord and re-curls a DIFFERENT chord, cancel.
        if (releaseStartMs >= 0L && curledSet != activeChord) {
            clearShortcutState()
            return PalmStepResult(hud = PalmHudState.Hidden)
        }

        if (curledSet != activeChord) {
            activeChord = curledSet
            chordStartMs = nowMs
            chordArmed = false
            pendingAction = resolved
            pendingFinger = anchorFingerFor(curledSet)
            releaseStartMs = -1L
        } else {
            // Re-resolve label/action in case music state changed during hold; clear partial release if re-curled.
            pendingAction = resolved
            releaseStartMs = -1L
        }

        val requiredHoldMs = if (curledSet.size >= 2) CHORD_HOLD_MS else SINGLE_HOLD_MS
        val heldMs = (nowMs - chordStartMs).coerceAtLeast(0L)
        val progress = (heldMs.toFloat() / requiredHoldMs.toFloat()).coerceIn(0f, 1f)
        val newlyArmed = !chordArmed && heldMs >= requiredHoldMs
        if (newlyArmed) {
            chordArmed = true
        }
        val anchor = pendingFinger ?: anchorFingerFor(curledSet)
        return PalmStepResult(
            hud = PalmHudState.FingerCue(
                finger = anchor,
                label = resolved.displayLabel(),
                progress = progress,
                armed = chordArmed,
                polarAngleDeg = primary.fingerPolarAngleDegrees(anchor),
            ),
            sound = if (newlyArmed) PalmSoundEvent.ARMED else null,
        )
    }

    private fun stepTwoHand(
        secondary: PalmHandFrame?,
        nowMs: Long,
        musicActive: Boolean,
    ): PalmStepResult? {
        if (secondary == null) {
            resetTwoHand()
            return null
        }
        val pinchDist = secondary.thumbIndexDistanceMm()
        if (pinchDist == null) {
            resetTwoHand()
            return null
        }

        val interrupted =
            (twoHandLastObservedAtMs > 0L &&
                (nowMs <= twoHandLastObservedAtMs || (nowMs - twoHandLastObservedAtMs) > MAX_FRAME_GAP_MS)) ||
                (twoHandLastSourceTs >= 0L && secondary.sourceTimestamp <= twoHandLastSourceTs)
        if (interrupted) {
            resetTwoHand()
        }
        twoHandLastObservedAtMs = nowMs
        twoHandLastSourceTs = secondary.sourceTimestamp

        if (nowMs < twoHandCooldownUntilMs) {
            twoHandOpenFrames = 0
            twoHandPinchStartMs = -1L
            twoHandArmed = false
            return null
        }

        val action = if (musicActive) {
            PalmAction.StockAction("Pause", ACTION_PAUSE_MUSIC)
        } else {
            PalmAction.SimulatedPrompt("Vision", "What am I looking at?")
        }
        val label = action.displayLabel()

        // Must observe the off-hand clearly OPEN (>= 42 mm) for >= 3 frames before accepting a pinch.
        if (twoHandPinchStartMs < 0L) {
            if (pinchDist >= TWO_HAND_OPEN_MM) {
                if (twoHandOpenFrames < TWO_HAND_OPEN_FRAMES) {
                    twoHandOpenFrames++
                }
                return null
            }
            if (pinchDist <= TWO_HAND_PINCH_MM && twoHandOpenFrames >= TWO_HAND_OPEN_FRAMES) {
                twoHandPinchStartMs = nowMs
                twoHandArmed = false
                return PalmStepResult(
                    hud = PalmHudState.TwoHandCue(label = label, progress = 0f, armed = false),
                )
            }
            // Started pinched or semi-closed before 3 open frames: do not advance open count.
            if (pinchDist <= TWO_HAND_PINCH_MM) {
                twoHandOpenFrames = 0
            }
            return null
        }

        // Currently pinching off-hand.
        if (pinchDist >= TWO_HAND_RELEASE_MM) {
            val wasArmed = twoHandArmed
            twoHandPinchStartMs = -1L
            twoHandArmed = false
            twoHandOpenFrames = 0
            if (wasArmed) {
                twoHandCooldownUntilMs = nowMs + TWO_HAND_COOLDOWN_MS
                toastLabel = label
                toastUntilMs = nowMs + TOAST_DURATION_MS
                return PalmStepResult(
                    hud = PalmHudState.TriggeredToast(label),
                    action = action,
                    sound = PalmSoundEvent.TRIGGERED,
                )
            }
            return null
        }

        val heldMs = (nowMs - twoHandPinchStartMs).coerceAtLeast(0L)
        val progress = (heldMs.toFloat() / TWO_HAND_PINCH_HOLD_MS.toFloat()).coerceIn(0f, 1f)
        val newlyArmed = !twoHandArmed && heldMs >= TWO_HAND_PINCH_HOLD_MS
        if (newlyArmed) {
            twoHandArmed = true
        }
        return PalmStepResult(
            hud = PalmHudState.TwoHandCue(
                label = label,
                progress = progress,
                armed = twoHandArmed,
            ),
            sound = if (newlyArmed) PalmSoundEvent.ARMED else null,
        )
    }

    private fun anchorFingerFor(chord: Set<PalmFinger>): PalmFinger = when {
        PalmFinger.MIDDLE in chord -> PalmFinger.MIDDLE
        PalmFinger.RING in chord -> PalmFinger.RING
        PalmFinger.PINKY in chord -> PalmFinger.PINKY
        else -> chord.first()
    }

    private fun isCalibrationStable(): Boolean {
        if (calibrationSamples.size < CALIBRATION_SAMPLES) return false
        for (i in 0 until 5) {
            var minV = Double.POSITIVE_INFINITY
            var maxV = Double.NEGATIVE_INFINITY
            for (sample in calibrationSamples) {
                val v = sample[i]
                if (v < minV) minV = v
                if (v > maxV) maxV = v
            }
            if ((maxV - minV) > CALIBRATION_MAX_SPREAD_MM) return false
        }
        return true
    }

    private fun recordPalmCenter(center: Vec3) {
        recentPalmCenters.addLast(center)
        if (recentPalmCenters.size > CALIBRATION_SAMPLES) {
            recentPalmCenters.removeFirst()
        }
    }

    private fun isPalmStable(center: Vec3): Boolean {
        if (recentPalmCenters.isEmpty()) return true
        var sx = 0.0
        var sy = 0.0
        var sz = 0.0
        for (p in recentPalmCenters) {
            sx += p.x
            sy += p.y
            sz += p.z
        }
        val n = recentPalmCenters.size.toDouble()
        val mean = Vec3(sx / n, sy / n, sz / n)
        return center.distanceTo(mean) <= PALM_STABILITY_MAX_DRIFT_MM
    }

    private fun activeToastOrHidden(nowMs: Long): PalmHudState {
        val label = toastLabel
        return if (label != null && nowMs > 0L && nowMs < toastUntilMs) {
            PalmHudState.TriggeredToast(label)
        } else {
            toastLabel = null
            PalmHudState.Hidden
        }
    }
}
