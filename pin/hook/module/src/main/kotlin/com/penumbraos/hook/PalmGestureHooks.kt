package com.penumbraos.hook

import android.app.KeyguardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.os.SystemClock
import android.util.Log
import com.penumbraos.stockaibus.contract.TierASymbols
import java.lang.ref.WeakReference
import java.lang.reflect.Proxy
import java.util.UUID

/**
 * Opt-in Luma Palm Gestures runtime bridge inside `humane.experience.systemnavigation`.
 *
 * Controlled strictly by the four wireless Cosmos cloud feature flags synced via stock
 * `FeatureFlagSyncWorker` -> `FeatureFlagManager`:
 * - `luma_palm_gestures_enabled` (bool, default false)
 * - `luma_palm_volume_dial_enabled` (bool, default false)
 * - `luma_palm_two_hand_enabled` (bool, default false)
 * - `luma_palm_custom_prompt` (string, default "")
 *
 * When `luma_palm_gestures_enabled` is false (the default), this hook never subscribes to
 * `IHandTrackingService.registerHandTrackingSummaryCallback`, never attaches HUD views,
 * and leaves stock Home completely untouched.
 */
object PalmGestureHooks {

    private const val TAG = "LumaPalmGestures"

    private const val FLAG_GESTURES_ENABLED = "luma_palm_gestures_enabled"
    private const val FLAG_VOLUME_DIAL_ENABLED = "luma_palm_volume_dial_enabled"
    private const val FLAG_TWO_HAND_ENABLED = "luma_palm_two_hand_enabled"
    private const val FLAG_CUSTOM_PROMPT = "luma_palm_custom_prompt"

    private val ALL_FLAG_KEYS = listOf(
        FLAG_GESTURES_ENABLED,
        FLAG_VOLUME_DIAL_ENABLED,
        FLAG_TWO_HAND_ENABLED,
        FLAG_CUSTOM_PROMPT,
    )

    private const val WATCHDOG_INTERVAL_MS = 200L
    private const val MIN_PROJECTION_FLOATS = (792 + 1) * 3
    private const val MIN_KEYPOINT_FLOATS = PalmHandFrame.MIN_KEYPOINTS * 3

    private const val TICKLE_ACTIVITY = "humaneinternal.system.ipc.HumaneExperienceActivity"

    private val mainHandler = Handler(Looper.getMainLooper())
    private val engineLock = Any()
    private val engine = PalmGestureEngine()

    @Volatile
    private var appClassLoader: ClassLoader? = null

    @Volatile
    private var hud: PalmGestureHud? = null

    @Volatile
    private var currentFlags: PalmFeatureFlags = PalmFeatureFlags()

    @Volatile
    private var homeActive: Boolean = false

    @Volatile
    private var activityResumed: Boolean = false

    @Volatile
    private var windowFocused: Boolean = false

    @Volatile
    private var dashboardVisible: Boolean = true

    @Volatile
    private var flatHandProjecting: Boolean = false

    @Volatile
    private var summarySubscribed: Boolean = false

    @Volatile
    private var observersRegistered: Boolean = false

    @Volatile
    private var watchdogRunning: Boolean = false

    private var homeInteractorRef: WeakReference<Any>? = null
    private var homeViewRef: WeakReference<Any>? = null
    private var activityContextRef: WeakReference<Context>? = null

    private val watchdogRunnable = object : Runnable {
        override fun run() {
            if (!watchdogRunning) return
            if (!isEligibleForGestures()) {
                resetSessionOnMain()
                watchdogRunning = false
                return
            }
            val nowMs = SystemClock.elapsedRealtime()
            val step = synchronized(engineLock) { engine.onWatchdog(nowMs) }
            hud?.render(homeViewRef?.get(), step.hud)
            mainHandler.postDelayed(this, WATCHDOG_INTERVAL_MS)
        }
    }

    fun install(cl: ClassLoader) {
        appClassLoader = cl
        hud = PalmGestureHud(cl)
        try {
            hookHomeLifecycle(cl)
            hookActivityLifecycle(cl)
            hookHomeView(cl)
            hookFlatHandService(cl)
            registerFlagObservers(cl)
            refreshFlags(cl)
            Log.w(TAG, "Installed Luma Palm Gestures hooks (opt-in cloud flags)")
        } catch (t: Throwable) {
            Log.e(TAG, "Failed to install Luma Palm Gestures hooks: ${t.message}")
        }
    }

    private fun hookHomeLifecycle(cl: ClassLoader) {
        val homeInteractor = Class.forName(
            "humane.experience.systemnavigation.home.HomeInteractor",
            false,
            cl,
        )
        HookUtils.hookMethodAfter(homeInteractor, "didBecomeActive", emptyArray()) { param ->
            homeInteractorRef = WeakReference(param.thisObject)
            homeActive = true
            captureHomeViewFromInteractor(param.thisObject)
            registerFlagObservers(cl)
            refreshFlags(cl)
            reconcileSubscription()
        }
        HookUtils.hookMethodAfter(homeInteractor, "didResignActive", emptyArray()) {
            homeActive = false
            reconcileSubscription()
        }
    }

    private fun hookActivityLifecycle(cl: ClassLoader) {
        val activityClass = Class.forName(
            "humaneinternal.system.ipc.HumaneExperienceActivity",
            false,
            cl,
        )
        HookUtils.hookMethodAfter(activityClass, "onResume", emptyArray()) { param ->
            (param.thisObject as? Context)?.let { activityContextRef = WeakReference(it) }
            activityResumed = true
            refreshFlags(cl)
            reconcileSubscription()
        }
        HookUtils.hookMethodAfter(activityClass, "onPause", emptyArray()) {
            activityResumed = false
            reconcileSubscription()
        }
        HookUtils.hookMethodAfter(
            activityClass,
            "onWindowFocusChanged",
            arrayOf(Boolean::class.javaPrimitiveType!!),
        ) { param ->
            windowFocused = (param.args.firstOrNull() as? Boolean) == true
            reconcileSubscription()
        }
    }

    private fun hookHomeView(cl: ClassLoader) {
        val homeViewClass = Class.forName(
            "humane.experience.systemnavigation.home.HomeView",
            false,
            cl,
        )
        HookUtils.hookMethodAfter(homeViewClass, "showDashboard", emptyArray()) { param ->
            homeViewRef = WeakReference(param.thisObject)
            dashboardVisible = true
            reconcileSubscription()
        }
        HookUtils.hookMethodAfter(
            homeViewClass,
            "hideDashboard",
            arrayOf(Boolean::class.javaPrimitiveType!!),
        ) { param ->
            homeViewRef = WeakReference(param.thisObject)
            dashboardVisible = false
            reconcileSubscription()
        }
    }

    private fun hookFlatHandService(cl: ClassLoader) {
        val flatHandServiceClass = Class.forName(
            "humaneinternal.system.hats.FlatHandService",
            false,
            cl,
        )
        val callbackClass = Class.forName(
            "humaneinternal.system.hats.FlatHandService\$FlatHandCallback",
            false,
            cl,
        )
        val handlerClass = Class.forName(
            "humaneinternal.system.hats.FlatHandService\$HandTrackingHandler",
            false,
            cl,
        )
        val summaryClass = Class.forName(
            "humane.handtracking.HandTrackingSummary",
            false,
            cl,
        )

        HookUtils.hookMethodAfter(callbackClass, "onNewFlatHandProjection", emptyArray()) {
            flatHandProjecting = true
            reconcileSubscription()
        }
        HookUtils.hookMethodAfter(callbackClass, "onFlatHandProjectionLost", emptyArray()) {
            flatHandProjecting = false
            mainHandler.post { resetSessionOnMain() }
        }
        HookUtils.hookMethodAfter(
            callbackClass,
            "onHandTrackingSummary",
            arrayOf(summaryClass),
        ) { param ->
            val summary = param.args.firstOrNull() ?: return@hookMethodAfter
            onSummaryFrame(summary)
        }
        HookUtils.hookMethodAfter(flatHandServiceClass, "binderDied", emptyArray()) {
            summarySubscribed = false
            flatHandProjecting = false
            mainHandler.post { resetSessionOnMain() }
        }
        HookUtils.hookMethodAfter(
            handlerClass,
            "handleMessage",
            arrayOf(Message::class.java),
        ) {
            // FlatHandService creates a fresh mCallback & mHATS on MSG_REGISTER_CALLBACK (1).
            summarySubscribed = false
            reconcileSubscription()
        }
    }

    private fun registerFlagObservers(cl: ClassLoader) {
        if (observersRegistered) return
        runCatching {
            val managerClass = Class.forName("humaneinternal.featureflag.FeatureFlagManager", false, cl)
            val observerInterface = Class.forName(
                "humaneinternal.featureflag.FeatureFlagManager\$FlagChangeObserver",
                false,
                cl,
            )
            val manager = managerClass.getMethod("sharedInstance").invoke(null) ?: return
            val register = managerClass.getDeclaredMethod(
                "registerFlagChangeObserverInternal",
                String::class.java,
                observerInterface,
            ).apply { isAccessible = true }

            val observer = Proxy.newProxyInstance(
                cl,
                arrayOf(observerInterface),
            ) { _, method, _ ->
                if (method.name == "onFlagChanged") {
                    refreshFlags(cl)
                    reconcileSubscription()
                }
                null
            }

            for (key in ALL_FLAG_KEYS) {
                register.invoke(manager, key, observer)
            }
            observersRegistered = true
        }.onFailure { err ->
            Log.w(TAG, "FeatureFlagManager live observer deferred: ${err.javaClass.simpleName}")
        }
    }

    private fun refreshFlags(cl: ClassLoader) {
        runCatching {
            val managerClass = Class.forName("humaneinternal.featureflag.FeatureFlagManager", false, cl)
            val assignmentClass = Class.forName("humane.featureflag.FeatureFlagAssignment", false, cl)
            val manager = managerClass.getMethod("sharedInstance").invoke(null) ?: return
            val serviceAvailable = runCatching {
                managerClass.getDeclaredMethod("getServiceBinderIfNeeded")
                    .apply { isAccessible = true }
                    .invoke(manager) as? Boolean
            }.getOrDefault(true)
            if (serviceAvailable != true) return
            val getAssignment = managerClass.getMethod("getFlagAssignment", String::class.java)
            val getBool = managerClass.getMethod("getBooleanValueOfFlag", assignmentClass)
            val getStr = managerClass.getMethod("getStringValueOfFlag", assignmentClass)

            fun readBool(key: String): Boolean = runCatching {
                val assignment = getAssignment.invoke(manager, key) ?: return false
                (getBool.invoke(null, assignment) as? Boolean) == true
            }.getOrDefault(false)

            fun readString(key: String): String = runCatching {
                val assignment = getAssignment.invoke(manager, key) ?: return ""
                (getStr.invoke(null, assignment) as? String) ?: ""
            }.getOrDefault("")

            val gestures = readBool(FLAG_GESTURES_ENABLED)
            val updated = PalmFeatureFlags(
                gesturesEnabled = gestures,
                volumeDialEnabled = gestures && readBool(FLAG_VOLUME_DIAL_ENABLED),
                twoHandEnabled = gestures && readBool(FLAG_TWO_HAND_ENABLED),
                customPrompt = sanitizeCustomPrompt(readString(FLAG_CUSTOM_PROMPT)),
            )
            if (updated != currentFlags) {
                currentFlags = updated
                synchronized(engineLock) {
                    engine.updateFlags(updated)
                }
                Log.w(
                    TAG,
                    "Flags updated: gestures=${updated.gesturesEnabled} " +
                        "volumeDial=${updated.volumeDialEnabled} " +
                        "twoHand=${updated.twoHandEnabled} " +
                        "customPromptSet=${updated.customPrompt.isNotEmpty()}",
                )
            }
        }.onFailure { err ->
            Log.w(TAG, "FeatureFlagManager read unavailable: ${err.javaClass.simpleName}")
        }
    }

    private fun isEligibleForGestures(): Boolean {
        if (!currentFlags.gesturesEnabled) return false
        if (!homeActive || !activityResumed || !windowFocused) return false
        if (isDashboardActuallyVisible()) return false
        if (!isHomeMainStateContent()) return false
        if (isDeviceLocked()) return false
        return true
    }

    private fun isDashboardActuallyVisible(): Boolean {
        val view = homeViewRef?.get() ?: return dashboardVisible
        return runCatching {
            val f = view.javaClass.getDeclaredField("mIsDashboardVisible").apply { isAccessible = true }
            f.getBoolean(view)
        }.getOrDefault(dashboardVisible)
    }

    private fun isHomeMainStateContent(): Boolean {
        val view = homeViewRef?.get() ?: return true
        return runCatching {
            val f = view.javaClass.getDeclaredField("mMainHomeState").apply { isAccessible = true }
            val state = f.get(view) as? Enum<*>
            state == null || state.name == "CONTENT"
        }.getOrDefault(true)
    }

    private fun isDeviceLocked(): Boolean {
        val ctx = currentContext() ?: return false
        return runCatching {
            val km = ctx.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
            km?.isKeyguardLocked == true || km?.isDeviceLocked == true
        }.getOrDefault(false)
    }

    private fun reconcileSubscription() {
        val cl = appClassLoader ?: return
        val shouldSubscribe = isEligibleForGestures()
        if (!shouldSubscribe) {
            mainHandler.post { resetSessionOnMain() }
        }
        runCatching {
            val serviceClass = Class.forName("humaneinternal.system.hats.FlatHandService", false, cl)
            val service = serviceClass.getMethod("sharedInstance").invoke(null) ?: return
            val handler = serviceClass.getDeclaredField("mHandler").apply { isAccessible = true }
                .get(service) as? Handler ?: return

            // Keep FlatHandService's live projection boolean in sync on first subscribe.
            flatHandProjecting = runCatching {
                (serviceClass.getMethod("getIsFlatHandDetected").invoke(service) as? Boolean) == true
            }.getOrDefault(flatHandProjecting)

            handler.post {
                toggleSummaryCallbackLocked(cl, serviceClass, service, shouldSubscribe)
            }
        }.onFailure { err ->
            Log.w(TAG, "HATS summary subscription sync skipped: ${err.javaClass.simpleName}")
        }
    }

    private fun toggleSummaryCallbackLocked(
        cl: ClassLoader,
        serviceClass: Class<*>,
        service: Any,
        enable: Boolean,
    ) {
        if (enable == summarySubscribed) return
        runCatching {
            val hats = serviceClass.getDeclaredField("mHATS").apply { isAccessible = true }.get(service)
                ?: return
            val callback = serviceClass.getDeclaredField("mCallback").apply { isAccessible = true }.get(service)
                ?: return
            val hatsInterface = Class.forName("humane.handtracking.IHandTrackingService", false, cl)
            val callbackInterface = Class.forName("humane.handtracking.IHandTrackingCallback", false, cl)
            val methodName = if (enable) {
                "registerHandTrackingSummaryCallback"
            } else {
                "unregisterHandTrackingSummaryCallback"
            }
            hatsInterface.getMethod(methodName, callbackInterface).invoke(hats, callback)
            summarySubscribed = enable
            if (enable) {
                startWatchdog()
            } else {
                watchdogRunning = false
            }
            Log.w(TAG, "HATS summary callback ${if (enable) "registered" else "unregistered"}")
        }.onFailure { err ->
            summarySubscribed = false
            Log.w(TAG, "HATS summary callback toggle($enable) failed: ${err.javaClass.simpleName}")
        }
    }

    private fun startWatchdog() {
        mainHandler.post {
            if (!watchdogRunning) {
                watchdogRunning = true
                mainHandler.removeCallbacks(watchdogRunnable)
                mainHandler.postDelayed(watchdogRunnable, WATCHDOG_INTERVAL_MS)
            }
        }
    }

    private fun resetSessionOnMain() {
        synchronized(engineLock) {
            engine.resetAll()
        }
        hud?.hide()
    }

    private fun onSummaryFrame(summary: Any) {
        if (!isEligibleForGestures()) return
        val observedAtMs = SystemClock.elapsedRealtime()
        val parsed = extractHands(summary, observedAtMs) ?: return
        val audio = audioSnapshot()
        val projectable = flatHandProjecting || parsed.primaryHasFlatHand

        val step = synchronized(engineLock) {
            engine.onFrame(
                primary = parsed.primary,
                secondary = parsed.secondary,
                projectable = projectable,
                musicActive = audio.musicActive,
                currentVolume = audio.currentVolume,
                maxVolume = audio.maxVolume,
            )
        }

        mainHandler.post {
            val ctx = currentContext()
            hud?.render(homeViewRef?.get(), step.hud)
            if (step.sound != null) {
                hud?.playSound(ctx, step.sound)
            }
            if (step.action != null) {
                dispatchAction(step.action)
            }
        }
    }

    private data class ExtractedHands(
        val primary: PalmHandFrame?,
        val secondary: PalmHandFrame?,
        val primaryHasFlatHand: Boolean,
    )

    private fun extractHands(summary: Any, observedAtMs: Long): ExtractedHands? {
        return runCatching {
            val cls = summary.javaClass
            val sourceTimestamp = cls.getField("timestamp").getLong(summary)
            val leftRaw = cls.getField("left").get(summary)
            val rightRaw = cls.getField("right").get(summary)

            val left = parseHandState(leftRaw, observedAtMs, sourceTimestamp, defaultRight = false)
            val right = parseHandState(rightRaw, observedAtMs, sourceTimestamp, defaultRight = true)

            // Primary hand is the actively projecting flat hand; secondary is the free off-hand.
            val (primaryParsed, secondaryParsed) = when {
                right != null && right.hasProjection -> right to left
                left != null && left.hasProjection -> left to right
                right != null && right.hasFlatHand -> right to left
                left != null && left.hasFlatHand -> left to right
                right != null -> right to left
                else -> left to null
            }

            ExtractedHands(
                primary = primaryParsed?.frame,
                secondary = secondaryParsed?.frame,
                primaryHasFlatHand = primaryParsed?.hasFlatHand == true || primaryParsed?.hasProjection == true,
            )
        }.getOrNull()
    }

    private data class ParsedHand(
        val frame: PalmHandFrame,
        val hasFlatHand: Boolean,
        val hasProjection: Boolean,
    )

    private fun parseHandState(
        handState: Any?,
        observedAtMs: Long,
        sourceTimestamp: Long,
        defaultRight: Boolean,
    ): ParsedHand? {
        if (handState == null) return null
        val cls = handState.javaClass
        val detected = cls.getField("detected").getBoolean(handState)
        val isHand = cls.getField("isHand").getBoolean(handState)
        if (!detected || !isHand) return null

        val keypoints = cls.getField("handKeypoints3D").get(handState) as? FloatArray ?: return null
        if (keypoints.size < MIN_KEYPOINT_FLOATS) return null

        val points = ArrayList<Vec3>(PalmHandFrame.MIN_KEYPOINTS)
        for (i in 0 until PalmHandFrame.MIN_KEYPOINTS) {
            val base = i * 3
            val v = Vec3(
                keypoints[base].toDouble(),
                keypoints[base + 1].toDouble(),
                keypoints[base + 2].toDouble(),
            )
            if (!v.isFinite()) return null
            points.add(v)
        }

        val isRight = runCatching { cls.getField("isRightHand").getBoolean(handState) }
            .getOrDefault(defaultRight)
        val hasFlatHand = runCatching { cls.getField("hasFlatHand").getBoolean(handState) }
            .getOrDefault(false)

        val proj = cls.getField("projection3D").get(handState) as? FloatArray
        var origin: Vec3? = null
        var uVec: Vec3? = null
        var vVec: Vec3? = null
        var hasProjection = false
        if (proj != null && proj.size >= MIN_PROJECTION_FLOATS) {
            val p0 = Vec3(proj[0].toDouble(), proj[1].toDouble(), proj[2].toDouble())
            val p32 = Vec3(proj[32 * 3].toDouble(), proj[32 * 3 + 1].toDouble(), proj[32 * 3 + 2].toDouble())
            val p792 = Vec3(proj[792 * 3].toDouble(), proj[792 * 3 + 1].toDouble(), proj[792 * 3 + 2].toDouble())
            if (p0.isFinite() && p32.isFinite() && p792.isFinite()) {
                val u = p32 - p0
                val v = p792 - p0
                if (u.lengthSq() > 1e-3 && v.lengthSq() > 1e-3) {
                    origin = p0
                    uVec = u
                    vVec = v
                    hasProjection = true
                }
            }
        }

        return ParsedHand(
            frame = PalmHandFrame(
                observedAtMs = observedAtMs,
                sourceTimestamp = sourceTimestamp,
                rightHand = isRight,
                points = points,
                projectionOrigin = origin,
                projectionU = uVec,
                projectionV = vVec,
            ),
            hasFlatHand = hasFlatHand,
            hasProjection = hasProjection,
        )
    }

    private fun dispatchAction(action: PalmAction) {
        val cl = appClassLoader ?: return
        when (action) {
            is PalmAction.SimulatedPrompt -> {
                val interactor = homeInteractorRef?.get() ?: return
                runCatching {
                    val interactorBase = Class.forName("humane.ui.graph.Interactor", false, cl)
                    interactorBase.getMethod("sendSimulatedUserRequest", String::class.java)
                        .invoke(interactor, action.prompt)
                    Log.w(TAG, "Dispatched SimulatedPrompt (${action.label})")
                }.onFailure { err ->
                    Log.e(TAG, "Failed SimulatedPrompt (${action.label}): ${err.javaClass.simpleName}: ${err.message}")
                }
            }

            is PalmAction.StockAction -> {
                val interactor = homeInteractorRef?.get() ?: return
                runCatching {
                    val actionCls = Class.forName(action.actionClassName, false, cl)
                    val actionBase = Class.forName("humaneinternal.system.intent.actions.Action", false, cl)
                    val instance = actionCls.getConstructor(UUID::class.java)
                        .newInstance(UUID.randomUUID())
                    val interactorBase = Class.forName("humane.ui.graph.Interactor", false, cl)
                    interactorBase.getMethod("routeAction", actionBase)
                        .invoke(interactor, instance)
                    Log.w(TAG, "Dispatched StockAction (${action.label})")
                }.onFailure { err ->
                    Log.e(TAG, "Failed StockAction (${action.label}): ${err.javaClass.simpleName}: ${err.message}")
                }
            }

            PalmAction.OpenTickle -> {
                val ctx = currentContext() ?: return
                runCatching {
                    val intent = Intent.makeMainActivity(
                        ComponentName(TierASymbols.Packages.TICKLE, TICKLE_ACTIVITY),
                    ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    ctx.startActivity(intent)
                    Log.w(TAG, "Launched Tickle experience")
                }.onFailure { err ->
                    Log.e(TAG, "Failed launching Tickle: ${err.javaClass.simpleName}: ${err.message}")
                }
            }

            is PalmAction.SetVolume -> {
                val ctx = currentContext() ?: return
                runCatching {
                    val am = ctx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
                    val maxVol = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC).coerceAtLeast(1)
                    val clamped = action.volumeIndex.coerceIn(0, maxVol)
                    am.setStreamVolume(AudioManager.STREAM_MUSIC, clamped, 0)
                }.onFailure { err ->
                    Log.w(TAG, "Failed SetVolume: ${err.javaClass.simpleName}")
                }
            }
        }
    }

    private data class AudioSnapshot(
        val musicActive: Boolean,
        val currentVolume: Int,
        val maxVolume: Int,
    )

    private fun audioSnapshot(): AudioSnapshot {
        val ctx = currentContext() ?: return AudioSnapshot(false, 7, 15)
        return runCatching {
            val am = ctx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
                ?: return AudioSnapshot(false, 7, 15)
            val maxVol = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC).coerceAtLeast(1)
            val curVol = am.getStreamVolume(AudioManager.STREAM_MUSIC).coerceIn(0, maxVol)
            AudioSnapshot(
                musicActive = am.isMusicActive,
                currentVolume = curVol,
                maxVolume = maxVol,
            )
        }.getOrDefault(AudioSnapshot(false, 7, 15))
    }

    private fun captureHomeViewFromInteractor(interactor: Any) {
        runCatching {
            val controllerField = interactor.javaClass.getDeclaredField("mController").apply {
                isAccessible = true
            }
            val controller = controllerField.get(interactor) ?: return
            val viewField = controller.javaClass.getDeclaredField("mView").apply {
                isAccessible = true
            }
            val view = viewField.get(controller)
            if (view != null) {
                homeViewRef = WeakReference(view)
                dashboardVisible = isDashboardActuallyVisible()
            }
        }
    }

    private fun currentContext(): Context? {
        activityContextRef?.get()?.let { return it }
        return runCatching {
            Class.forName("android.app.ActivityThread")
                .getMethod("currentApplication")
                .invoke(null) as? Context
        }.getOrNull()
    }
}
