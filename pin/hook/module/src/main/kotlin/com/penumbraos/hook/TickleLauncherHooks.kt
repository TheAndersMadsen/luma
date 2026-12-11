package com.penumbraos.hook

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.os.Parcelable
import android.util.Log
import com.penumbraos.stockaibus.contract.StockSymbols
import de.robv.android.xposed.XC_MethodHook
import de.robv.android.xposed.XposedBridge
import java.util.UUID

/**
 * Wires the stock Tickle HomeController launcher cards so every card on the
 * wheel works faithfully on the Ai Pin.
 *
 * Stock references:
 * - `humane.experience.tickle.ui.home.HomeController.createView()`: adds 8 cards
 *   to `ScrollView`: Clock (`StackView` of `DateTimeView`), Weather (`StackView`
 *   of `WeatherView`), and `NavigateCard`s for `"settings"`, `"listen"`,
 *   `"message"` (null), `"call"` (null), `"capture"` (null), and `"r*ck"`.
 * - `humane.experience.systemnavigation.home.HomeDashboardView` (lines 156-177)
 *   and `humane.experience.systemnavigation.ActivityManager.routeAction()`
 *   (lines 101-123): exact component names and `Action` parcel extras used by
 *   the stock launcher to open Messages (`OpenMessagesMainMenuAction`), Dialer
 *   (`OpenDialerHomeAction`), and Photography (`system.PhotographyExperienceActivity`).
 *
 * INFERRED: `"settings"` and `"listen"` now stay inside Tickle's own
 * finger-driven `SettingsInteractor` and `MusicInteractor` because
 * [TickleSettingsHooks] and [TickleMusicHooks] deeply wire both sub-experiences
 * to real Pin controls, settings nodes, and music playback (including one-tap
 * access to the full stock Settings and Music experiences).
 */

/** What target a Tickle home NavigateCard opens, decided by its label. */
internal sealed interface TickleCardTarget {
    /**
     * Launch a stock Humane experience activity, optionally delivering a stock
     * `Action` parcel extra (`"a"` with action `humane.intent.action.ACTION`)
     * matching `humane.experience.systemnavigation.ActivityManager.routeAction`.
     */
    data class Experience(
        val packageName: String,
        val activityName: String,
        val actionClassName: String? = null,
    ) : TickleCardTarget {
        fun experienceIdentifier(): String = "$packageName/$activityName"
    }

    /** Not overridden by the launcher hook; keep Tickle's native navigation. */
    object Stock : TickleCardTarget
}

internal fun resolveTickleCardTarget(label: String): TickleCardTarget = when (label) {
    // Stock HomeDashboardView.java:156-160 -> OpenMessagesMainMenuAction
    "message" -> TickleCardTarget.Experience(
        packageName = StockSymbols.Messages.PACKAGE,
        activityName = StockSymbols.ExperienceRuntime.HUMANE_EXPERIENCE_ACTIVITY,
        actionClassName = "humaneinternal.system.intent.actions.system.OpenMessagesMainMenuAction",
    )
    // Stock HomeDashboardView.java:163-167 -> OpenDialerHomeAction on DialerActivity
    "call" -> TickleCardTarget.Experience(
        packageName = StockSymbols.Dialer.PACKAGE,
        activityName = "humane.experience.dialer.DialerActivity",
        actionClassName = "humaneinternal.system.intent.actions.telephony.OpenDialerHomeAction",
    )
    // Stock HomeDashboardView.java:176 -> PhotographyExperienceActivity
    "capture" -> TickleCardTarget.Experience(
        packageName = StockSymbols.Photography.PACKAGE,
        activityName = "system.PhotographyExperienceActivity",
        actionClassName = null,
    )
    // Keep "settings", "listen", "r*ck" on Tickle's deeply-hooked native screens
    else -> TickleCardTarget.Stock
}

object TickleLauncherHooks {
    private const val TAG = "LumaCompatibility"
    private const val STOCK_ACTION_INTENT = "humane.intent.action.ACTION"
    private const val STOCK_ACTION_EXTRA = "a"

    @Volatile
    private var installed = false
    @Volatile
    private var onCreateHooked = false

    private const val MAX_SCROLLVIEW_ATTEMPTS = 60
    private const val SCROLLVIEW_RETRY_MS = 250L
    private val retryHandler = Handler(Looper.getMainLooper())

    @Synchronized
    fun install(classLoader: ClassLoader) {
        if (onCreateHooked || installed) return
        try {
            val appClass =
                classLoader.loadClass(StockSymbols.ExperienceRuntime.EXPERIENCE_APPLICATION_CLASS)
            HookUtils.hookMethodAfter(appClass, "onCreate", emptyArray()) { param ->
                val application = param.thisObject as? android.app.Application
                installScrollViewHook(application?.classLoader ?: classLoader, attempt = 0)
            }
            onCreateHooked = true
        } catch (e: Throwable) {
            Log.e(TAG, "  TickleLauncherHooks: failed to hook onCreate", e)
        }
    }

    internal fun launchExperienceTarget(
        context: Context,
        classLoader: ClassLoader,
        target: TickleCardTarget.Experience,
        label: String,
    ) {
        try {
            val component = ComponentName(target.packageName, target.activityName)
            val intent = Intent.makeMainActivity(component)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            val actionClassName = target.actionClassName
            if (actionClassName != null) {
                buildStockActionParcel(classLoader, actionClassName, target.experienceIdentifier())
                    ?.let { actionParcel ->
                        intent.action = STOCK_ACTION_INTENT
                        intent.putExtra(STOCK_ACTION_EXTRA, actionParcel)
                    }
            }
            context.startActivity(intent)
            Log.i(TAG, "  TickleLauncherHooks: launched $label -> ${target.packageName}")
        } catch (e: Throwable) {
            Log.e(TAG, "  TickleLauncherHooks: failed to launch $label", e)
        }
    }

    private fun buildStockActionParcel(
        classLoader: ClassLoader,
        actionClassName: String,
        experienceIdentifier: String,
    ): Parcelable? = try {
        val actionClass = classLoader.loadClass(actionClassName)
        val action = actionClass.getConstructor(UUID::class.java).newInstance(UUID.randomUUID())
        actionClass.getMethod("setExperienceIdentifier", String::class.java)
            .invoke(action, experienceIdentifier)
        action as? Parcelable
    } catch (e: Throwable) {
        Log.w(
            TAG,
            "  TickleLauncherHooks: action parcel unavailable ($actionClassName), using MAIN launch",
        )
        null
    }

    private fun installScrollViewHook(classLoader: ClassLoader, attempt: Int) {
        if (installed) return
        if (attempt == 0) {
            val isTickle = try {
                classLoader.loadClass("humane.experience.tickle.ui.home.HomeInteractor")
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
            classLoader.loadClass("humane.experience.tickle.ui.scroller.ScrollView")
        } catch (_: ClassNotFoundException) {
            if (attempt < MAX_SCROLLVIEW_ATTEMPTS) {
                retryHandler.postDelayed(
                    { installScrollViewHook(classLoader, attempt + 1) },
                    SCROLLVIEW_RETRY_MS,
                )
            }
            return
        }
        try {
            val addItemMethod = scrollViewClass.getMethod(
                "addItem",
                classLoader.loadClass("humane.ui.View"),
                Runnable::class.java,
            )

            XposedBridge.hookMethod(addItemMethod, object : XC_MethodHook() {
                override fun beforeHookedMethod(param: MethodHookParam) {
                    try {
                        val view = param.args[0] ?: return
                        val scrollView = param.thisObject
                        val context = readTickleViewContext(scrollView) ?: return

                        // Repair stock HomeController.java:66 copy-paste typo where
                        // stackView2 (Weather) never had setFrame(...) invoked before addItem.
                        if (view.javaClass.name.endsWith(".stack.StackView")) {
                            ensureStackViewFrame(classLoader, view)
                            return
                        }

                        if (!view.javaClass.name.endsWith(".home.NavigateCard")) return

                        val labelField = view.javaClass.getDeclaredField("mLabel")
                        labelField.isAccessible = true
                        val label = labelField.get(view) as? String ?: return

                        val target = resolveTickleCardTarget(label)
                        if (target is TickleCardTarget.Experience) {
                            param.args[1] = Runnable {
                                launchExperienceTarget(context, classLoader, target, label)
                            }
                        }
                    } catch (e: Throwable) {
                        Log.e(TAG, "  TickleLauncherHooks: addItem hook failed", e)
                    }
                }
            })

            installed = true
            Log.i(TAG, "  TickleLauncherHooks installed (Tickle process)")
        } catch (e: Throwable) {
            Log.e(TAG, "  TickleLauncherHooks: failed to install", e)
        }
    }

    private fun readTickleViewContext(scrollView: Any): Context? {
        var cls: Class<*>? = scrollView.javaClass
        while (cls != null) {
            try {
                val field = cls.getDeclaredField("mContext")
                field.isAccessible = true
                return field.get(scrollView) as? Context
            } catch (_: NoSuchFieldException) {
                cls = cls.superclass
            }
        }
        return null
    }

    private fun ensureStackViewFrame(classLoader: ClassLoader, stackView: Any) {
        runCatching {
            val width = (stackView.javaClass.getMethod("width").invoke(stackView) as? Float) ?: 0f
            val height = (stackView.javaClass.getMethod("height").invoke(stackView) as? Float) ?: 0f
            if (width > 0f && height > 0f) return
            val rectClass = classLoader.loadClass("humane.ui.Rect")
            val centeredOn = rectClass.getMethod(
                "centeredOn",
                Float::class.javaPrimitiveType,
                Float::class.javaPrimitiveType,
                Float::class.javaPrimitiveType,
                Float::class.javaPrimitiveType,
            )
            val rect = centeredOn.invoke(null, 200.0f, 180.0f, 400.0f, 360.0f)
            stackView.javaClass.getMethod("setFrame", rectClass).invoke(stackView, rect)
        }
    }
}
