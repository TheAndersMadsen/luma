//! End to end: what a wearer sees in My Data for an answer their Pin spoke.
//!
//! The Pin's run goes through the real `Understand` handlers with a scripted
//! model, the Pin's own upload of the entry goes through the `EventsIngest`
//! batch path, and every read goes through the humane.center routes. Fixtures
//! are synthetic, not recordings.

use std::sync::Arc;

use axum::http::{Method, StatusCode};
use cosmos_protocol::aibus as pb;
use cosmos_protocol::events as events_pb;
use pb::ai_bus_service_server::AiBusService;
use prost::Message as _;
use serde_json::Value;
use tokio_stream::StreamExt as _;

use super::privacy_tests::{caller, service, set_privacy};
use crate::assistant::llm::{ChatResponse, MockChatModel, ToolCall};
use crate::services::events::store_batch;
use crate::store::{MemoryStore, SharedStore};
use crate::web_api::test_support::{
    EDGE_TOKEN, bearer_header, edge_subjects, fresh_keys, internet_facing, send, test_verifier,
};
use crate::web_api::{ApiState, DEMO_PRINCIPAL};

const SUB: &str = "alice";
const WEARER: &str = "U:alice";
const RUN: &str = "3c0f1b52-6d0e-4a55-9e0b-7f1f2a9c4d10";
const ASKED: &str = "Do I have anything saved about the dentist?";
const ANSWER: &str = "Nothing is saved about the dentist.";
const REASON: &str = "Nothing needs looking up for this.";
const AI_MIC: &str = "/notable-events/mydata?domain=AI_MIC";

/// The request a stock Pin sends for a fresh run: its first turn, whose
/// identifier is the run id (`LocalChatTurnService.dispatchObservation`).
fn pin_request(run_id: &str) -> pb::SynapseUnderstandingRequest {
    pb::SynapseUnderstandingRequest {
        device_context: Some(pb::SynapseDeviceContext {
            turns: vec![pb::SynapseChatTurn {
                user: pb::SynapseUser::User as i32,
                identifier: run_id.to_owned(),
                content: Some(pb::synapse_chat_turn::Content::UserRequest(
                    pb::SynapseUserRequestContent {
                        request: ASKED.to_owned(),
                        ..Default::default()
                    },
                )),
                ..Default::default()
            }],
            ..Default::default()
        }),
        ..Default::default()
    }
}

/// A model that looks in the wearer's saved notes, then answers.
fn looks_then_answers() -> Arc<MockChatModel> {
    Arc::new(MockChatModel::new(vec![
        ChatResponse {
            content: None,
            thought: "Check the saved notes first.".to_owned(),
            tool_call: Some(ToolCall {
                name: "recall_memory".to_owned(),
                arguments: r#"{"query":"dentist"}"#.to_owned(),
            }),
            extra_tool_calls: Vec::new(),
        },
        ChatResponse {
            content: Some(ANSWER.to_owned()),
            ..Default::default()
        },
    ]))
}

/// The entry `RespondActionHandler.handleAction` records for the answer
/// (`RespondNotableEvent`: `request`, `response`, `run_id`), as the Pin
/// uploads it.
fn respond_entry(id: &str, run_id: &str) -> events_pb::IngestBatchRequest {
    let text = |value: &str| prost_types::Value {
        kind: Some(prost_types::value::Kind::StringValue(value.to_owned())),
    };
    events_pb::IngestBatchRequest {
        events: vec![events_pb::NotableEvent {
            event_identifier: Some(events_pb::Uuid {
                value: id.to_owned(),
            }),
            originator_identifier: "humane.experience.answers".to_owned(),
            creation_time: Some(prost_types::Timestamp {
                seconds: 1_760_000_000,
                nanos: 0,
            }),
            event_type: "humane.respond".to_owned(),
            event_data: Some(prost_types::Struct {
                fields: [
                    ("request".to_owned(), text(ASKED)),
                    ("response".to_owned(), text(ANSWER)),
                    ("run_id".to_owned(), text(run_id)),
                ]
                .into_iter()
                .collect(),
            }),
            encrypted_event_data: None,
            encrypted_location: None,
            device_is_locked: false,
        }],
    }
}

/// The sentence a `Respond` action's input tells the Pin to speak.
fn spoken_in(input: &str) -> Option<String> {
    serde_json::from_str::<Value>(input)
        .ok()?
        .get(crate::assistant::catalog::RESPOND_FIELD)?
        .as_str()
        .map(str::to_owned)
}

fn center(store: &SharedStore) -> axum::Router {
    crate::web_api::router(ApiState::for_tests(
        store.clone(),
        fresh_keys(),
        DEMO_PRINCIPAL,
        internet_facing(),
        Some(test_verifier()),
        None,
    ))
}

fn wearer() -> Vec<(&'static str, String)> {
    vec![bearer_header(SUB)]
}

async fn get(
    app: &axum::Router,
    uri: &str,
    headers: &[(&'static str, String)],
) -> (StatusCode, Value) {
    send(app, Method::GET, uri, headers, None).await
}

/// A model that answers from what it knows, and says why.
fn answers_directly() -> Arc<MockChatModel> {
    Arc::new(MockChatModel::new(vec![ChatResponse {
        content: Some(ANSWER.to_owned()),
        thought: REASON.to_owned(),
        ..Default::default()
    }]))
}

/// [`sealed_run_with`] the model that looks in the wearer's notes first.
async fn sealed_run(store: &SharedStore, run_id: &str) -> String {
    sealed_run_with(store, run_id, looks_then_answers()).await
}

/// One run on the transport a stock Pin speaks: the request sealed under its
/// channel key, every response sealed back. Returns the spoken answer.
async fn sealed_run_with(store: &SharedStore, run_id: &str, model: Arc<MockChatModel>) -> String {
    const KID: &str = "trace-channel-kid";
    let keys: crate::keymaterial::SharedKeyMaterial = Default::default();
    keys.insert(KID.to_owned(), [7u8; cosmos_crypto::AES_KEY_LEN])
        .expect("channel key");
    let mut svc = service(store.clone(), model);
    svc.keys = keys.clone();
    let sealed = keys
        .seal(KID, &pin_request(run_id).encode_to_vec(), b"")
        .expect("seal the request");
    let mut responses = svc
        .encrypted_understand(caller(
            pb::EncryptedSynapseUnderstandingRequest {
                request: Some(cosmos_protocol::common::encryption::EncryptedData {
                    encryption_information: Some(
                        cosmos_protocol::common::encryption::EncryptionInformation {
                            kid: sealed.kid.clone(),
                        },
                    ),
                    data: sealed.data,
                }),
                location: None,
            },
            WEARER,
        ))
        .await
        .expect("encrypted stream")
        .into_inner();
    let mut spoken = String::new();
    while let Some(message) = responses.next().await {
        let envelope = message.expect("a sealed response").response.expect("body");
        let opened = keys
            .open(&cosmos_crypto::EncryptedData {
                data: envelope.data,
                kid: envelope
                    .encryption_information
                    .map(|information| information.kid)
                    .unwrap_or_default(),
            })
            .expect("sealed under the channel key");
        let response = pb::SynapseUnderstandingResponse::decode(opened.as_slice()).expect("turn");
        if let Some(pb::synapse_understanding_response::Body::Turn(turn)) = response.body
            && let Some(pb::synapse_chat_turn::Content::Action(action)) = turn.content
            && action.action == crate::assistant::catalog::RESPOND_ACTION
        {
            spoken = spoken_in(&action.input).unwrap_or_default();
        }
    }
    spoken
}

#[tokio::test]
async fn a_spoken_answer_shows_how_it_was_reached_in_my_data() {
    let store: SharedStore = Arc::new(MemoryStore::default());
    let keys = fresh_keys();
    let app = center(&store);
    set_privacy(&store, WEARER, "traces", true).await;

    // The wearer asks their Pin, and hears the answer.
    assert_eq!(sealed_run(&store, RUN).await, ANSWER);
    // The Pin then uploads the entry it recorded for that answer.
    store_batch(&store, &keys, WEARER, respond_entry("entry-1", RUN))
        .await
        .expect("the entry is stored");

    // My Data lists the answer with an outline of how it was reached.
    let (status, page) = get(&app, AI_MIC, &wearer()).await;
    assert_eq!(status, StatusCode::OK);
    let row = &page["content"][0];
    assert_eq!(row["uuid"], "entry-1");
    assert_eq!(row["data"]["eventData"]["response"], ANSWER);
    assert_eq!(row["data"]["trace"]["steps"], 3);
    assert_eq!(
        row["data"]["trace"]["tools"],
        serde_json::json!(["recall_memory"])
    );
    assert!(row["data"]["trace"]["totalMs"].is_u64());

    // Opening it shows every step, in the live chat's shape.
    let trace_uri = "/notable-events/event/entry-1/trace";
    let (status, trace) = get(&app, trace_uri, &wearer()).await;
    assert_eq!(status, StatusCode::OK);
    let steps = trace["steps"].as_array().expect("steps");
    let kinds: Vec<&str> = steps
        .iter()
        .map(|step| step["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["action", "observation", "answer"]);
    assert_eq!(steps[0]["name"], "recall_memory");
    assert_eq!(steps[0]["source"], "server");
    assert_eq!(steps[0]["thought"], "Check the saved notes first.");
    assert_eq!(steps[0]["input"], r#"{"query":"dentist"}"#);
    assert_eq!(steps[1]["name"], "recall_memory");
    assert!(!steps[1]["text"].as_str().unwrap().is_empty());
    assert_eq!(steps[2]["text"], ANSWER);
    assert_eq!(trace["total_ms"], row["data"]["trace"]["totalMs"]);
    assert_eq!(trace["model"], "scripted");
    assert_eq!(trace["provider"], "test");
    assert_eq!(trace["transport"], "pin");

    // It is the wearer's alone: not another account's, and not the device
    // plane's, whose rows stay sealed and carry no outline.
    let (status, _) = get(&app, trace_uri, &[bearer_header("mallory")]).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let [xfcc, ..] = edge_subjects(SUB);
    let pin = [
        (crate::config::EDGE_PRINCIPAL_HEADER, xfcc),
        (crate::config::EDGE_TOKEN_HEADER, EDGE_TOKEN.to_owned()),
    ];
    let (status, _) = get(&app, trace_uri, &pin).await;
    assert!(
        matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN),
        "{status}"
    );
    let (_, sealed) = get(&app, AI_MIC, &pin).await;
    assert_eq!(sealed["content"][0]["data"]["sealed"], true);
    assert!(sealed["content"][0]["data"].get("trace").is_none());

    // Forget erases the reasoning with the answer, and the Pin sending the
    // entry again does not bring it back.
    let (_, forgotten) = send(
        &app,
        Method::DELETE,
        "/notable-events/event/entry-1",
        &wearer(),
        None,
    )
    .await;
    assert_eq!(forgotten["deleted"], true);
    assert_eq!(
        get(&app, trace_uri, &wearer()).await.0,
        StatusCode::NOT_FOUND
    );
    store_batch(&store, &keys, WEARER, respond_entry("entry-1", RUN))
        .await
        .expect("the re-sent entry is stored");
    let (_, page) = get(&app, AI_MIC, &wearer()).await;
    assert_eq!(page["content"][0]["uuid"], "entry-1");
    assert!(page["content"][0]["data"].get("trace").is_none());
    assert_eq!(
        get(&app, trace_uri, &wearer()).await.0,
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn nothing_is_kept_until_the_wearer_turns_it_on() {
    let store: SharedStore = Arc::new(MemoryStore::default());
    let keys = fresh_keys();
    let app = center(&store);

    // The default: the answer is spoken and listed, with no reasoning kept.
    assert_eq!(sealed_run(&store, RUN).await, ANSWER);
    store_batch(&store, &keys, WEARER, respond_entry("entry-1", RUN))
        .await
        .unwrap();
    let (_, page) = get(&app, AI_MIC, &wearer()).await;
    assert_eq!(page["content"][0]["data"]["eventData"]["response"], ANSWER);
    assert!(page["content"][0]["data"].get("trace").is_none());
    assert_eq!(
        get(&app, "/notable-events/event/entry-1/trace", &wearer())
            .await
            .0,
        StatusCode::NOT_FOUND
    );

    // Turning it on keeps the next answer's, and never invents the last one's.
    set_privacy(&store, WEARER, "traces", true).await;
    const NEXT_RUN: &str = "9d2b7a10-51c4-4f6e-8a3b-0c1d2e3f4a5b";
    assert_eq!(sealed_run(&store, NEXT_RUN).await, ANSWER);
    store_batch(&store, &keys, WEARER, respond_entry("entry-2", NEXT_RUN))
        .await
        .unwrap();
    let (_, page) = get(&app, AI_MIC, &wearer()).await;
    let rows = page["content"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    for row in rows {
        assert_eq!(
            row["data"].get("trace").is_some(),
            row["uuid"] == "entry-2",
            "{row}"
        );
    }
}

/// One run on the bidirectional transport. Returns the spoken answer.
async fn bidi_run(store: &SharedStore, run_id: &str, model: Arc<MockChatModel>) -> String {
    let svc = service(store.clone(), model);
    let tools = svc.tool_context(&caller((), WEARER));
    let (from_pin, inbound) = tokio::sync::mpsc::channel(4);
    let mut session = svc.run_bidi(
        crate::services::gates::Entitlement::Active,
        tools,
        tokio_stream::wrappers::ReceiverStream::new(inbound),
    );
    from_pin
        .send(Ok(pb::StreamingUnderstandRequest {
            content: Some(
                pb::streaming_understand_request::Content::UnderstandingRequest(pin_request(
                    run_id,
                )),
            ),
        }))
        .await
        .expect("the Pin's request");
    loop {
        let message = session
            .next()
            .await
            .expect("the session answers")
            .expect("an event");
        if let Some(pb::streaming_understand_response::Content::IntermediateEvent(event)) =
            message.content
            && let Some(pb::synapse_chat_turn::Content::Action(action)) =
                event.event.and_then(|turn| turn.content)
            && action.action == crate::assistant::catalog::RESPOND_ACTION
        {
            return spoken_in(&action.input).unwrap_or_default();
        }
    }
}

/// Most questions need no tool. Such an answer still says why: the reason the
/// model gave is the one step of its saved run, on both transports.
#[tokio::test]
async fn a_direct_answer_keeps_the_reason_the_assistant_gave() {
    let store: SharedStore = Arc::new(MemoryStore::default());
    let keys = fresh_keys();
    let app = center(&store);
    set_privacy(&store, WEARER, "traces", true).await;
    const NEXT_RUN: &str = "9d2b7a10-51c4-4f6e-8a3b-0c1d2e3f4a5b";

    assert_eq!(
        sealed_run_with(&store, RUN, answers_directly()).await,
        ANSWER
    );
    store_batch(&store, &keys, WEARER, respond_entry("entry-1", RUN))
        .await
        .unwrap();
    assert_eq!(bidi_run(&store, NEXT_RUN, answers_directly()).await, ANSWER);
    store_batch(&store, &keys, WEARER, respond_entry("entry-2", NEXT_RUN))
        .await
        .unwrap();

    let (_, page) = get(&app, AI_MIC, &wearer()).await;
    let rows = page["content"].as_array().expect("rows");
    assert_eq!(rows.len(), 2);
    for row in rows {
        assert_eq!(row["data"]["trace"]["steps"], 1, "{row}");
        assert_eq!(row["data"]["trace"]["tools"], serde_json::json!([]));
        let entry = row["uuid"].as_str().unwrap();
        let (status, trace) = get(
            &app,
            &format!("/notable-events/event/{entry}/trace"),
            &wearer(),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{entry}");
        let steps = trace["steps"].as_array().expect("steps");
        assert_eq!(steps.len(), 1, "{entry}");
        assert_eq!(steps[0]["kind"], "answer");
        assert_eq!(steps[0]["thought"], REASON, "{entry}");
        assert_eq!(steps[0]["text"], ANSWER);
    }
}

#[tokio::test]
async fn a_bidirectional_run_is_kept_the_same_way() {
    let store: SharedStore = Arc::new(MemoryStore::default());
    let keys = fresh_keys();
    let app = center(&store);
    set_privacy(&store, WEARER, "traces", true).await;

    assert_eq!(bidi_run(&store, RUN, looks_then_answers()).await, ANSWER);

    store_batch(&store, &keys, WEARER, respond_entry("entry-1", RUN))
        .await
        .unwrap();
    let (_, page) = get(&app, AI_MIC, &wearer()).await;
    assert_eq!(page["content"][0]["data"]["trace"]["steps"], 3);
    assert_eq!(
        page["content"][0]["data"]["trace"]["tools"],
        serde_json::json!(["recall_memory"])
    );
    let (status, trace) = get(&app, "/notable-events/event/entry-1/trace", &wearer()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(trace["model"], "scripted");
    assert_eq!(trace["provider"], "test");
    assert_eq!(trace["transport"], "pin_bidi");
}
