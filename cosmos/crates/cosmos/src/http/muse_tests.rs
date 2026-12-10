//! End-to-end tests for the optional Muse (Meta) integration:
//! - RFC 7748 X25519 + Noise_XX_25519_AESGCM_SHA256 handshake
//! - Live `/fetch_vms` + 401 auto-refresh (`/device_token/refresh`) + Noise WS
//!   `GET /api/gadget/me` and `POST /chat/subscribe` + `POST /chat/stream`
//! - Admin HTTP `/api/admin/integrations` persistence, redaction, and SSRF checks
//! - Explicit Muse routing, interstitials, and keyguard enforcement

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::body::Body;
use axum::extract::State as AxumState;
use axum::http::{HeaderMap as AxumHeaders, Method, Request, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use prost::Message as ProstMessage;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tower::ServiceExt;

use crate::assistant::catalog;
use crate::assistant::llm::{explicit_muse_request, muse_status_follow_up};
use crate::backends::muse::{
    self, RequestKind,
    noise::{NoiseXXInitiator, NoiseXXResponder, x25519_rfc7748},
    proto, test_support,
};
use crate::integrations::{IntegrationsConfig, MuseConfig, parse_muse_pairing_json};

const TEST_SDK_TOKEN: &str = "mgst_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnop0";

#[test]
fn x25519_matches_rfc7748_section_6_1_test_vector() {
    let scalar: [u8; 32] = [
        0xa5, 0x46, 0xe3, 0x6b, 0xf0, 0x52, 0x7c, 0x9d, 0x3b, 0x16, 0x15, 0x4b, 0x82, 0x46, 0x5e,
        0xdd, 0x62, 0x14, 0x4c, 0x0a, 0xc1, 0xfc, 0x5a, 0x18, 0x50, 0x6a, 0x22, 0x44, 0xba, 0x44,
        0x9a, 0xc4,
    ];
    let u_coord: [u8; 32] = [
        0xe6, 0xdb, 0x68, 0x67, 0x58, 0x30, 0x30, 0xdb, 0x35, 0x94, 0xc1, 0xa4, 0x24, 0xb1, 0x5f,
        0x7c, 0x72, 0x66, 0x24, 0xec, 0x26, 0xb3, 0x35, 0x3b, 0x10, 0xa9, 0x03, 0xa6, 0xd0, 0xab,
        0x1c, 0x4c,
    ];
    let expected: [u8; 32] = [
        0xc3, 0xda, 0x55, 0x37, 0x9d, 0xe9, 0xc6, 0x90, 0x8e, 0x94, 0xea, 0x4d, 0xf2, 0x8d, 0x08,
        0x4f, 0x32, 0xec, 0xcf, 0x03, 0x49, 0x1c, 0x71, 0xf7, 0x54, 0xb4, 0x07, 0x55, 0x77, 0xa2,
        0x85, 0x52,
    ];
    assert_eq!(x25519_rfc7748(&scalar, &u_coord), expected);
}

#[test]
fn noise_xx_handshake_round_trips_encrypted_transport() {
    let mut init = NoiseXXInitiator::new();
    let mut resp = NoiseXXResponder::new();
    let m1 = init.write_message1().unwrap();
    let m2 = resp.read_message1_and_write_message2(&m1).unwrap();
    init.read_message2(&m2).unwrap();
    let m3 = init.write_message3().unwrap();
    resp.read_message3(&m3).unwrap();
    let (mut i_send, mut i_recv) = init.split().unwrap();
    let (mut r_send, mut r_recv) = resp.split();

    let ct1 = i_send.encrypt_with_ad(&[], b"hello muse").unwrap();
    assert_eq!(r_recv.decrypt_with_ad(&[], &ct1).unwrap(), b"hello muse");
    let ct2 = r_send.encrypt_with_ad(&[], b"hello pin").unwrap();
    assert_eq!(i_recv.decrypt_with_ad(&[], &ct2).unwrap(), b"hello pin");
}

#[test]
fn explicit_muse_routing_and_keyguard_policy() {
    assert!(explicit_muse_request("Ask Muse to turn on the desk lamp"));
    assert!(explicit_muse_request("Tell Muse I'm heading home"));
    assert!(explicit_muse_request("Muse, check the porch camera"));
    assert!(explicit_muse_request("What did Muse find?"));
    assert!(muse_status_follow_up("Check on Muse"));
    assert!(!explicit_muse_request("I like to muse about philosophy"));
    assert!(!explicit_muse_request("Muse on the meaning of life"));
    assert!(catalog::withheld_on_keyguard(catalog::MUSE_TOOL));
    assert_eq!(
        catalog::progress_cue_from_action_strings(&[r#"{"ask_muse":{}}"#.to_owned()]).as_deref(),
        Some("Checking with Muse")
    );
}

#[tokio::test]
async fn muse_e2e_token_refresh_gadget_me_and_chat_turn() {
    #[derive(Clone)]
    struct MockApiState {
        fetch_calls: Arc<AtomicUsize>,
        refresh_calls: Arc<AtomicUsize>,
    }

    let api_state = MockApiState {
        fetch_calls: Arc::new(AtomicUsize::new(0)),
        refresh_calls: Arc::new(AtomicUsize::new(0)),
    };

    let api_router = Router::new()
        .route(
            "/fetch_vms",
            get(
                |headers: AxumHeaders, AxumState(st): AxumState<MockApiState>| async move {
                    let call = st.fetch_calls.fetch_add(1, Ordering::SeqCst);
                    let auth = headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if call == 0 && auth == "Bearer expired-access" {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({ "error": "expired" })),
                        );
                    }
                    assert_eq!(auth, "Bearer fresh-access");
                    (
                        StatusCode::OK,
                        Json(json!({
                            "vm_list": [{
                                "vm_id": "vm-test-1",
                                "vm_url": "wss://hatch.metaaivm.com/v1/noise",
                                "vm_auth_token": "vm-bearer-secret",
                                "default": true
                            }]
                        })),
                    )
                },
            ),
        )
        .route(
            "/device_token/refresh",
            post(
                |headers: AxumHeaders,
                 AxumState(st): AxumState<MockApiState>,
                 Json(body): Json<Value>| async move {
                    st.refresh_calls.fetch_add(1, Ordering::SeqCst);
                    let auth = headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    assert_eq!(auth, "Bearer hatch_refresh:raw-refresh-1");
                    assert_eq!(body["device_id"], "linux-a1b2c3");
                    assert_eq!(body["sdk_token"], TEST_SDK_TOKEN);
                    (
                        StatusCode::OK,
                        Json(json!({
                            "access_token": "fresh-access",
                            "refresh_token": "hatch_refresh:raw-refresh-2"
                        })),
                    )
                },
            ),
        )
        .with_state(api_state.clone());

    let api_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api_addr = api_listener.local_addr().unwrap();
    let api_task = tokio::spawn(async move {
        let _ = axum::serve(api_listener, api_router).await;
    });

    // Mock Noise XX WebSocket VM server handling `/api/gadget/me`,
    // `/chat/subscribe`, and `/chat/stream`.
    let ws_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ws_addr = ws_listener.local_addr().unwrap();
    let ws_task = tokio::spawn(async move {
        for _ in 0..2 {
            let Ok((tcp, _)) = ws_listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut ws = tokio_tungstenite::accept_hdr_async(
                    tcp,
                    |req: &tokio_tungstenite::tungstenite::handshake::server::Request,
                     resp: tokio_tungstenite::tungstenite::handshake::server::Response| {
                        let auth = req
                            .headers()
                            .get("authorization")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("");
                        assert_eq!(auth, "Bearer vm-bearer-secret");
                        Ok(resp)
                    },
                )
                .await
                .unwrap();

                let mut responder = NoiseXXResponder::new();
                let WsMessage::Binary(m1) = ws.next().await.unwrap().unwrap() else {
                    panic!("expected binary m1");
                };
                let m2 = responder.read_message1_and_write_message2(&m1).unwrap();
                ws.send(WsMessage::Binary(m2)).await.unwrap();
                let WsMessage::Binary(m3) = ws.next().await.unwrap().unwrap() else {
                    panic!("expected binary m3");
                };
                responder.read_message3(&m3).unwrap();
                let (mut send, mut recv) = responder.split();

                let mut sub_stream_id: Option<i64> = None;
                while let Some(Ok(WsMessage::Binary(ct))) = ws.next().await {
                    let pt = recv.decrypt_with_ad(&[], &ct).unwrap();
                    let nf = proto::NoiseTransportFrame::decode(pt.as_slice()).unwrap();
                    let sr = proto::ServiceRequest::decode(nf.payload.as_slice()).unwrap();
                    let sf = proto::ServiceFrame::decode(sr.payload.as_slice()).unwrap();
                    let Some(req) = sf.request else {
                        continue;
                    };

                    let send_frame =
                        |send: &mut muse::noise::CipherState, frame: proto::ServiceFrame| {
                            let sresp = proto::ServiceResponse {
                                payload: frame.encode_to_vec(),
                            };
                            let nf = proto::NoiseTransportFrame {
                                chunk_id: 0,
                                chunk_index: 0,
                                total_chunks: 1,
                                payload: sresp.encode_to_vec(),
                            };
                            send.encrypt_with_ad(&[], &nf.encode_to_vec()).unwrap()
                        };

                    if req.path == "/api/gadget/me" {
                        assert_eq!(sr.service, 6);
                        let resp_frame = proto::ServiceFrame {
                            stream_id: sf.stream_id,
                            request: None,
                            response: Some(proto::ApplicationResponse {
                                status: 200,
                                headers: Vec::new(),
                                body: br#"{"result":{"muse_name":"Ada"}}"#.to_vec(),
                                end_body: true,
                            }),
                            body_chunk: None,
                            reset: None,
                        };
                        ws.send(WsMessage::Binary(send_frame(&mut send, resp_frame)))
                            .await
                            .unwrap();
                    } else if req.path == "/chat/subscribe" {
                        sub_stream_id = Some(sf.stream_id);
                        let resp_frame = proto::ServiceFrame {
                            stream_id: sf.stream_id,
                            request: None,
                            response: Some(proto::ApplicationResponse {
                                status: 200,
                                headers: Vec::new(),
                                body: Vec::new(),
                                end_body: false,
                            }),
                            body_chunk: None,
                            reset: None,
                        };
                        ws.send(WsMessage::Binary(send_frame(&mut send, resp_frame)))
                            .await
                            .unwrap();
                    } else if req.path == "/chat/stream" {
                        let req_json: Value = serde_json::from_slice(&req.body).unwrap();
                        assert_eq!(req_json["device"], "mcu-wearable");
                        assert_eq!(req_json["device_id"], "linux-a1b2c3");
                        let ack_frame = proto::ServiceFrame {
                            stream_id: sf.stream_id,
                            request: None,
                            response: Some(proto::ApplicationResponse {
                                status: 200,
                                headers: Vec::new(),
                                body:
                                    br#"{"result":{"session_id":"sess-42","message_id":"user-1"}}"#
                                        .to_vec(),
                                end_body: true,
                            }),
                            body_chunk: None,
                            reset: None,
                        };
                        ws.send(WsMessage::Binary(send_frame(&mut send, ack_frame)))
                            .await
                            .unwrap();

                        if let Some(sub_id) = sub_stream_id {
                            let events = concat!(
                                "{\"type\":\"event\",\"event\":\"delta.text_append\",\"payload\":{\"session_id\":\"sess-42\",\"message_id\":\"asst-1\",\"reply_to_message_id\":\"user-1\",\"text\":\"The desk lamp is on.\"}}\n",
                                "{\"type\":\"event\",\"event\":\"delta.message_done\",\"payload\":{\"session_id\":\"sess-42\",\"message_id\":\"asst-1\",\"display_text\":\"The desk lamp is on.\"}}\n",
                                "{\"type\":\"event\",\"event\":\"task.status\",\"payload\":{\"session_id\":\"sess-42\",\"status\":\"completed\"}}\n"
                            );
                            let chunk_frame = proto::ServiceFrame {
                                stream_id: sub_id,
                                request: None,
                                response: None,
                                body_chunk: Some(proto::BodyChunk {
                                    data: events.as_bytes().to_vec(),
                                    end_body: false,
                                }),
                                reset: None,
                            };
                            ws.send(WsMessage::Binary(send_frame(&mut send, chunk_frame)))
                                .await
                                .unwrap();
                        }
                    }
                }
            });
        }
    });

    let pairing = parse_muse_pairing_json(
        &json!({
            "access_token": "expired-access",
            "refresh_token": "hatch_refresh:raw-refresh-1",
            "node_id": "linux-a1b2c3",
            "username": "anders"
        })
        .to_string(),
    )
    .unwrap();
    let config = MuseConfig {
        enabled: true,
        pairing: Some(pairing),
        sdk_token: Some(TEST_SDK_TOKEN.to_owned()),
    };

    let api_root = format!("http://{api_addr}");
    let ws_url = format!("ws://{ws_addr}/v1/noise?vm_id=vm-test-1");

    // 1. Live connection test triggers 401 -> refresh -> /api/gadget/me -> "Ada".
    let muse_name = test_support::test_connection_against(&config, &api_root, &ws_url)
        .await
        .unwrap();
    assert_eq!(muse_name.as_deref(), Some("Ada"));
    assert_eq!(api_state.refresh_calls.load(Ordering::SeqCst), 1);

    // 2. Live chat turn streams correlated reply and returns retained session_id.
    let mut fresh_config = config.clone();
    fresh_config.pairing.as_mut().unwrap().access_token = "fresh-access".to_owned();
    let (reply, sid) = test_support::ask_against(
        &fresh_config,
        "Ask Muse to turn on the desk lamp",
        RequestKind::Ask,
        None,
        &api_root,
        &ws_url,
    )
    .await
    .unwrap();
    assert_eq!(reply.text, "The desk lamp is on.");
    assert_eq!(sid.as_deref(), Some("sess-42"));

    api_task.abort();
    ws_task.abort();
}

#[tokio::test]
async fn admin_integrations_saves_redacts_and_validates_muse_pairing() {
    let prev_admin = std::env::var("COSMOS_ADMIN_TOKEN").ok();
    unsafe {
        std::env::set_var("COSMOS_ADMIN_TOKEN", "test-admin-token");
    }
    let dir = std::env::temp_dir().join(format!("luma-muse-http-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let store = crate::integrations::IntegrationStore::load(dir.to_str()).unwrap();
    let app = super::router_for_tests_with_integrations(store);

    // Save valid pairing + sdk_token
    let pairing_json = json!({
        "access_token": "super-secret-access",
        "refresh_token": "hatch_refresh:super-secret-refresh",
        "node_id": "linux-a1b2c3",
        "api_url_v2": "https://api.muse.ai",
        "noise_host": "hatch.metaaivm.com"
    })
    .to_string();

    let put = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri("/demo-api/admin/integrations")
                .header("content-type", "application/json")
                .header("authorization", "Bearer test-admin-token")
                .body(Body::from(
                    json!({
                        "muse": {
                            "enabled": true,
                            "pairing_json": pairing_json,
                            "sdk_token": TEST_SDK_TOKEN
                        }
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(put.status(), StatusCode::OK);
    let body = axum::body::to_bytes(put.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let text = std::str::from_utf8(&body).unwrap();
    assert!(!text.contains("super-secret-access"));
    assert!(!text.contains("super-secret-refresh"));
    assert!(!text.contains(TEST_SDK_TOKEN));
    let view: Value = serde_json::from_str(text).unwrap();
    assert_eq!(view["muse"]["enabled"], true);
    assert_eq!(view["muse"]["configured"], true);
    assert_eq!(view["muse"]["pairing_configured"], true);
    assert_eq!(view["muse"]["sdk_token_configured"], true);
    assert_eq!(view["muse"]["node_id"], "linux-a1b2c3");
    assert_eq!(view["muse"]["status"], "untested");

    // Reject disallowed SSRF api_url_v2
    let bad_host = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri("/demo-api/admin/integrations")
                .header("content-type", "application/json")
                .header("authorization", "Bearer test-admin-token")
                .body(Body::from(
                    json!({
                        "muse": {
                            "pairing_json": json!({
                                "access_token": "a",
                                "refresh_token": "r",
                                "api_url_v2": "https://evil.example"
                            }).to_string()
                        }
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bad_host.status(), StatusCode::BAD_REQUEST);

    // Reject invalid SDK token
    let bad_sdk = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri("/demo-api/admin/integrations")
                .header("content-type", "application/json")
                .header("authorization", "Bearer test-admin-token")
                .body(Body::from(
                    json!({
                        "muse": { "sdk_token": "not-a-muse-token" }
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bad_sdk.status(), StatusCode::BAD_REQUEST);

    unsafe {
        if let Some(prev) = prev_admin {
            std::env::set_var("COSMOS_ADMIN_TOKEN", prev);
        } else {
            std::env::remove_var("COSMOS_ADMIN_TOKEN");
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
    let _ = IntegrationsConfig::default();
}
