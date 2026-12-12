# Luma Palm Gestures

Luma Palm Gestures adds opt-in 3D hand-tracking shortcuts, an analog Palm Depth Volume Dial, a Two-Hand Quick Pinch shortcut, and a customizable silent AI prompt directly on the Ai Pin's normal Home screen (`humane.experience.systemnavigation`).

All four settings are **disabled by default** and controlled wirelessly from Center under **Settings → Pin features** (`/settings/account/features` → **Experiments**). Changing a setting syncs to the Pin through stock Cosmos `FeatureFlagsService.GetFlags` and `FeatureFlagManager` — no USB cable and no reboot required.

## Cloud feature flags

| Flag key | Type | Default | What it enables |
| --- | --- | --- | --- |
| `luma_palm_gestures_enabled` | Boolean | `false` | Master switch for finger shortcuts on Home (`Middle`, `Ring`, `Pinky`, `Middle + Ring`) with finger-anchored Laser Ink HUD and audio cues. |
| `luma_palm_volume_dial_enabled` | Boolean | `false` | Requires `luma_palm_gestures_enabled`. Hold `Ring + Pinky` on Home to open a Laser Ink radial volume dial controlled by pushing or pulling your palm in 3D space. |
| `luma_palm_two_hand_enabled` | Boolean | `false` | Requires `luma_palm_gestures_enabled`. While projecting on one hand, pinch and release your free other hand in front of the Pin for instant Pause (during music) or Vision Look (when idle). |
| `luma_palm_custom_prompt` | Text | `""` | Optional spoken-style prompt sent silently to Cosmos/AI/OS3 when you curl `Middle + Ring` on Home while idle. Leave blank to keep **Catch Me Up**. |

## Controls on Home

Palm Gestures runs only while your Pin is unlocked, Home is focused on its main content view (dashboard closed), and a flat palm is actively projecting. When `luma_palm_gestures_enabled` is off, the compatibility layer never subscribes to `IHandTrackingService.registerHandTrackingSummaryCallback`.

### Single-finger & chord shortcuts (`luma_palm_gestures_enabled`)

Hold a finger curl for ~350 ms (~400 ms for a two-finger chord) until the finger-anchored Laser Ink ring fills and chimes, then relax your hand back to flat open (~120 ms) to trigger:

| Gesture | Idle on Home | While music is active |
| --- | --- | --- |
| **Middle finger** | Vision Look (`"What am I looking at?"`) | Pause music (`PauseMusicAction`) |
| **Ring finger** | Snap photo (`CapturePhotographAction`) | Next track (`NextTrackAction`) |
| **Pinky finger** | Open Tickle (`humane.experience.tickle`) | Previous track (`PreviousTrackAction`) |
| **Middle + Ring** | Custom AI prompt (`luma_palm_custom_prompt`) or **Catch Me Up** | Favorite track (`SaveCurrentTrackToFavoritesAction`) |

### Palm Depth Volume Dial (`luma_palm_volume_dial_enabled`)

1. Hold **Ring + Pinky** curled for 400 ms on Home until the centered Laser Ink radial dial appears.
2. Keep those two fingers curled and **push your palm away** from the Pin to raise volume, or **pull closer** to lower it (±10 mm deadzone, 12 mm per step, clamped to `0..maxVolume`).
3. Open your fingers to exit. A 600 ms neutral cooldown prevents staggered finger release from firing a single-finger shortcut.

### Two-Hand Quick Pinch (`luma_palm_two_hand_enabled`)

1. Project Home on your primary palm as usual.
2. Raise your free off-hand **open** (`>= 42 mm` thumb-index gap for at least 3 frames), then **pinch** (`<= 24 mm` for 180 ms) and **release** (`>= 36 mm`).
3. Fires **Pause** when music is playing or **Vision Look** when idle. Raising an already-pinched hand or dropping either hand never triggers.

## Hardware & safety design

Luma Palm Gestures is grounded in the stock Ai Pin hand-tracking pipeline (`ht_v2.so`, `FlatHandService`, `HandTrackingSummary`, and `humane.experience.tickle`):

- **Stays inside HATS projection bounds:** Native `HandStateEstimator::IsProjectable` keeps Laser Ink active when the middle+ring+pinky MCP flexion sum is `<= 270°` and the five-finger PIP flexion sum is `<= 270°`. Single-finger and two-finger curls stay well inside this budget.
- **No stock pinch conflict:** Native `PinchHandler::OtherFingerFlatness` checks middle/ring/pinky curl, and Luma immediately cancels any shortcut if Thumb or Index curls or if three or more fingers curl (fist/home close).
- **Real 3D calibration & hysteresis:** Each palm session calibrates a 5-frame resting baseline (`<= 3 mm` spread) using stock touch-plane math (`Hand.mFingerTouchPlane` / `Hand.mThumbTouchPlane`), applies 12 mm engage / 8 mm release hysteresis, and cancels immediately on hand loss, hand switch, or `> 250 ms` frame gaps.
- **Native dual-hand HATS:** `HandTrackingSummary.{left, right}` delivers both hands simultaneously, allowing off-hand pinch detection without disturbing primary Laser Ink projection.
- **Native Laser Ink HUD:** Renders with stock `humane.ui` views (`SeekWheelView`, `LabelView`, `Color.LASER`, `setIgnoresTouchEvents(true)`) anchored to each finger's projected 3D polar angle (`FingerMath.getAngles`) and stock `SystemSoundPlayer` chimes.
