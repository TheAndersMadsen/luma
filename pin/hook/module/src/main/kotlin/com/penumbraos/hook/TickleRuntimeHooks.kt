package com.penumbraos.hook

import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.media.MediaPlayer
import android.os.Handler
import android.os.Looper
import android.util.Log
import com.penumbraos.stockaibus.contract.StockSymbols
import de.robv.android.xposed.XC_MethodHook
import de.robv.android.xposed.XposedBridge
import java.lang.ref.WeakReference
import java.util.TimeZone
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Runtime, gesture, lifecycle, live-clock, PinCode, and stability hooks for
 * `humane.experience.tickle`.
 *
 * Stock references:
 * - `humane.experience.tickle.gesture.TickleGestureService` (lines 54, 135-170,
 *   206-218, 470-482): iterates unsynchronized `ArrayList mGestureListeners` on
 *   Binder threads while UI mutates it; drops frames when opened with flat hand
 *   already raised (`!mHasFlatHand` despite `handState.hasFlatHand`); dereferences
 *   `handState.projection3D.length` without a null check.
 * - `humane.experience.tickle.ui.pincode.PinCodeView` (lines 35, 137-215):
 *   hardcoded demo `PIN_CODE = "123114"`, no prompt, and `navigate(HomeInteractor)`
 *   leaves `PincodeInteractor` on the back stack.
 * - `humane.experience.Experience.handleClosedHandGesture()` (line 235) &
 *   `humane.experience.tickle.ui.TickleInteractor.handleClosedHandGesture()` (line 33):
 *   closing hand on `HomeInteractor` pops back to `PincodeInteractor` or hangs
 *   instead of calling `routeToHome()`.
 * - `humane.experience.tickle.ui.home.DateTimeView` (lines 16-48): static labels
 *   and `mTime` never tick after construction.
 * - `humane.experience.systemnavigation.weather.WeatherAccess`
 *   (`WEATHER_CACHE_CUTOFF_MINS = 15`): 15-minute stock weather cache TTL.
 * - `humane.experience.tickle.actionhandlers.TickleActionHandler.handleAction`
 *   (lines 18-24): unguarded `mMediaPlayer.start()` NPE risk.
 * - `humane.experience.tickle.ui.rock.MusicGameTrack` (`getNext`/`getPrevious`,
 *   lines 118-124) & `RockPlayView` (lines 61, 169-196, 250-349): out-of-bounds
 *   indexing and null `mMediaPlayer` / callback leak risks.
 */

internal enum class TickleGestureSummaryDecision {
    DROP_AND_CONCLUDE,
    PROMOTE_FLAT_HAND_AND_PROCEED,
    PROCEED,
}

internal object TickleGestureGuard {
    // Stock Hand.<init> reads handKeypoints3D[0..74] (25 * 3) and Point3.of(projection3D, 792)
    // which indexes projection3D[792*3 .. 792*3+2] (minimum 2379 floats).
    const val MIN_KEYPOINTS_3D_FLOATS = 25 * 3
    const val MIN_PROJECTION_3D_FLOATS = (792 + 1) * 3

    fun evaluateSummary(
        summaryPresent: Boolean,
        leftIsHand: Boolean,
        rightIsHand: Boolean,
        selectedDetected: Boolean,
        selectedHasFlatHand: Boolean,
        projectionLength: Int?,
        keypointsLength: Int?,
        serviceHasFlatHand: Boolean,
    ): TickleGestureSummaryDecision {
        if (!summaryPresent) return TickleGestureSummaryDecision.DROP_AND_CONCLUDE
        if (!leftIsHand && !rightIsHand) return TickleGestureSummaryDecision.DROP_AND_CONCLUDE
        if (!selectedDetected) return TickleGestureSummaryDecision.DROP_AND_CONCLUDE
        if (projectionLength == null || projectionLength < MIN_PROJECTION_3D_FLOATS) {
            return TickleGestureSummaryDecision.DROP_AND_CONCLUDE
        }
        if (keypointsLength == null || keypointsLength < MIN_KEYPOINTS_3D_FLOATS) {
            return TickleGestureSummaryDecision.DROP_AND_CONCLUDE
        }
        if (serviceHasFlatHand) return TickleGestureSummaryDecision.PROCEED
        if (selectedHasFlatHand) return TickleGestureSummaryDecision.PROMOTE_FLAT_HAND_AND_PROCEED
        return TickleGestureSummaryDecision.DROP_AND_CONCLUDE
    }
}

internal enum class TicklePinCodeThumbDecision {
    UNLOCK_TO_HOME,
    CLEAR_CODE,
    KEEP_LOCKED,
}

/**
 * INFERRED: When Android Keyguard is already unlocked, tapping Thumb with an
 * empty PIN buffer opens Tickle Home with the Eclipse transition so the wearer
 * is not trapped by the undocumented stock demo code `"123114"`. Typing digits
 * and clearing them with Thumb remain untouched, and a locked Keyguard refuses
 * thumb-enter.
 */
internal object TicklePinCodePolicy {
    fun onThumbTap(currentCode: String, isDeviceLocked: Boolean): TicklePinCodeThumbDecision =
        when {
            currentCode.isNotEmpty() -> TicklePinCodeThumbDecision.CLEAR_CODE
            !isDeviceLocked -> TicklePinCodeThumbDecision.UNLOCK_TO_HOME
            else -> TicklePinCodeThumbDecision.KEEP_LOCKED
        }

    fun emptyLabel(isDeviceLocked: Boolean): String =
        if (isDeviceLocked) "- - - - - - " else "thumb to open"
}

internal object TickleNavigationPolicy {
    private const val HOME_INTERACTOR = "humane.experience.tickle.ui.home.HomeInteractor"
    private const val PINCODE_INTERACTOR = "humane.experience.tickle.ui.pincode.PincodeInteractor"

    fun shouldExitToHomeOnClosedHand(
        activeClassName: String?,
        stackSize: Int,
        previousClassName: String?,
    ): Boolean {
        if (activeClassName == HOME_INTERACTOR) {
            return stackSize <= 1 || (stackSize == 2 && previousClassName == PINCODE_INTERACTOR)
        }
        return stackSize <= 1
    }
}

internal object TickleWeatherFreshnessPolicy {
    /** Matches stock `humane.experience.systemnavigation.weather.WeatherAccess` 15-minute TTL. */
    const val WEATHER_CACHE_TTL_MS = 15L * 60L * 1000L

    fun shouldRefresh(
        fetchedAtMs: Long?,
        nowMs: Long,
        lastUseCelsius: Boolean?,
        currentUseCelsius: Boolean,
    ): Boolean {
        if (fetchedAtMs == null || lastUseCelsius == null) return true
        if (lastUseCelsius != currentUseCelsius) return true
        val elapsed = nowMs - fetchedAtMs
        if (elapsed < 0L) return true
        return elapsed >= WEATHER_CACHE_TTL_MS
    }
}

internal object TickleRockTrackBounds {
    fun safeAdjacentIndex(currentIndex: Int, size: Int, delta: Int): Int? {
        if (size <= 0 || currentIndex < 0 || currentIndex >= size) return null
        return (currentIndex + delta).coerceIn(0, size - 1)
    }
}

internal class TickleLiveClockRegistry(private val maxEntries: Int = 12) {
    private data class Entry(val ref: WeakReference<Any>, val city: String)

    private val entries = ArrayList<Entry>()

    @Synchronized
    fun track(view: Any, city: String) {
        pruneDead()
        if (entries.any { it.ref.get() === view }) return
        if (entries.size >= maxEntries) entries.removeAt(0)
        entries.add(Entry(WeakReference(view), city))
    }

    @Synchronized
    fun activeCount(): Int {
        pruneDead()
        return entries.size
    }

    @Synchronized
    fun refreshAll(update: (view: Any, timeZone: TimeZone) -> Boolean): Int {
        pruneDead()
        var refreshed = 0
        val iterator = entries.iterator()
        while (iterator.hasNext()) {
            val entry = iterator.next()
            val view = entry.ref.get()
            if (view == null) {
                iterator.remove()
                continue
            }
            val tz = mapCityToTimeZone(entry.city) ?: TimeZone.getDefault()
            val ok = try {
                update(view, tz)
            } catch (_: Throwable) {
                false
            }
            if (ok) {
                refreshed++
            } else {
                iterator.remove()
            }
        }
        return refreshed
    }

    private fun pruneDead() {
        val iterator = entries.iterator()
        while (iterator.hasNext()) {
            if (iterator.next().ref.get() == null) {
                iterator.remove()
            }
        }
    }
}

object TickleRuntimeHooks {
    private const val TAG = "LumaCompatibility"
    private const val MAX_ATTEMPTS = 60
    private const val RETRY_MS = 250L
    private const val CLOCK_TICK_INTERVAL_MS = 15_000L
    private const val QUICK_ECLIPSE_NAVIGATE_DELAY_MS = 700L
    private const val MAX_TRACKED_WEATHER_VIEWS = 8

    private val mainHandler = Handler(Looper.getMainLooper())
    private val clockRegistry = TickleLiveClockRegistry()
    private val liveWeatherViews = ArrayList<WeakReference<Any>>()
    private val weatherViewsLock = Any()

    @Volatile
    private var onCreateHooked = false
    @Volatile
    private var installed = false
    @Volatile
    private var clockTickActive = false
    @Volatile
    private var tickleClassLoader: ClassLoader? = null

    private val clockTickRunnable = object : Runnable {
        override fun run() {
            if (!clockTickActive) return
            refreshLiveClockViews()
            refreshLiveWeatherViews()
            mainHandler.postDelayed(this, CLOCK_TICK_INTERVAL_MS)
        }
    }

    @Synchronized
    fun install(classLoader: ClassLoader) {
        if (onCreateHooked || installed) return
        try {
            val appClass =
                classLoader.loadClass(StockSymbols.ExperienceRuntime.EXPERIENCE_APPLICATION_CLASS)
            HookUtils.hookMethodAfter(appClass, "onCreate", emptyArray()) { param ->
                val application = param.thisObject as? android.app.Application
                installHooks(application?.classLoader ?: classLoader, attempt = 0)
            }
            onCreateHooked = true
        } catch (t: Throwable) {
            Log.e(TAG, "  TickleRuntimeHooks: failed to hook onCreate", t)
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
        try {
            cl.loadClass("humane.experience.tickle.gesture.TickleGestureService")
        } catch (_: ClassNotFoundException) {
            if (attempt < MAX_ATTEMPTS) {
                mainHandler.postDelayed({ installHooks(cl, attempt + 1) }, RETRY_MS)
            }
            return
        }

        tickleClassLoader = cl
        installGroup("TickleGestureService") { installGestureServiceHooks(cl) }
        installGroup("PinCodeView") { installPinCodeHooks(cl) }
        installGroup("ClosedHandExit") { installClosedHandExitHook(cl) }
        installGroup("LiveClockAndWeather") { installLiveClockAndWeatherHooks(cl) }
        installGroup("TickleActionHandler") { installTickleActionHandlerHook(cl) }
        installGroup("RockPlaySafety") { installRockPlaySafetyHooks(cl) }

        installed = true
        Log.i(TAG, "  TickleRuntimeHooks installed")
    }

    private inline fun installGroup(name: String, block: () -> Unit) {
        try {
            block()
        } catch (t: Throwable) {
            Log.e(TAG, "  TickleRuntimeHooks: group $name failed (${t.javaClass.simpleName})")
        }
    }

    private fun installGestureServiceHooks(cl: ClassLoader) {
        val serviceClass = cl.loadClass("humane.experience.tickle.gesture.TickleGestureService")
        val listenersField = serviceClass.getDeclaredField("mGestureListeners").apply {
            isAccessible = true
        }
        val hasFlatHandField = serviceClass.getDeclaredField("mHasFlatHand").apply {
            isAccessible = true
        }
        val concludeMethod = serviceClass.getDeclaredMethod("concludeAllGestures").apply {
            isAccessible = true
        }
        val clearMethod = serviceClass.getDeclaredMethod("clearAllTrackingState").apply {
            isAccessible = true
        }

        // Replace unsynchronized ArrayList with CopyOnWriteArrayList to eliminate
        // ConcurrentModificationException between Binder hand callbacks and UI transitions.
        HookUtils.hookConstructorAfter(serviceClass, emptyArray()) { param ->
            val service = param.thisObject ?: return@hookConstructorAfter
            runCatching {
                val existing = listenersField.get(service) as? List<*>
                listenersField.set(service, CopyOnWriteArrayList(existing.orEmpty()))
            }
        }

        val callbackClass =
            cl.loadClass("humane.experience.tickle.gesture.TickleGestureService\$FlatHandCallback")
        val summaryClass = cl.loadClass("humane.handtracking.HandTrackingSummary")
        val handStateClass = cl.loadClass("humane.handtracking.HandState")
        val outerField = callbackClass.getDeclaredField("this\$0").apply { isAccessible = true }
        val leftField = summaryClass.getField("left")
        val rightField = summaryClass.getField("right")
        val isHandField = handStateClass.getField("isHand")
        val detectedField = handStateClass.getField("detected")
        val hasFlatHandStateField = handStateClass.getField("hasFlatHand")
        val projection3DField = handStateClass.getField("projection3D")
        val keypoints3DField = handStateClass.getField("handKeypoints3D")

        val onSummary = callbackClass.getDeclaredMethod("onHandTrackingSummary", summaryClass)
            .apply { isAccessible = true }
        XposedBridge.hookMethod(onSummary, object : XC_MethodHook() {
            override fun beforeHookedMethod(param: MethodHookParam) {
                try {
                    val callback = param.thisObject ?: return
                    val service = outerField.get(callback) ?: return
                    val summary = param.args.getOrNull(0)
                    val left = summary?.let { leftField.get(it) }
                    val right = summary?.let { rightField.get(it) }
                    val leftIsHand = left?.let { isHandField.getBoolean(it) } ?: false
                    val rightIsHand = right?.let { isHandField.getBoolean(it) } ?: false
                    val leftDetected = left?.let { detectedField.getBoolean(it) } ?: false
                    val selected = if (leftDetected) left else right
                    val selectedDetected = selected?.let { detectedField.getBoolean(it) } ?: false
                    val selectedHasFlatHand =
                        selected?.let { hasFlatHandStateField.getBoolean(it) } ?: false
                    val projection = selected?.let { projection3DField.get(it) as? FloatArray }
                    val keypoints = selected?.let { keypoints3DField.get(it) as? FloatArray }
                    val serviceHasFlatHand = hasFlatHandField.getBoolean(service)

                    when (
                        TickleGestureGuard.evaluateSummary(
                            summaryPresent = summary != null && left != null && right != null,
                            leftIsHand = leftIsHand,
                            rightIsHand = rightIsHand,
                            selectedDetected = selectedDetected,
                            selectedHasFlatHand = selectedHasFlatHand,
                            projectionLength = projection?.size,
                            keypointsLength = keypoints?.size,
                            serviceHasFlatHand = serviceHasFlatHand,
                        )
                    ) {
                        TickleGestureSummaryDecision.DROP_AND_CONCLUDE -> {
                            concludeMethod.invoke(service)
                            clearMethod.invoke(service)
                            param.result = null
                        }
                        TickleGestureSummaryDecision.PROMOTE_FLAT_HAND_AND_PROCEED -> {
                            hasFlatHandField.setBoolean(service, true)
                        }
                        TickleGestureSummaryDecision.PROCEED -> Unit
                    }
                } catch (_: Throwable) {
                    // Fail open into stock callback if field layout differs unexpectedly.
                }
            }
        })
    }

    private fun installPinCodeHooks(cl: ClassLoader) {
        val pinViewClass = cl.loadClass("humane.experience.tickle.ui.pincode.PinCodeView")
        val pinInteractorClass = cl.loadClass("humane.experience.tickle.ui.pincode.PincodeInteractor")
        val homeInteractorClass = cl.loadClass("humane.experience.tickle.ui.home.HomeInteractor")
        val gestureServiceClass = cl.loadClass("humane.experience.tickle.gesture.TickleGestureService")
        val noopTransitionClass = cl.loadClass("humane.experience.tickle.ui.transitions.NoopTransition")
        val interactorClass = cl.loadClass("humane.ui.graph.Interactor")
        val transitionClass = cl.loadClass("humane.ui.graph.transition.NodeViewTransition")
        val fingerClass = cl.loadClass("humane.experience.tickle.gesture.Finger")
        val systemSoundClass = cl.loadClass("humane.system.SystemSound")
        val volumeChangeSound = systemSoundClass.getField("VOLUME_CHANGE").get(null)

        val codeField = pinViewClass.getDeclaredField("mCode").apply { isAccessible = true }
        val labelField = pinViewClass.getDeclaredField("mPinCodeLabel").apply { isAccessible = true }
        val interactorField = pinViewClass.getDeclaredField("mInteractor").apply { isAccessible = true }
        val eclipseButtonField = pinViewClass.getDeclaredField("mEclipseButton").apply { isAccessible = true }
        val indexField = pinViewClass.getDeclaredField("mIndex").apply { isAccessible = true }
        val middleField = pinViewClass.getDeclaredField("mMiddle").apply { isAccessible = true }
        val ringField = pinViewClass.getDeclaredField("mRing").apply { isAccessible = true }
        val pinkyField = pinViewClass.getDeclaredField("mPinky").apply { isAccessible = true }
        val handlerField = pinViewClass.getDeclaredField("mHandler").apply { isAccessible = true }
        val soundPlayerField = pinViewClass.getDeclaredField("mSoundPlayer").apply { isAccessible = true }

        val setNewActiveRoot = interactorClass.getMethod(
            "setNewActiveRoot",
            interactorClass,
            transitionClass,
        )

        // Show "thumb to open" on unlocked devices whenever PIN buffer is empty.
        HookUtils.hookMethodAfter(
            pinViewClass,
            "updatePinCodeLabel",
            arrayOf(String::class.java),
        ) { param ->
            val entered = param.args.getOrNull(0) as? String ?: return@hookMethodAfter
            if (entered.isNotEmpty()) return@hookMethodAfter
            val pinView = param.thisObject ?: return@hookMethodAfter
            val context = readTickleContext(pinView)
            val locked = isDeviceLocked(context)
            runCatching {
                val labelView = labelField.get(pinView) ?: return@runCatching
                labelView.javaClass.getMethod("setString", String::class.java)
                    .invoke(labelView, TicklePinCodePolicy.emptyLabel(locked))
            }
        }

        // Allow Thumb tap with empty code to unlock into HomeInteractor when Keyguard is unlocked.
        HookUtils.hookMethodBefore(
            pinViewClass,
            "onStart",
            arrayOf(fingerClass),
        ) { param ->
            val finger = param.args.getOrNull(0) as? Enum<*> ?: return@hookMethodBefore
            if (finger.name != "THUMB") return@hookMethodBefore
            val pinView = param.thisObject ?: return@hookMethodBefore
            val currentCode = codeField.get(pinView) as? String ?: ""
            val context = readTickleContext(pinView)
            val decision = TicklePinCodePolicy.onThumbTap(currentCode, isDeviceLocked(context))
            if (decision != TicklePinCodeThumbDecision.UNLOCK_TO_HOME) return@hookMethodBefore

            try {
                codeField.set(pinView, "")
                val labelView = labelField.get(pinView)
                labelView?.javaClass?.getMethod("setString", String::class.java)
                    ?.invoke(labelView, "")

                val eclipseButton = eclipseButtonField.get(pinView)
                val children = eclipseButton?.javaClass?.getMethod("childViews")?.invoke(eclipseButton) as? List<*>
                children?.forEach { child ->
                    runCatching { child?.javaClass?.getMethod("startEclipse")?.invoke(child) }
                }

                listOf(
                    indexField.get(pinView),
                    middleField.get(pinView),
                    ringField.get(pinView),
                    pinkyField.get(pinView),
                    labelView,
                ).forEach { view ->
                    runCatching {
                        val animator = view?.javaClass?.getMethod("animator")?.invoke(view)
                        animator?.javaClass?.getMethod("setTargetAlpha", Float::class.javaObjectType)
                            ?.invoke(animator, 0.0f)
                    }
                }

                runCatching {
                    val soundPlayer = soundPlayerField.get(pinView)
                    soundPlayer?.javaClass?.getMethod("playSound", systemSoundClass)
                        ?.invoke(soundPlayer, volumeChangeSound)
                }

                val pinInteractor = interactorField.get(pinView)
                val uiHandler = (handlerField.get(pinView) as? Handler) ?: mainHandler
                uiHandler.postDelayed({
                    runCatching {
                        if (pinInteractor == null) return@runCatching
                        val gestureService = gestureServiceClass.getMethod("instance").invoke(null)
                        val home = homeInteractorClass
                            .getConstructor(gestureServiceClass)
                            .newInstance(gestureService)
                        val transition = noopTransitionClass.getConstructor().newInstance()
                        setNewActiveRoot.invoke(pinInteractor, home, transition)
                    }
                }, QUICK_ECLIPSE_NAVIGATE_DELAY_MS)

                param.result = null
            } catch (t: Throwable) {
                Log.e(TAG, "  TickleRuntimeHooks: thumb unlock failed", t)
            }
        }

        // Also promote HomeInteractor to root when unlocked via the stock "123114" path.
        val navigateMethod = interactorClass.getDeclaredMethod(
            "navigate",
            interactorClass,
            transitionClass,
        ).apply { isAccessible = true }
        XposedBridge.hookMethod(navigateMethod, object : XC_MethodHook() {
            override fun beforeHookedMethod(param: MethodHookParam) {
                val from = param.thisObject ?: return
                val to = param.args.getOrNull(0) ?: return
                if (!pinInteractorClass.isInstance(from) || !homeInteractorClass.isInstance(to)) return
                val transition = param.args.getOrNull(1)
                runCatching {
                    setNewActiveRoot.invoke(from, to, transition)
                    param.result = null
                }
            }
        })
    }

    private fun installClosedHandExitHook(cl: ClassLoader) {
        val tickleInteractorClass = cl.loadClass("humane.experience.tickle.ui.TickleInteractor")
        val interactorClass = cl.loadClass("humane.ui.graph.Interactor")
        val stackSizeMethod = interactorClass.getDeclaredMethod("stackSize").apply {
            isAccessible = true
        }
        val previousTypeMethod = interactorClass.getMethod("previousType")
        val graphManagerMethod = interactorClass.getDeclaredMethod("graphManager").apply {
            isAccessible = true
        }

        HookUtils.hookMethodBefore(
            tickleInteractorClass,
            "handleClosedHandGesture",
            emptyArray(),
        ) { param ->
            val interactor = param.thisObject ?: return@hookMethodBefore
            try {
                val stackSize = (stackSizeMethod.invoke(interactor) as? Int) ?: 1
                val previousClass = previousTypeMethod.invoke(interactor) as? Class<*>
                if (
                    TickleNavigationPolicy.shouldExitToHomeOnClosedHand(
                        activeClassName = interactor.javaClass.name,
                        stackSize = stackSize,
                        previousClassName = previousClass?.name,
                    )
                ) {
                    val graphManager = graphManagerMethod.invoke(interactor)
                    val context = graphManager?.javaClass?.getMethod("context")
                        ?.invoke(graphManager) as? Context
                    if (context != null) {
                        val homeIntent = Intent(Intent.ACTION_MAIN)
                            .addCategory(Intent.CATEGORY_HOME)
                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        context.startActivity(homeIntent)
                        param.result = null
                        Log.i(TAG, "  TickleRuntimeHooks: closed hand exited Tickle to Home")
                    }
                }
            } catch (t: Throwable) {
                Log.e(TAG, "  TickleRuntimeHooks: closed-hand exit failed", t)
            }
        }
    }

    private fun installLiveClockAndWeatherHooks(cl: ClassLoader) {
        val dateTimeViewClass = cl.loadClass("humane.experience.tickle.ui.home.DateTimeView")
        HookUtils.hookConstructorAfter(
            dateTimeViewClass,
            arrayOf(String::class.java, String::class.java, String::class.java),
        ) { param ->
            val view = param.thisObject ?: return@hookConstructorAfter
            val city = param.args.getOrNull(0) as? String ?: return@hookConstructorAfter
            clockRegistry.track(view, city)
        }

        val weatherViewClass = cl.loadClass("humane.experience.tickle.ui.home.WeatherView")
        HookUtils.hookConstructorAfter(
            weatherViewClass,
            arrayOf(String::class.java, Array<String>::class.java, IntArray::class.java),
        ) { param ->
            val view = param.thisObject ?: return@hookConstructorAfter
            trackWeatherView(view)
        }

        val homeControllerClass = cl.loadClass("humane.experience.tickle.ui.home.HomeController")
        HookUtils.hookMethodAfter(homeControllerClass, "viewDidAppear", emptyArray()) {
            startClockTicker()
            refreshLiveClockViews()
            refreshLiveWeatherViews()
        }

        val tickleContextClass = cl.loadClass("humane.experience.TickleExperienceContext")
        HookUtils.hookMethodAfter(tickleContextClass, "experienceDidBecomeActive", emptyArray()) {
            startClockTicker()
            refreshLiveClockViews()
            refreshLiveWeatherViews()
        }
        HookUtils.hookMethodAfter(tickleContextClass, "experienceDidResignActive", emptyArray()) {
            stopClockTicker()
        }
    }

    private fun installTickleActionHandlerHook(cl: ClassLoader) {
        val handlerClass = cl.loadClass("humane.experience.tickle.actionhandlers.TickleActionHandler")
        val actionClass = cl.loadClass("humaneinternal.system.intent.actions.tickle.TickleAction")
        val successObsClass = cl.loadClass("humaneinternal.system.intent.actions.SuccessObservation")
        val mediaPlayerField = handlerClass.getDeclaredField("mMediaPlayer").apply {
            isAccessible = true
        }
        val contextMethod = handlerClass.superclass?.getMethod("context")
        val rRawClass = cl.loadClass("humane.experience.tickle.R\$raw")
        val laughterResId = rRawClass.getField("hysterical_laughter").getInt(null)

        HookUtils.hookMethodBefore(handlerClass, "handleAction", arrayOf(actionClass)) { param ->
            try {
                val handlerInstance = param.thisObject ?: return@hookMethodBefore
                val action = param.args.getOrNull(0) ?: return@hookMethodBefore
                var player = mediaPlayerField.get(handlerInstance) as? MediaPlayer
                if (player == null) {
                    val expContext = contextMethod?.invoke(handlerInstance)
                    val appCtx = expContext?.javaClass?.getMethod("appContext")
                        ?.invoke(expContext) as? Context
                    if (appCtx != null) {
                        player = runCatching { MediaPlayer.create(appCtx, laughterResId) }.getOrNull()
                        if (player != null) {
                            mediaPlayerField.set(handlerInstance, player)
                        }
                    }
                }
                if (player != null) {
                    runCatching {
                        if (player.isPlaying) {
                            player.seekTo(0)
                        }
                        player.start()
                    }
                }
                val id = actionClass.getMethod("identifier").invoke(action)
                val obs = successObsClass
                    .getConstructor(java.util.UUID::class.java, String::class.java)
                    .newInstance(id, "Commencing tickling.")
                param.result = CompletableFuture.completedFuture(obs)
            } catch (_: Throwable) {
                // Fall through to stock handler if unexpected reflection layout.
            }
        }
    }

    private fun installRockPlaySafetyHooks(cl: ClassLoader) {
        // 1. Bounds-guard MusicGameTrack.getNext / getPrevious to prevent IndexOutOfBoundsException.
        val trackClass = cl.loadClass("humane.experience.tickle.ui.rock.MusicGameTrack")
        val eventClass = cl.loadClass("humane.experience.tickle.ui.rock.MusicGameTrack\$Event")
        val eventsField = trackClass.getDeclaredField("mEvents").apply { isAccessible = true }
        val fingerField = eventClass.getField("finger")

        for ((methodName, delta) in listOf("getNext" to 1, "getPrevious" to -1)) {
            HookUtils.hookMethodBefore(trackClass, methodName, arrayOf(eventClass)) { param ->
                val event = param.args.getOrNull(0) ?: return@hookMethodBefore
                val eventsMap = eventsField.get(param.thisObject) as? Map<*, *> ?: return@hookMethodBefore
                val finger = fingerField.get(event) ?: return@hookMethodBefore
                val list = eventsMap[finger] as? List<*> ?: return@hookMethodBefore
                val idx = list.indexOf(event)
                val safeIdx = TickleRockTrackBounds.safeAdjacentIndex(idx, list.size, delta)
                if (safeIdx != null) {
                    param.result = list[safeIdx]
                } else {
                    param.result = event
                }
            }
        }

        // 2. Null-safe MediaPlayer & clean callback teardown in RockPlayView.
        val rockViewClass = cl.loadClass("humane.experience.tickle.ui.rock.RockPlayView")
        val mediaPlayerField = rockViewClass.getDeclaredField("mMediaPlayer").apply {
            isAccessible = true
        }
        val rockHandlerField = rockViewClass.getDeclaredField("mHandler").apply {
            isAccessible = true
        }
        val fingerClass = cl.loadClass("humane.experience.tickle.gesture.Finger")
        val canvasClass = cl.loadClass("humane.ui.Canvas")

        HookUtils.hookMethodBefore(rockViewClass, "start", emptyArray()) { param ->
            if (mediaPlayerField.get(param.thisObject) == null) {
                param.result = null
            }
        }
        HookUtils.hookMethodBefore(rockViewClass, "stop", emptyArray()) { param ->
            runCatching {
                (rockHandlerField.get(param.thisObject) as? Handler)?.removeCallbacksAndMessages(null)
            }
            val player = mediaPlayerField.get(param.thisObject) as? MediaPlayer
            if (player == null) {
                param.result = null
                return@hookMethodBefore
            }
            runCatching {
                if (player.isPlaying) player.pause()
                player.seekTo(0)
            }
            param.result = null
        }
        HookUtils.hookMethodBefore(rockViewClass, "onStart", arrayOf(fingerClass)) { param ->
            if (mediaPlayerField.get(param.thisObject) == null) param.result = null
        }
        HookUtils.hookMethodBefore(rockViewClass, "onEnd", arrayOf(fingerClass)) { param ->
            if (mediaPlayerField.get(param.thisObject) == null) param.result = null
        }
        HookUtils.hookMethodBefore(rockViewClass, "draw", arrayOf(canvasClass)) { param ->
            if (mediaPlayerField.get(param.thisObject) == null) param.result = null
        }
    }

    private fun startClockTicker() {
        if (clockTickActive) return
        clockTickActive = true
        mainHandler.removeCallbacks(clockTickRunnable)
        mainHandler.postDelayed(clockTickRunnable, CLOCK_TICK_INTERVAL_MS)
    }

    private fun stopClockTicker() {
        clockTickActive = false
        mainHandler.removeCallbacks(clockTickRunnable)
    }

    private fun refreshLiveClockViews() {
        clockRegistry.refreshAll { view, timeZone ->
            val (time, date) = formatDateTime(timeZone)
            val timeField = view.javaClass.getDeclaredField("mTime").apply { isAccessible = true }
            timeField.set(view, time)
            val children = view.javaClass.getMethod("childViews").invoke(view) as? List<*>
                ?: return@refreshAll false
            val timeLabel = children.getOrNull(1) ?: return@refreshAll false
            val dateLabel = children.getOrNull(2) ?: return@refreshAll false
            val setString = timeLabel.javaClass.getMethod("setString", String::class.java)
            setString.invoke(timeLabel, time)
            setString.invoke(dateLabel, date)
            true
        }
    }

    private fun trackWeatherView(view: Any) {
        synchronized(weatherViewsLock) {
            liveWeatherViews.removeAll { it.get() == null || it.get() === view }
            if (liveWeatherViews.size >= MAX_TRACKED_WEATHER_VIEWS) {
                liveWeatherViews.removeAt(0)
            }
            liveWeatherViews.add(WeakReference(view))
        }
    }

    private fun refreshLiveWeatherViews() {
        val cl = tickleClassLoader ?: return
        val views = synchronized(weatherViewsLock) {
            liveWeatherViews.removeAll { it.get() == null }
            liveWeatherViews.mapNotNull { it.get() }
        }
        if (views.isEmpty()) return
        TickleRealDataHooks.refreshLiveWeatherViews(cl, views)
    }

    private fun isDeviceLocked(context: Context?): Boolean = try {
        val km = context?.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
        km?.isDeviceLocked == true
    } catch (_: Throwable) {
        false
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
