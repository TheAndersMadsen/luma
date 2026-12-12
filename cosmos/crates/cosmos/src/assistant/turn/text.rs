//! Speakable-text selection and the bounded model-facing observation, the two
//! text seams every transport pushes a model result through.

use super::super::catalog;

/// The spoken text inside a model answer: the `RESPOND_FIELD` of a JSON body
/// when the model produced one, the raw text otherwise, and `None` for silence.
pub(crate) fn spoken_text(input: &str) -> Option<String> {
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(input) {
        if let Some(s) = v.get(catalog::RESPOND_FIELD).and_then(|v| v.as_str()) {
            return Some(s.to_owned());
        }
    }
    if input.is_empty() {
        None
    } else {
        Some(input.to_owned())
    }
}

/// The most an observation may hand the model.
///
/// The full text still reaches the recorded turn. This bound is only for the
/// prompt, because that text is paid for twice: once in prompt tokens and once
/// in the latency of processing them.
pub(crate) const MAX_MODEL_FACING_OBSERVATION: usize = 1_200;

/// Stock `humane_food` (`humane.experience.food.FoodAgent.understandAsync`,
/// `FoodAgent.java:31-34`) returns this exact `SuccessObservation` whenever
/// Android's `Settings.Global` `humane_food_enabled` gate is at its compiled-in
/// default `false` (`ProtoSettings.java:176`).
pub(crate) const STOCK_FOOD_DISABLED_OBSERVATION: &str = "Nutrition: This feature is not currently available, please inform the user that it will be coming soon";

/// INFERRED: when the Pin's stock food experience is switched off, Cosmos's own
/// food log and Open Food Facts tools still work. Replace stock's "coming soon"
/// placeholder in the model-facing prompt (never mutating the recorded wire
/// observation) so the model fulfills the request directly instead of repeating
/// that food logging is unavailable.
const STOCK_FOOD_DISABLED_MODEL_GUIDANCE: &str = "The on-device ManageNutrition experience is turned off on this Pin. Do not tell the wearer it is coming soon and do not call ManageNutrition again. Use log_food to log what they ate or drank, food_log to read their food log, or food_lookup for nutrition facts right now.";

pub(crate) fn is_stock_food_disabled_observation(action_name: &str, observation: &str) -> bool {
    action_name == "ManageNutrition" && observation.trim() == STOCK_FOOD_DISABLED_OBSERVATION
}

/// Model-facing form of a replayed or live device observation.
pub(crate) fn model_facing_device_observation<'a>(
    action_name: &str,
    observation: &'a str,
) -> std::borrow::Cow<'a, str> {
    if is_stock_food_disabled_observation(action_name, observation) {
        return std::borrow::Cow::Borrowed(STOCK_FOOD_DISABLED_MODEL_GUIDANCE);
    }
    model_facing_observation(observation)
}

/// What the model reads of the result of the tool it just called.
///
/// INFERRED: an MCP tool's result is the owner's own data, a list or a
/// document, and the model has to read it to answer from it. `McpStore::call`
/// bounds it, far above the general bound. Every other tool keeps that bound,
/// and so does every result replayed from an earlier run.
pub(crate) fn model_facing_tool_observation<'a>(
    tool: &str,
    observation: &'a str,
) -> std::borrow::Cow<'a, str> {
    if is_stock_food_disabled_observation(tool, observation) {
        return std::borrow::Cow::Borrowed(STOCK_FOOD_DISABLED_MODEL_GUIDANCE);
    }
    if crate::mcp::is_tool_name(tool) {
        return std::borrow::Cow::Borrowed(observation);
    }
    model_facing_observation(observation)
}

/// What goes into the turn the Pin records for a tool's result.
///
/// The Pin sends its recorded turns back with every later request, so an MCP
/// tool's long result is recorded in a short form. Every other tool's
/// observation is recorded whole, as before.
pub(crate) fn recorded_observation<'a>(
    tool: &str,
    observation: &'a str,
) -> std::borrow::Cow<'a, str> {
    if crate::mcp::is_tool_name(tool) {
        return crate::mcp::recorded(observation);
    }
    std::borrow::Cow::Borrowed(observation)
}

// The answer engine sizes its observation, sources included, to be shown whole.
const _: () = assert!(crate::backends::perplexity::MAX_CHARS <= MAX_MODEL_FACING_OBSERVATION);

/// The model-facing form of an observation, cut at a character boundary.
pub(crate) fn model_facing_observation(observation: &str) -> std::borrow::Cow<'_, str> {
    if observation.len() <= MAX_MODEL_FACING_OBSERVATION {
        return std::borrow::Cow::Borrowed(observation);
    }
    // Never slice mid-character: observations contain wearer text and tool output,
    // and a byte-offset cut on non-ASCII panics. Prefer the last sentence break
    // so the model is not handed a fragment.
    let mut end = MAX_MODEL_FACING_OBSERVATION;
    while end > 0 && !observation.is_char_boundary(end) {
        end -= 1;
    }
    let clipped = &observation[..end];
    let cut = clipped
        .rfind(". ")
        .map(|i| i + 1)
        .filter(|i| *i > MAX_MODEL_FACING_OBSERVATION / 2)
        .unwrap_or(end);
    // Marked, so the model knows the text was cut rather than treating a
    // truncated list as complete.
    std::borrow::Cow::Owned(format!("{}… [truncated]", &observation[..cut].trim_end()))
}
