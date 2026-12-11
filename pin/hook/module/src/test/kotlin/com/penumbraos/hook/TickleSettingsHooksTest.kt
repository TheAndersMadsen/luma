package com.penumbraos.hook

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Failure modes pinned for Tickle Settings & ScrollView deep hooks:
 * 1. Stock ScrollView.onStart never invokes mActions for ScrollButton or
 *    ScrollToggle (ScrollView.java:246-254), leaving every item in
 *    SettingsController dead.
 * 2. Stock SettingsController registers all 11 items with null Runnables and
 *    includes dead duplicate stubs ("Roaming" button, "Language", "More legal").
 * 3. ScrollToggle("Roaming") never reads live DATA_ROAMING state and never
 *    routes TurnOnCellularRoamingAction / TurnOffCellularRoamingAction.
 * 4. Stock SettingsActionHandler only handles 7 SettingsAction IDs and drops
 *    volume, sound_effects, about, legal, privacy, emergency, quick_action,
 *    passcode, and system.
 * 5. ScrollButton must fire its action once per press, never zero times and
 *    never double-firing across onStart + onEnd.
 */
class TickleSettingsHooksTest {
    @Test
    fun `every stock SettingsController item maps to a real device action with no dead stubs`() {
        val power = resolveTickleSettingsItem("Power", isToggle = false)
        assertEquals("Power", power.displayLabel)
        assertEquals(TickleSettingsAction.OpenSettingsNode("power"), power.action)

        val sounds = resolveTickleSettingsItem("Sounds", isToggle = false)
        assertEquals("Sounds", sounds.displayLabel)
        assertEquals(TickleSettingsAction.OpenSettingsNode("sound_effects"), sounds.action)

        val duplicateRoamingButton = resolveTickleSettingsItem("Roaming", isToggle = false)
        assertEquals("Bluetooth", duplicateRoamingButton.displayLabel)
        assertEquals(TickleSettingsAction.OpenSettingsNode("bluetooth"), duplicateRoamingButton.action)

        val audio = resolveTickleSettingsItem("Audio", isToggle = false)
        assertEquals("Audio", audio.displayLabel)
        assertEquals(TickleSettingsAction.OpenSettingsNode("volume"), audio.action)

        val wifi = resolveTickleSettingsItem("Wifi", isToggle = false)
        assertEquals("Wifi", wifi.displayLabel)
        assertEquals(TickleSettingsAction.OpenSettingsNode("wifi"), wifi.action)

        val roamingToggle = resolveTickleSettingsItem("Roaming", isToggle = true)
        assertEquals("Roaming", roamingToggle.displayLabel)
        assertEquals(TickleSettingsAction.ToggleDataRoaming, roamingToggle.action)

        val cellular = resolveTickleSettingsItem("Cellular", isToggle = false)
        assertEquals("Cellular", cellular.displayLabel)
        assertEquals(TickleSettingsAction.OpenSettingsNode("cellular"), cellular.action)

        val language = resolveTickleSettingsItem("Language", isToggle = false)
        assertEquals("Privacy", language.displayLabel)
        assertEquals(TickleSettingsAction.OpenSettingsNode("privacy"), language.action)

        val legal = resolveTickleSettingsItem("Legal", isToggle = false)
        assertEquals("Legal", legal.displayLabel)
        assertEquals(TickleSettingsAction.OpenSettingsNode("legal"), legal.action)

        val moreLegal = resolveTickleSettingsItem("More legal", isToggle = false)
        assertEquals("Wi-Fi QR", moreLegal.displayLabel)
        assertEquals(TickleSettingsAction.OpenSettingsNode("wifi_qr"), moreLegal.action)

        val about = resolveTickleSettingsItem("About", isToggle = false)
        assertEquals("About", about.displayLabel)
        assertEquals(TickleSettingsAction.OpenSettingsNode("about"), about.action)

        val allSettings = resolveTickleSettingsItem("All Settings", isToggle = false)
        assertEquals("All Settings", allSettings.displayLabel)
        assertEquals(TickleSettingsAction.OpenSettingsRoot, allSettings.action)
    }

    @Test
    fun `unknown settings label falls back safely to root settings`() {
        val unknown = resolveTickleSettingsItem("Mystery", isToggle = false)
        assertEquals("Mystery", unknown.displayLabel)
        assertEquals(TickleSettingsAction.OpenSettingsRoot, unknown.action)
    }

    @Test
    fun `roaming toggle maps to exact stock Central roaming action classes`() {
        assertEquals(
            "humaneinternal.system.intent.actions.settings.TurnOnCellularRoamingAction",
            roamingActionClassName(enable = true),
        )
        assertEquals(
            "humaneinternal.system.intent.actions.settings.TurnOffCellularRoamingAction",
            roamingActionClassName(enable = false),
        )
    }

    @Test
    fun `scroll button and toggle dispatch runs exactly once per activation`() {
        var buttonCalls = 0
        var toggleCalls = 0
        var toggleHandlerCalls = 0

        val dispatcher = TickleScrollActionDispatcher()
        val button = Any()
        val toggle = Any()

        // Press ScrollButton -> marks armed, does not double-fire
        assertFalse(
            dispatcher.onScrollItemStart(
                item = button,
                kind = TickleScrollItemKind.BUTTON,
                action = { buttonCalls++ },
                toggleHandler = null,
            ),
        )
        assertEquals(0, buttonCalls)

        // Release ScrollButton -> runs action exactly once
        assertTrue(
            dispatcher.onScrollItemEnd(
                item = button,
                kind = TickleScrollItemKind.BUTTON,
                action = { buttonCalls++ },
            ),
        )
        assertEquals(1, buttonCalls)

        // Duplicate release without a new press -> ignored
        assertFalse(
            dispatcher.onScrollItemEnd(
                item = button,
                kind = TickleScrollItemKind.BUTTON,
                action = { buttonCalls++ },
            ),
        )
        assertEquals(1, buttonCalls)

        // Press ScrollToggle -> fires both registered action and ScrollToggle.Handler once
        assertTrue(
            dispatcher.onScrollItemStart(
                item = toggle,
                kind = TickleScrollItemKind.TOGGLE,
                action = { toggleCalls++ },
                toggleHandler = { toggleHandlerCalls++ },
            ),
        )
        assertEquals(1, toggleCalls)
        assertEquals(1, toggleHandlerCalls)

        // Release ScrollToggle -> no duplicate invocation
        assertFalse(
            dispatcher.onScrollItemEnd(
                item = toggle,
                kind = TickleScrollItemKind.TOGGLE,
                action = { toggleCalls++ },
            ),
        )
        assertEquals(1, toggleCalls)

        // Scrolling away cancels an armed ScrollButton so returning later cannot misfire
        dispatcher.onScrollItemStart(
            item = button,
            kind = TickleScrollItemKind.BUTTON,
            action = { buttonCalls++ },
            toggleHandler = null,
        )
        dispatcher.cancelPending()
        assertFalse(
            dispatcher.onScrollItemEnd(
                item = button,
                kind = TickleScrollItemKind.BUTTON,
                action = { buttonCalls++ },
            ),
        )
        assertEquals(1, buttonCalls)
    }

    @Test
    fun `settings deep link hook leaves stock seven ids untouched and maps extra stock nodes`() {
        val stockHandled = listOf(
            "bluetooth",
            "wifi",
            "cellular",
            "power",
            "wifi_qr",
            "ota_update_check",
            "touchcode",
        )
        for (id in stockHandled) {
            assertNull("Stock ID $id must remain stock-owned", resolveExtraSettingsNodeClass(id))
        }

        assertEquals(
            "humane.experience.settings.node.VolumeSettingNode",
            resolveExtraSettingsNodeClass("volume"),
        )
        assertEquals(
            "humane.experience.settings.node.SoundEffectsVolumeNode",
            resolveExtraSettingsNodeClass("sound_effects"),
        )
        assertEquals(
            "humane.experience.settings.node.AboutNode",
            resolveExtraSettingsNodeClass("about"),
        )
        assertEquals(
            "humane.experience.settings.node.LegalNode",
            resolveExtraSettingsNodeClass("legal"),
        )
        assertEquals(
            "humane.experience.settings.node.PrivateNode",
            resolveExtraSettingsNodeClass("privacy"),
        )
        assertEquals(
            "humane.experience.settings.node.EmergencySettingsNode",
            resolveExtraSettingsNodeClass("emergency"),
        )
        assertEquals(
            "humane.experience.settings.node.QuickActionNode",
            resolveExtraSettingsNodeClass("quick_action"),
        )
        assertEquals(
            "humane.experience.settings.node.PasscodeSettingsNode",
            resolveExtraSettingsNodeClass("passcode"),
        )
        assertEquals(
            "humane.experience.settings.node.SystemSettingsNode",
            resolveExtraSettingsNodeClass("system"),
        )
        assertNull(resolveExtraSettingsNodeClass("nonexistent"))
    }

    @Test
    fun `SettingsHooks installs SettingsDeepLinkHooks while keeping EsimSettingsHooks disabled`() {
        val settingsHooks = sourceFile(
            "src/main/kotlin/com/penumbraos/hook/SettingsHooks.kt",
        ).readText()
        assertTrue(settingsHooks.contains("SettingsDeepLinkHooks.install(cl)"))
        assertTrue(settingsHooks.contains("// EsimSettingsHooks.install(cl)"))
    }

    private fun sourceFile(relativePath: String): File {
        val candidates = listOf(File(relativePath), File("hook/module", relativePath))
        return candidates.firstOrNull { it.isFile }
            ?: throw AssertionError("Missing source contract file: $relativePath")
    }
}
