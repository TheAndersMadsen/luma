//! End to end: food logging and food-log reads across both Pin transports
//! (`Understand` and `BidiSession`), Center chat (`device_context: None`),
//! keyguard enforcement, account isolation, and humane.center `/capture/food-log`
//! + `/account-service/food-intake` readback.
//!
//! Failure modes guarded:
//! 1. Stock `humane_food` (`FoodAgent.java:31-34`) returns its disabled
//!    sentinel `"Nutrition: This feature is not currently available, please
//!    inform the user that it will be coming soon"` whenever Android's
//!    `Settings.Global` `humane_food_enabled` is at its default `false`. Both
//!    transports must retire `ManageNutrition`, replace that misleading
//!    model-facing text, and fulfill logging/reading via Cosmos's `log_food`
//!    and `food_log` tools.
//! 2. `log_food` writes `MemoryKind::FoodLog` + `AccountBlobKind::FoodLogs`
//!    (`FOOD_LOG_PLAINTEXT_KID`), readable by `food_log`, `GET /capture/food-log`,
//!    and `GET /account-service/food-intake`, and scoped strictly to the
//!    authenticated account.
//! 3. Locked Pins withhold and refuse `log_food` and `food_log` (matching stock
//!    `FoodAgentAction(enabledInKeyguard = false)`).
//! 4. Center chat (`device_context: None`) omits `ManageNutrition` and uses
//!    Cosmos's food tools directly without emitting an unexecutable device action.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use axum::http::{Method, StatusCode};
use cosmos_protocol::aibus as pb;
use pb::ai_bus_service_server::AiBusService;
use tokio_stream::StreamExt as _;
use tonic::Request;

use super::privacy_tests::{caller, service};
use crate::assistant::bidi::BidiSession;
use crate::assistant::catalog::ToolContext;
use crate::assistant::llm::{ChatMessage, ChatModel, ChatResponse, LlmError, ToolCall, ToolDef};
use crate::services::gates::Entitlement;
use crate::store::SharedStore;
use crate::web_api::test_support::{
    bearer_header, fresh, fresh_keys, internet_facing, send, test_verifier,
};
use crate::web_api::{ApiState, DEMO_PRINCIPAL};

const ALICE_SUB: &str = "alice";
const ALICE: &str = "U:alice";
const BOB_SUB: &str = "bob";
const BOB: &str = "U:bob";

/// Exact `SuccessObservation` string from stock `humane_food`
/// (`humane/experience/food/FoodAgent.java:31-34`) when `humane_food_enabled`
/// is at its compiled-in default `false`.
const STOCK_FOOD_DISABLED: &str = "Nutrition: This feature is not currently available, please inform the user that it will be coming soon";

struct RecordedCall {
    messages: Vec<String>,
    tools: Vec<String>,
}

struct ScriptedRecordingModel {
    replies: Mutex<VecDeque<ChatResponse>>,
    calls: Mutex<Vec<RecordedCall>>,
}

impl ScriptedRecordingModel {
    fn new(replies: Vec<ChatResponse>) -> Arc<Self> {
        Arc::new(Self {
            replies: Mutex::new(replies.into()),
            calls: Mutex::new(Vec::new()),
        })
    }

    fn calls(&self) -> Vec<RecordedCall> {
        let guard = self.calls.lock().expect("model calls lock");
        guard
            .iter()
            .map(|c| RecordedCall {
                messages: c.messages.clone(),
                tools: c.tools.clone(),
            })
            .collect()
    }
}

#[tonic::async_trait]
impl ChatModel for ScriptedRecordingModel {
    async fn complete(
        &self,
        messages: &[ChatMessage],
        tools: &[ToolDef],
    ) -> Result<ChatResponse, LlmError> {
        self.calls
            .lock()
            .expect("model calls lock")
            .push(RecordedCall {
                messages: messages.iter().map(|m| m.content.clone()).collect(),
                tools: tools.iter().map(|t| t.name.clone()).collect(),
            });
        Ok(self
            .replies
            .lock()
            .expect("replies lock")
            .pop_front()
            .unwrap_or(ChatResponse {
                content: Some("Fallback answer.".to_owned()),
                ..Default::default()
            }))
    }
}

fn user_turn(id: &str, text: &str) -> pb::SynapseChatTurn {
    pb::SynapseChatTurn {
        user: pb::SynapseUser::User as i32,
        identifier: id.to_owned(),
        content: Some(pb::synapse_chat_turn::Content::UserRequest(
            pb::SynapseUserRequestContent {
                request: text.to_owned(),
                ..Default::default()
            },
        )),
        ..Default::default()
    }
}

fn manage_nutrition_disabled_turns(run_id: &str, utterance: &str) -> Vec<pb::SynapseChatTurn> {
    let action_id = format!("{run_id}-act");
    vec![
        user_turn(run_id, utterance),
        pb::SynapseChatTurn {
            user: pb::SynapseUser::Assistant as i32,
            identifier: action_id.clone(),
            parent_identifier: run_id.to_owned(),
            content: Some(pb::synapse_chat_turn::Content::Action(
                pb::SynapseActionContent {
                    thought: "The wearer explicitly requested the stock nutrition agent".to_owned(),
                    action: "ManageNutrition".to_owned(),
                    input: serde_json::json!({"Request": utterance}).to_string(),
                    source: pb::SynapseSource::Device as i32,
                    ..Default::default()
                },
            )),
            ..Default::default()
        },
        pb::SynapseChatTurn {
            user: pb::SynapseUser::Assistant as i32,
            identifier: format!("{run_id}-obs"),
            parent_identifier: action_id,
            content: Some(pb::synapse_chat_turn::Content::Observation(
                pb::SynapseObservationContent {
                    observation: STOCK_FOOD_DISABLED.to_owned(),
                    is_final: false,
                    action_name: "ManageNutrition".to_owned(),
                    source: pb::SynapseSource::Device as i32,
                },
            )),
            ..Default::default()
        },
    ]
}

async fn collect_stream_turns(
    mut stream: <super::AiBusMain as AiBusService>::UnderstandStream,
) -> Vec<pb::SynapseChatTurn> {
    let mut turns = Vec::new();
    while let Some(item) = stream.next().await {
        let msg = item.expect("stream frame ok");
        if let Some(pb::synapse_understanding_response::Body::Turn(turn)) = msg.body {
            turns.push(turn);
        }
    }
    turns
}

fn api_state(store: SharedStore) -> ApiState {
    ApiState::for_tests(
        store,
        fresh_keys(),
        DEMO_PRINCIPAL,
        internet_facing(),
        Some(test_verifier()),
        None,
    )
}

#[tokio::test]
async fn legacy_understand_falls_back_to_cosmos_food_tools_when_pin_manage_nutrition_is_disabled() {
    let store = fresh();
    let model = ScriptedRecordingModel::new(vec![
        // Hop 2 after ManageNutrition returned disabled -> log two apples.
        ChatResponse {
            content: None,
            thought: "On-device ManageNutrition is off; log via Cosmos instead.".to_owned(),
            tool_call: Some(ToolCall {
                name: "log_food".to_owned(),
                arguments: r#"{"items":[{"name":"apple","quantity":2}]}"#.to_owned(),
            }),
            extra_tool_calls: Vec::new(),
        },
        ChatResponse {
            content: Some("Logged two apples for today.".to_owned()),
            ..Default::default()
        },
        // Follow-up read for alice after ManageNutrition returned disabled.
        ChatResponse {
            content: None,
            thought: "Read alice's food log from Cosmos.".to_owned(),
            tool_call: Some(ToolCall {
                name: "food_log".to_owned(),
                arguments: r#"{"days":1}"#.to_owned(),
            }),
            extra_tool_calls: Vec::new(),
        },
        ChatResponse {
            content: Some("Today you logged two apples.".to_owned()),
            ..Default::default()
        },
        // Bob's read must see an isolated empty food log.
        ChatResponse {
            content: None,
            thought: "Read bob's food log from Cosmos.".to_owned(),
            tool_call: Some(ToolCall {
                name: "food_log".to_owned(),
                arguments: r#"{"days":1}"#.to_owned(),
            }),
            extra_tool_calls: Vec::new(),
        },
        ChatResponse {
            content: Some("You haven't logged any food today.".to_owned()),
            ..Default::default()
        },
    ]);
    let svc = service(store.clone(), model.clone());

    // Hop 1: D1 still sends stock ManageNutrition first (0 model calls).
    let hop1_req = pb::SynapseUnderstandingRequest {
        utterance: "Log that I ate two apples today".to_owned(),
        device_context: Some(pb::SynapseDeviceContext {
            turns: vec![user_turn("run-log-1", "Log that I ate two apples today")],
            ..Default::default()
        }),
        ..Default::default()
    };
    let hop1_turns = collect_stream_turns(
        svc.understand(caller(hop1_req, ALICE))
            .await
            .expect("hop 1 ok")
            .into_inner(),
    )
    .await;
    assert_eq!(model.calls().len(), 0, "hop 1 stays on the D1 stock route");
    assert!(hop1_turns.iter().any(|turn| matches!(
        turn.content.as_ref(),
        Some(pb::synapse_chat_turn::Content::Action(a)) if a.action == "ManageNutrition"
    )));

    // Hop 2: Pin replays ManageNutrition + stock disabled observation.
    let hop2_req = pb::SynapseUnderstandingRequest {
        utterance: "Log that I ate two apples today".to_owned(),
        device_context: Some(pb::SynapseDeviceContext {
            turns: manage_nutrition_disabled_turns("run-log-1", "Log that I ate two apples today"),
            ..Default::default()
        }),
        ..Default::default()
    };
    let hop2_turns = collect_stream_turns(
        svc.understand(caller(hop2_req, ALICE))
            .await
            .expect("hop 2 ok")
            .into_inner(),
    )
    .await;

    let calls_after_log = model.calls();
    assert_eq!(calls_after_log.len(), 2, "tool step + answer step");
    assert!(
        !calls_after_log[0]
            .tools
            .iter()
            .any(|name| name == "ManageNutrition"),
        "ManageNutrition must be retired once the Pin reports humane_food_enabled is off"
    );
    assert!(
        calls_after_log[0]
            .tools
            .iter()
            .any(|name| name == "log_food"),
        "log_food must be offered on unlocked fallback"
    );
    assert!(
        calls_after_log[0]
            .tools
            .iter()
            .any(|name| name == "food_log"),
        "food_log must be offered on unlocked fallback"
    );
    let combined_prompt = calls_after_log[0].messages.join("\n");
    assert!(
        !combined_prompt.contains("please inform the user that it will be coming soon"),
        "stock 'coming soon' prompt must not reach the model verbatim: {combined_prompt}"
    );
    assert!(
        combined_prompt.contains("log_food"),
        "rewritten observation must direct the model to Cosmos food tools: {combined_prompt}"
    );
    assert!(
        hop2_turns.iter().any(|turn| matches!(
            turn.content.as_ref(),
            Some(pb::synapse_chat_turn::Content::Observation(o))
                if o.action_name == "log_food"
                    && o.observation.to_ascii_lowercase().contains("apple")
                    && o.observation.to_ascii_lowercase().contains("kcal")
                    && o.observation.to_ascii_lowercase().contains("protein")
        )),
        "log_food observation must confirm apple was recorded with real calories and macros"
    );

    // Real humane.center REST parity: /capture/food-log and /account-service/food-intake
    // both read the exact entry written by log_food, including real USDA calories & macros.
    let capture_app = crate::capture_api::router(api_state(store.clone()));
    let (status, alice_body) = send(
        &capture_app,
        Method::GET,
        "/capture/food-log",
        &[bearer_header(ALICE_SUB)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let alice_entries = alice_body.as_array().expect("food-log JSON array");
    assert_eq!(alice_entries.len(), 1);
    assert!(
        alice_entries[0]["itemName"]
            .as_str()
            .is_some_and(|name| name.to_ascii_lowercase().contains("apple")),
        "expected apple itemName, got {}",
        alice_entries[0]["itemName"]
    );
    assert_eq!(alice_entries[0]["servingsConsumed"], 2.0);
    let logged_nutrients = alice_entries[0]["nutritionInfo"]
        .as_array()
        .expect("nutritionInfo array");
    assert!(
        logged_nutrients
            .iter()
            .any(|n| n["nutrientType"] == "CALORIES" && n["value"].as_f64().unwrap_or(0.0) > 50.0),
        "logged apple must carry real calories: {logged_nutrients:?}"
    );
    assert!(
        logged_nutrients.iter().any(
            |n| n["nutrientType"] == "TOTAL_CARBS" && n["value"].as_f64().unwrap_or(0.0) > 10.0
        ),
        "logged apple must carry real carbs: {logged_nutrients:?}"
    );

    let (status, bob_body) = send(
        &capture_app,
        Method::GET,
        "/capture/food-log",
        &[bearer_header(BOB_SUB)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let bob_entries = bob_body.as_array().expect("bob food-log JSON array");
    assert!(bob_entries.is_empty(), "bob must not see alice's food log");

    let account_app = crate::account_api::router(api_state(store.clone()));
    let (status, intake) = send(
        &account_app,
        Method::GET,
        "/account-service/food-intake?startTime=2000-01-01T00:00:00Z",
        &[bearer_header(ALICE_SUB)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(intake["logged"], 1);
    let intake_nutrients = intake["nutrients"]
        .as_array()
        .expect("intake nutrients array");
    let find_intake = |kind: &str| intake_nutrients.iter().find(|n| n["type"] == kind);
    let kcal = find_intake("CALORIES").expect("CALORIES total present");
    assert!(
        kcal["consumed"].as_f64().unwrap_or(0.0) >= 150.0,
        "2 apples must total ~190 kcal: {kcal}"
    );
    assert_eq!(kcal["unreported"], 0, "logged apple has calories reported");
    // Even without daily goals set, Health must receive core macros + recorded nutrients!
    assert!(
        find_intake("PROTEIN").is_some(),
        "PROTEIN macro always surfaced"
    );
    assert!(
        find_intake("TOTAL_CARBS")
            .and_then(|n| n["consumed"].as_f64())
            .unwrap_or(0.0)
            >= 40.0,
        "TOTAL_CARBS macro surfaced with 2 apples' carbs"
    );
    assert!(
        find_intake("TOTAL_FAT").is_some(),
        "TOTAL_FAT macro always surfaced"
    );
    assert!(
        find_intake("DIETARY_FIBER")
            .and_then(|n| n["consumed"].as_f64())
            .unwrap_or(0.0)
            >= 5.0,
        "recorded DIETARY_FIBER surfaced without requiring a goal"
    );

    // Follow-up read through food_log for alice sees her logged apples.
    let read_alice = pb::SynapseUnderstandingRequest {
        utterance: "What have I eaten today?".to_owned(),
        device_context: Some(pb::SynapseDeviceContext {
            turns: manage_nutrition_disabled_turns("run-read-1", "What have I eaten today?"),
            ..Default::default()
        }),
        ..Default::default()
    };
    let read_alice_turns = collect_stream_turns(
        svc.understand(caller(read_alice, ALICE))
            .await
            .expect("alice food_log ok")
            .into_inner(),
    )
    .await;
    assert!(read_alice_turns.iter().any(|turn| matches!(
        turn.content.as_ref(),
        Some(pb::synapse_chat_turn::Content::Observation(o))
            if o.action_name == "food_log" && o.observation.to_ascii_lowercase().contains("apple")
    )));

    // Follow-up read through food_log for bob sees nothing.
    let read_bob = pb::SynapseUnderstandingRequest {
        utterance: "What have I eaten today?".to_owned(),
        device_context: Some(pb::SynapseDeviceContext {
            turns: manage_nutrition_disabled_turns("run-read-bob", "What have I eaten today?"),
            ..Default::default()
        }),
        ..Default::default()
    };
    let read_bob_turns = collect_stream_turns(
        svc.understand(caller(read_bob, BOB))
            .await
            .expect("bob food_log ok")
            .into_inner(),
    )
    .await;
    assert!(read_bob_turns.iter().any(|turn| matches!(
        turn.content.as_ref(),
        Some(pb::synapse_chat_turn::Content::Observation(o))
            if o.action_name == "food_log" && !o.observation.to_ascii_lowercase().contains("apple")
    )));
}

#[tokio::test]
async fn bidi_falls_back_to_cosmos_food_tools_when_pin_manage_nutrition_is_disabled() {
    let store = fresh();
    let model = ScriptedRecordingModel::new(vec![
        ChatResponse {
            content: None,
            thought: "Log via Cosmos log_food since ManageNutrition is off.".to_owned(),
            tool_call: Some(ToolCall {
                name: "log_food".to_owned(),
                arguments: r#"{"items":[{"name":"banana","quantity":1}]}"#.to_owned(),
            }),
            extra_tool_calls: Vec::new(),
        },
        ChatResponse {
            content: Some("Logged one banana for today.".to_owned()),
            ..Default::default()
        },
    ]);

    let (tx, rx) = tokio::sync::mpsc::channel(16);
    let mut out = BidiSession::spawn_with(
        model.clone(),
        Entitlement::Active,
        ToolContext {
            principal: Some(ALICE.to_owned()),
            store: Some(store.clone()),
            key_directory: Some(fresh_keys()),
            ..ToolContext::default()
        },
        tokio_stream::wrappers::ReceiverStream::new(rx),
    );

    tx.send(Ok(pb::StreamingUnderstandRequest {
        content: Some(
            pb::streaming_understand_request::Content::UnderstandingRequest(
                pb::SynapseUnderstandingRequest {
                    utterance: "Log that I ate a banana today".to_owned(),
                    device_context: Some(pb::SynapseDeviceContext {
                        turns: vec![user_turn("bidi-food-1", "Log that I ate a banana today")],
                        ..Default::default()
                    }),
                    ..Default::default()
                },
            ),
        ),
    }))
    .await
    .unwrap();

    // First frame must be D1 ManageNutrition waiting for Pin observation.
    let first = out.next().await.expect("first bidi frame").unwrap();
    let Some(pb::streaming_understand_response::Content::IntermediateEvent(first_event)) =
        first.content
    else {
        panic!("expected IntermediateEvent");
    };
    assert!(first_event.requires_response);
    let action_turn = first_event.event.expect("action turn");
    let Some(pb::synapse_chat_turn::Content::Action(act)) = action_turn.content else {
        panic!("expected Action turn");
    };
    assert_eq!(act.action, "ManageNutrition");
    assert_eq!(model.calls().len(), 0);

    // Pin replies on the same bidi stream with stock's disabled observation.
    tx.send(Ok(pb::StreamingUnderstandRequest {
        content: Some(pb::streaming_understand_request::Content::Observation(
            pb::SynapseChatTurn {
                user: pb::SynapseUser::Assistant as i32,
                identifier: "bidi-food-obs-1".to_owned(),
                parent_identifier: action_turn.identifier,
                content: Some(pb::synapse_chat_turn::Content::Observation(
                    pb::SynapseObservationContent {
                        observation: STOCK_FOOD_DISABLED.to_owned(),
                        is_final: false,
                        action_name: "ManageNutrition".to_owned(),
                        source: pb::SynapseSource::Device as i32,
                    },
                )),
                ..Default::default()
            },
        )),
    }))
    .await
    .unwrap();

    // Drain until terminal Respond.
    let mut saw_log_food = false;
    let mut saw_respond = false;
    while let Some(frame) = out.next().await {
        let frame = frame.expect("bidi frame ok");
        if let Some(pb::streaming_understand_response::Content::IntermediateEvent(event)) =
            frame.content
            && let Some(turn) = event.event
        {
            match turn.content {
                Some(pb::synapse_chat_turn::Content::Observation(o))
                    if o.action_name == "log_food" =>
                {
                    saw_log_food = true;
                }
                Some(pb::synapse_chat_turn::Content::Action(a)) if a.action == "Respond" => {
                    saw_respond = true;
                    break;
                }
                _ => {}
            }
        }
    }
    drop(tx);

    assert!(saw_log_food, "bidi must execute Cosmos log_food fallback");
    assert!(saw_respond, "bidi must emit spoken Respond");

    let calls = model.calls();
    assert_eq!(calls.len(), 2);
    assert!(!calls[0].tools.iter().any(|name| name == "ManageNutrition"));
    assert!(calls[0].tools.iter().any(|name| name == "log_food"));
    assert!(
        !calls[0]
            .messages
            .join("\n")
            .contains("please inform the user that it will be coming soon")
    );

    // Verify persistence via humane.center food-log route.
    let capture_app = crate::capture_api::router(api_state(store));
    let (status, body) = send(
        &capture_app,
        Method::GET,
        "/capture/food-log",
        &[bearer_header(ALICE_SUB)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let entries = body.as_array().expect("food-log JSON array");
    assert_eq!(entries.len(), 1);
    assert!(
        entries[0]["itemName"]
            .as_str()
            .is_some_and(|name| name.to_ascii_lowercase().contains("banana")),
        "expected banana itemName, got {}",
        entries[0]["itemName"]
    );
    assert!(
        entries[0]["nutritionInfo"]
            .as_array()
            .is_some_and(|list| list
                .iter()
                .any(|n| n["nutrientType"] == "CALORIES"
                    && n["value"].as_f64().unwrap_or(0.0) > 80.0)),
        "logged banana must include real USDA calories"
    );
}

#[tokio::test]
async fn center_chat_uses_cosmos_food_tools_directly_and_locked_pin_withholds_them() {
    let store = fresh();
    let model = ScriptedRecordingModel::new(vec![
        ChatResponse {
            content: None,
            thought: "Log directly in Center chat.".to_owned(),
            tool_call: Some(ToolCall {
                name: "log_food".to_owned(),
                arguments: r#"{"items":[{"name":"oatmeal","quantity":1}]}"#.to_owned(),
            }),
            extra_tool_calls: Vec::new(),
        },
        ChatResponse {
            content: Some("Logged oatmeal for today.".to_owned()),
            ..Default::default()
        },
        // Locked Pin turn: model tries calling log_food despite it being withheld.
        ChatResponse {
            content: None,
            thought: "Attempt log_food while locked.".to_owned(),
            tool_call: Some(ToolCall {
                name: "log_food".to_owned(),
                arguments: r#"{"items":[{"name":"secret snack","quantity":1}]}"#.to_owned(),
            }),
            extra_tool_calls: Vec::new(),
        },
        ChatResponse {
            content: Some("Unlock your Pin first.".to_owned()),
            ..Default::default()
        },
    ]);
    let svc = service(store.clone(), model.clone());

    // Center chat has device_context: None.
    let center_req = Request::new(pb::SynapseUnderstandingRequest {
        utterance: "Log that I ate oatmeal today".to_owned(),
        device_context: None,
        ..Default::default()
    });
    let mut center_req = center_req;
    center_req
        .extensions_mut()
        .insert(cosmos_core::AuthenticatedPrincipal::from_edge(ALICE).expect("alice principal"));
    let _turns = collect_stream_turns(
        svc.understand(center_req)
            .await
            .expect("center chat ok")
            .into_inner(),
    )
    .await;

    // Locked Pin turn.
    let locked_req = pb::SynapseUnderstandingRequest {
        utterance: "Log that I ate a secret snack".to_owned(),
        device_context: Some(pb::SynapseDeviceContext {
            is_locked: true,
            turns: vec![user_turn("locked-food-1", "Log that I ate a secret snack")],
            ..Default::default()
        }),
        ..Default::default()
    };
    let _locked_turns = collect_stream_turns(
        svc.understand(caller(locked_req, ALICE))
            .await
            .expect("locked turn ok")
            .into_inner(),
    )
    .await;

    let calls = model.calls();
    assert!(
        !calls[0].tools.iter().any(|name| name == "ManageNutrition"),
        "Center chat without a Pin must not offer ManageNutrition"
    );
    assert!(calls[0].tools.iter().any(|name| name == "log_food"));
    assert!(calls[0].tools.iter().any(|name| name == "food_log"));

    // Locked Pin call is index 2 (after center tool step + center answer step).
    assert!(
        !calls[2].tools.iter().any(|name| name == "log_food"),
        "locked Pin must withhold log_food"
    );
    assert!(
        !calls[2].tools.iter().any(|name| name == "food_log"),
        "locked Pin must withhold food_log"
    );

    // Only oatmeal (from Center chat) should be saved — never the locked snack!
    let capture_app = crate::capture_api::router(api_state(store));
    let (status, body) = send(
        &capture_app,
        Method::GET,
        "/capture/food-log",
        &[bearer_header(ALICE_SUB)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let entries = body.as_array().expect("food-log JSON array");
    assert_eq!(entries.len(), 1);
    assert!(
        entries[0]["itemName"]
            .as_str()
            .is_some_and(|name| name.to_ascii_lowercase().contains("oatmeal")),
        "expected oatmeal itemName, got {}",
        entries[0]["itemName"]
    );
}
