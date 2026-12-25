# The assistant runtime

> Part of the [Luma docs](./README.md). See the [main README](../README.md) for the overview and quick start.


Cosmos runs one bounded foreground agent for the whole Pin. There is no
separate general agent for music. Each request takes the smallest lane that can
finish it:

| Lane | Used for | Model evidence |
| --- | --- | --- |
| D1 | Closed device prerequisites and already-grounded actions, such as asking the Pin for its location before local weather | No model call is credited |
| A1 | One semantic task, direct answer, clarification, or one server lookup | Exact model provenance, step count, and terminal state are recorded |
| A2 | A compound request with multiple tool operations | The bounded run upgrades from A1 only after more than one tool call |

<p align="center">
  <img src="assets/readme/assistant-run.svg" width="100%" alt="Each request gets one run with an absolute 70-second deadline. A router in code sends fixed phrasings and already-grounded steps down the direct route with no model call. Everything else takes the model loop: a model step of at most 20 seconds, a server tool whose result is untrusted data, then another model step. The answer leaves before the deadline.">
</p>

## Deadlines

Each call from the Pin gets one 70-second absolute deadline. It covers context
loading, model steps, server tools, and the final response. Each model step is
limited to 20 seconds. The Compatibility Layer raises the stock client's
25-second limit per call to 90 seconds, so even a call that spends its whole
budget leaves 20 seconds for the answer to reach the Pin.

The Pin's default transport is the stock one, and it makes one call per step.
When the assistant needs something from the Pin, such as its location before
local weather, the call ends with that request. The Pin's answer arrives in a
new call with its own deadline. The stock ceiling of eight actions per request
limits how many such steps one request can take.

The stock Pin suppresses the actions of a superseded run. On the legacy
transport, the old RPC can stay open until it completes or reaches its
deadline. If the response connection actually drops, Cosmos stops the wait
whose answer no one will hear. On the bidirectional transport, re-entry cancels
the pending server step, but an inbound half-close alone still lets its
response through. No detached Cosmos agent keeps running after the foreground
turn.

## Untrusted data and confirmation

Tool results, saved wearer facts, and authenticated device context reach the
model as typed, untrusted data, not as system instructions. Missing data
produces one short clarifying question. Consequential actions such as placing a
call need an exact, scoped confirmation, and changing the action or its
arguments voids that confirmation. The action tools of an MCP server need the
same confirmation (see MCP servers). Reversible playback and volume controls do
not get the extra confirmation step.

The owner's custom instructions (**Settings → Assistant & voice**) are the one
piece of owner text in the system prompt. They come last, after the safety and
orchestration rules and the tool set's guidance, inside a
`<wearer_preferences>` block that says they shape only tone, length, and units.
Confirmation and keyguard checks stay in code, so no instruction can confirm an
action. Empty instructions leave the prompt unchanged.

## Location and diagnostics

Both assistant transports check the account's location preference before
building model context. With Location access off, automatic nearby and local
weather requests get a short explanation before any GPS or provider call. Named
places still work. If the privacy state cannot be read, the request fails
closed. New accounts use stock defaults.

Opt-in diagnostics (**Save diagnostics & reasoning**, the stock `traces`
preference) save two things on your server within the same turn deadline, with
no background work after the turn ends:

- The latest content-free outcome and timing summary for troubleshooting in
  **Settings → Privacy & data**.
- The bounded step-by-step reasoning and tool trace for each Ai Mic answer
  (from both Pin transports and Center chat), linked to its entry in
  **My Data → Ai Mic**. Coordinates and reverse-geocoded addresses are left out
  unless **Location access** and **Save activity location** are both on.
  **Forget** removes the saved reasoning with its entry, account deletion wipes
  it, and any unclaimed trace expires after the Pin's 14-day event window.

## Camera

When the wearer asks about what is in front of them, such as "tell me what you
see", "what is this?", or "read this sign", the assistant asks the Pin to look
with the stock `UnderstandScene` action. The Pin captures one frame, the
assistant provider selected in Center describes it (Center's image test shows
whether that provider accepts images), and the assistant answers from that
description. `CapturePhotograph` only saves a photo to the gallery and the
assistant never sees it, so a "take a picture and describe it" request looks
instead.

A stock Pin marks every spoken request in one of three ways, and both
transports follow the mark:

- After the vision gesture (tap, then hold), the assistant is told that the
  wearer aimed the Pin, and looks.
- With no gesture, the assistant decides from the words. This is the default.
- With the stock **Vision with Gesture only** setting on, a request without
  the gesture never reaches the camera.

A request looks at most once. After the description comes back, the camera is
not offered again in that run.

If the Pin says it cannot look, the ai-bus log shows why.
`assistant catalog resolved` reports `vision_offered` for each call, and
`assistant tool call not offered` names any tool the model asked for that the
call did not offer. On the Pin, the `PenumbraVisionTrace` log lines
`analyze_image_start` and `analyze_image_end` bracket the image's trip to
Cosmos. If neither appears, no frame left the Pin.

## Translation

Explicit one-off requests such as `translate "hello" to Polish` keep the source
text's case and punctuation. On the Pin, the assistant issues the stock
`Translate` action. In Center, Cosmos performs the same translation directly.
Text that only points at something, such as `translate this sign to English` or
`translate the last message to Danish`, goes to the model, which looks at the
sign or reads the message first.
After a successful result, Cosmos saves one language-pair history entry for the
wearer before it returns success. This Center route and the one-off history are
Luma extensions. The stock live-translation history shape is kept.

## Food logging

On an unlocked Pin, explicit food-logging and nutrition requests first issue
the stock `ManageNutrition` action (`humane_food`). Because stock firmware
defaults Android's `Settings.Global` `humane_food_enabled` gate to `false`
(`FoodAgent.understandAsync` returns *"This feature is not currently available,
please inform the user that it will be coming soon"*), both assistant
transports detect that disabled sentinel, retire `ManageNutrition` for the rest
of the turn, and complete the request directly in Cosmos with `log_food`,
`food_log`, and `food_lookup`. Center chat uses those Cosmos tools directly.

Nutrition facts are resolved from verified sources — never invented by the
model: everyday whole foods use an embedded USDA FoodData Central SR Legacy /
Foundation reference table with household serving sizes, other unbranded or
prepared dishes fall back to USDA FoodData Central `Survey (FNDDS)` (using
`COSMOS_USDA_FDC_API_KEY` or the public `DEMO_KEY`), and barcodes or branded
products query Open Food Facts first. Every server-logged entry is stored in
the same Cosmos food-log store that `CaptureService.GetFoodLogSummary`,
**Health** (showing calories, macronutrients, recorded micronutrients, and
per-item totals even before daily goals are configured), and **Settings → Food
& nutrition** read. Locked Pins withhold `log_food` and `food_log` to match
stock `FoodAgentAction(enabledInKeyguard = false)`.

## OS3

The optional OS3 tool runs inside the same bounded run, so Cosmos never becomes
a background worker. When an unlocked wearer explicitly says "ask OS3", "tell
OS3", or "using OS3", the request reaches the tool as the argument-free first
tool call, with no model step. A request about the wearer's other devices that
does not name OS3 can reach the same first-step call when the model picks it
from the tool's description.

OS3 receives the wearer's own request, with whitespace normalized for its text
protocol and cut to 2,000 characters. It never receives text written by the
model or another tool. Cosmos closes the connection within the Pin turn and
seals any reference to unfinished work for a later follow-up from the wearer.
Permissions and confirmations stay in OS3, and a pending result is never
presented as complete.

Natural status and stop shortcuts use the wearer's retained task only when the
last conversation turn was about OS3, or when there is no earlier turn, as in
Center's assistant. Status checks are read-only and wait at most 10 seconds,
inside the existing absolute turn deadline. A local "yes" never approves Rabbit
permissions. See [OS3](services.md#os3-rabbit) for follow-up and stop commands.

An exact OS3 stop command written by the owner first makes that account's
current local OS3 wait give way, and only that one. It then resumes the durable
checkpoint to ask for the remote stop. Stopping speech or the Cosmos wait does
not stop work Rabbit has already accepted. Only a correlated canceled worker
confirms that Rabbit stopped. These session and cancellation policies are Luma
extensions.

Both transports use the stock interstitial followed by one terminal `Respond`
for Luma speech. The legacy client buffers final actions until the RPC
completes, so this is not streamed progress narration
(`SynapseInterpreter.interpretLegacy`,
`LoadingMessageManager.onIntermediateAction`,
`RespondActionHandler.handleAction`).

## Muse

The optional Muse tool (`ask_muse`) connects an unlocked Pin to the owner's
Meta Muse agent (`gadgets.muse.ai`) inside the same bounded foreground run,
using Meta's open-source `muse-gadget-sdk` Noise XX WebSocket protocol. When an
unlocked wearer explicitly says "ask Muse", "tell Muse", "have Muse", "use Muse
to", or "Muse, ...", both transports route directly to `ask_muse` as the
argument-free first step with the stock interstitial ("Checking with Muse") and
no wasted model step.

Muse receives the wearer's own normalized request (up to 2,000 characters) with
`device: "mcu-wearable"` for spoken-friendly replies, never model-authored
arguments. Cosmos connects without sending `link.register` so other paired
gadgets keep their registration, refreshes expired device tokens automatically,
seals the retained `session_id` per account in the key directory, and closes
the WebSocket before returning. See [Connect Meta Muse](../guides/providers/meta-muse.md).

## MCP servers

MCP servers are an optional Luma extension, like OS3. The owner adds a server
by name and URL, with any request headers it needs (usually `Authorization`),
and the assistant is offered that server's tools beside its own while the
server is switched on. A switch takes effect on the next request. Header
values stay in Cosmos and are never shown again; editing a server without
retyping one keeps it.

- **One transport.** Cosmos speaks Streamable HTTP to remote and local servers
  alike and never launches a program. A stdio-only server runs behind an HTTP
  bridge next to Cosmos.
- **Discovery happens when the owner saves, tests or enables a server.** The
  listed tools are stored, so a turn never waits on discovery.
- **Read-only by default.** A tool is offered only when its server marks it
  `readOnlyHint`, unless the owner allows actions for that server.
- **Asks before an action.** A tool its server does not mark `readOnlyHint`
  runs only after the wearer confirms that exact call. The assistant asks one
  question that names the tool, the server and every argument, for example
  `Run add on Bookmarks, with title "Example", url "https://example.com"?`,
  and runs the call when the next reply is "yes", "yes please", "confirm" or
  "confirmed" and the model then makes the same call. Another tool, a changed
  argument, any other reply, or another request in between voids it, and the
  lock, switch and action gates are checked again when the call runs. Only the
  wearer's own reply counts: tool output and other retrieved text cannot
  confirm anything. A call that cannot be read out exactly is not run, and the
  assistant says so: the question would be longer than 200 characters, or it
  contains markup that speech would drop, or an argument name is not a plain
  word. An action called beside other tools in one step is held back until it
  is called on its own. The owner can turn off Ask before actions for a
  server, and its actions then run at once. Read-only tools and
  `manage_tool_servers` never ask. A server saved before this switch existed
  asks.
- **One switch per tool.** Each listed tool has its own switch in Center. A
  tool the owner switches off is never offered, whatever its server allows,
  and a call to it is refused. Fewer offered tools also make the model quicker
  and less likely to pick the wrong one. The choice is kept by tool name: it
  survives a new listing, and a tool the server stops listing is still off if
  it comes back. A new tool starts switched on.
- **Bounded like every server tool.** A call runs inside the turn's deadline
  and at most 15 seconds. The model reads up to 24,000 characters of its
  result in the run that called it, because it digests the result and nothing
  reads it aloud; a longer result is cut, and the model is told how much it
  got so it can ask for less. The Pin records 4,000 characters of it, since it
  sends its recorded turns back with every later request. The result reaches
  the model as untrusted data.
- **A locked Pin is offered none of them**, unless the owner turns on Use while
  locked for a server. A Pin is locked whenever it is off the body. The
  assistant is told the names of the servers that are waiting for an unlocked
  Pin, so it says "that needs an unlocked Pin" instead of "I have no such
  tool". It is told names only.
- **By voice.** While at least one server is set up, the assistant has a
  built-in `manage_tool_servers` tool that lists the servers and switches one on
  or off by name ("turn on the home tools").
- **Sign-in instead of a header.** A server that asks for an OAuth sign-in
  (the MCP authorization flow, revision 2025-06-18) shows Sign in on its card.
  When adding a server, choose "Sign in with the provider" to save it without
  headers and go straight to its sign-in.
  Cosmos finds where the server signs in, registers itself there, and sends
  your browser to the provider; when you come back it keeps the tokens in
  `mcp-oauth.json` beside `mcp.json` and renews them on its own. Center never
  sees them. If a renewal is refused, the card asks you to sign in again. This
  needs Center on an `https` address and a provider that allows dynamic client
  registration. A server with an `Authorization` header of its own keeps using
  that header.

Tools are named `mcp_<server>_<tool>`. At most 40 are offered at once, and a
tool that is switched off does not count, so switching tools off makes room
for others. Cosmos keeps the first 48 tools a server lists.
Settings live in `mcp.json` in the Cosmos state directory, separate from the
provider settings, so a release without this feature still starts.

## Music

Music discovery is one specialist tool. For a ranked or subjective request such
as "play Dr. Dre's most popular song", the assistant makes one research lookup
(the connected answer engine, otherwise web search) and takes one exact title
and artist from it. For playback, `music_discover` checks that recording
against the active provider. Only an exact provider match becomes a stock
`PlayMusic` action, and it is sent without another model call.

If the provider has no exact match and the same research named a different
recording, the assistant tries that one once while time allows. It never
repeats the research. The provider's own search order never counts as a
ranking. Unclear evidence or no exact match ends in a short spoken answer
instead of a guess.

When the provider is not linked or is turned off, or the Pin is not paired, the
assistant says which one to fix in Center instead of reporting an outage. A
request for one of your playlists by name uses the stock `PlayMusic` playlist
field.

## Song recognition

"What song is this?" and the other fixed phrasings in `assistant/intents.rs`
(`song_recognition_request`) take the D1 lane. The stock Pin had no song
recognition, so this is a Luma addition (INFERRED throughout).

1. Cosmos answers the call with stock `PlaySound` and the reason
   `luma.identify-song`. Stock resolves `PlaySound` by doing nothing, so it
   serves as the listen step without a new action; Cosmos never offers it to
   the model.
2. The Compatibility Layer (`SongRecognitionHooks`) records six seconds from
   the microphone, signs the recording with the Pin's device key, and uploads
   it to `POST /device-music/v1/recognize` on the Pin's own Cosmos.
3. Cosmos verifies the signature and pairing as it does for the status
   report, asks [AudD](../guides/providers/audd.md), and returns one sentence.
   The recording is not stored or logged.
4. The Pin hands that sentence back as its observation, and Cosmos speaks it:
   on the stock transport in the next call, on the bidirectional transport on
   the same stream. No model step runs.

Without an AudD token the answer says song recognition is not connected. A Pin
release without the hook answers `PlaySound` the stock way, which ends the
request without an answer.

## Navigation

Navigation requests first get the Pin's current location. Then they use the
configured places and directions backends to return bounded, spoken route
guidance. The recovered stock System Navigation app has no dispatchable action
for a continuous turn-by-turn session, so Cosmos reports directions without
claiming that live navigation has started.

Walking, driving, cycling, and public transit are supported ("give me transit
directions to Nyhavn"). A transit route is spoken one walk and one ride at a
time: the line, its direction, where and when to board, and the stop to get off
at. Transit uses the same Maps key and Routes API, and covers the cities Google
has transit schedules for.

## Evaluate in production

After deployment, run the fixed production evaluation from the extracted
operator release:

```sh
./luma eval assistant production --repeat 2
```

It tests direct reasoning, fresh web search, compound multi-tool work, and
consequential-action confirmation through the real production Engine. Every
case must match its returned actions to the expected model or deterministic
run, exact stock arguments, terminal state, and Pin deadline.

A case that is waiting on owner setup reads `BLOCKED` instead of `FAIL`, and
its line names the step to take:

- A ranked-playback case, while the assistant correctly asks you to link or
  turn on a music provider, or to pair the Pin.
- An OS3 case, while the deployment reports OS3 as not set up.

The command exits non-zero only when a case fails. To rerun one failed case
without repeating the whole matrix, pass its reported ID with `--case ID`.
