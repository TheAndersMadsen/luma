package com.penumbraos.hook

import android.content.Context
import android.util.Log
import de.robv.android.xposed.XC_MethodHook
import de.robv.android.xposed.XposedBridge

/**
 * Extends stock `humane.experience.settings.SettingsActionHandler.handleAction(SettingsAction)`
 * with deep-link routes for the remaining stock `SystemSettingsNode` screens so
 * Tickle's Settings wheel (and any other stock `SettingsAction` caller) can jump
 * directly to Volume, Sound Effects, Privacy, About, Legal, Emergency, Quick Action,
 * Passcode, or System root.
 *
 * Stock references:
 * - `humane.experience.settings.SettingsActionHandler.handleAction(SettingsAction)`
 *   (lines 27-50): handles `"bluetooth"`, `"wifi"`, `"cellular"`, `"power"`,
 *   `"wifi_qr"`, `"ota_update_check"`, `"touchcode"`.
 * - `humane.experience.settings.node.SystemSettingsNode.navigateTo(String)`
 *   (lines 43-103): instantiates `VolumeSettingNode()`, `SoundEffectsVolumeNode()`,
 *   `AboutNode()`, `LegalNode()`, `PrivateNode()`, `EmergencySettingsNode()`,
 *   `QuickActionNode()`, and `PasscodeSettingsNode(Context)`.
 *
 * INFERRED: Additional `SettingsAction.experienceIdentifier()` mappings beyond the
 * seven stock identifiers; stock identifiers are left completely untouched.
 */
internal fun resolveExtraSettingsNodeClass(experienceIdentifier: String?): String? =
    when (experienceIdentifier) {
        "volume" -> "humane.experience.settings.node.VolumeSettingNode"
        "sound_effects" -> "humane.experience.settings.node.SoundEffectsVolumeNode"
        "about" -> "humane.experience.settings.node.AboutNode"
        "legal" -> "humane.experience.settings.node.LegalNode"
        "privacy" -> "humane.experience.settings.node.PrivateNode"
        "emergency" -> "humane.experience.settings.node.EmergencySettingsNode"
        "quick_action" -> "humane.experience.settings.node.QuickActionNode"
        "passcode" -> "humane.experience.settings.node.PasscodeSettingsNode"
        "system" -> "humane.experience.settings.node.SystemSettingsNode"
        else -> null
    }

object SettingsDeepLinkHooks {
    private const val TAG = "LumaCompatibility"

    @Volatile
    private var installed = false

    @Synchronized
    fun install(cl: ClassLoader) {
        if (installed) return
        try {
            val handlerClass = cl.loadClass("humane.experience.settings.SettingsActionHandler")
            val settingsActionClass =
                cl.loadClass("humaneinternal.system.intent.actions.SettingsAction")
            val appContextClass = cl.loadClass("humane.experience.settings.AppContext")
            val systemNodeClass = cl.loadClass("humane.experience.settings.node.SystemSettingsNode")
            val transitionClass = cl.loadClass("humane.ui.graph.transition.NodeViewTransition")
            val setStackMethod = handlerClass.getMethod(
                "setActiveInteractorStack",
                List::class.java,
                transitionClass,
            )

            val handleAction = handlerClass.getDeclaredMethod("handleAction", settingsActionClass)
                .apply { isAccessible = true }

            XposedBridge.hookMethod(handleAction, object : XC_MethodHook() {
                override fun afterHookedMethod(param: MethodHookParam) {
                    try {
                        val action = param.args.getOrNull(0) ?: return
                        val targetId = settingsActionClass
                            .getMethod("experienceIdentifier")
                            .invoke(action) as? String
                        val extraClassName = resolveExtraSettingsNodeClass(targetId) ?: return

                        val rootNode = systemNodeClass.getDeclaredConstructor().newInstance()
                        val stack: List<Any> = if (extraClassName == systemNodeClass.name) {
                            listOf(rootNode)
                        } else {
                            val targetClass = cl.loadClass(extraClassName)
                            val targetNode = instantiateNode(targetClass, appContextClass)
                            listOf(rootNode, targetNode)
                        }
                        setStackMethod.invoke(param.thisObject, stack, null)
                        Log.i(TAG, "  SettingsDeepLinkHooks: routed SettingsAction($targetId)")
                    } catch (t: Throwable) {
                        Log.e(TAG, "  SettingsDeepLinkHooks: failed to route extra SettingsAction", t)
                    }
                }
            })

            installed = true
            Log.w(TAG, "  SettingsDeepLinkHooks installed")
        } catch (t: Throwable) {
            Log.e(TAG, "  SettingsDeepLinkHooks install failed: ${t.javaClass.simpleName}")
        }
    }

    private fun instantiateNode(targetClass: Class<*>, appContextClass: Class<*>): Any {
        return try {
            targetClass.getDeclaredConstructor().newInstance()
        } catch (_: NoSuchMethodException) {
            val shared = appContextClass.getMethod("sharedInstance").invoke(null)
            val context = appContextClass.getMethod("context").invoke(shared) as Context
            targetClass.getDeclaredConstructor(Context::class.java).newInstance(context)
        }
    }
}
