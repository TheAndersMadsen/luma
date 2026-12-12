//! The reasoning behind one Ai Mic answer, saved so the wearer can read it
//! beside that answer in My Data.
//!
//! INFERRED Luma extension. humane.center listed an answer with its vote and
//! Forget controls, and nothing recovered shows how the assistant reached it.
//! What stock does give is the join between a run and its history entry:
//!
//! - `IntentRecognitionAction` mints a UUID per press and
//!   `LocalChatTurnService.dispatchObservation(userRequest, runId)` makes it
//!   the identifier of the run's first turn, so `Run.getRunId` is that turn's
//!   identifier. The Pin replays the turn in `device_context.turns` on every
//!   `Understand`, `EncryptedUnderstand` and bidirectional request of the run.
//! - `Switchboard` sets `RespondAction.setRunId(events.currentRunId())` (and
//!   the same on `NarrateAction`), and `RespondActionHandler.handleAction`
//!   records `RespondNotableEvent(runId)`, whose `run_id` property reaches
//!   Cosmos with the entry (`EventsIngest`).
//!
//! So a run's steps are saved under its run id when Cosmos sends the spoken
//! answer, and `services::events` attaches them to the entry that names the
//! same run when the Pin uploads it. Center's chat has no Pin and no stock
//! run: Cosmos records that entry itself and attaches the steps to it at once.
//!
//! The recorder sits at the transport boundary, on the turns that cross the
//! wire, so neither assistant loop changes and both are recorded the same way.
//!
//! ## How this could go wrong, and what stops it
//!
//! Written before the code, per the testing policy:
//!
//! 1. *Saved without consent.* Nothing is written unless the wearer's stock
//!    `traces` privacy setting is on, read at the moment of saving.
//! 2. *A position the wearer said not to keep.* The Pin's coordinates and the
//!    address looked up from them are left out unless the two settings that
//!    let an event keep its location are on (`services::events::store_batch`).
//! 3. *Reasoning that outlives its answer.* The store deletes it with the
//!    entry (Forget, account deletion), and drops reasoning no entry claimed
//!    within the Pin's own 14-day event retention.
//! 4. *Another wearer's data.* Every read and write is keyed by the caller's
//!    principal, and a link needs both sides in that partition.
//! 5. *A slow or failing store costing the wearer their answer.* The save is
//!    bounded by [`SAVE_LIMIT`] and its failure is only logged.
//! 6. *Unbounded rows.* A run holds at most [`MAX_STEPS`] steps and each text
//!    field is cut to a fixed size.
//! 7. *A hostile or malformed run id.* Only a short identifier in the UUID
//!    alphabet is a key. Anything else records nothing.
//! 8. *Steps from another run.* Only the newest run's parent chain is read, as
//!    `EventsSnapshot.runFromHead` does, and a turn that hangs off a turn of
//!    some other run is not this run's step.
//! 9. *A saved run that explains nothing.* Most questions are answered
//!    without a tool, and such a run is one step. The reason the model gave
//!    for the answer rides on its `Respond` turn on both transports
//!    (`engine::respond_because`, `BidiSession::finish_because`), as it
//!    already did when the model called `Respond` itself, so that step says
//!    why.

use std::collections::HashMap;
use std::pin::Pin;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use cosmos_protocol::aibus as pb;
use serde::{Deserialize, Serialize};
use tokio_stream::{Stream, StreamExt as _};
use tonic::Status;

use super::catalog;
use crate::store::{AssistantTraceLink, AssistantTraceRecord, SharedStore, SyncTime};

/// The most steps one saved run holds. A run is bounded by stock's eight
/// actions (`Switchboard.mActionLimit`), each with an observation, and one
/// answer, so this is headroom, not a normal size.
pub(crate) const MAX_STEPS: usize = 24;
/// The most of a step's stated reason that is kept.
const MAX_THOUGHT_BYTES: usize = 4 * 1024;
/// The most of an action's arguments that is kept.
const MAX_INPUT_BYTES: usize = 4 * 1024;
/// The most of an observation or answer that is kept.
const MAX_TEXT_BYTES: usize = 4 * 1024;
/// The most of an action's name that is kept.
const MAX_NAME_BYTES: usize = 64;
/// The longest a run id can be. Stock mints a 36-character UUID.
const MAX_RUN_ID_BYTES: usize = 64;

/// The longest the wearer's answer waits on this bookkeeping.
const SAVE_LIMIT: Duration = Duration::from_millis(250);

/// How long reasoning waits for its history entry. The Pin keeps an event it
/// has not uploaded for 14 days (`notable_api::delete_event` records the same
/// retention), so after that no entry can arrive to claim it.
const UNCLAIMED_WINDOW_SECONDS: i64 = 14 * 24 * 60 * 60;

/// The actions whose observation is the wearer's own position: the Pin's fix
/// (`turn::context::apply_location_privacy` scrubs the same one) and the
/// address Cosmos looks up from it.
const POSITION_ACTIONS: [&str; 2] = ["GetCurrentLocation", "reverse_geocode"];
/// The arguments a location-taking tool is given the wearer's fix in
/// (`catalog::coordinate_schema`).
const POSITION_ARGUMENTS: [&str; 2] = ["latitude", "longitude"];
/// What a saved run keeps in place of a position the wearer does not save.
const POSITION_NOT_SAVED: &str = "Your Pin's location was used. It is not saved.";
/// The other action the Pin speaks and records as an Ai Mic entry.
const NARRATE_ACTION: &str = "Narrate";

/// What one step of a run was.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum StepKind {
    /// A tool or device action the assistant chose.
    Action,
    /// What that action returned.
    Observation,
    /// The spoken answer.
    Answer,
}

/// Where a step ran: on the Pin or on the server.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum StepSource {
    Device,
    Server,
}

/// One step of a saved run, in the shape Center's live Ai Mic chat already
/// renders (`http::demo::DemoTraceStep`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct TraceStep {
    pub(crate) kind: StepKind,
    /// The action's name (`web_search`, `SetTimer`, `Respond`).
    pub(crate) name: String,
    pub(crate) source: StepSource,
    /// The assistant's stated reason for an action. Empty when it gave none.
    pub(crate) thought: String,
    /// An action's arguments, as JSON text. Empty otherwise.
    pub(crate) input: String,
    /// An observation's text, or the spoken answer. Empty for an action.
    pub(crate) text: String,
    /// Milliseconds from the start of the run to this step.
    pub(crate) elapsed_ms: u64,
}

impl TraceStep {
    /// The step a wire turn stands for, or `None` for a turn that is not one
    /// (the wearer's request, a message, an end marker).
    fn of(turn: &pb::SynapseChatTurn, elapsed_ms: u64) -> Option<Self> {
        use pb::synapse_chat_turn::Content;
        let source = |source: i32| {
            if source == pb::SynapseSource::Device as i32 {
                StepSource::Device
            } else {
                StepSource::Server
            }
        };
        match turn.content.as_ref()? {
            Content::Action(action) if action.action == catalog::RESPOND_ACTION => Some(Self {
                kind: StepKind::Answer,
                name: catalog::RESPOND_ACTION.to_owned(),
                source: source(action.source),
                thought: clipped(&action.thought, MAX_THOUGHT_BYTES),
                input: String::new(),
                text: clipped(
                    &super::turn::text::spoken_text(&action.input).unwrap_or_default(),
                    MAX_TEXT_BYTES,
                ),
                elapsed_ms,
            }),
            Content::Action(action) => Some(Self {
                kind: StepKind::Action,
                name: clipped(&action.action, MAX_NAME_BYTES),
                source: source(action.source),
                thought: clipped(&action.thought, MAX_THOUGHT_BYTES),
                input: clipped(&action.input, MAX_INPUT_BYTES),
                text: String::new(),
                elapsed_ms,
            }),
            Content::Observation(observation) => Some(Self {
                kind: StepKind::Observation,
                name: clipped(&observation.action_name, MAX_NAME_BYTES),
                source: source(observation.source),
                thought: String::new(),
                input: String::new(),
                text: clipped(&observation.observation, MAX_TEXT_BYTES),
                elapsed_ms,
            }),
            _ => None,
        }
    }

    /// Leave the wearer's own position out of this step.
    fn without_position(&mut self) {
        match self.kind {
            StepKind::Observation if POSITION_ACTIONS.contains(&self.name.as_str()) => {
                POSITION_NOT_SAVED.clone_into(&mut self.text);
            }
            StepKind::Action => {
                let Ok(serde_json::Value::Object(mut arguments)) =
                    serde_json::from_str::<serde_json::Value>(&self.input)
                else {
                    return;
                };
                let before = arguments.len();
                arguments.retain(|name, _| !POSITION_ARGUMENTS.contains(&name.as_str()));
                if arguments.len() != before {
                    self.input = serde_json::Value::Object(arguments).to_string();
                }
            }
            _ => {}
        }
    }
}

/// `text`, cut to at most `limit` bytes on a character boundary, with an
/// ellipsis where something was cut.
fn clipped(text: &str, limit: usize) -> String {
    if text.len() <= limit {
        return text.to_owned();
    }
    let mut end = limit.saturating_sub('…'.len_utf8());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &text[..end])
}

/// Infrastructure provenance attached to one saved run, for the trace inspector
/// in Center. Content-free: only operator-selected model metadata and which
/// transport carried the turn.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct TraceRunMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) transport: Option<String>,
}

impl TraceRunMeta {
    pub(crate) fn from_provenance(
        provenance: &super::llm::ModelProvenance,
        transport: &str,
    ) -> Self {
        let meaningful = |value: &str| {
            let trimmed = value.trim();
            (!trimmed.is_empty()
                && !matches!(
                    trimmed,
                    "unreported" | "unconfigured" | "none" | "provider_default"
                ))
            .then(|| clipped(trimmed, MAX_NAME_BYTES))
        };
        Self {
            provider: meaningful(&provenance.provider),
            model: meaningful(&provenance.model),
            effort: meaningful(&provenance.effort),
            transport: meaningful(transport),
        }
    }
}

/// A saved run, as stored and as the web reads it back.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct SavedTrace {
    pub(crate) steps: Vec<TraceStep>,
    /// Milliseconds from the start of the run to its answer.
    pub(crate) total_ms: u64,
    #[serde(flatten)]
    pub(crate) meta: TraceRunMeta,
}

impl SavedTrace {
    /// Read a stored trace back. `None` for text this module did not write.
    pub(crate) fn parse(stored: &str) -> Option<Self> {
        serde_json::from_str(stored).ok()
    }

    /// The names of the tools and device actions the run used, in order, each
    /// once.
    pub(crate) fn tools(&self) -> Vec<&str> {
        let mut tools: Vec<&str> = Vec::new();
        for step in &self.steps {
            if step.kind == StepKind::Action && !tools.contains(&step.name.as_str()) {
                tools.push(&step.name);
            }
        }
        tools
    }
}

/// Whether `id` can key a saved run: stock's UUID, or any other short
/// identifier in the same alphabet.
fn valid_run_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_RUN_ID_BYTES
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

/// The run a history entry names, when it is one of the two Ai Mic entry
/// types and carries a usable `run_id` (`RespondNotableEvent.RUN_ID`).
pub(crate) fn entry_run(
    record: &crate::store::NotableEventRecord,
    data: &prost_types::Struct,
) -> Option<AssistantTraceLink> {
    if !matches!(
        record.event_type.as_str(),
        "humane.respond" | "humane.respond.vision"
    ) {
        return None;
    }
    match data.fields.get("run_id")?.kind.as_ref()? {
        prost_types::value::Kind::StringValue(id) if valid_run_id(id) => Some(AssistantTraceLink {
            run_id: id.clone(),
            event_identifier: record.event_identifier.clone(),
        }),
        _ => None,
    }
}

/// The newest run's turns, oldest first, when the request replays its first
/// turn: the wearer's request, whose identifier is the run id.
///
/// The Pin replays finished runs too, for three minutes, so only the newest
/// turn's parent chain is read (`EventsSnapshot.runFromHead`). A window whose
/// newest turn already ended its run replays no live run, and neither does one
/// whose chain does not reach a request.
fn current_run(turns: &[pb::SynapseChatTurn]) -> Option<Vec<&pb::SynapseChatTurn>> {
    use pb::synapse_chat_turn::Content;

    let newest = turns.last()?;
    if super::engine::ends_its_run(newest) {
        return None;
    }
    let by_id: HashMap<&str, &pb::SynapseChatTurn> = turns
        .iter()
        .map(|turn| (turn.identifier.as_str(), turn))
        .collect();
    let mut chain = Vec::new();
    let mut cursor = Some(newest);
    // Bounded by the turn count so a malformed parent cycle cannot spin.
    for _ in 0..turns.len() {
        let turn = cursor?;
        chain.push(turn);
        if turn.parent_identifier.is_empty() {
            chain.reverse();
            return matches!(chain[0].content, Some(Content::UserRequest(_))).then_some(chain);
        }
        cursor = by_id.get(turn.parent_identifier.as_str()).copied();
    }
    None
}

/// Milliseconds from `start` to `turn`, by the clock that stamped them. Zero
/// when either has no timestamp or the clock ran backwards.
fn since(start: &pb::SynapseChatTurn, turn: &pb::SynapseChatTurn) -> u64 {
    let millis = |turn: &pb::SynapseChatTurn| {
        turn.timestamp
            .as_ref()
            .map(|at| at.seconds.saturating_mul(1_000) + i64::from(at.nanos / 1_000_000))
    };
    match (millis(start), millis(turn)) {
        (Some(start), Some(at)) => u64::try_from(at.saturating_sub(start)).unwrap_or(0),
        _ => 0,
    }
}

/// One run being recorded, for one wearer.
pub(crate) struct Recorder {
    store: SharedStore,
    account: String,
    run_id: String,
    started: Instant,
    /// How long the run had already taken when this request arrived: the
    /// earlier hops of a legacy run, by the timestamps of the replayed turns.
    offset_ms: u64,
    /// This run's turns by identifier, each with the action it is, or an
    /// empty name for any other turn.
    turns: HashMap<String, String>,
    steps: Vec<TraceStep>,
    meta: TraceRunMeta,
    done: bool,
}

impl Recorder {
    /// The recorder for a Pin's request, or `None` when there is nothing to
    /// key or keep it under: no wearer, or no stock run replayed.
    pub(crate) fn for_request(
        store: &SharedStore,
        principal: Option<&str>,
        request: &pb::SynapseUnderstandingRequest,
    ) -> Option<Self> {
        let run = current_run(&request.device_context.as_ref()?.turns)?;
        let root = run[0];
        if !valid_run_id(&root.identifier) {
            return None;
        }
        let mut recorder = Self::new(
            store.clone(),
            principal?.to_owned(),
            root.identifier.clone(),
        );
        recorder
            .turns
            .insert(root.identifier.clone(), String::new());
        recorder.offset_ms = run.last().map_or(0, |newest| since(root, newest));
        // The hops this run already took, as the Pin replays them.
        for turn in &run[1..] {
            recorder.take(turn, since(root, turn));
        }
        Some(recorder)
    }

    /// The recorder for one turn typed in Center's chat, which has no stock
    /// run. Its key is minted here and never leaves Cosmos.
    pub(crate) fn for_center_chat(store: SharedStore, account: String) -> Self {
        Self::new(store, account, uuid::Uuid::new_v4().to_string())
    }

    pub(crate) fn with_meta(mut self, meta: TraceRunMeta) -> Self {
        self.meta = meta;
        self
    }

    fn new(store: SharedStore, account: String, run_id: String) -> Self {
        Self {
            store,
            account,
            run_id,
            started: Instant::now(),
            offset_ms: 0,
            turns: HashMap::new(),
            steps: Vec::new(),
            meta: TraceRunMeta::default(),
            done: false,
        }
    }

    /// Add `turn` to the run when it is one of its steps, and return the step
    /// it became.
    fn take(&mut self, turn: &pb::SynapseChatTurn, elapsed_ms: u64) -> Option<&TraceStep> {
        // A turn that hangs off some other run's turn is not this run's: a
        // bidirectional stream can still be delivering the run a new request
        // just superseded.
        if !turn.parent_identifier.is_empty() && !self.turns.contains_key(&turn.parent_identifier) {
            return None;
        }
        let step = TraceStep::of(turn, elapsed_ms);
        if !turn.identifier.is_empty() {
            let action = step
                .as_ref()
                .filter(|step| step.kind == StepKind::Action)
                .map(|step| step.name.clone())
                .unwrap_or_default();
            self.turns.insert(turn.identifier.clone(), action);
        }
        let mut step = step?;
        if step.kind == StepKind::Observation && step.name.is_empty() {
            // The Pin does not always name the action an observation answers
            // (`TaoEventRegistrar.onObservation` records it under that
            // action's turn): take the name from the action it hangs off, or
            // else from the action before it.
            step.name = self
                .turns
                .get(&turn.parent_identifier)
                .filter(|action| !action.is_empty())
                .or_else(|| {
                    self.steps
                        .iter()
                        .rev()
                        .find(|step| step.kind == StepKind::Action)
                        .map(|step| &step.name)
                })
                .cloned()
                .unwrap_or_default();
        }
        // Replayed turns carry the Pin's clock and live ones the server's.
        if let Some(last) = self.steps.last() {
            step.elapsed_ms = step.elapsed_ms.max(last.elapsed_ms);
        }
        // The answer always fits: it is the step the entry is about.
        if self.steps.len() < MAX_STEPS - 1 || step.kind == StepKind::Answer {
            self.steps.push(step);
            return self.steps.last();
        }
        None
    }

    /// Record one turn crossing the wire. `Some` when the Pin speaks it and
    /// records an Ai Mic entry for it: the run so far is ready to save. After
    /// the answer itself, later turns are ignored.
    pub(crate) fn note(&mut self, turn: &pb::SynapseChatTurn) -> Option<PendingSave> {
        if self.done {
            return None;
        }
        let elapsed_ms = self
            .offset_ms
            .saturating_add(u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX));
        let step = self.take(turn, elapsed_ms)?;
        let answered = step.kind == StepKind::Answer;
        let narrated = step.kind == StepKind::Action && step.name == NARRATE_ACTION;
        if !answered && !narrated {
            return None;
        }
        let total_ms = step.elapsed_ms;
        // A narrated line does not end the run: what follows is saved again
        // under the same run when the answer comes.
        self.done = answered;
        Some(PendingSave {
            store: self.store.clone(),
            account: self.account.clone(),
            run_id: self.run_id.clone(),
            trace: SavedTrace {
                steps: self.steps.clone(),
                total_ms,
                meta: self.meta.clone(),
            },
        })
    }
}

/// A run ready to be written.
pub(crate) struct PendingSave {
    store: SharedStore,
    account: String,
    run_id: String,
    trace: SavedTrace,
}

impl PendingSave {
    /// Save the run if the wearer keeps reasoning, within [`SAVE_LIMIT`].
    /// `true` when it was written.
    ///
    /// Awaited before the answer is forwarded, so the entry the Pin then
    /// records always finds its reasoning already there.
    pub(crate) async fn save(self) -> bool {
        self.save_for(None).await
    }

    /// [`Self::save`], attached at once to the entry Cosmos itself recorded.
    pub(crate) async fn save_for_entry(self, event_identifier: &str) -> bool {
        self.save_for(Some(event_identifier)).await
    }

    async fn save_for(self, event_identifier: Option<&str>) -> bool {
        match tokio::time::timeout(SAVE_LIMIT, self.write(event_identifier)).await {
            Ok(Ok(written)) => written,
            Ok(Err(())) => {
                tracing::warn!("an Ai Mic run's reasoning could not be saved");
                false
            }
            Err(_) => {
                tracing::warn!("saving an Ai Mic run's reasoning took too long and was dropped");
                false
            }
        }
    }

    async fn write(mut self, event_identifier: Option<&str>) -> Result<bool, ()> {
        let privacy =
            crate::services::public_privacy::AccountPrivacy::load(&self.store, &self.account)
                .await
                .map_err(|_| ())?;
        if !privacy.traces {
            return Ok(false);
        }
        if !privacy.location_allowed || !privacy.save_event_location {
            for step in &mut self.trace.steps {
                step.without_position();
            }
        }
        let now = SyncTime::now();
        let record = AssistantTraceRecord {
            run_id: self.run_id,
            recorded: now,
            trace: serde_json::to_string(&self.trace).map_err(|_| ())?,
        };
        self.store
            .put_assistant_trace(
                &self.account,
                &record,
                SyncTime::from_parts(now.seconds() - UNCLAIMED_WINDOW_SECONDS, now.nanos()),
            )
            .await
            .map_err(|_| ())?;
        if let Some(event_identifier) = event_identifier {
            self.store
                .attach_assistant_traces(
                    &self.account,
                    &[AssistantTraceLink {
                        run_id: record.run_id,
                        event_identifier: event_identifier.to_owned(),
                    }],
                )
                .await
                .map_err(|_| ())?;
        }
        Ok(true)
    }
}

/// A stream of responses, as a gRPC handler returns it.
type Responses<T> = Pin<Box<dyn Stream<Item = Result<T, Status>> + Send>>;

/// Record a legacy run on its way to the Pin.
///
/// Every response passes through unchanged and in order. The one thing this
/// adds is the save, awaited before the spoken answer is forwarded. With no
/// recorder the responses are returned as they came.
pub(crate) fn recorded<S>(
    recorder: Option<Recorder>,
    mut responses: S,
) -> Responses<pb::SynapseUnderstandingResponse>
where
    S: Stream<Item = Result<pb::SynapseUnderstandingResponse, Status>> + Send + Unpin + 'static,
{
    use pb::synapse_understanding_response::Body;

    let Some(mut recorder) = recorder else {
        return Box::pin(responses);
    };
    Box::pin(async_stream::stream! {
        while let Some(message) = responses.next().await {
            let pending = match &message {
                Ok(pb::SynapseUnderstandingResponse {
                    body: Some(Body::Turn(turn)),
                    ..
                }) => recorder.note(turn),
                _ => None,
            };
            if let Some(pending) = pending {
                pending.save().await;
            }
            yield message;
        }
    })
}

/// The recorder of a bidirectional session, shared by its two directions: the
/// Pin's requests and observations going in, the assistant's turns going out.
///
/// A session serves one run at a time and a new request starts a new one, so
/// one slot is enough. The lock is never held across an await.
#[derive(Clone)]
pub(crate) struct SessionRecorder {
    store: SharedStore,
    principal: Option<String>,
    meta: TraceRunMeta,
    current: Arc<Mutex<Option<Recorder>>>,
}

impl SessionRecorder {
    pub(crate) fn new(store: SharedStore, principal: Option<String>) -> Self {
        Self {
            store,
            principal,
            meta: TraceRunMeta::default(),
            current: Arc::default(),
        }
    }

    pub(crate) fn with_meta(mut self, meta: TraceRunMeta) -> Self {
        self.meta = meta;
        self
    }

    fn with_current<T>(&self, act: impl FnOnce(&mut Option<Recorder>) -> T) -> T {
        act(&mut self.current.lock().unwrap_or_else(PoisonError::into_inner))
    }

    /// One message from the Pin: a request starts a run, replacing the one it
    /// supersedes, and an observation is a step of the run in flight.
    fn note_inbound(&self, message: &pb::StreamingUnderstandRequest) {
        use pb::streaming_understand_request::Content;
        match message.content.as_ref() {
            Some(Content::UnderstandingRequest(request)) => {
                let recorder =
                    Recorder::for_request(&self.store, self.principal.as_deref(), request)
                        .map(|recorder| recorder.with_meta(self.meta.clone()));
                self.with_current(|current| *current = recorder);
            }
            Some(Content::Observation(turn)) => {
                self.with_current(|current| {
                    if let Some(recorder) = current.as_mut() {
                        recorder.note(turn);
                    }
                });
            }
            _ => {}
        }
    }

    /// One event on its way to the Pin: the run to save first, when the Pin
    /// speaks it.
    fn note_outbound(&self, message: &pb::StreamingUnderstandResponse) -> Option<PendingSave> {
        use pb::streaming_understand_response::Content;
        let Some(Content::IntermediateEvent(pb::IntermediateEvent {
            event: Some(turn), ..
        })) = message.content.as_ref()
        else {
            return None;
        };
        self.with_current(|current| current.as_mut()?.note(turn))
    }

    /// The Pin's messages, unchanged, noted as the session reads them.
    pub(crate) fn inbound<S>(
        &self,
        requests: S,
    ) -> impl Stream<Item = Result<pb::StreamingUnderstandRequest, Status>> + Send + 'static
    where
        S: Stream<Item = Result<pb::StreamingUnderstandRequest, Status>> + Send + 'static,
    {
        let session = self.clone();
        requests.map(move |message| {
            if let Ok(message) = &message {
                session.note_inbound(message);
            }
            message
        })
    }

    /// The session's events, unchanged and in order, with the save awaited
    /// before a spoken answer is forwarded.
    pub(crate) fn outbound<S>(self, mut responses: S) -> Responses<pb::StreamingUnderstandResponse>
    where
        S: Stream<Item = Result<pb::StreamingUnderstandResponse, Status>> + Send + Unpin + 'static,
    {
        Box::pin(async_stream::stream! {
            while let Some(message) = responses.next().await {
                let pending = message
                    .as_ref()
                    .ok()
                    .and_then(|message| self.note_outbound(message));
                if let Some(pending) = pending {
                    pending.save().await;
                }
                yield message;
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{AccountBlobKind, MemoryStore, NotableEventRecord};
    use pb::synapse_chat_turn::Content;

    const WEARER: &str = "U:wearer";
    const RUN: &str = "6f1d2c3a-0b1c-4d5e-8f90-123456789abc";
    const LOCATION_ACTION: &str = "GetCurrentLocation";
    const KEEPS_REASONING: &[(&str, &str)] = &[("traces", "on")];
    const KEEPS_REASONING_AND_POSITION: &[(&str, &str)] = &[
        ("traces", "on"),
        ("location", "on"),
        ("save_event_location", "on"),
    ];

    fn turn(id: &str, parent: &str, seconds: i64, content: Content) -> pb::SynapseChatTurn {
        pb::SynapseChatTurn {
            identifier: id.to_owned(),
            parent_identifier: parent.to_owned(),
            timestamp: Some(prost_types::Timestamp { seconds, nanos: 0 }),
            content: Some(content),
            ..Default::default()
        }
    }

    fn asked(id: &str, seconds: i64) -> pb::SynapseChatTurn {
        turn(
            id,
            "",
            seconds,
            Content::UserRequest(pb::SynapseUserRequestContent {
                request: "what is the weather".to_owned(),
                ..Default::default()
            }),
        )
    }

    fn action(name: &str, thought: &str, input: &str) -> Content {
        Content::Action(pb::SynapseActionContent {
            thought: thought.to_owned(),
            action: name.to_owned(),
            input: input.to_owned(),
            source: pb::SynapseSource::Server as i32,
            ..Default::default()
        })
    }

    fn device_action(name: &str) -> Content {
        Content::Action(pb::SynapseActionContent {
            action: name.to_owned(),
            input: "{}".to_owned(),
            source: pb::SynapseSource::Device as i32,
            ..Default::default()
        })
    }

    fn observation(name: &str, text: &str, source: pb::SynapseSource) -> Content {
        Content::Observation(pb::SynapseObservationContent {
            observation: text.to_owned(),
            action_name: name.to_owned(),
            source: source as i32,
            ..Default::default()
        })
    }

    fn respond(answer: &str) -> Content {
        action(catalog::RESPOND_ACTION, "", &catalog::respond_input(answer))
    }

    fn request(turns: Vec<pb::SynapseChatTurn>) -> pb::SynapseUnderstandingRequest {
        pb::SynapseUnderstandingRequest {
            device_context: Some(pb::SynapseDeviceContext {
                turns,
                ..Default::default()
            }),
            ..Default::default()
        }
    }

    /// A store whose wearer has saved exactly these privacy settings.
    async fn store_with(settings: &[(&str, &str)]) -> SharedStore {
        use prost::Message as _;
        let store: SharedStore = Arc::new(MemoryStore::default());
        let saved = cosmos_protocol::privacy::grpc::r#pub::GetSettingsResponse {
            settings: settings
                .iter()
                .map(
                    |(name, value)| cosmos_protocol::privacy::grpc::common::PrivacySettingInfo {
                        name: (*name).to_owned(),
                        value: (*value).to_owned(),
                        ..Default::default()
                    },
                )
                .collect(),
        };
        store
            .put_account_blob(
                WEARER,
                AccountBlobKind::PrivacySettings,
                &saved.encode_to_vec(),
            )
            .await
            .unwrap();
        store
    }

    fn recorder(store: &SharedStore, turns: Vec<pb::SynapseChatTurn>) -> Recorder {
        Recorder::for_request(store, Some(WEARER), &request(turns)).expect("a replayed stock run")
    }

    /// The Pin's upload of the entry the run produced, then what My Data reads.
    async fn entry_reasoning(store: &SharedStore, run_id: &str) -> Option<SavedTrace> {
        reasoning_of(store, run_id, "entry").await
    }

    async fn reasoning_of(store: &SharedStore, run_id: &str, entry: &str) -> Option<SavedTrace> {
        store
            .ingest_events(
                WEARER,
                &[NotableEventRecord {
                    event_identifier: entry.to_owned(),
                    originator_identifier: "humane.experience.answers".to_owned(),
                    creation_time: None,
                    event_type: "humane.respond".to_owned(),
                    event_data: None,
                    encrypted_event_data: None,
                    encrypted_location: None,
                    device_is_locked: false,
                    ingested: SyncTime::now(),
                    indexed_text: None,
                }],
            )
            .await
            .unwrap();
        store
            .attach_assistant_traces(
                WEARER,
                &[AssistantTraceLink {
                    run_id: run_id.to_owned(),
                    event_identifier: entry.to_owned(),
                }],
            )
            .await
            .unwrap();
        store
            .assistant_traces(WEARER, &[entry.to_owned()])
            .await
            .unwrap()
            .get(entry)
            .and_then(|stored| SavedTrace::parse(stored))
    }

    #[tokio::test]
    async fn a_run_is_saved_under_its_stock_run_id_when_the_wearer_keeps_reasoning() {
        let store = store_with(KEEPS_REASONING).await;
        let mut recorder = recorder(&store, vec![asked(RUN, 100)]);
        assert!(
            recorder
                .note(&turn(
                    "a",
                    RUN,
                    0,
                    action("web_search", "Look it up", "{\"query\":\"weather\"}")
                ))
                .is_none()
        );
        assert!(
            recorder
                .note(&turn(
                    "o",
                    "a",
                    0,
                    observation("web_search", "Sunny, 21°C", pb::SynapseSource::Server)
                ))
                .is_none()
        );
        let pending = recorder
            .note(&turn("r", "o", 0, respond("Sunny.")))
            .expect("the spoken answer completes the run");
        assert!(pending.save().await);
        assert!(
            recorder
                .note(&turn(
                    "late",
                    "r",
                    0,
                    observation(catalog::RESPOND_ACTION, "done", pb::SynapseSource::Device)
                ))
                .is_none(),
            "what follows the answer is not part of the run's reasoning"
        );

        let saved = entry_reasoning(&store, RUN).await.expect("saved reasoning");
        assert_eq!(saved.tools(), vec!["web_search"]);
        let kinds: Vec<StepKind> = saved.steps.iter().map(|step| step.kind).collect();
        assert_eq!(
            kinds,
            vec![StepKind::Action, StepKind::Observation, StepKind::Answer]
        );
        assert_eq!(saved.steps[0].thought, "Look it up");
        assert_eq!(saved.steps[0].input, "{\"query\":\"weather\"}");
        assert_eq!(saved.steps[1].text, "Sunny, 21°C");
        assert_eq!(saved.steps[2].text, "Sunny.");
        assert_eq!(saved.total_ms, saved.steps[2].elapsed_ms);
    }

    #[tokio::test]
    async fn nothing_is_saved_unless_the_wearer_keeps_reasoning() {
        for settings in [&[][..], &[("traces", "off")][..]] {
            let store = store_with(settings).await;
            let pending = recorder(&store, vec![asked(RUN, 100)])
                .note(&turn("r", RUN, 0, respond("Four.")))
                .unwrap();
            assert!(!pending.save().await);
            assert!(entry_reasoning(&store, RUN).await.is_none());
        }
    }

    #[tokio::test]
    async fn an_answer_with_no_tool_is_saved_as_its_one_step() {
        let store = store_with(KEEPS_REASONING).await;
        let pending = recorder(&store, vec![asked(RUN, 100)])
            .note(&turn("r", RUN, 0, respond("Four.")))
            .unwrap();
        assert!(pending.save().await);
        let saved = entry_reasoning(&store, RUN).await.unwrap();
        assert!(saved.tools().is_empty());
        assert_eq!(saved.steps.len(), 1);
        assert_eq!(saved.steps[0].text, "Four.");
    }

    #[tokio::test]
    async fn a_legacy_runs_earlier_hops_come_from_the_pins_own_replay() {
        let store = store_with(KEEPS_REASONING_AND_POSITION).await;
        // An older, finished run stays in the window and must not leak in.
        let turns = vec![
            asked("older-run", 10),
            turn("older-a", "older-run", 11, action("wikipedia", "Old", "{}")),
            turn("older-r", "older-a", 12, respond("Old.")),
            asked(RUN, 100),
            turn("loc", RUN, 101, device_action(LOCATION_ACTION)),
            // The Pin records an observation under its action, unnamed.
            turn(
                "loc-o",
                "loc",
                103,
                observation("", "55.67, 12.56", pb::SynapseSource::Device),
            ),
        ];
        let mut recorder = recorder(&store, turns);
        let pending = recorder
            .note(&turn("r", "loc-o", 0, respond("It is sunny here.")))
            .unwrap();
        assert!(pending.save().await);

        let saved = entry_reasoning(&store, RUN).await.unwrap();
        assert_eq!(saved.tools(), vec![LOCATION_ACTION]);
        assert_eq!(saved.steps.len(), 3);
        assert_eq!(saved.steps[0].source, StepSource::Device);
        assert_eq!(saved.steps[0].elapsed_ms, 1_000);
        assert_eq!(saved.steps[1].name, LOCATION_ACTION);
        assert_eq!(saved.steps[1].text, "55.67, 12.56");
        assert_eq!(saved.steps[1].elapsed_ms, 3_000);
        assert!(
            saved.steps[2].elapsed_ms >= 3_000,
            "this hop continues the run's clock"
        );
    }

    #[tokio::test]
    async fn the_wearers_position_is_kept_only_when_activity_location_is() {
        for settings in [
            &[("traces", "on"), ("location", "on")][..],
            &[
                ("traces", "on"),
                ("save_event_location", "on"),
                ("location", "off"),
            ][..],
        ] {
            let store = store_with(settings).await;
            let mut recorder = recorder(&store, vec![asked(RUN, 100)]);
            recorder.note(&turn("loc", RUN, 0, device_action(LOCATION_ACTION)));
            // Unnamed, as the Pin can send it: still the position.
            recorder.note(&turn(
                "loc-o",
                "loc",
                0,
                observation("", "55.6761, 12.5683", pb::SynapseSource::Device),
            ));
            recorder.note(&turn(
                "w",
                "loc-o",
                0,
                action(
                    "weather",
                    "Check the sky",
                    r#"{"latitude":55.6761,"longitude":12.5683,"place":""}"#,
                ),
            ));
            recorder.note(&turn(
                "w-o",
                "w",
                0,
                observation("weather", "Sunny, 21°C", pb::SynapseSource::Server),
            ));
            recorder.note(&turn("g", "w-o", 0, action("reverse_geocode", "", "{}")));
            recorder.note(&turn(
                "g-o",
                "g",
                0,
                observation(
                    "reverse_geocode",
                    "Vesterbrogade 1, Copenhagen",
                    pb::SynapseSource::Server,
                ),
            ));
            let pending = recorder
                .note(&turn("r", "g-o", 0, respond("Sunny.")))
                .unwrap();
            assert!(pending.save().await);

            let saved = entry_reasoning(&store, RUN).await.unwrap();
            assert_eq!(saved.steps[1].text, POSITION_NOT_SAVED);
            assert_eq!(saved.steps[2].input, r#"{"place":""}"#);
            assert_eq!(saved.steps[2].thought, "Check the sky");
            assert_eq!(saved.steps[3].text, "Sunny, 21°C");
            assert_eq!(saved.steps[5].text, POSITION_NOT_SAVED);
            let stored = serde_json::to_string(&saved).unwrap();
            for position in ["55.6761", "12.5683", "Vesterbrogade"] {
                assert!(!stored.contains(position), "{position} was saved");
            }
        }
    }

    #[tokio::test]
    async fn a_request_that_replays_no_stock_run_records_nothing() {
        let store = store_with(KEEPS_REASONING).await;
        let none = |request: &pb::SynapseUnderstandingRequest| {
            Recorder::for_request(&store, Some(WEARER), request).is_none()
        };
        // No device context, an empty window, a window that ends in a finished
        // run, and a chain that never reaches a request.
        assert!(none(&pb::SynapseUnderstandingRequest::default()));
        assert!(none(&request(Vec::new())));
        assert!(none(&request(vec![
            asked(RUN, 1),
            turn("r", RUN, 2, respond("Done.")),
        ])));
        assert!(none(&request(vec![turn(
            "a",
            "missing",
            1,
            action("web_search", "", "{}")
        )])));
        // An identifier no Pin mints is not a key.
        for id in [
            "",
            "has space",
            "../../etc",
            &"x".repeat(MAX_RUN_ID_BYTES + 1),
        ] {
            assert!(none(&request(vec![asked(id, 1)])), "{id:?} is not a run id");
        }
        // And with no wearer there is no one to keep it for.
        assert!(Recorder::for_request(&store, None, &request(vec![asked(RUN, 1)])).is_none());
    }

    #[test]
    fn a_saved_run_is_bounded_in_steps_and_text() {
        let store: SharedStore = Arc::new(MemoryStore::default());
        let mut recorder = recorder(&store, vec![asked(RUN, 100)]);
        let long = "é".repeat(MAX_TEXT_BYTES);
        for step in 0..MAX_STEPS * 2 {
            recorder.note(&turn(
                &format!("a{step}"),
                RUN,
                0,
                action("web_search", &long, &long),
            ));
            recorder.note(&turn(
                &format!("o{step}"),
                RUN,
                0,
                observation("web_search", &long, pb::SynapseSource::Server),
            ));
        }
        let pending = recorder.note(&turn("r", RUN, 0, respond(&long))).unwrap();
        let steps = &pending.trace.steps;
        assert_eq!(steps.len(), MAX_STEPS);
        assert_eq!(steps.last().unwrap().kind, StepKind::Answer);
        for step in steps {
            assert!(step.thought.len() <= MAX_THOUGHT_BYTES);
            assert!(step.input.len() <= MAX_INPUT_BYTES);
            assert!(step.text.len() <= MAX_TEXT_BYTES);
        }
        assert!(steps[0].thought.ends_with('…'));
    }

    #[tokio::test]
    async fn a_narrated_line_saves_the_run_so_far_and_the_answer_completes_it() {
        let store = store_with(KEEPS_REASONING).await;
        let mut recorder = recorder(&store, vec![asked(RUN, 100)]);
        let narrated = recorder
            .note(&turn(
                "n",
                RUN,
                0,
                Content::Action(pb::SynapseActionContent {
                    action: NARRATE_ACTION.to_owned(),
                    input: r#"{"Narration":"One moment."}"#.to_owned(),
                    source: pb::SynapseSource::Device as i32,
                    ..Default::default()
                }),
            ))
            .expect("the Pin records an entry for a narrated line");
        assert!(narrated.save().await);
        assert_eq!(entry_reasoning(&store, RUN).await.unwrap().steps.len(), 1);

        let answered = recorder.note(&turn("r", "n", 0, respond("Done."))).unwrap();
        assert!(answered.save().await);
        let saved = entry_reasoning(&store, RUN).await.unwrap();
        assert_eq!(saved.steps.len(), 2, "the same run, saved again in full");
        assert_eq!(saved.steps[1].kind, StepKind::Answer);
    }

    #[tokio::test]
    async fn center_chat_reasoning_attaches_to_the_entry_cosmos_recorded() {
        let store = store_with(KEEPS_REASONING).await;
        let mut recorder = Recorder::for_center_chat(store.clone(), WEARER.to_owned());
        // The engine roots a run with no device context on its first turn.
        recorder.note(&turn("a", "", 0, action("wikipedia", "Check", "{}")));
        let pending = recorder
            .note(&turn("r", "a", 0, respond("An answer.")))
            .unwrap();
        // Cosmos records the entry first, then attaches the reasoning to it.
        assert!(entry_reasoning(&store, "no-such-run").await.is_none());
        assert!(pending.save_for_entry("entry").await);
        let saved = store
            .assistant_traces(WEARER, &["entry".to_owned()])
            .await
            .unwrap();
        assert_eq!(
            SavedTrace::parse(&saved["entry"]).unwrap().tools(),
            vec!["wikipedia"]
        );
    }

    #[tokio::test]
    async fn a_legacy_stream_reaches_the_pin_unchanged_with_the_save_before_the_answer() {
        use pb::synapse_understanding_response::Body;
        let store = store_with(KEEPS_REASONING).await;
        let message = |turn: pb::SynapseChatTurn| pb::SynapseUnderstandingResponse {
            body: Some(Body::Turn(turn)),
            ..Default::default()
        };
        let sent = vec![
            message(turn("a", RUN, 0, action("web_search", "Look", "{}"))),
            message(turn(
                "o",
                "a",
                0,
                observation("web_search", "Result", pb::SynapseSource::Server),
            )),
            message(turn("r", "o", 0, respond("Answer."))),
        ];
        let mut out = recorded(
            Recorder::for_request(&store, Some(WEARER), &request(vec![asked(RUN, 100)])),
            tokio_stream::iter(sent.clone().into_iter().map(Ok)),
        );
        let mut received = Vec::new();
        while let Some(message) = out.next().await {
            let message = message.unwrap();
            if message == sent[2] {
                // The answer has only now reached the Pin's side, and the
                // reasoning is already stored for the entry it will record.
                assert!(entry_reasoning(&store, RUN).await.is_some());
            }
            received.push(message);
        }
        assert_eq!(received, sent);
    }

    #[tokio::test]
    async fn a_bidirectional_session_records_each_run_across_both_directions() {
        use pb::streaming_understand_request::Content as In;
        use pb::streaming_understand_response::Content as Out;
        const NEXT_RUN: &str = "0a0b0c0d-1111-4222-8333-444455556666";

        let store = store_with(KEEPS_REASONING_AND_POSITION).await;
        let session = SessionRecorder::new(store.clone(), Some(WEARER.to_owned()));
        let from_pin = |content: In| {
            Ok(pb::StreamingUnderstandRequest {
                content: Some(content),
            })
        };
        let to_pin = |turn: pb::SynapseChatTurn| {
            Ok(pb::StreamingUnderstandResponse {
                content: Some(Out::IntermediateEvent(pb::IntermediateEvent {
                    event: Some(turn),
                    agent: String::new(),
                    requires_response: true,
                })),
            })
        };

        // The Pin asks, answers the location step, then asks again while the
        // first run's last turn is still on its way out.
        let mut inbound = Box::pin(session.inbound(tokio_stream::iter(vec![
            from_pin(In::UnderstandingRequest(request(vec![asked(RUN, 100)]))),
            from_pin(In::Observation(turn(
                "loc-o",
                "loc",
                0,
                observation(LOCATION_ACTION, "55.67, 12.56", pb::SynapseSource::Device),
            ))),
            from_pin(In::UnderstandingRequest(request(vec![asked(
                NEXT_RUN, 200,
            )]))),
        ])));
        let (events, rx) = tokio::sync::mpsc::channel(8);
        let mut outbound = session
            .clone()
            .outbound(tokio_stream::wrappers::ReceiverStream::new(rx));

        inbound.next().await.unwrap().unwrap();
        events
            .send(to_pin(turn("loc", RUN, 0, device_action(LOCATION_ACTION))))
            .await
            .unwrap();
        outbound.next().await.unwrap().unwrap();
        inbound.next().await.unwrap().unwrap();
        events
            .send(to_pin(turn("r", "loc-o", 0, respond("Sunny here."))))
            .await
            .unwrap();
        outbound.next().await.unwrap().unwrap();

        let saved = entry_reasoning(&store, RUN).await.unwrap();
        assert_eq!(saved.tools(), vec![LOCATION_ACTION]);
        assert_eq!(saved.steps.len(), 3);
        assert_eq!(saved.steps[1].text, "55.67, 12.56");

        // The next request supersedes a run whose last turn is still queued:
        // that turn is not a step of the new run.
        events
            .send(to_pin(turn("stale", "r", 0, respond("Left over."))))
            .await
            .unwrap();
        inbound.next().await.unwrap().unwrap();
        outbound.next().await.unwrap().unwrap();
        events
            .send(to_pin(turn("r2", NEXT_RUN, 0, respond("Next answer."))))
            .await
            .unwrap();
        outbound.next().await.unwrap().unwrap();
        let saved = reasoning_of(&store, NEXT_RUN, "next-entry").await.unwrap();
        assert_eq!(saved.steps.len(), 1);
        assert_eq!(saved.steps[0].text, "Next answer.");

        // A session with no wearer records nothing and passes everything on.
        let nobody = SessionRecorder::new(store.clone(), None);
        let mut inbound = Box::pin(nobody.inbound(tokio_stream::iter(vec![from_pin(
            In::UnderstandingRequest(request(vec![asked(RUN, 1)])),
        )])));
        assert!(inbound.next().await.unwrap().is_ok());
        assert!(
            nobody
                .note_outbound(&to_pin(turn("r", RUN, 0, respond("Unkept."))).unwrap())
                .is_none()
        );
    }

    #[test]
    fn only_an_ai_mic_entry_with_a_stock_run_id_names_a_run() {
        let entry = |event_type: &str| NotableEventRecord {
            event_identifier: "entry".to_owned(),
            originator_identifier: "humane.experience.answers".to_owned(),
            creation_time: None,
            event_type: event_type.to_owned(),
            event_data: None,
            encrypted_event_data: None,
            encrypted_location: None,
            device_is_locked: false,
            ingested: SyncTime::now(),
            indexed_text: None,
        };
        let data = |id: &str| prost_types::Struct {
            fields: [(
                "run_id".to_owned(),
                prost_types::Value {
                    kind: Some(prost_types::value::Kind::StringValue(id.to_owned())),
                },
            )]
            .into_iter()
            .collect(),
        };
        for event_type in ["humane.respond", "humane.respond.vision"] {
            assert_eq!(
                entry_run(&entry(event_type), &data(RUN)),
                Some(AssistantTraceLink {
                    run_id: RUN.to_owned(),
                    event_identifier: "entry".to_owned(),
                })
            );
        }
        assert!(entry_run(&entry("humane.playMusicTrack"), &data(RUN)).is_none());
        assert!(entry_run(&entry("humane.respond"), &data("")).is_none());
        assert!(entry_run(&entry("humane.respond"), &data("not a run id")).is_none());
        assert!(entry_run(&entry("humane.respond"), &prost_types::Struct::default()).is_none());
    }
}
