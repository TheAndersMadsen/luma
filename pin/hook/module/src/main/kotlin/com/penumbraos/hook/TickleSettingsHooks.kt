package com.penumbraos.hook

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.os.Parcelable
import android.provider.Settings
import android.util.Log
import com.penumbraos.stockaibus.contract.StockSymbols
import de.robv.android.xposed.XC_MethodHook
import de.robv.android.xposed.XposedBridge
import java.util.UUID
import java.util.WeakHashMap

/**
 * Deeply hooks `humane.experience.tickle.ui.scroller.ScrollView` and
 * `humane.experience.tickle.ui.settings.SettingsController` so Tickle's
 * finger-driven Settings wheel works end-to-end instead of doing nothing.
 *
 * Stock references:
 * - `humane.experience.tickle.ui.scroller.ScrollView.onStart(Finger)` (lines 246-254)
 *   and `onEnd(Finger)` (lines 258-270): stock flips `ScrollToggle` visually
 *   and sets `ScrollButton.setPressed(true)`/`false`, but NEVER invokes
 *   `mActions.get(button)` or `ScrollToggle.mHandler`.
 * - `humane.experience.tickle.ui.settings.SettingsController.createView()` (lines 38-57):
 *   adds 11 items with `null` Runnables, including duplicate dead `"Roaming"` button,
 *   `"Language"`, and `"More legal"` placeholders.
 * - `humaneinternal.system.intent.actions.SettingsAction` &
 *   `humane.experience.settings.SettingsActionHandler.handleAction(SettingsAction)`
 *   (extended by [SettingsDeepLinkHooks] for additional stock `SystemSettingsNode`
 *   targets).
 * - `humaneinternal.system.intent.actions.settings.TurnOnCellularRoamingAction` &
 *   `TurnOffCellularRoamingAction`.
 *
 * INFERRED: Repurposes the three unbacked placeholder labels (`"Roaming"` button ->
 * `"Bluetooth"`, `"Language"` -> `"Privacy"`, `"More legal"` -> `"Wi-Fi QR"`) and
 * appends `"All Settings"` so every item on the wheel opens a real Ai Pin control.
 */

internal sealed interface TickleSettingsAction {
    data class OpenSettingsNode(val experienceIdentifier: String) : TickleSettingsAction
    object ToggleDataRoaming : TickleSettingsAction
    object OpenSettingsRoot : TickleSettingsAction
}

internal data class TickleSettingsItemSpec(
    val displayLabel: String,
    val action: TickleSettingsAction,
)

internal enum class TickleScrollItemKind {
    BUTTON,
    TOGGLE,
    OTHER,
}

internal fun resolveTickleSettingsItem(
    stockLabel: String,
    isToggle: Boolean,
): TickleSettingsItemSpec {
    if (isToggle && stockLabel.equals("Roaming", ignoreCase = true)) {
        return TickleSettingsItemSpec("Roaming", TickleSettingsAction.ToggleDataRoaming)
    }
    return when (stockLabel.trim()) {
        "Power" -> TickleSettingsItemSpec("Power", TickleSettingsAction.OpenSettingsNode("power"))
        "Sounds" -> TickleSettingsItemSpec("Sounds", TickleSettingsAction.OpenSettingsNode("sound_effects"))
        // Stock SettingsController adds both a ScrollButton("Roaming") AND a ScrollToggle("Roaming").
        // Repurpose the dead duplicate button into Bluetooth picker.
        "Roaming" -> TickleSettingsItemSpec("Bluetooth", TickleSettingsAction.OpenSettingsNode("bluetooth"))
        "Audio" -> TickleSettingsItemSpec("Audio", TickleSettingsAction.OpenSettingsNode("volume"))
        "Wifi" -> TickleSettingsItemSpec("Wifi", TickleSettingsAction.OpenSettingsNode("wifi"))
        "Cellular" -> TickleSettingsItemSpec("Cellular", TickleSettingsAction.OpenSettingsNode("cellular"))
        // Stock Settings has no Language node; map cleanly to Privacy Mode (PrivateNode).
        "Language" -> TickleSettingsItemSpec("Privacy", TickleSettingsAction.OpenSettingsNode("privacy"))
        "Legal" -> TickleSettingsItemSpec("Legal", TickleSettingsAction.OpenSettingsNode("legal"))
        // Stock "More legal" is a placeholder stub; map to Wi-Fi QR scanner.
        "More legal" -> TickleSettingsItemSpec("Wi-Fi QR", TickleSettingsAction.OpenSettingsNode("wifi_qr"))
        "About" -> TickleSettingsItemSpec("About", TickleSettingsAction.OpenSettingsNode("about"))
        "All Settings" -> TickleSettingsItemSpec("All Settings", TickleSettingsAction.OpenSettingsRoot)
        else -> TickleSettingsItemSpec(stockLabel, TickleSettingsAction.OpenSettingsRoot)
    }
}

internal fun roamingActionClassName(enable: Boolean): String = if (enable) {
    "humaneinternal.system.intent.actions.settings.TurnOnCellularRoamingAction"
} else {
    "humaneinternal.system.intent.actions.settings.TurnOffCellularRoamingAction"
}

/**
 * Pure press/release coordinator for `ScrollButton` and `ScrollToggle` items
 * inside `ScrollView`, ensuring each activation runs exactly once.
 */
internal class TickleScrollActionDispatcher {
    private val armedButtons = WeakHashMap<Any, Boolean>()

    @Synchronized
    fun onScrollItemStart(
        item: Any,
        kind: TickleScrollItemKind,
        action: (() -> Unit)?,
        toggleHandler: (() -> Unit)?,
    ): Boolean = when (kind) {
        TickleScrollItemKind.BUTTON -> {
            armedButtons.clear()
            armedButtons[item] = true
            false
        }
        TickleScrollItemKind.TOGGLE -> {
            armedButtons.clear()
            var invoked = false
            if (toggleHandler != null) {
                toggleHandler()
                invoked = true
            }
            if (action != null) {
                action()
                invoked = true
            }
            invoked
        }
        TickleScrollItemKind.OTHER -> {
            armedButtons.clear()
            false
        }
    }

    @Synchronized
    fun cancelPending() {
        armedButtons.clear()
    }

    @Synchronized
    fun onScrollItemEnd(
        item: Any,
        kind: TickleScrollItemKind,
        action: (() -> Unit)?,
    ): Boolean {
        if (kind != TickleScrollItemKind.BUTTON) return false
        val wasArmed = armedButtons.remove(item) == true
        if (!wasArmed || action == null) return false
        action()
        return true
    }
}

object TickleSettingsHooks {
    private const val TAG = "LumaCompatibility"
    private const val STOCK_ACTION_INTENT = "humane.intent.action.ACTION"
    private const val STOCK_ACTION_EXTRA = "a"
    private const val MAX_ATTEMPTS = 60
    private const val RETRY_MS = 250L

    private val SETTINGS_COMPONENT = ComponentName(
        StockSymbols.Settings.PACKAGE,
        StockSymbols.Settings.SETTINGS_EXPERIENCE_CLASS,
    )

    private val handler = Handler(Looper.getMainLooper())
    private val dispatcher = TickleScrollActionDispatcher()

    @Volatile
    private var onCreateHooked = false
    @Volatile
    private var installed = false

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
            Log.e(TAG, "  TickleSettingsHooks: failed to hook onCreate", t)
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
        val scrollViewClass = try {
            cl.loadClass("humane.experience.tickle.ui.scroller.ScrollView")
        } catch (_: ClassNotFoundException) {
            if (attempt < MAX_ATTEMPTS) {
                handler.postDelayed({ installHooks(cl, attempt + 1) }, RETRY_MS)
            }
            return
        }

        try {
            installScrollViewDispatchHooks(cl, scrollViewClass)
            installSettingsControllerHook(cl)
            installed = true
            Log.i(TAG, "  TickleSettingsHooks installed")
        } catch (t: Throwable) {
            Log.e(TAG, "  TickleSettingsHooks: install failed", t)
        }
    }

    private fun installScrollViewDispatchHooks(cl: ClassLoader, scrollViewClass: Class<*>) {
        val fingerClass = cl.loadClass("humane.experience.tickle.gesture.Finger")
        val scrollButtonClass = cl.loadClass("humane.experience.tickle.ui.scroller.ScrollButton")
        val scrollToggleClass = cl.loadClass("humane.experience.tickle.ui.scroller.ScrollToggle")
        val itemsField = scrollViewClass.getDeclaredField("mItems").apply { isAccessible = true }
        val actionsField = scrollViewClass.getDeclaredField("mActions").apply { isAccessible = true }
        val currentItemField = scrollViewClass.getDeclaredField("mCurrentItem").apply { isAccessible = true }
        val toggleHandlerField = scrollToggleClass.getDeclaredField("mHandler").apply { isAccessible = true }

        val onStart = scrollViewClass.getDeclaredMethod("onStart", fingerClass).apply { isAccessible = true }
        XposedBridge.hookMethod(onStart, object : XC_MethodHook() {
            override fun beforeHookedMethod(param: MethodHookParam) {
                val items = itemsField.get(param.thisObject) as? List<*>
                if (items.isNullOrEmpty()) {
                    // Guard against stock ScrollView.getItem infinite loop on empty mItems.
                    param.result = null
                }
            }

            override fun afterHookedMethod(param: MethodHookParam) {
                try {
                    val finger = param.args.getOrNull(0) as? Enum<*> ?: return
                    if (finger.name != "THUMB") {
                        if (finger.name == "INDEX" || finger.name == "PINKY") {
                            dispatcher.cancelPending()
                        }
                        return
                    }
                    val items = itemsField.get(param.thisObject) as? List<*> ?: return
                    if (items.isEmpty()) return
                    val index = Math.floorMod(currentItemField.getInt(param.thisObject), items.size)
                    val item = items[index] ?: return
                    val actions = actionsField.get(param.thisObject) as? Map<*, *>
                    val runnable = actions?.get(item) as? Runnable
                    when {
                        scrollButtonClass.isInstance(item) -> {
                            dispatcher.onScrollItemStart(
                                item = item,
                                kind = TickleScrollItemKind.BUTTON,
                                action = runnable?.let { r -> { r.run() } },
                                toggleHandler = null,
                            )
                        }
                        scrollToggleClass.isInstance(item) -> {
                            val stockHandler = toggleHandlerField.get(item)
                            val invokeToggleHandler: (() -> Unit)? = stockHandler?.let { h ->
                                {
                                    runCatching {
                                        h.javaClass.getMethod("handleAction").invoke(h)
                                    }
                                }
                            }
                            dispatcher.onScrollItemStart(
                                item = item,
                                kind = TickleScrollItemKind.TOGGLE,
                                action = runnable?.let { r -> { r.run() } },
                                toggleHandler = invokeToggleHandler,
                            )
                        }
                    }
                } catch (t: Throwable) {
                    Log.e(TAG, "  TickleSettingsHooks: ScrollView.onStart dispatch failed", t)
                }
            }
        })

        val onEnd = scrollViewClass.getDeclaredMethod("onEnd", fingerClass).apply { isAccessible = true }
        XposedBridge.hookMethod(onEnd, object : XC_MethodHook() {
            override fun beforeHookedMethod(param: MethodHookParam) {
                val items = itemsField.get(param.thisObject) as? List<*>
                if (items.isNullOrEmpty()) {
                    param.result = null
                }
            }

            override fun afterHookedMethod(param: MethodHookParam) {
                try {
                    val finger = param.args.getOrNull(0) as? Enum<*> ?: return
                    if (finger.name != "THUMB") {
                        if (finger.name == "INDEX" || finger.name == "PINKY") {
                            dispatcher.cancelPending()
                        }
                        return
                    }
                    val items = itemsField.get(param.thisObject) as? List<*> ?: return
                    if (items.isEmpty()) return
                    val index = Math.floorMod(currentItemField.getInt(param.thisObject), items.size)
                    val item = items[index] ?: return
                    if (!scrollButtonClass.isInstance(item)) return
                    val actions = actionsField.get(param.thisObject) as? Map<*, *>
                    val runnable = actions?.get(item) as? Runnable
                    dispatcher.onScrollItemEnd(
                        item = item,
                        kind = TickleScrollItemKind.BUTTON,
                        action = runnable?.let { r -> { r.run() } },
                    )
                } catch (t: Throwable) {
                    Log.e(TAG, "  TickleSettingsHooks: ScrollView.onEnd dispatch failed", t)
                }
            }
        })
    }

    private fun installSettingsControllerHook(cl: ClassLoader) {
        val controllerClass = cl.loadClass("humane.experience.tickle.ui.settings.SettingsController")
        val scrollViewClass = cl.loadClass("humane.experience.tickle.ui.scroller.ScrollView")
        val scrollButtonClass = cl.loadClass("humane.experience.tickle.ui.scroller.ScrollButton")
        val scrollToggleClass = cl.loadClass("humane.experience.tickle.ui.scroller.ScrollToggle")
        val fontClass = cl.loadClass("humane.ui.Font")
        val viewClass = cl.loadClass("humane.ui.View")
        val rectClass = cl.loadClass("humane.ui.Rect")
        val pointClass = cl.loadClass("humane.ui.Point")
        val sizeClass = cl.loadClass("humane.ui.Size")

        val contextField = controllerClass.getDeclaredField("mContext").apply { isAccessible = true }
        val fontField = controllerClass.getDeclaredField("FONT").apply { isAccessible = true }
        val itemsField = scrollViewClass.getDeclaredField("mItems").apply { isAccessible = true }
        val actionsField = scrollViewClass.getDeclaredField("mActions").apply { isAccessible = true }
        val addItemMethod = scrollViewClass.getMethod("addItem", viewClass, Runnable::class.java)

        val createViewMethod = controllerClass.getDeclaredMethod("createView").apply {
            isAccessible = true
        }
        XposedBridge.hookMethod(createViewMethod, object : XC_MethodHook() {
            @Suppress("UNCHECKED_CAST")
            override fun afterHookedMethod(param: MethodHookParam) {
                try {
                    val scrollView = param.result ?: return
                    val context = contextField.get(param.thisObject) as? Context ?: return
                    val items = itemsField.get(scrollView) as? List<Any> ?: return
                    val actions = actionsField.get(scrollView) as? MutableMap<Any, Runnable?> ?: return

                    for (item in items) {
                        when {
                            scrollButtonClass.isInstance(item) -> {
                                val rawLabel = (item.javaClass.getMethod("labelText").invoke(item) as? String)
                                    .orEmpty()
                                val spec = resolveTickleSettingsItem(rawLabel, isToggle = false)
                                if (spec.displayLabel != rawLabel) {
                                    item.javaClass.getMethod("setLabelText", String::class.java)
                                        .invoke(item, spec.displayLabel)
                                }
                                actions[item] = buildActionRunnable(cl, context, spec.action, item)
                            }
                            scrollToggleClass.isInstance(item) -> {
                                val labelObj = item.javaClass.getMethod("label").invoke(item)
                                val rawLabel = (labelObj?.javaClass?.getMethod("string")?.invoke(labelObj) as? String)
                                    .orEmpty()
                                val spec = resolveTickleSettingsItem(rawLabel, isToggle = true)
                                if (spec.action == TickleSettingsAction.ToggleDataRoaming) {
                                    syncRoamingToggleState(cl, context, item)
                                }
                                actions[item] = buildActionRunnable(cl, context, spec.action, item)
                            }
                        }
                    }

                    // Append an explicit "All Settings" item so every stock Settings node is reachable.
                    val font = fontField.get(null)
                    if (font != null) {
                        val allSettingsButton = scrollButtonClass
                            .getConstructor(String::class.java, fontClass)
                            .newInstance("All Settings", font)
                        val point = pointClass
                            .getConstructor(Float::class.javaPrimitiveType, Float::class.javaPrimitiveType)
                            .newInstance(200.0f, 0.0f)
                        val size = sizeClass
                            .getConstructor(Float::class.javaPrimitiveType, Float::class.javaPrimitiveType)
                            .newInstance(400.0f, 80.0f)
                        val frame = rectClass
                            .getMethod("centeredOn", pointClass, sizeClass)
                            .invoke(null, point, size)
                        viewClass.getMethod("setFrame", rectClass).invoke(allSettingsButton, frame)
                        addItemMethod.invoke(
                            scrollView,
                            allSettingsButton,
                            buildActionRunnable(
                                cl,
                                context,
                                TickleSettingsAction.OpenSettingsRoot,
                                allSettingsButton,
                            ),
                        )
                    }
                    Log.i(TAG, "  TickleSettingsHooks: wired ${items.size + 1} Settings items")
                } catch (t: Throwable) {
                    Log.e(TAG, "  TickleSettingsHooks: SettingsController.createView hook failed", t)
                }
            }
        })
    }

    private fun buildActionRunnable(
        cl: ClassLoader,
        context: Context,
        action: TickleSettingsAction,
        itemView: Any,
    ): Runnable = Runnable {
        when (action) {
            is TickleSettingsAction.OpenSettingsNode -> {
                launchSettingsNode(cl, context, action.experienceIdentifier)
            }
            TickleSettingsAction.OpenSettingsRoot -> {
                launchSettingsRoot(context)
            }
            TickleSettingsAction.ToggleDataRoaming -> {
                val targetEnabled = readToggleIsOn(itemView)
                if (!routeRoamingAction(cl, targetEnabled)) {
                    // Fallback to real Cellular settings screen if Central router is not bound.
                    launchSettingsNode(cl, context, "cellular")
                }
            }
        }
    }

    private fun syncRoamingToggleState(cl: ClassLoader, context: Context, toggleView: Any) {
        runCatching {
            val enabled = Settings.Global.getInt(
                context.contentResolver,
                Settings.Global.DATA_ROAMING,
                0,
            ) != 0
            val stateClass = cl.loadClass("humane.experience.tickle.ui.scroller.ScrollToggle\$State")
            val targetName = if (enabled) "ON" else "OFF"
            val stateConst = stateClass.enumConstants
                ?.firstOrNull { (it as? Enum<*>)?.name == targetName }
                ?: return
            toggleView.javaClass.getMethod("setState", stateClass).invoke(toggleView, stateConst)
        }
    }

    private fun readToggleIsOn(toggleView: Any): Boolean = runCatching {
        val state = toggleView.javaClass.getMethod("getState").invoke(toggleView) as? Enum<*>
        state?.name == "ON"
    }.getOrDefault(false)

    private fun routeRoamingAction(cl: ClassLoader, enable: Boolean): Boolean = try {
        val actionClass = cl.loadClass(roamingActionClassName(enable))
        val action = actionClass.getConstructor(UUID::class.java).newInstance(UUID.randomUUID())
        val routerClass = cl.loadClass("humane.system.ExperienceActionRouter")
        val router = routerClass.getMethod("sharedInstance").invoke(null) ?: return false
        val baseActionClass = cl.loadClass("humaneinternal.system.intent.actions.Action")
        routerClass.getMethod("routeAction", baseActionClass).invoke(router, action)
        Log.i(TAG, "  TickleSettingsHooks: routed roaming toggle (enable=$enable)")
        true
    } catch (t: Throwable) {
        Log.w(TAG, "  TickleSettingsHooks: roaming action routing unavailable; opening Cellular")
        false
    }

    internal fun launchSettingsNode(cl: ClassLoader, context: Context, nodeId: String) {
        try {
            val intent = Intent.makeMainActivity(SETTINGS_COMPONENT)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            val actionClass = cl.loadClass("humaneinternal.system.intent.actions.SettingsAction")
            val action = actionClass
                .getConstructor(UUID::class.java, String::class.java)
                .newInstance(UUID.randomUUID(), nodeId) as? Parcelable
            if (action != null) {
                intent.action = STOCK_ACTION_INTENT
                intent.putExtra(STOCK_ACTION_EXTRA, action)
            }
            context.startActivity(intent)
            Log.i(TAG, "  TickleSettingsHooks: opened Settings node ($nodeId)")
        } catch (t: Throwable) {
            Log.e(TAG, "  TickleSettingsHooks: failed to open Settings node ($nodeId)", t)
            launchSettingsRoot(context)
        }
    }

    internal fun launchSettingsRoot(context: Context) {
        try {
            val intent = Intent.makeMainActivity(SETTINGS_COMPONENT)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
            Log.i(TAG, "  TickleSettingsHooks: opened Settings root")
        } catch (t: Throwable) {
            Log.e(TAG, "  TickleSettingsHooks: failed to open Settings root", t)
        }
    }
}
