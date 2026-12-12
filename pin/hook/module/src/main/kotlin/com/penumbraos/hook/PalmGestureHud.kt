package com.penumbraos.hook

import android.content.Context
import android.util.Log
import java.lang.ref.WeakReference
import java.lang.reflect.Array as JavaArray
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.math.sin

/**
 * Native Laser Ink HUD overlay & system chime player for Luma Palm Gestures.
 *
 * Uses stock `humane.ui` primitives verified in `humane.experience.systemnavigation`:
 * - `View.addChildView`, `View.bringChildViewToFront`, `View.setIgnoresTouchEvents(true)`,
 *   `View.setFrame(Rect)`, `View.setAlpha(float)`, `View.setBackgroundColor(Color)`,
 *   `View.setCornerRadius(float)`, `View.width()`, `View.height()`
 * - `SeekWheelView` (`setTrackProgress(double)`, `setHoverAwakeProgress(float)`, `setColors(Color, Color)`)
 * - `LabelView` (`setString(String)`, `setFont(Font)`, `setTintColor(Color)`,
 *   `setAlignment(TextLayout.Alignment.CENTER, Layout.VerticalAlignment.MIDDLE)`)
 * - `SystemSoundPlayer.sharedInstance(Context)` & `SystemSound` (`LASER_FOCUS_BUTTON`,
 *   `LASER_TAP`, `VOLUME_CHANGE`).
 */
internal class PalmGestureHud(private val cl: ClassLoader) {

    private var attachedHomeView: WeakReference<Any>? = null
    private var rootView: Any? = null
    private var wheelView: Any? = null
    private var primaryLabel: Any? = null
    private var secondaryLabel: Any? = null
    private var soundsPreloaded: Boolean = false
    private var uiInitFailed: Boolean = false

    fun render(homeView: Any?, state: PalmHudState) {
        if (homeView == null || uiInitFailed) return
        runCatching {
            if (!ensureAttached(homeView)) return
            val root = rootView ?: return
            val wheel = wheelView ?: return
            val title = primaryLabel ?: return
            val sub = secondaryLabel ?: return

            if (state is PalmHudState.Hidden) {
                setAlpha(root, 0f)
                return
            }

            val viewWidth = getFloat(homeView, "width").takeIf { it > 10f } ?: DEFAULT_CANVAS_W
            val viewHeight = getFloat(homeView, "height").takeIf { it > 10f } ?: DEFAULT_CANVAS_H
            setFrame(root, 0f, 0f, viewWidth, viewHeight)
            bringChildToFront(homeView, root)
            setAlpha(root, 1f)

            val laser = colorField("LASER")
            val laserDim = colorWithAlpha(laser, 0.30f)
            val white = colorField("WHITE")
            val pillBg = colorWithAlpha(colorField("BLACK"), 0.78f)
            val clear = colorField("CLEAR")

            when (state) {
                is PalmHudState.FingerCue -> {
                    val wheelSize = 156f
                    val angleRad = Math.toRadians(state.polarAngleDeg ?: 0.0)
                    val radius = (minOf(viewWidth, viewHeight) * 0.30f).coerceAtMost(190f)
                    val rawCx = (viewWidth * 0.5f) + (sin(angleRad).toFloat() * radius)
                    val rawCy = (viewHeight * 0.48f) - (cos(angleRad).toFloat() * radius)
                    val cx = rawCx.coerceIn(wheelSize * 0.6f, viewWidth - (wheelSize * 0.6f))
                    val cy = rawCy.coerceIn(wheelSize * 0.55f, viewHeight - (wheelSize * 0.75f))

                    setAlpha(wheel, 1f)
                    setFrame(wheel, cx - (wheelSize * 0.5f), cy - (wheelSize * 0.5f), wheelSize, wheelSize)
                    setWheelColors(wheel, if (state.armed) white else laser, laserDim)
                    setWheelProgress(wheel, state.progress.toDouble().coerceIn(0.0, 1.0))
                    setWheelHover(wheel, if (state.armed) 1f else 0f)

                    val pillW = 240f
                    val pillH = 54f
                    val pillX = (cx - (pillW * 0.5f)).coerceIn(16f, (viewWidth - pillW - 16f).coerceAtLeast(16f))
                    val pillY = (cy + (wheelSize * 0.42f)).coerceIn(16f, (viewHeight - pillH - 16f).coerceAtLeast(16f))
                    setAlpha(title, 1f)
                    setFrame(title, pillX, pillY, pillW, pillH)
                    setBackgroundColor(title, pillBg)
                    setCornerRadius(title, 20f)
                    setLabelText(title, if (state.armed) "${state.label} • Release" else state.label)
                    setLabelTint(title, if (state.armed) white else laser)

                    setAlpha(sub, 0f)
                    setBackgroundColor(sub, clear)
                }

                is PalmHudState.VolumeDial -> {
                    val dialSize = 270f
                    val cx = viewWidth * 0.5f
                    val cy = viewHeight * 0.5f
                    val frac = if (state.maxVolume > 0) {
                        state.volumeIndex.toDouble() / state.maxVolume.toDouble()
                    } else {
                        0.0
                    }
                    val pct = (frac * 100.0).roundToInt().coerceIn(0, 100)

                    setAlpha(wheel, 1f)
                    setFrame(wheel, cx - (dialSize * 0.5f), cy - (dialSize * 0.5f), dialSize, dialSize)
                    setWheelColors(wheel, laser, laserDim)
                    setWheelProgress(wheel, frac.coerceIn(0.0, 1.0))
                    setWheelHover(wheel, 1f)

                    val titleW = 210f
                    val titleH = 64f
                    setAlpha(title, 1f)
                    setFrame(title, cx - (titleW * 0.5f), cy - 42f, titleW, titleH)
                    setBackgroundColor(title, pillBg)
                    setCornerRadius(title, 22f)
                    setLabelText(title, "$pct%")
                    setLabelTint(title, white)

                    val subW = 280f
                    val subH = 44f
                    setAlpha(sub, 1f)
                    setFrame(sub, cx - (subW * 0.5f), cy + 32f, subW, subH)
                    setBackgroundColor(sub, pillBg)
                    setCornerRadius(sub, 16f)
                    setLabelText(sub, "Push louder • Pull quieter")
                    setLabelTint(sub, laser)
                }

                is PalmHudState.TwoHandCue -> {
                    val wheelSize = 156f
                    val cx = viewWidth * 0.5f
                    val cy = viewHeight * 0.32f
                    setAlpha(wheel, 1f)
                    setFrame(wheel, cx - (wheelSize * 0.5f), cy - (wheelSize * 0.5f), wheelSize, wheelSize)
                    setWheelColors(wheel, if (state.armed) white else laser, laserDim)
                    setWheelProgress(wheel, state.progress.toDouble().coerceIn(0.0, 1.0))
                    setWheelHover(wheel, if (state.armed) 1f else 0f)

                    val pillW = 260f
                    val pillH = 54f
                    setAlpha(title, 1f)
                    setFrame(title, cx - (pillW * 0.5f), cy + (wheelSize * 0.46f), pillW, pillH)
                    setBackgroundColor(title, pillBg)
                    setCornerRadius(title, 20f)
                    setLabelText(title, if (state.armed) "${state.label} • Release" else "Off-hand • ${state.label}")
                    setLabelTint(title, if (state.armed) white else laser)

                    setAlpha(sub, 0f)
                    setBackgroundColor(sub, clear)
                }

                is PalmHudState.TriggeredToast -> {
                    setAlpha(wheel, 0f)
                    val pillW = 260f
                    val pillH = 60f
                    val cx = viewWidth * 0.5f
                    val cy = viewHeight * 0.5f
                    setAlpha(title, 1f)
                    setFrame(title, cx - (pillW * 0.5f), cy - (pillH * 0.5f), pillW, pillH)
                    setBackgroundColor(title, pillBg)
                    setCornerRadius(title, 24f)
                    setLabelText(title, state.label)
                    setLabelTint(title, white)

                    setAlpha(sub, 0f)
                    setBackgroundColor(sub, clear)
                }

                PalmHudState.Hidden -> Unit
            }
        }.onFailure { err ->
            Log.w(TAG, "Palm HUD render failed: ${err.javaClass.simpleName}: ${err.message}")
        }
    }

    fun hide() {
        val root = rootView ?: return
        runCatching { setAlpha(root, 0f) }
    }

    fun playSound(context: Context?, event: PalmSoundEvent) {
        if (context == null) return
        runCatching {
            val playerClass = Class.forName("humane.system.SystemSoundPlayer", false, cl)
            val soundClass = Class.forName("humane.system.SystemSound", false, cl)
            val player = playerClass.getMethod("sharedInstance", Context::class.java)
                .invoke(null, context.applicationContext) ?: return
            val soundName = when (event) {
                PalmSoundEvent.ARMED -> "LASER_FOCUS_BUTTON"
                PalmSoundEvent.TRIGGERED -> "LASER_TAP"
                PalmSoundEvent.VOLUME_TICK -> "VOLUME_CHANGE"
            }
            if (!soundsPreloaded) {
                val preload = JavaArray.newInstance(soundClass, 3)
                JavaArray.set(preload, 0, soundClass.getField("LASER_FOCUS_BUTTON").get(null))
                JavaArray.set(preload, 1, soundClass.getField("LASER_TAP").get(null))
                JavaArray.set(preload, 2, soundClass.getField("VOLUME_CHANGE").get(null))
                playerClass.getMethod("load", preload.javaClass).invoke(player, preload)
                soundsPreloaded = true
            }
            val soundEnum = soundClass.getField(soundName).get(null) ?: return
            playerClass.getMethod("playSound", soundClass, Boolean::class.javaPrimitiveType)
                .invoke(player, soundEnum, true)
        }.onFailure { err ->
            Log.w(TAG, "Palm sound cue skipped (${event.name}): ${err.javaClass.simpleName}")
        }
    }

    private fun ensureAttached(homeView: Any): Boolean {
        if (attachedHomeView?.get() === homeView && rootView != null) {
            return true
        }
        return runCatching {
            val viewClass = Class.forName("humane.ui.View", false, cl)
            val wheelClass = Class.forName("humane.ui.SeekWheelView", false, cl)
            val labelClass = Class.forName("humane.ui.LabelView", false, cl)
            val themeClass = Class.forName("humane.ui.Theme", false, cl)
            val fontClass = Class.forName("humane.ui.Font", false, cl)
            val alignClass = Class.forName("humane.ui.TextLayout\$Alignment", false, cl)
            val vAlignClass = Class.forName("humane.ui.Layout\$VerticalAlignment", false, cl)

            val root = viewClass.getConstructor().newInstance()
            val wheel = wheelClass.getConstructor().newInstance()
            val title = labelClass.getConstructor().newInstance()
            val sub = labelClass.getConstructor().newInstance()

            val setIgnoresTouch = viewClass.getMethod("setIgnoresTouchEvents", Boolean::class.javaPrimitiveType)
            setIgnoresTouch.invoke(root, true)
            setIgnoresTouch.invoke(wheel, true)
            setIgnoresTouch.invoke(title, true)
            setIgnoresTouch.invoke(sub, true)

            val clear = colorField("CLEAR")
            setBackgroundColor(root, clear)
            setAlpha(root, 0f)

            val theme = themeClass.getMethod("current").invoke(null)
            val titleFont = themeClass.getMethod("subheadlineEmpFont").invoke(theme)
            val subFont = themeClass.getMethod("labelFont").invoke(theme)
            val setFont = labelClass.getMethod("setFont", fontClass)
            setFont.invoke(title, titleFont)
            setFont.invoke(sub, subFont)

            val hCenter = alignClass.getField("CENTER").get(null)
            val vMiddle = vAlignClass.getField("MIDDLE").get(null)
            val setAlignment = labelClass.getMethod("setAlignment", alignClass, vAlignClass)
            setAlignment.invoke(title, hCenter, vMiddle)
            setAlignment.invoke(sub, hCenter, vMiddle)

            val addChildView = viewClass.getMethod("addChildView", viewClass)
            addChildView.invoke(root, wheel)
            addChildView.invoke(root, title)
            addChildView.invoke(root, sub)
            addChildView.invoke(homeView, root)

            attachedHomeView = WeakReference(homeView)
            rootView = root
            wheelView = wheel
            primaryLabel = title
            secondaryLabel = sub
            true
        }.getOrElse { err ->
            uiInitFailed = true
            Log.e(TAG, "Failed to initialize Palm Gesture Laser Ink HUD: ${err.javaClass.simpleName}: ${err.message}")
            false
        }
    }

    private fun colorField(name: String): Any =
        Class.forName("humane.ui.Color", false, cl).getField(name).get(null)!!

    private fun colorWithAlpha(color: Any, alpha: Float): Any =
        Class.forName("humane.ui.Color", false, cl)
            .getMethod("copyWithAlpha", Float::class.javaPrimitiveType)
            .invoke(color, alpha)!!

    private fun setAlpha(view: Any, alpha: Float) {
        Class.forName("humane.ui.View", false, cl)
            .getMethod("setAlpha", Float::class.javaPrimitiveType)
            .invoke(view, alpha)
    }

    private fun setBackgroundColor(view: Any, color: Any) {
        val colorClass = Class.forName("humane.ui.Color", false, cl)
        Class.forName("humane.ui.View", false, cl)
            .getMethod("setBackgroundColor", colorClass)
            .invoke(view, color)
    }

    private fun setCornerRadius(view: Any, radius: Float) {
        Class.forName("humane.ui.View", false, cl)
            .getMethod("setCornerRadius", Float::class.javaPrimitiveType)
            .invoke(view, radius)
    }

    private fun setFrame(view: Any, x: Float, y: Float, w: Float, h: Float) {
        val rectClass = Class.forName("humane.ui.Rect", false, cl)
        val rect = rectClass.getConstructor(
            Float::class.javaPrimitiveType,
            Float::class.javaPrimitiveType,
            Float::class.javaPrimitiveType,
            Float::class.javaPrimitiveType,
        ).newInstance(x, y, w, h)
        Class.forName("humane.ui.View", false, cl)
            .getMethod("setFrame", rectClass)
            .invoke(view, rect)
    }

    private fun bringChildToFront(parent: Any, child: Any) {
        val viewClass = Class.forName("humane.ui.View", false, cl)
        viewClass.getMethod("bringChildViewToFront", viewClass).invoke(parent, child)
    }

    private fun getFloat(target: Any, methodName: String): Float =
        (Class.forName("humane.ui.View", false, cl).getMethod(methodName).invoke(target) as? Float) ?: 0f

    private fun setWheelColors(wheel: Any, primary: Any, secondary: Any) {
        val colorClass = Class.forName("humane.ui.Color", false, cl)
        Class.forName("humane.ui.SeekWheelView", false, cl)
            .getMethod("setColors", colorClass, colorClass)
            .invoke(wheel, primary, secondary)
    }

    private fun setWheelProgress(wheel: Any, progress: Double) {
        Class.forName("humane.ui.SeekWheelView", false, cl)
            .getMethod("setTrackProgress", Double::class.javaPrimitiveType)
            .invoke(wheel, progress)
    }

    private fun setWheelHover(wheel: Any, hover: Float) {
        Class.forName("humane.ui.SeekWheelView", false, cl)
            .getMethod("setHoverAwakeProgress", Float::class.javaPrimitiveType)
            .invoke(wheel, hover)
    }

    private fun setLabelText(label: Any, text: String) {
        Class.forName("humane.ui.LabelView", false, cl)
            .getMethod("setString", String::class.java)
            .invoke(label, text)
    }

    private fun setLabelTint(label: Any, color: Any) {
        val colorClass = Class.forName("humane.ui.Color", false, cl)
        Class.forName("humane.ui.LabelView", false, cl)
            .getMethod("setTintColor", colorClass)
            .invoke(label, color)
    }

    companion object {
        private const val TAG = "LumaPalmGestures"
        private const val DEFAULT_CANVAS_W = 720f
        private const val DEFAULT_CANVAS_H = 720f
    }
}
