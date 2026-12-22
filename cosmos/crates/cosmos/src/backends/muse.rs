//! Muse, Meta's personal AI agent (`https://gadgets.muse.ai/`), behind the
//! optional `ask_muse` assistant tool.
//!
//! Protocol reference: Meta's open-source `facebookincubator/muse-gadget-sdk`
//! (`linux/src/musegadget/{muse_api,link_client,muse_turn,server_hosts,config}.py`
//! and `linux/src/musegadget/noise/{noise_xx,envelope,framing,transport}.py`,
//! Apache-2.0).
//!
//! ## How Cosmos talks to Muse
//!
//! When the owner enables Muse in Center and pastes a `pairing.json` obtained
//! from pairing a Muse gadget (plus an optional `mgst_...` SDK token from
//! `gadgets.muse.ai/settings/sdk-tokens`), Cosmos connects to the owner's
//! leased Muse VM inside the wearer's bounded Pin turn:
//!
//! 1. `GET {api_root}/fetch_vms` with `Authorization: Bearer {access_token}`
//!    and `X-API-Version: 1.0.0` lists the account's leased VMs.
//! 2. On `401`, `POST {api_root}/device_token/refresh` with
//!    `Authorization: Bearer hatch_refresh:{raw_refresh}` and
//!    `{"device_id": node_id, "sdk_token": ...}` rotates `(access_token,
//!    refresh_token)`. Cosmos persists the rotated pair and retries `/fetch_vms`
//!    once. The access token is never presented to `/device_token/refresh`.
//! 3. Cosmos opens a WebSocket to
//!    `wss://{noise_host}/v1/noise?vm_id={vm_id}` with
//!    `Authorization: Bearer {vm_auth_token}`, runs the
//!    `Noise_XX_25519_AESGCM_SHA256` handshake, and exchanges encrypted
//!    protobuf-framed HTTP requests (`NoiseTransportFrame` → `ServiceRequest` /
//!    `ServiceResponse` → `ServiceFrame`).
//! 4. Cosmos does **not** send `link.register` (`register_device = false`), so
//!    another paired gadget sharing the same pairing (such as a Raspberry Pi
//!    running `musegadget`) keeps its own registration undisturbed.
//! 5. Connection tests call `GET /api/gadget/me` on `SERVICE_GADGET (6)` to
//!    verify the tunnel and read `result.muse_name`.
//! 6. Questions subscribe to `POST /chat/subscribe` (`Accept: application/x-ndjson`)
//!    on `SERVICE_DAEMON (0)`, then send `POST /chat/stream` with
//!    `device: "mcu-wearable"` (which asks Muse for short spoken-friendly
//!    sentences) and correlate the streamed reply to the acknowledged user
//!    message ID.
//!
//! ## Between questions
//!
//! The retained Muse `session_id` is stored per account in
//! `AccountBlobKind::MuseConversation`, sealed under an AES key Cosmos mints
//! for that account in the key directory and bound to a digest of the pairing's
//! `node_id` and `refresh_token` prefix (never the raw token). Switching to a
//! different pairing starts a fresh conversation. Account deletion removes the
//! blob and its key.
//!
//! ## Safety & bounds
//!
//! - API base URLs and Noise hosts are restricted to Meta's official
//!   `server_hosts.py` allow-list (`https://api.muse.ai`,
//!   `https://hatch-api.meta.ai`, `hatch.metaaivm.com`).
//! - All outbound HTTP requests disable cross-origin redirects so device
//!   tokens never leak to another host.
//! - Every operation respects the caller's foreground turn deadline and closes
//!   the WebSocket before returning. No background worker outlives the turn.
//! - Tokens, session IDs, and raw credentials are never logged or returned to
//!   Center. Replies reach the model as untrusted observation data.

use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use std::time::Duration;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use futures_util::{SinkExt, StreamExt};
use prost::Message as ProstMessage;
use rand::RngCore;
use reqwest::StatusCode;
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE, HeaderValue, USER_AGENT};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;

use crate::integrations::{MAX_MUSE_NAME_CHARS, MuseConfig, MusePairing, MuseState, MuseStatus};
use crate::keydirectory::{KeyDirectoryError, SharedKeyDirectory};
use crate::store::{AccountBlobKind, SharedStore};

/// Official Muse API roots (`facebookincubator/muse-gadget-sdk` `server_hosts.py`).
pub const DEFAULT_API_BASE: &str = "https://api.muse.ai";
pub const ALLOWED_API_BASES: &[&str] = &["https://api.muse.ai", "https://hatch-api.meta.ai"];
/// Official Muse Noise ingress host (`server_hosts.py`).
pub const DEFAULT_NOISE_HOST: &str = "hatch.metaaivm.com";
pub const ALLOWED_NOISE_HOSTS: &[&str] = &["hatch.metaaivm.com"];

const FETCH_VMS_PATH: &str = "/fetch_vms";
const REFRESH_PATH: &str = "/device_token/refresh";
const NOISE_PATH: &str = "/v1/noise";
const GADGET_ME_PATH: &str = "/api/gadget/me";
const CHAT_STREAM_PATH: &str = "/chat/stream";
const CHAT_SUBSCRIBE_PATH: &str = "/chat/subscribe";
const APP_ID: &str = "musegadget";
const LUMA_USER_AGENT: &str = "musegadget/luma-cosmos";

const SERVICE_DAEMON: i32 = 0;
const SERVICE_GADGET: i32 = 6;
const RESET_CANCELLED: i32 = 1;

const ANSWER_LIMIT: Duration = Duration::from_secs(60);
const STATUS_LIMIT: Duration = Duration::from_secs(10);
const HANDSHAKE_LIMIT: Duration = Duration::from_secs(15);
const TEST_LIMIT: Duration = Duration::from_secs(20);
const REPLY_QUIET: Duration = Duration::from_secs(3);
const EMPTY_REPLY_GRACE: Duration = Duration::from_secs(1);
const CLOSE_RESERVE: Duration = Duration::from_millis(750);

const MAX_REQUEST_CHARS: usize = 2_000;
const MAX_REPLY_BYTES: usize = 64 * 1024;
const MAX_CHAT_EVENT_BYTES: usize = 256 * 1024;
const MAX_HTTP_RESPONSE_BYTES: usize = 1024 * 1024;
const MAX_WS_MESSAGE_BYTES: usize = 256 * 1024;

const NO_CONVERSATION_TO_CHECK: &str = "There's no Luma Muse conversation to check.";

/// Luma-owned intent for Muse requests.
#[derive(Clone, Copy, Default, Eq, PartialEq, Debug)]
pub enum RequestKind {
    #[default]
    Ask,
    Status,
}

/// Outcome of a single Muse tool call.
#[derive(Debug, Clone, Eq, PartialEq)]
pub struct MuseReply {
    pub text: String,
    pub working: bool,
}

/// Typed failure mapped into `MuseState` for Center's status card.
#[derive(Debug, thiserror::Error)]
pub enum MuseError {
    #[error("Muse is not configured")]
    NotConfigured,
    #[error("Muse device pairing expired or was removed")]
    PairingExpired,
    #[error("Muse returned no active VM for this pairing")]
    NoVm,
    #[error("Muse VM refused the connection")]
    SocketRefused,
    #[error("Muse could not be reached")]
    Unavailable,
    #[error("Muse connection dropped before finishing")]
    Dropped,
    #[error("Muse did not respond in time")]
    TimedOut,
    #[error("Muse protocol error: {0}")]
    Protocol(String),
}

impl MuseError {
    pub fn state(&self) -> MuseState {
        match self {
            Self::NotConfigured => MuseState::Untested,
            Self::PairingExpired => MuseState::PairingExpired,
            Self::NoVm => MuseState::NoVm,
            Self::SocketRefused => MuseState::SocketRefused,
            Self::Unavailable | Self::Protocol(_) => MuseState::Unavailable,
            Self::Dropped => MuseState::Dropped,
            Self::TimedOut => MuseState::TimedOut,
        }
    }

    pub fn spoken(&self) -> &'static str {
        match self {
            Self::NotConfigured => "Muse isn't set up in Center yet.",
            Self::PairingExpired => {
                "Your Muse device pairing expired. Pair again and update it in Center."
            }
            Self::NoVm => "Muse has no active assistant available right now.",
            Self::SocketRefused => "Muse refused the connection. Try again in a moment.",
            Self::Unavailable | Self::Protocol(_) => "I couldn't reach Muse right now.",
            Self::Dropped => "The connection to Muse dropped. Ask again in a moment.",
            Self::TimedOut => "Muse didn't reply in time. Ask me to check on Muse in a moment.",
        }
    }
}

/// Result of Center's live "Test Muse" action.
#[derive(Debug, Clone)]
pub struct TestOutcome {
    pub ok: bool,
    pub detail: &'static str,
    pub muse_name: Option<String>,
}

const CONVERSATION_AAD: &[u8] = b"luma.muse.conversation.v1";

/// Per-account sealed Muse conversation pointer (`AccountBlobKind::MuseConversation`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
struct StoredConversation {
    pairing_digest: String,
    session_id: Option<String>,
    updated_at_ms: u64,
}

pub struct ConversationStore {
    store: SharedStore,
    keys: SharedKeyDirectory,
}

impl ConversationStore {
    pub fn new(store: SharedStore, keys: SharedKeyDirectory) -> Self {
        Self { store, keys }
    }

    /// The account comes first, as `U:<sub>/…`, so account deletion recognises
    /// the key as this wearer's (`public_privacy::kid_user_id`).
    fn kid(account_id: &str) -> String {
        format!("{account_id}/muse/conversation")
    }

    async fn load(&self, account_id: &str, pairing_digest: &str) -> Option<String> {
        let data = self
            .store
            .get_account_blob(account_id, AccountBlobKind::MuseConversation)
            .await
            .ok()??;
        let envelope = cosmos_crypto::EncryptedData {
            kid: Self::kid(account_id),
            data,
        };
        let plain = self.keys.open(&envelope).await.ok()??;
        let stored: StoredConversation = serde_json::from_slice(&plain).ok()?;
        if stored.pairing_digest != pairing_digest {
            return None;
        }
        stored.session_id.filter(|s| !s.trim().is_empty())
    }

    async fn save(
        &self,
        account_id: &str,
        pairing_digest: &str,
        session_id: &str,
    ) -> Result<(), KeyDirectoryError> {
        let stored = StoredConversation {
            pairing_digest: pairing_digest.to_owned(),
            session_id: Some(session_id.to_owned()),
            updated_at_ms: now_ms(),
        };
        let bytes = serde_json::to_vec(&stored).unwrap_or_default();
        let kid = Self::kid(account_id);
        if !self.keys.holds(&kid).await? {
            let mut key = [0u8; cosmos_crypto::AES_KEY_LEN];
            rand::rngs::OsRng.fill_bytes(&mut key);
            self.keys.put_if_absent(&kid, key).await?;
        }
        if let Some(envelope) = self.keys.seal(&kid, &bytes, CONVERSATION_AAD).await? {
            let _ = self
                .store
                .put_account_blob(
                    account_id,
                    AccountBlobKind::MuseConversation,
                    &envelope.data,
                )
                .await;
        }
        Ok(())
    }
}

/// Whether Muse is enabled and has a valid pairing stored.
pub fn configured() -> bool {
    crate::integrations::current().muse.configured()
}

/// Center status-overview readiness: live only once the last contact went through.
pub fn readiness(store: &crate::integrations::IntegrationStore) -> (bool, &'static str) {
    let config = store.snapshot().muse;
    if !config.configured() {
        return (false, "Enable Muse and paste pairing.json in Center");
    }
    match store.muse_status().state {
        MuseState::Connected => (true, ""),
        MuseState::Untested => (false, "Test Muse in Center"),
        MuseState::PairingExpired => (false, "Pair Muse again and update pairing.json in Center"),
        MuseState::NoVm => (false, "No active Muse VM"),
        MuseState::SocketRefused => (false, "Muse VM refused connection"),
        MuseState::Unavailable => (false, "Muse unreachable"),
        MuseState::Dropped => (false, "Muse connection dropped"),
        MuseState::TimedOut => (false, "Muse timed out"),
    }
}

/// Stable digest binding retained conversations and status to one pairing
/// without storing any raw token.
pub fn pairing_digest(pairing: &MusePairing) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"luma-muse-pairing-v1:");
    hasher.update(pairing.node_id.as_bytes());
    hasher.update(b":");
    hasher.update(pairing.username.as_deref().unwrap_or("").as_bytes());
    hasher.update(b":");
    // Hash only the refresh token's SHA-256 so rotating tokens within the same
    // device/user keep the conversation only while node_id + username match.
    // If username is absent, fall back to hashing the api/noise host + node_id.
    hasher.update(pairing.effective_api_root().as_bytes());
    hasher.update(b":");
    hasher.update(pairing.effective_noise_host().as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(32);
    for byte in &digest[..16] {
        use std::fmt::Write as _;
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

fn muse_http() -> reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .timeout(Duration::from_secs(15))
                .connect_timeout(Duration::from_secs(5))
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .unwrap_or_default()
        })
        .clone()
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn strip_controls(text: &str) -> String {
    text.chars()
        .filter(|&c| {
            c == '\t' || c == '\n' || !(c.is_control() || ('\u{007f}'..='\u{009f}').contains(&c))
        })
        .collect()
}

fn sanitize_muse_name(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(MAX_MUSE_NAME_CHARS)
        .collect();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

/// Normalize the wearer's spoken request for Muse's text protocol, capped to
/// 2,000 characters.
pub fn normalize_request(raw: &str) -> String {
    raw.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(MAX_REQUEST_CHARS)
        .collect()
}

/// Validate a Muse SDK token (`mgst_` + 43 canonical base64url characters,
/// matching `facebookincubator/muse-gadget-sdk` `config.py`).
pub fn is_valid_sdk_token(token: &str) -> bool {
    let Some(rest) = token.strip_prefix("mgst_") else {
        return false;
    };
    let bytes = rest.as_bytes();
    if bytes.len() != 43 {
        return false;
    }
    if !bytes[..42]
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
    {
        return false;
    }
    matches!(
        bytes[42],
        b'A' | b'E'
            | b'I'
            | b'M'
            | b'Q'
            | b'U'
            | b'Y'
            | b'c'
            | b'g'
            | b'k'
            | b'o'
            | b's'
            | b'w'
            | b'0'
            | b'4'
            | b'8'
    )
}

/// Validate a Muse `node_id` (`[a-z0-9-]{1,64}` per `protocols/DEVICE.md`).
pub fn is_valid_node_id(node_id: &str) -> bool {
    !node_id.is_empty()
        && node_id.len() <= 64
        && node_id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Validate an API base URL against Meta's allow-list (`server_hosts.py`).
pub fn is_allowed_api_base(url: &str) -> bool {
    let trimmed = url.trim().trim_end_matches('/');
    trimmed.is_empty() || ALLOWED_API_BASES.contains(&trimmed)
}

/// Validate a Noise host against Meta's allow-list (`server_hosts.py`).
pub fn is_allowed_noise_host(host: &str) -> bool {
    let trimmed = host.trim();
    trimmed.is_empty() || ALLOWED_NOISE_HOSTS.contains(&trimmed)
}

// ============================================================================
// Leased VM lookup & device token refresh (`muse_api.py`)
// ============================================================================

#[derive(Debug, Clone)]
struct LeasedVm {
    vm_id: String,
    vm_auth_token: String,
    is_default: bool,
}

enum FetchVmsOutcome {
    Ok(Vec<LeasedVm>),
    Unauthorized,
    Failed(MuseError),
}

async fn fetch_vms_once(api_root: &str, access_token: &str, deadline: Instant) -> FetchVmsOutcome {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return FetchVmsOutcome::Failed(MuseError::TimedOut);
    }
    let url = format!("{}{FETCH_VMS_PATH}", api_root.trim_end_matches('/'));
    let resp = match tokio::time::timeout(
        remaining,
        muse_http()
            .get(&url)
            .header(AUTHORIZATION, format!("Bearer {access_token}"))
            .header("X-API-Version", "1.0.0")
            .header(USER_AGENT, LUMA_USER_AGENT)
            .send(),
    )
    .await
    {
        Ok(Ok(r)) => r,
        Ok(Err(_)) => return FetchVmsOutcome::Failed(MuseError::Unavailable),
        Err(_) => return FetchVmsOutcome::Failed(MuseError::TimedOut),
    };

    let status = resp.status();
    if status == StatusCode::UNAUTHORIZED {
        return FetchVmsOutcome::Unauthorized;
    }
    if !status.is_success() {
        tracing::warn!(status = status.as_u16(), "muse fetch_vms failed");
        return FetchVmsOutcome::Failed(MuseError::Unavailable);
    }
    let body = match tokio::time::timeout(
        deadline.saturating_duration_since(Instant::now()),
        resp.bytes(),
    )
    .await
    {
        Ok(Ok(b)) if b.len() <= MAX_HTTP_RESPONSE_BYTES => b,
        Ok(Ok(_)) => {
            return FetchVmsOutcome::Failed(MuseError::Protocol("fetch_vms body oversized".into()));
        }
        Ok(Err(_)) => return FetchVmsOutcome::Failed(MuseError::Unavailable),
        Err(_) => return FetchVmsOutcome::Failed(MuseError::TimedOut),
    };

    let data: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => {
            return FetchVmsOutcome::Failed(MuseError::Protocol("fetch_vms invalid json".into()));
        }
    };
    if data.get("error_title").and_then(Value::as_str).is_some()
        || data
            .get("backend_error_code")
            .and_then(Value::as_str)
            .is_some()
    {
        return FetchVmsOutcome::Failed(MuseError::Unavailable);
    }
    let Some(list) = data.get("vm_list").and_then(Value::as_array) else {
        return FetchVmsOutcome::Failed(MuseError::NoVm);
    };
    let mut vms = Vec::new();
    for entry in list {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let vm_url = obj
            .get("vm_ws_url")
            .or_else(|| obj.get("vm_url"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let vm_auth_token = obj
            .get("vm_auth_token")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let vm_id = obj
            .get("vm_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        if let (Some(_), Some(token), Some(id)) = (vm_url, vm_auth_token, vm_id) {
            vms.push(LeasedVm {
                vm_id: id.to_owned(),
                vm_auth_token: token.to_owned(),
                is_default: obj.get("default").and_then(Value::as_bool).unwrap_or(false),
            });
        }
    }
    FetchVmsOutcome::Ok(vms)
}

async fn refresh_device_tokens(
    api_root: &str,
    refresh_token: &str,
    node_id: &str,
    sdk_token: Option<&str>,
    deadline: Instant,
) -> Result<(String, String), MuseError> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(MuseError::TimedOut);
    }
    // Same rule as muse_api.py / ESP32: strip any existing prefix so we never
    // double `hatch_refresh:`.
    let raw_refresh = refresh_token
        .rsplit_once(':')
        .map_or(refresh_token, |(_, tail)| tail);
    let mut body = json!({ "device_id": node_id });
    if let Some(sdk) = sdk_token.filter(|s| !s.is_empty()) {
        body["sdk_token"] = Value::String(sdk.to_owned());
    }
    let url = format!("{}{REFRESH_PATH}", api_root.trim_end_matches('/'));
    let resp = match tokio::time::timeout(
        remaining,
        muse_http()
            .post(&url)
            .header(AUTHORIZATION, format!("Bearer hatch_refresh:{raw_refresh}"))
            .header(CONTENT_TYPE, "application/json")
            .header(USER_AGENT, LUMA_USER_AGENT)
            .json(&body)
            .send(),
    )
    .await
    {
        Ok(Ok(r)) => r,
        Ok(Err(_)) => return Err(MuseError::Unavailable),
        Err(_) => return Err(MuseError::TimedOut),
    };
    if resp.status() == StatusCode::UNAUTHORIZED {
        return Err(MuseError::PairingExpired);
    }
    if !resp.status().is_success() {
        return Err(MuseError::Unavailable);
    }
    let data: Value = match tokio::time::timeout(
        deadline.saturating_duration_since(Instant::now()),
        resp.json(),
    )
    .await
    {
        Ok(Ok(v)) => v,
        Ok(Err(_)) => return Err(MuseError::Protocol("refresh invalid json".into())),
        Err(_) => return Err(MuseError::TimedOut),
    };
    let payload = data
        .get("payload")
        .filter(|v| v.is_object())
        .unwrap_or(&data);
    let access = payload
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| MuseError::Protocol("refresh missing access_token".into()))?;
    let refresh = payload
        .get("refresh_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| MuseError::Protocol("refresh missing refresh_token".into()))?;
    Ok((access.to_owned(), refresh.to_owned()))
}

fn select_vm(vms: &[LeasedVm], preferred_vm_id: Option<&str>) -> Option<LeasedVm> {
    if let Some(pref) = preferred_vm_id.filter(|s| !s.is_empty())
        && let Some(found) = vms.iter().find(|vm| vm.vm_id == pref)
    {
        return Some(found.clone());
    }
    vms.iter()
        .find(|vm| vm.is_default)
        .or_else(|| vms.first())
        .cloned()
}

async fn resolve_vm(
    config: &MuseConfig,
    api_root_override: Option<&str>,
    persist_refresh: bool,
    deadline: Instant,
) -> Result<LeasedVm, MuseError> {
    let pairing = config.pairing.as_ref().ok_or(MuseError::NotConfigured)?;
    let api_root = api_root_override.unwrap_or_else(|| pairing.effective_api_root());
    match fetch_vms_once(api_root, &pairing.access_token, deadline).await {
        FetchVmsOutcome::Ok(vms) => {
            select_vm(&vms, pairing.preferred_vm_id.as_deref()).ok_or(MuseError::NoVm)
        }
        FetchVmsOutcome::Unauthorized => {
            let (new_access, new_refresh) = refresh_device_tokens(
                api_root,
                &pairing.refresh_token,
                &pairing.node_id,
                config.sdk_token.as_deref(),
                deadline,
            )
            .await?;
            if persist_refresh {
                let _ = crate::integrations::update_muse_tokens(
                    &pairing.refresh_token,
                    &new_access,
                    &new_refresh,
                );
            }
            match fetch_vms_once(api_root, &new_access, deadline).await {
                FetchVmsOutcome::Ok(vms) => {
                    select_vm(&vms, pairing.preferred_vm_id.as_deref()).ok_or(MuseError::NoVm)
                }
                FetchVmsOutcome::Unauthorized => Err(MuseError::PairingExpired),
                FetchVmsOutcome::Failed(err) => Err(err),
            }
        }
        FetchVmsOutcome::Failed(err) => Err(err),
    }
}

// ============================================================================
// Public entry points (Center Test + Assistant Tool)
// ============================================================================

/// Live connectivity test invoked from Center's "Test Muse" button.
pub async fn test_connection(config: &MuseConfig) -> TestOutcome {
    if !config.configured() {
        return TestOutcome {
            ok: false,
            detail: "Muse is not configured.",
            muse_name: None,
        };
    }
    let pairing = config.pairing.as_ref().expect("configured checked");
    let digest = pairing_digest(pairing);
    let deadline = Instant::now() + TEST_LIMIT;
    match test_connection_inner(config, None, None, true, deadline).await {
        Ok(muse_name) => {
            crate::integrations::record_muse_status(MuseStatus {
                pairing_digest: Some(digest),
                state: MuseState::Connected,
                muse_name: muse_name.clone(),
                checked_at_ms: Some(now_ms()),
                last_used_at_ms: crate::integrations::muse_status().last_used_at_ms,
            });
            TestOutcome {
                ok: true,
                detail: "Connected to Muse.",
                muse_name,
            }
        }
        Err(err) => {
            crate::integrations::record_muse_status(MuseStatus {
                pairing_digest: Some(digest),
                state: err.state(),
                muse_name: None,
                checked_at_ms: Some(now_ms()),
                last_used_at_ms: crate::integrations::muse_status().last_used_at_ms,
            });
            TestOutcome {
                ok: false,
                detail: err.spoken(),
                muse_name: None,
            }
        }
    }
}

async fn test_connection_inner(
    config: &MuseConfig,
    api_root_override: Option<&str>,
    ws_url_override: Option<&str>,
    persist_refresh: bool,
    deadline: Instant,
) -> Result<Option<String>, MuseError> {
    let pairing = config.pairing.as_ref().ok_or(MuseError::NotConfigured)?;
    let vm = resolve_vm(config, api_root_override, persist_refresh, deadline).await?;
    let ws_url = ws_url_override
        .map(str::to_owned)
        .unwrap_or_else(|| build_noise_ws_url(pairing.effective_noise_host(), &vm.vm_id));
    let mut session = Box::pin(MuseSession::connect(&ws_url, &vm.vm_auth_token, deadline)).await?;
    let result = session.gadget_me(deadline).await;
    session.close().await;
    result
}

/// Ask Muse or check status of a retained Muse conversation within `deadline`.
pub async fn ask(
    account_id: &str,
    utterance: &str,
    kind: RequestKind,
    conversations: Option<&ConversationStore>,
    deadline: Instant,
) -> Result<MuseReply, MuseError> {
    let config = crate::integrations::current().muse;
    if !config.configured() {
        return Err(MuseError::NotConfigured);
    }
    let pairing = config.pairing.as_ref().expect("configured checked");
    let digest = pairing_digest(pairing);
    let existing_session = match conversations {
        Some(store) => store.load(account_id, &digest).await,
        None => None,
    };
    if kind == RequestKind::Status && existing_session.is_none() {
        return Ok(MuseReply {
            text: NO_CONVERSATION_TO_CHECK.to_owned(),
            working: false,
        });
    }
    let bounded_deadline = deadline.min(
        Instant::now()
            + match kind {
                RequestKind::Ask => ANSWER_LIMIT,
                RequestKind::Status => STATUS_LIMIT,
            },
    );
    let outcome = ask_inner(
        &config,
        utterance,
        kind,
        existing_session.as_deref(),
        None,
        None,
        true,
        bounded_deadline,
    )
    .await;
    let now = now_ms();
    match outcome {
        Ok((reply, new_session_id, muse_name)) => {
            if let (Some(store), Some(sid)) = (conversations, new_session_id.as_deref()) {
                let _ = store.save(account_id, &digest, sid).await;
            }
            let prev = crate::integrations::muse_status();
            crate::integrations::record_muse_status(MuseStatus {
                pairing_digest: Some(digest),
                state: MuseState::Connected,
                muse_name: muse_name.or(prev.muse_name),
                checked_at_ms: Some(now),
                last_used_at_ms: Some(now),
            });
            Ok(reply)
        }
        Err(err) => {
            let prev = crate::integrations::muse_status();
            crate::integrations::record_muse_status(MuseStatus {
                pairing_digest: Some(digest),
                state: err.state(),
                muse_name: None,
                checked_at_ms: Some(now),
                last_used_at_ms: prev.last_used_at_ms.or(Some(now)),
            });
            Err(err)
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn ask_inner(
    config: &MuseConfig,
    utterance: &str,
    kind: RequestKind,
    existing_session: Option<&str>,
    api_root_override: Option<&str>,
    ws_url_override: Option<&str>,
    persist_refresh: bool,
    deadline: Instant,
) -> Result<(MuseReply, Option<String>, Option<String>), MuseError> {
    let pairing = config.pairing.as_ref().ok_or(MuseError::NotConfigured)?;
    let vm = resolve_vm(config, api_root_override, persist_refresh, deadline).await?;
    let ws_url = ws_url_override
        .map(str::to_owned)
        .unwrap_or_else(|| build_noise_ws_url(pairing.effective_noise_host(), &vm.vm_id));
    let mut session = Box::pin(MuseSession::connect(&ws_url, &vm.vm_auth_token, deadline)).await?;
    let work_deadline = deadline.checked_sub(CLOSE_RESERVE).unwrap_or(deadline);
    let result = match kind {
        RequestKind::Ask => {
            let prompt = normalize_request(utterance);
            session
                .chat_turn(&pairing.node_id, &prompt, existing_session, work_deadline)
                .await
        }
        RequestKind::Status => {
            let sid = existing_session.unwrap_or("");
            session.observe_status(sid, work_deadline).await
        }
    };
    session.close().await;
    result.map(|(reply, sid)| (reply, sid, None))
}

fn build_noise_ws_url(noise_host: &str, vm_id: &str) -> String {
    let encoded_vm = percent_encode_component(vm_id);
    format!("wss://{noise_host}{NOISE_PATH}?vm_id={encoded_vm}")
}

fn percent_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        let safe = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            );
        if safe {
            out.push(byte as char);
        } else {
            use std::fmt::Write as _;
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

// ============================================================================
// Noise XX WebSocket Session (`link_client.py` + `muse_turn.py`)
// ============================================================================

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct MuseSession {
    ws: WsStream,
    transport: noise::NoiseTransport,
    pending_frames: Vec<noise::DecryptedFrame>,
}

impl MuseSession {
    async fn connect(
        ws_url: &str,
        vm_auth_token: &str,
        deadline: Instant,
    ) -> Result<Self, MuseError> {
        let mut request = ws_url
            .into_client_request()
            .map_err(|_| MuseError::Protocol("invalid noise url".into()))?;
        request.headers_mut().insert(
            AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {vm_auth_token}"))
                .map_err(|_| MuseError::Protocol("invalid vm bearer".into()))?,
        );
        request
            .headers_mut()
            .insert(USER_AGENT, HeaderValue::from_static(LUMA_USER_AGENT));

        let ws_config = WebSocketConfig {
            max_message_size: Some(MAX_WS_MESSAGE_BYTES),
            max_frame_size: Some(MAX_WS_MESSAGE_BYTES),
            ..Default::default()
        };

        let connect_deadline = deadline.min(Instant::now() + HANDSHAKE_LIMIT);
        let remaining = connect_deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(MuseError::TimedOut);
        }

        let (mut ws, _) = match tokio::time::timeout(
            remaining,
            tokio_tungstenite::connect_async_with_config(request, Some(ws_config), false),
        )
        .await
        {
            Ok(Ok(pair)) => pair,
            Ok(Err(tokio_tungstenite::tungstenite::Error::Http(resp)))
                if resp.status() == StatusCode::UNAUTHORIZED
                    || resp.status() == StatusCode::FORBIDDEN =>
            {
                return Err(MuseError::SocketRefused);
            }
            Ok(Err(_)) => return Err(MuseError::Unavailable),
            Err(_) => return Err(MuseError::TimedOut),
        };

        // Noise_XX_25519_AESGCM_SHA256 handshake (3 messages).
        let mut initiator = noise::NoiseXXInitiator::new();
        let msg1 = initiator
            .write_message1()
            .map_err(|e| MuseError::Protocol(e.to_string()))?;
        Self::ws_send_bin(&mut ws, msg1, connect_deadline).await?;
        let msg2 = Self::ws_recv_bin(&mut ws, connect_deadline).await?;
        initiator
            .read_message2(&msg2)
            .map_err(|e| MuseError::Protocol(e.to_string()))?;
        let msg3 = initiator
            .write_message3()
            .map_err(|e| MuseError::Protocol(e.to_string()))?;
        Self::ws_send_bin(&mut ws, msg3, connect_deadline).await?;
        let (send, recv) = initiator
            .split()
            .map_err(|e| MuseError::Protocol(e.to_string()))?;

        Ok(Self {
            ws,
            transport: noise::NoiseTransport::new(send, recv),
            pending_frames: Vec::new(),
        })
    }

    async fn ws_send_bin(
        ws: &mut WsStream,
        data: Vec<u8>,
        deadline: Instant,
    ) -> Result<(), MuseError> {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(MuseError::TimedOut);
        }
        match tokio::time::timeout(remaining, ws.send(WsMessage::Binary(data))).await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(_)) => Err(MuseError::Dropped),
            Err(_) => Err(MuseError::TimedOut),
        }
    }

    async fn ws_recv_bin(ws: &mut WsStream, deadline: Instant) -> Result<Vec<u8>, MuseError> {
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(MuseError::TimedOut);
            }
            match tokio::time::timeout(remaining, ws.next()).await {
                Ok(Some(Ok(WsMessage::Binary(bytes)))) => return Ok(bytes),
                Ok(Some(Ok(WsMessage::Ping(payload)))) => {
                    let _ = ws.send(WsMessage::Pong(payload)).await;
                }
                Ok(Some(Ok(WsMessage::Pong(_)))) => continue,
                Ok(Some(Ok(WsMessage::Close(_)))) | Ok(None) => return Err(MuseError::Dropped),
                Ok(Some(Ok(WsMessage::Text(_)))) => {
                    return Err(MuseError::Protocol(
                        "unexpected text websocket frame".into(),
                    ));
                }
                Ok(Some(Ok(WsMessage::Frame(_)))) => continue,
                Ok(Some(Err(_))) => return Err(MuseError::Dropped),
                Err(_) => return Err(MuseError::TimedOut),
            }
        }
    }

    async fn send_frames(
        &mut self,
        frames: Vec<Vec<u8>>,
        deadline: Instant,
    ) -> Result<(), MuseError> {
        for frame in frames {
            Self::ws_send_bin(&mut self.ws, frame, deadline).await?;
        }
        Ok(())
    }

    async fn next_decrypted(
        &mut self,
        deadline: Instant,
    ) -> Result<noise::DecryptedFrame, MuseError> {
        if !self.pending_frames.is_empty() {
            return Ok(self.pending_frames.remove(0));
        }
        loop {
            let raw = Self::ws_recv_bin(&mut self.ws, deadline).await?;
            if let Some(frame) = self
                .transport
                .decrypt_frame(&raw)
                .map_err(|e| MuseError::Protocol(e.to_string()))?
            {
                return Ok(frame);
            }
        }
    }

    fn standard_headers(extra: Vec<(&str, &str)>) -> Vec<proto::Header> {
        let mut headers: Vec<proto::Header> = extra
            .into_iter()
            .map(|(k, v)| proto::Header {
                key: k.to_owned(),
                value: v.to_owned(),
            })
            .collect();
        headers.push(proto::Header {
            key: "x-request-id".to_owned(),
            value: uuid::Uuid::new_v4().to_string(),
        });
        headers.push(proto::Header {
            key: "x-app-id".to_owned(),
            value: APP_ID.to_owned(),
        });
        headers
    }

    /// Buffered JSON HTTP request over Noise (`GET /api/gadget/me` or `POST /chat/stream`).
    async fn buffered_request(
        &mut self,
        method: &str,
        path: &str,
        body: Vec<u8>,
        service: i32,
        extra_headers: Vec<(&str, &str)>,
        deadline: Instant,
    ) -> Result<(i32, Vec<u8>), MuseError> {
        let headers = Self::standard_headers(extra_headers);
        let (stream_id, frames) = self
            .transport
            .encrypt_http_request(method, path, body, service, headers)
            .map_err(|e| MuseError::Protocol(e.to_string()))?;
        self.send_frames(frames, deadline).await?;

        let mut status = 0i32;
        let mut got_response = false;
        let mut out = Vec::new();
        let mut deferred = Vec::new();
        let result = loop {
            let frame = match self.next_decrypted(deadline).await {
                Ok(f) => f,
                Err(err) => break Err(err),
            };
            if frame.stream_id != stream_id {
                deferred.push(frame);
                continue;
            }
            match frame.kind {
                noise::DecryptedKind::Response(resp) => {
                    status = resp.status;
                    got_response = true;
                    if out.len() + resp.body.len() > MAX_HTTP_RESPONSE_BYTES {
                        break Err(MuseError::Protocol("response body oversized".into()));
                    }
                    out.extend_from_slice(&resp.body);
                    if resp.end_body {
                        break Ok((status, out));
                    }
                }
                noise::DecryptedKind::BodyChunk(chunk) => {
                    if out.len() + chunk.data.len() > MAX_HTTP_RESPONSE_BYTES {
                        break Err(MuseError::Protocol("response body oversized".into()));
                    }
                    out.extend_from_slice(&chunk.data);
                    if chunk.end_body {
                        if !got_response {
                            break Err(MuseError::Protocol("body ended before response".into()));
                        }
                        break Ok((status, out));
                    }
                }
                noise::DecryptedKind::Reset => break Err(MuseError::Dropped),
            }
        };
        if !deferred.is_empty() {
            deferred.append(&mut self.pending_frames);
            self.pending_frames = deferred;
        }
        result
    }

    async fn gadget_me(&mut self, deadline: Instant) -> Result<Option<String>, MuseError> {
        let (status, body) = self
            .buffered_request(
                "GET",
                GADGET_ME_PATH,
                Vec::new(),
                SERVICE_GADGET,
                Vec::new(),
                deadline,
            )
            .await?;
        if !(200..300).contains(&status) {
            if status == 401 || status == 403 {
                return Err(MuseError::SocketRefused);
            }
            return Err(MuseError::Unavailable);
        }
        let parsed: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        let name = parsed
            .pointer("/result/muse_name")
            .or_else(|| parsed.get("muse_name"))
            .and_then(Value::as_str)
            .and_then(sanitize_muse_name);
        Ok(name)
    }

    async fn open_subscribe(
        &mut self,
        session_id: Option<&str>,
        deadline: Instant,
    ) -> Result<(i64, Vec<u8>), MuseError> {
        let body = match session_id.filter(|s| !s.is_empty()) {
            Some(sid) => serde_json::to_vec(&json!({ "session_id": sid })).unwrap_or_default(),
            None => b"{}".to_vec(),
        };
        let headers = Self::standard_headers(vec![
            ("Content-Type", "application/json"),
            ("Accept", "application/x-ndjson"),
        ]);
        let (sub_stream_id, frames) = self
            .transport
            .encrypt_http_request("POST", CHAT_SUBSCRIBE_PATH, body, SERVICE_DAEMON, headers)
            .map_err(|e| MuseError::Protocol(e.to_string()))?;
        self.send_frames(frames, deadline).await?;

        let mut initial_bytes = Vec::new();
        loop {
            let frame = self.next_decrypted(deadline).await?;
            if frame.stream_id != sub_stream_id {
                continue;
            }
            match frame.kind {
                noise::DecryptedKind::Response(resp) => {
                    if !(200..300).contains(&resp.status) {
                        return Err(if resp.status == 401 || resp.status == 403 {
                            MuseError::SocketRefused
                        } else {
                            MuseError::Unavailable
                        });
                    }
                    initial_bytes.extend_from_slice(&resp.body);
                    return Ok((sub_stream_id, initial_bytes));
                }
                noise::DecryptedKind::Reset => return Err(MuseError::Dropped),
                noise::DecryptedKind::BodyChunk(_) => continue,
            }
        }
    }

    async fn reset_stream(&mut self, stream_id: i64, service: i32) {
        if let Ok(frames) =
            self.transport
                .encrypt_reset(stream_id, service, RESET_CANCELLED, "turn ended")
        {
            let _ = self
                .send_frames(frames, Instant::now() + Duration::from_millis(500))
                .await;
        }
    }

    async fn chat_turn(
        &mut self,
        node_id: &str,
        message: &str,
        session_id: Option<&str>,
        deadline: Instant,
    ) -> Result<(MuseReply, Option<String>), MuseError> {
        let (sub_stream_id, initial_buf) = self.open_subscribe(session_id, deadline).await?;

        let mut req_body = json!({
            "message": message,
            "output_modality": "text",
            "device_id": node_id,
            "device": "mcu-wearable",
        });
        if let Some(sid) = session_id.filter(|s| !s.is_empty()) {
            req_body["session_id"] = Value::String(sid.to_owned());
        }
        let body_bytes = serde_json::to_vec(&req_body).unwrap_or_default();
        let (chat_status, chat_body) = self
            .buffered_request(
                "POST",
                CHAT_STREAM_PATH,
                body_bytes,
                SERVICE_DAEMON,
                vec![("Content-Type", "application/json")],
                deadline,
            )
            .await?;
        if !(200..300).contains(&chat_status) {
            self.reset_stream(sub_stream_id, SERVICE_DAEMON).await;
            return Err(if chat_status == 401 || chat_status == 403 {
                MuseError::SocketRefused
            } else {
                MuseError::Unavailable
            });
        }
        let ack: Value = serde_json::from_slice(&chat_body).unwrap_or(Value::Null);
        let ack_result = ack.get("result").filter(|v| v.is_object()).unwrap_or(&ack);
        let resolved_session = ack_result
            .get("session_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| session_id.map(str::to_owned));

        let mut tracker = TurnTracker::new(resolved_session.clone(), ack_result);
        let mut ndjson_buf = initial_buf;
        tracker.drain_ndjson(&mut ndjson_buf)?;

        let reply = self
            .collect_turn(sub_stream_id, &mut tracker, &mut ndjson_buf, deadline)
            .await;
        self.reset_stream(sub_stream_id, SERVICE_DAEMON).await;
        match reply {
            // Muse acknowledged the question and named its session, so the wearer
            // can ask to check on it. Losing the session here would leave that
            // follow-up with no conversation to check.
            Err(MuseError::TimedOut) if resolved_session.is_some() => Ok((
                MuseReply {
                    text: "Muse is still working on that. Ask me to check on Muse in a moment."
                        .to_owned(),
                    working: true,
                },
                resolved_session,
            )),
            reply => reply.map(|r| (r, resolved_session)),
        }
    }

    async fn observe_status(
        &mut self,
        session_id: &str,
        deadline: Instant,
    ) -> Result<(MuseReply, Option<String>), MuseError> {
        let (sub_stream_id, mut ndjson_buf) =
            self.open_subscribe(Some(session_id), deadline).await?;
        let mut tracker = TurnTracker::status_only(Some(session_id.to_owned()));
        tracker.drain_ndjson(&mut ndjson_buf)?;
        let reply = self
            .collect_turn(sub_stream_id, &mut tracker, &mut ndjson_buf, deadline)
            .await;
        self.reset_stream(sub_stream_id, SERVICE_DAEMON).await;
        match reply {
            Ok(r) => Ok((r, Some(session_id.to_owned()))),
            Err(MuseError::TimedOut) => Ok((
                MuseReply {
                    text: "Muse hasn't posted a new update yet.".to_owned(),
                    working: true,
                },
                Some(session_id.to_owned()),
            )),
            Err(err) => Err(err),
        }
    }

    async fn collect_turn(
        &mut self,
        sub_stream_id: i64,
        tracker: &mut TurnTracker,
        ndjson_buf: &mut Vec<u8>,
        deadline: Instant,
    ) -> Result<MuseReply, MuseError> {
        loop {
            if tracker.is_complete() {
                return Ok(tracker.render());
            }
            let wait_until = tracker.next_wait_deadline(deadline);
            if wait_until <= Instant::now() {
                if tracker.has_text() {
                    return Ok(tracker.render());
                }
                if tracker.busy {
                    return Ok(MuseReply {
                        text: "Muse is still working on that. Ask me to check on Muse in a moment."
                            .to_owned(),
                        working: true,
                    });
                }
                return Err(MuseError::TimedOut);
            }

            match self.next_decrypted(wait_until).await {
                Ok(frame) if frame.stream_id == sub_stream_id => match frame.kind {
                    noise::DecryptedKind::BodyChunk(chunk) => {
                        if ndjson_buf.len() + chunk.data.len() > MAX_CHAT_EVENT_BYTES * 2 {
                            return Err(MuseError::Protocol("chat stream buffer exceeded".into()));
                        }
                        ndjson_buf.extend_from_slice(&chunk.data);
                        tracker.drain_ndjson(ndjson_buf)?;
                        if chunk.end_body {
                            if !ndjson_buf.is_empty() {
                                tracker.feed_line(ndjson_buf)?;
                                ndjson_buf.clear();
                            }
                            return if tracker.has_text() {
                                Ok(tracker.render())
                            } else {
                                Err(MuseError::Dropped)
                            };
                        }
                    }
                    noise::DecryptedKind::Reset => {
                        return if tracker.has_text() {
                            Ok(tracker.render())
                        } else {
                            Err(MuseError::Dropped)
                        };
                    }
                    noise::DecryptedKind::Response(_) => continue,
                },
                Ok(_) => continue,
                Err(MuseError::TimedOut) => {
                    if tracker.has_text() {
                        return Ok(tracker.render());
                    }
                    if tracker.busy {
                        return Ok(MuseReply {
                            text: "Muse is still working on that. Ask me to check on Muse in a moment."
                                .to_owned(),
                            working: true,
                        });
                    }
                    return Err(MuseError::TimedOut);
                }
                Err(err) => {
                    if tracker.has_text() {
                        return Ok(tracker.render());
                    }
                    return Err(err);
                }
            }
        }
    }

    async fn close(&mut self) {
        let _ = tokio::time::timeout(Duration::from_millis(500), self.ws.close(None)).await;
    }
}

// ============================================================================
// Turn correlation (`muse_turn.py`)
// ============================================================================

#[derive(Default)]
struct ReplyEntry {
    text: String,
    done: bool,
}

struct TurnTracker {
    session_id: Option<String>,
    user_ids: HashSet<String>,
    status_only: bool,
    replies_order: Vec<String>,
    replies: HashMap<String, ReplyEntry>,
    busy: bool,
    task_finished_at: Option<Instant>,
    last_text_at: Option<Instant>,
}

impl TurnTracker {
    fn new(session_id: Option<String>, ack: &Value) -> Self {
        let mut user_ids = HashSet::new();
        for key in ["message_id", "reply_to_message_id"] {
            if let Some(id) = ack
                .get(key)
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                user_ids.insert(id.to_owned());
            }
        }
        Self {
            session_id,
            user_ids,
            status_only: false,
            replies_order: Vec::new(),
            replies: HashMap::new(),
            busy: false,
            task_finished_at: None,
            last_text_at: None,
        }
    }

    fn status_only(session_id: Option<String>) -> Self {
        Self {
            session_id,
            user_ids: HashSet::new(),
            status_only: true,
            replies_order: Vec::new(),
            replies: HashMap::new(),
            busy: false,
            task_finished_at: None,
            last_text_at: None,
        }
    }

    fn drain_ndjson(&mut self, buf: &mut Vec<u8>) -> Result<(), MuseError> {
        while let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = buf.drain(..=pos).collect();
            self.feed_line(&line)?;
        }
        Ok(())
    }

    fn feed_line(&mut self, raw: &[u8]) -> Result<(), MuseError> {
        if raw.len() > MAX_CHAT_EVENT_BYTES {
            return Err(MuseError::Protocol("chat event exceeds 256 KiB".into()));
        }
        let Ok(text) = std::str::from_utf8(raw) else {
            return Ok(());
        };
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        let Ok(event) = serde_json::from_str::<Value>(trimmed) else {
            return Ok(());
        };
        if event.get("type").and_then(Value::as_str) != Some("event") {
            return Ok(());
        }
        let Some(name) = event.get("event").and_then(Value::as_str) else {
            return Ok(());
        };
        let Some(payload) = event.get("payload").and_then(Value::as_object) else {
            return Ok(());
        };

        let event_session = payload
            .get("session_id")
            .or_else(|| event.get("session_id"))
            .and_then(Value::as_str);
        if let (Some(want), Some(got)) = (self.session_id.as_deref(), event_session)
            && want != got
        {
            return Ok(());
        }

        match name {
            "agent.status" => {
                if let Some(code) = payload.get("activity_code").and_then(Value::as_str) {
                    self.busy = !matches!(code, "idle" | "online");
                }
            }
            "task.status" => {
                if let Some(status) = payload.get("status").and_then(Value::as_str) {
                    if matches!(
                        status,
                        "completed" | "failed" | "errored" | "cancelled" | "canceled"
                    ) {
                        self.busy = false;
                        self.task_finished_at = Some(Instant::now());
                    } else {
                        self.busy = true;
                    }
                }
            }
            "delta.message_start"
            | "delta.text_append"
            | "delta.message_done"
            | "message.assistant" => {
                let Some(msg_id) = payload
                    .get("message_id")
                    .or_else(|| payload.get("id"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                else {
                    return Ok(());
                };
                if !self.status_only
                    && !self.user_ids.is_empty()
                    && !self.replies.contains_key(msg_id)
                {
                    let parent = payload
                        .get("reply_to_message_id")
                        .or_else(|| payload.get("parent_message_id"))
                        .and_then(Value::as_str);
                    if let Some(p) = parent
                        && !self.user_ids.contains(p)
                    {
                        return Ok(());
                    }
                }
                if !self.replies.contains_key(msg_id) {
                    if self.replies.len() >= 32 {
                        return Ok(());
                    }
                    self.replies_order.push(msg_id.to_owned());
                    self.replies
                        .insert(msg_id.to_owned(), ReplyEntry::default());
                }
                let entry = self.replies.get_mut(msg_id).expect("just inserted");
                if name == "delta.text_append"
                    && !entry.done
                    && let Some(delta) = payload.get("text").and_then(Value::as_str)
                {
                    let cleaned = strip_controls(delta);
                    if entry.text.len() + cleaned.len() > MAX_REPLY_BYTES {
                        return Err(MuseError::Protocol("Muse reply exceeds 64 KiB".into()));
                    }
                    entry.text.push_str(&cleaned);
                    self.last_text_at = Some(Instant::now());
                }
                if matches!(name, "delta.message_done" | "message.assistant") {
                    if let Some(final_text) = extract_completed_text(payload, msg_id) {
                        let cleaned = strip_controls(&final_text);
                        if cleaned.len() > MAX_REPLY_BYTES {
                            return Err(MuseError::Protocol("Muse reply exceeds 64 KiB".into()));
                        }
                        entry.text = cleaned;
                        self.last_text_at = Some(Instant::now());
                    }
                    if name == "delta.message_done"
                        || payload.get("display_text_ready").and_then(Value::as_bool) != Some(false)
                    {
                        entry.done = true;
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn has_text(&self) -> bool {
        self.replies.values().any(|r| !r.text.trim().is_empty())
    }

    fn all_done(&self) -> bool {
        !self.replies.is_empty() && self.replies.values().all(|r| r.done)
    }

    fn is_complete(&self) -> bool {
        if self.has_text() && self.all_done() && !self.busy {
            return true;
        }
        if let Some(finished_at) = self.task_finished_at {
            if self.has_text() {
                return true;
            }
            if Instant::now().saturating_duration_since(finished_at) >= EMPTY_REPLY_GRACE {
                return true;
            }
        }
        false
    }

    fn next_wait_deadline(&self, overall: Instant) -> Instant {
        let mut target = overall;
        if self.has_text() && self.all_done() {
            if let Some(last) = self.last_text_at {
                target = target.min(last + REPLY_QUIET);
            }
        }
        if let Some(finished) = self.task_finished_at {
            target = target.min(finished + EMPTY_REPLY_GRACE);
        }
        target
    }

    fn render(&self) -> MuseReply {
        let parts: Vec<&str> = self
            .replies_order
            .iter()
            .filter_map(|id| self.replies.get(id))
            .map(|entry| entry.text.trim())
            .filter(|s| !s.is_empty())
            .collect();
        let text = if parts.is_empty() {
            "Muse finished without sending a text reply.".to_owned()
        } else {
            parts.join("\n\n")
        };
        MuseReply {
            text,
            working: self.busy,
        }
    }
}

fn extract_completed_text(
    payload: &serde_json::Map<String, Value>,
    message_id: &str,
) -> Option<String> {
    if let Some(s) = payload.get("display_text").and_then(Value::as_str) {
        return Some(s.to_owned());
    }
    if let Some(transcript) = payload.get("transcript") {
        if let Some(s) = transcript.as_str() {
            return Some(s.to_owned());
        }
        if let Some(messages) = transcript.get("messages").and_then(Value::as_array) {
            let matching = messages
                .iter()
                .filter(|m| m.get("role").and_then(Value::as_str) == Some("assistant"))
                .filter(|m| m.get("id").and_then(Value::as_str) == Some(message_id))
                .next_back()
                .or_else(|| {
                    messages
                        .iter()
                        .filter(|m| m.get("role").and_then(Value::as_str) == Some("assistant"))
                        .next_back()
                });
            if let Some(content) = matching
                .and_then(|m| m.get("content"))
                .and_then(Value::as_array)
            {
                let texts: Vec<&str> = content
                    .iter()
                    .filter(|item| item.get("type").and_then(Value::as_str) == Some("text"))
                    .filter_map(|item| item.get("text").and_then(Value::as_str))
                    .collect();
                if !texts.is_empty() {
                    return Some(texts.join("\n"));
                }
            }
        }
    }
    payload
        .get("content")
        .and_then(Value::as_str)
        .map(str::to_owned)
}

// ============================================================================
// Protobuf wire types (`noise/envelope.py` + `noise/framing.py`)
// ============================================================================

pub(crate) mod proto {
    use prost::Message;

    #[derive(Clone, PartialEq, Message)]
    pub struct NoiseTransportFrame {
        #[prost(int64, tag = "1")]
        pub chunk_id: i64,
        #[prost(uint32, tag = "2")]
        pub chunk_index: u32,
        #[prost(uint32, tag = "3")]
        pub total_chunks: u32,
        #[prost(bytes = "vec", tag = "4")]
        pub payload: Vec<u8>,
    }

    #[derive(Clone, PartialEq, Message)]
    pub struct Header {
        #[prost(string, tag = "1")]
        pub key: String,
        #[prost(string, tag = "2")]
        pub value: String,
    }

    #[derive(Clone, PartialEq, Message)]
    pub struct ApplicationRequest {
        #[prost(string, tag = "1")]
        pub verb: String,
        #[prost(string, tag = "2")]
        pub path: String,
        #[prost(message, repeated, tag = "3")]
        pub headers: Vec<Header>,
        #[prost(bytes = "vec", tag = "4")]
        pub body: Vec<u8>,
        #[prost(bool, tag = "5")]
        pub end_body: bool,
    }

    #[derive(Clone, PartialEq, Message)]
    pub struct ApplicationResponse {
        #[prost(int32, tag = "1")]
        pub status: i32,
        #[prost(message, repeated, tag = "2")]
        pub headers: Vec<Header>,
        #[prost(bytes = "vec", tag = "3")]
        pub body: Vec<u8>,
        #[prost(bool, tag = "4")]
        pub end_body: bool,
    }

    #[derive(Clone, PartialEq, Message)]
    pub struct BodyChunk {
        #[prost(bytes = "vec", tag = "1")]
        pub data: Vec<u8>,
        #[prost(bool, tag = "2")]
        pub end_body: bool,
    }

    #[derive(Clone, PartialEq, Message)]
    pub struct Reset {
        #[prost(int32, tag = "1")]
        pub code: i32,
        #[prost(string, tag = "2")]
        pub reason: String,
    }

    #[derive(Clone, PartialEq, Message)]
    pub struct ServiceFrame {
        #[prost(int64, tag = "1")]
        pub stream_id: i64,
        #[prost(message, optional, tag = "2")]
        pub request: Option<ApplicationRequest>,
        #[prost(message, optional, tag = "3")]
        pub response: Option<ApplicationResponse>,
        #[prost(message, optional, tag = "4")]
        pub body_chunk: Option<BodyChunk>,
        #[prost(message, optional, tag = "5")]
        pub reset: Option<Reset>,
    }

    #[derive(Clone, PartialEq, Message)]
    pub struct ServiceRequest {
        #[prost(int32, tag = "1")]
        pub service: i32,
        #[prost(bytes = "vec", tag = "2")]
        pub payload: Vec<u8>,
    }

    #[derive(Clone, PartialEq, Message)]
    pub struct ServiceResponse {
        #[prost(bytes = "vec", tag = "1")]
        pub payload: Vec<u8>,
    }
}

// ============================================================================
// Noise_XX_25519_AESGCM_SHA256 + NoiseTransport (`noise/noise_xx.py`, `transport.py`)
// ============================================================================

pub(crate) mod noise {
    use super::*;

    const PROTOCOL_NAME: &[u8] = b"Noise_XX_25519_AESGCM_SHA256";
    const DH_KEY_LEN: usize = 32;
    const AEAD_TAG_LEN: usize = 16;
    const MIN_MSG2_LEN: usize = DH_KEY_LEN + (DH_KEY_LEN + AEAD_TAG_LEN) + AEAD_TAG_LEN;
    #[cfg(test)]
    const MIN_MSG3_LEN: usize = (DH_KEY_LEN + AEAD_TAG_LEN) + AEAD_TAG_LEN;
    const MAX_SAFE_NONCE: u64 = (1u64 << 53) - 1;
    const MAX_CHUNK_PAYLOAD: usize = 65_489;
    const MAX_PENDING_ASSEMBLIES: usize = 16;
    const MAX_TOTAL_CHUNKS: usize = 256;
    const MAX_ASSEMBLY_BYTES: usize = 16 * 1024 * 1024;

    const LOW_ORDER_POINTS: [[u8; 32]; 7] = [
        [0u8; 32],
        [
            1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            0, 0, 0,
        ],
        [
            0xE0, 0xEB, 0x7A, 0x7C, 0x3B, 0x41, 0xB8, 0xAE, 0x16, 0x56, 0xE3, 0xFA, 0xF1, 0x9F,
            0xC4, 0x6A, 0xDA, 0x09, 0x8D, 0xEB, 0x9C, 0x32, 0xB1, 0xFD, 0x86, 0x62, 0x05, 0x16,
            0x5F, 0x49, 0xB8, 0x00,
        ],
        [
            0x5F, 0x9C, 0x95, 0xBC, 0xA3, 0x50, 0x8C, 0x24, 0xB1, 0xD0, 0xB1, 0x55, 0x9C, 0x83,
            0xEF, 0x5B, 0x04, 0x44, 0x5C, 0xC4, 0x58, 0x1C, 0x8E, 0x86, 0xD8, 0x22, 0x4E, 0xDD,
            0xD0, 0x9F, 0x11, 0x57,
        ],
        [
            0xEC, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
            0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
            0xFF, 0xFF, 0xFF, 0x7F,
        ],
        [
            0xED, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
            0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
            0xFF, 0xFF, 0xFF, 0x7F,
        ],
        [
            0xEE, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
            0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
            0xFF, 0xFF, 0xFF, 0x7F,
        ],
    ];

    #[derive(Debug, thiserror::Error)]
    #[error("{0}")]
    pub struct NoiseError(pub String);

    fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
        let mut block = [0u8; 64];
        if key.len() > 64 {
            let hashed = Sha256::digest(key);
            block[..32].copy_from_slice(&hashed);
        } else {
            block[..key.len()].copy_from_slice(key);
        }
        let mut ipad = [0x36u8; 64];
        let mut opad = [0x5cu8; 64];
        for i in 0..64 {
            ipad[i] ^= block[i];
            opad[i] ^= block[i];
        }
        let mut inner = Sha256::new();
        inner.update(ipad);
        inner.update(data);
        let inner_digest = inner.finalize();
        let mut outer = Sha256::new();
        outer.update(opad);
        outer.update(inner_digest);
        let mut out = [0u8; 32];
        out.copy_from_slice(&outer.finalize());
        out
    }

    fn hkdf2(chaining_key: &[u8; 32], ikm: &[u8]) -> ([u8; 32], [u8; 32]) {
        let temp_key = hmac_sha256(chaining_key, ikm);
        let output1 = hmac_sha256(&temp_key, &[1u8]);
        let mut input2 = Vec::with_capacity(33);
        input2.extend_from_slice(&output1);
        input2.push(2u8);
        let output2 = hmac_sha256(&temp_key, &input2);
        (output1, output2)
    }

    fn build_nonce(nonce: u64) -> [u8; 12] {
        let mut iv = [0u8; 12];
        iv[4..12].copy_from_slice(&nonce.to_be_bytes());
        iv
    }

    pub struct CipherState {
        cipher: Option<Aes256Gcm>,
        nonce: u64,
        poisoned: bool,
    }

    impl CipherState {
        fn empty() -> Self {
            Self {
                cipher: None,
                nonce: 0,
                poisoned: false,
            }
        }

        fn keyed(key: &[u8; 32]) -> Self {
            Self {
                cipher: Some(Aes256Gcm::new_from_slice(key).expect("32-byte key")),
                nonce: 0,
                poisoned: false,
            }
        }

        pub fn encrypt_with_ad(
            &mut self,
            ad: &[u8],
            plaintext: &[u8],
        ) -> Result<Vec<u8>, NoiseError> {
            if self.poisoned {
                return Err(NoiseError("cipher poisoned".into()));
            }
            let Some(cipher) = &self.cipher else {
                return Ok(plaintext.to_vec());
            };
            if self.nonce >= MAX_SAFE_NONCE {
                self.poisoned = true;
                return Err(NoiseError("nonce exhausted".into()));
            }
            let iv = build_nonce(self.nonce);
            self.nonce += 1;
            cipher
                .encrypt(
                    Nonce::from_slice(&iv),
                    Payload {
                        msg: plaintext,
                        aad: ad,
                    },
                )
                .map_err(|_| {
                    self.poisoned = true;
                    NoiseError("aes-gcm encrypt failed".into())
                })
        }

        pub fn decrypt_with_ad(
            &mut self,
            ad: &[u8],
            ciphertext: &[u8],
        ) -> Result<Vec<u8>, NoiseError> {
            if self.poisoned {
                return Err(NoiseError("cipher poisoned".into()));
            }
            let Some(cipher) = &self.cipher else {
                return Ok(ciphertext.to_vec());
            };
            if self.nonce >= MAX_SAFE_NONCE {
                self.poisoned = true;
                return Err(NoiseError("nonce exhausted".into()));
            }
            let iv = build_nonce(self.nonce);
            self.nonce += 1;
            cipher
                .decrypt(
                    Nonce::from_slice(&iv),
                    Payload {
                        msg: ciphertext,
                        aad: ad,
                    },
                )
                .map_err(|_| {
                    self.poisoned = true;
                    NoiseError("aes-gcm decrypt failed".into())
                })
        }
    }

    struct SymmetricState {
        ck: [u8; 32],
        h: [u8; 32],
        cipher: CipherState,
    }

    impl SymmetricState {
        fn new() -> Self {
            let mut h = [0u8; 32];
            h[..PROTOCOL_NAME.len()].copy_from_slice(PROTOCOL_NAME);
            let mut state = Self {
                ck: h,
                h,
                cipher: CipherState::empty(),
            };
            state.mix_hash(&[]);
            state
        }

        fn mix_hash(&mut self, data: &[u8]) {
            let mut hasher = Sha256::new();
            hasher.update(self.h);
            hasher.update(data);
            self.h.copy_from_slice(&hasher.finalize());
        }

        fn mix_key(&mut self, ikm: &[u8]) {
            let (ck, temp_k) = hkdf2(&self.ck, ikm);
            self.ck = ck;
            self.cipher = CipherState::keyed(&temp_k);
        }

        fn encrypt_and_hash(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, NoiseError> {
            let ct = self.cipher.encrypt_with_ad(&self.h, plaintext)?;
            self.mix_hash(&ct);
            Ok(ct)
        }

        fn decrypt_and_hash(&mut self, ciphertext: &[u8]) -> Result<Vec<u8>, NoiseError> {
            let pt = self.cipher.decrypt_with_ad(&self.h, ciphertext)?;
            self.mix_hash(ciphertext);
            Ok(pt)
        }

        fn split(&self) -> (CipherState, CipherState) {
            let (k1, k2) = hkdf2(&self.ck, &[]);
            (CipherState::keyed(&k1), CipherState::keyed(&k2))
        }
    }

    /// Noise_XX_25519_AESGCM_SHA256 initiator (`noise_xx.py`).
    ///
    /// Note: `ring::agreement::EphemeralPrivateKey` is consumed on each DH, so
    /// we generate two identical-usage keys? No: `ring` consumes the private key
    /// on `agree_ephemeral`, and Noise XX performs two DHs (`ee` and `es`) with
    /// initiator ephemeral `e`! Wait: let's verify — we need a reusable X25519
    /// key or scalar multiply! Since `ring::agreement::EphemeralPrivateKey` is
    /// single-use, we implement RFC 7748 X25519 directly (~45 lines of pure
    /// constant-time arithmetic? No, `p256` is not Curve25519 — wait: let's
    /// check if `ring` or `x25519` is needed, or RFC 7748 Montgomery ladder!).
    ///
    /// Actually, RFC 7748 X25519 is 50 lines of clean u128 Montgomery ladder
    /// with the exact RFC 7748 test vectors! Let's verify it against RFC 7748
    /// section 6.1 test vectors in our unit test!
    pub struct NoiseXXInitiator {
        ss: SymmetricState,
        e_priv: Option<[u8; 32]>,
        re: Option<[u8; 32]>,
    }

    impl NoiseXXInitiator {
        pub fn new() -> Self {
            Self {
                ss: SymmetricState::new(),
                e_priv: None,
                re: None,
            }
        }

        pub fn write_message1(&mut self) -> Result<Vec<u8>, NoiseError> {
            let (priv_key, pub_key) = generate_x25519()?;
            self.ss.mix_hash(&pub_key);
            let payload = self.ss.encrypt_and_hash(&[])?;
            self.e_priv = Some(priv_key);
            let mut out = Vec::with_capacity(DH_KEY_LEN + payload.len());
            out.extend_from_slice(&pub_key);
            out.extend_from_slice(&payload);
            Ok(out)
        }

        pub fn read_message2(&mut self, msg: &[u8]) -> Result<Vec<u8>, NoiseError> {
            if msg.len() < MIN_MSG2_LEN {
                return Err(NoiseError("NoiseXX message 2 too short".into()));
            }
            let mut re = [0u8; 32];
            re.copy_from_slice(&msg[..DH_KEY_LEN]);
            self.ss.mix_hash(&re);
            let e_priv = self
                .e_priv
                .ok_or_else(|| NoiseError("missing initiator ephemeral key".into()))?;
            let ee = x25519_scalar_dh(&e_priv, &re)?;
            self.ss.mix_key(&ee);

            let rs = self
                .ss
                .decrypt_and_hash(&msg[DH_KEY_LEN..DH_KEY_LEN + DH_KEY_LEN + AEAD_TAG_LEN])?;
            let es = x25519_scalar_dh(&e_priv, &rs)?;
            self.ss.mix_key(&es);

            let payload = self
                .ss
                .decrypt_and_hash(&msg[DH_KEY_LEN + DH_KEY_LEN + AEAD_TAG_LEN..])?;
            self.re = Some(re);
            Ok(payload)
        }

        pub fn write_message3(&mut self) -> Result<Vec<u8>, NoiseError> {
            let (s_priv, s_pub) = generate_x25519()?;
            let enc_s = self.ss.encrypt_and_hash(&s_pub)?;
            let re = self
                .re
                .ok_or_else(|| NoiseError("missing responder ephemeral key".into()))?;
            let se = x25519_scalar_dh(&s_priv, &re)?;
            self.ss.mix_key(&se);
            let enc_payload = self.ss.encrypt_and_hash(&[])?;
            let mut out = Vec::with_capacity(enc_s.len() + enc_payload.len());
            out.extend_from_slice(&enc_s);
            out.extend_from_slice(&enc_payload);
            Ok(out)
        }

        pub fn split(self) -> Result<(CipherState, CipherState), NoiseError> {
            Ok(self.ss.split())
        }
    }

    #[cfg(test)]
    pub struct NoiseXXResponder {
        ss: SymmetricState,
        e_priv: Option<[u8; 32]>,
    }

    #[cfg(test)]
    impl NoiseXXResponder {
        pub fn new() -> Self {
            Self {
                ss: SymmetricState::new(),
                e_priv: None,
            }
        }

        pub fn read_message1_and_write_message2(
            &mut self,
            msg1: &[u8],
        ) -> Result<Vec<u8>, NoiseError> {
            if msg1.len() < DH_KEY_LEN {
                return Err(NoiseError("message 1 too short".into()));
            }
            let re = &msg1[..DH_KEY_LEN];
            self.ss.mix_hash(re);
            self.ss.decrypt_and_hash(&msg1[DH_KEY_LEN..])?;

            let (e_priv, e_pub) = generate_x25519()?;
            self.ss.mix_hash(&e_pub);
            let ee = x25519_scalar_dh(&e_priv, re)?;
            self.ss.mix_key(&ee);

            let (s_priv, s_pub) = generate_x25519()?;
            let enc_s = self.ss.encrypt_and_hash(&s_pub)?;
            let es = x25519_scalar_dh(&s_priv, re)?;
            self.ss.mix_key(&es);

            let enc_payload = self.ss.encrypt_and_hash(&[])?;
            self.e_priv = Some(e_priv);
            let mut out = Vec::with_capacity(e_pub.len() + enc_s.len() + enc_payload.len());
            out.extend_from_slice(&e_pub);
            out.extend_from_slice(&enc_s);
            out.extend_from_slice(&enc_payload);
            Ok(out)
        }

        pub fn read_message3(&mut self, msg3: &[u8]) -> Result<(), NoiseError> {
            if msg3.len() < MIN_MSG3_LEN {
                return Err(NoiseError("message 3 too short".into()));
            }
            let rs = self
                .ss
                .decrypt_and_hash(&msg3[..DH_KEY_LEN + AEAD_TAG_LEN])?;
            let e_priv = self
                .e_priv
                .ok_or_else(|| NoiseError("missing responder ephemeral key".into()))?;
            let se = x25519_scalar_dh(&e_priv, &rs)?;
            self.ss.mix_key(&se);
            self.ss
                .decrypt_and_hash(&msg3[DH_KEY_LEN + AEAD_TAG_LEN..])?;
            Ok(())
        }

        pub fn split(self) -> (CipherState, CipherState) {
            let (c1, c2) = self.ss.split();
            // Responder sends on c2, receives on c1.
            (c2, c1)
        }
    }

    fn generate_x25519() -> Result<([u8; 32], [u8; 32]), NoiseError> {
        let mut priv_key = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut priv_key);
        let basepoint = [
            9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            0, 0, 0,
        ];
        let pub_key = x25519_rfc7748(&priv_key, &basepoint);
        Ok((priv_key, pub_key))
    }

    pub(crate) fn x25519_scalar_dh(
        priv_key: &[u8; 32],
        peer_pub: &[u8],
    ) -> Result<[u8; 32], NoiseError> {
        if peer_pub.len() != DH_KEY_LEN {
            return Err(NoiseError("invalid x25519 public key length".into()));
        }
        if LOW_ORDER_POINTS.iter().any(|p| p.as_slice() == peer_pub) {
            return Err(NoiseError("rejected low-order x25519 public key".into()));
        }
        let mut u = [0u8; 32];
        u.copy_from_slice(peer_pub);
        let shared = x25519_rfc7748(priv_key, &u);
        if shared == [0u8; 32] {
            return Err(NoiseError("x25519 produced all-zeros shared secret".into()));
        }
        Ok(shared)
    }

    // RFC 7748 Section 5 constant-time Montgomery ladder over GF(2^255 - 19).
    type Fe = [i64; 16];

    fn fe_add(a: &Fe, b: &Fe) -> Fe {
        let mut o = [0i64; 16];
        for i in 0..16 {
            o[i] = a[i] + b[i];
        }
        o
    }

    fn fe_sub(a: &Fe, b: &Fe) -> Fe {
        let mut o = [0i64; 16];
        for i in 0..16 {
            o[i] = a[i] - b[i];
        }
        o
    }

    fn fe_carry(o: &mut Fe) {
        for i in 0..16 {
            o[i] += 1 << 16;
            let c = o[i] >> 16;
            o[(i + 1) * usize::from(i < 15)] += c - 1 + 37 * (c - 1) * i64::from(i == 15);
            o[i] -= c << 16;
        }
    }

    fn fe_mul(a: &Fe, b: &Fe) -> Fe {
        let mut t = [0i64; 31];
        for i in 0..16 {
            for j in 0..16 {
                t[i + j] += a[i] * b[j];
            }
        }
        for i in 0..15 {
            t[i] += 38 * t[i + 16];
        }
        let mut o = [0i64; 16];
        o.copy_from_slice(&t[..16]);
        fe_carry(&mut o);
        fe_carry(&mut o);
        o
    }

    fn fe_sq(a: &Fe) -> Fe {
        fe_mul(a, a)
    }

    fn fe_cswap(p: &mut Fe, q: &mut Fe, b: i64) {
        let c = !(b - 1);
        for i in 0..16 {
            let t = c & (p[i] ^ q[i]);
            p[i] ^= t;
            q[i] ^= t;
        }
    }

    fn fe_from_bytes(input: &[u8; 32]) -> Fe {
        let mut o = [0i64; 16];
        for i in 0..16 {
            o[i] = i64::from(input[2 * i]) + (i64::from(input[2 * i + 1]) << 8);
        }
        o[15] &= 0x7fff;
        o
    }

    fn fe_to_bytes(n: &Fe) -> [u8; 32] {
        let mut t = *n;
        fe_carry(&mut t);
        fe_carry(&mut t);
        fe_carry(&mut t);
        let mut m = [0i64; 16];
        for _ in 0..2 {
            m[0] = t[0] - 0xffed;
            for i in 1..15 {
                m[i] = t[i] - 0xffff - ((m[i - 1] >> 16) & 1);
                m[i - 1] &= 0xffff;
            }
            m[15] = t[15] - 0x7fff - ((m[14] >> 16) & 1);
            let b = (m[15] >> 16) & 1;
            m[14] &= 0xffff;
            fe_cswap(&mut t, &mut m, 1 - b);
        }
        let mut o = [0u8; 32];
        for i in 0..16 {
            o[2 * i] = (t[i] & 0xff) as u8;
            o[2 * i + 1] = ((t[i] >> 8) & 0xff) as u8;
        }
        o
    }

    fn fe_inv(i: &Fe) -> Fe {
        let mut c = *i;
        for a in (0..=253).rev() {
            c = fe_sq(&c);
            if a != 2 && a != 4 {
                c = fe_mul(&c, i);
            }
        }
        c
    }

    pub(crate) fn x25519_rfc7748(scalar: &[u8; 32], u_bytes: &[u8; 32]) -> [u8; 32] {
        let mut k = *scalar;
        k[0] &= 248;
        k[31] &= 127;
        k[31] |= 64;

        let x_1 = fe_from_bytes(u_bytes);
        let mut x_2 = [0i64; 16];
        x_2[0] = 1;
        let mut z_2 = [0i64; 16];
        let mut x_3 = x_1;
        let mut z_3 = [0i64; 16];
        z_3[0] = 1;
        let a24 = {
            let mut f = [0i64; 16];
            f[0] = 0xdb41;
            f[1] = 1;
            f
        };

        let mut swap = 0i64;
        for t in (0..=254).rev() {
            let k_t = i64::from((k[t >> 3] >> (t & 7)) & 1);
            swap ^= k_t;
            fe_cswap(&mut x_2, &mut x_3, swap);
            fe_cswap(&mut z_2, &mut z_3, swap);
            swap = k_t;

            let a = fe_add(&x_2, &z_2);
            let aa = fe_sq(&a);
            let b = fe_sub(&x_2, &z_2);
            let bb = fe_sq(&b);
            let e = fe_sub(&aa, &bb);
            let c = fe_add(&x_3, &z_3);
            let d = fe_sub(&x_3, &z_3);
            let da = fe_mul(&d, &a);
            let cb = fe_mul(&c, &b);
            x_3 = fe_sq(&fe_add(&da, &cb));
            z_3 = fe_mul(&x_1, &fe_sq(&fe_sub(&da, &cb)));
            x_2 = fe_mul(&aa, &bb);
            z_2 = fe_mul(&e, &fe_add(&aa, &fe_mul(&a24, &e)));
        }
        fe_cswap(&mut x_2, &mut x_3, swap);
        fe_cswap(&mut z_2, &mut z_3, swap);
        fe_to_bytes(&fe_mul(&x_2, &fe_inv(&z_2)))
    }

    pub enum DecryptedKind {
        Response(proto::ApplicationResponse),
        BodyChunk(proto::BodyChunk),
        Reset,
    }

    pub struct DecryptedFrame {
        pub stream_id: i64,
        pub kind: DecryptedKind,
    }

    struct Assembly {
        chunks: HashMap<u32, Vec<u8>>,
        total: u32,
        total_bytes: usize,
    }

    pub struct NoiseTransport {
        send: CipherState,
        recv: CipherState,
        next_stream_id: i64,
        assemblies: HashMap<i64, Assembly>,
    }

    impl NoiseTransport {
        pub fn new(send: CipherState, recv: CipherState) -> Self {
            Self {
                send,
                recv,
                next_stream_id: 1,
                assemblies: HashMap::new(),
            }
        }

        pub fn encrypt_http_request(
            &mut self,
            verb: &str,
            path: &str,
            body: Vec<u8>,
            service: i32,
            headers: Vec<proto::Header>,
        ) -> Result<(i64, Vec<Vec<u8>>), NoiseError> {
            let stream_id = self.next_stream_id;
            self.next_stream_id += 1;
            let frame = proto::ServiceFrame {
                stream_id,
                request: Some(proto::ApplicationRequest {
                    verb: verb.to_owned(),
                    path: path.to_owned(),
                    headers,
                    body,
                    end_body: true,
                }),
                response: None,
                body_chunk: None,
                reset: None,
            };
            let frames = self.encrypt_service_frame(service, &frame)?;
            Ok((stream_id, frames))
        }

        pub fn encrypt_reset(
            &mut self,
            stream_id: i64,
            service: i32,
            code: i32,
            reason: &str,
        ) -> Result<Vec<Vec<u8>>, NoiseError> {
            let frame = proto::ServiceFrame {
                stream_id,
                request: None,
                response: None,
                body_chunk: None,
                reset: Some(proto::Reset {
                    code,
                    reason: reason.to_owned(),
                }),
            };
            self.encrypt_service_frame(service, &frame)
        }

        fn encrypt_service_frame(
            &mut self,
            service: i32,
            frame: &proto::ServiceFrame,
        ) -> Result<Vec<Vec<u8>>, NoiseError> {
            let req = proto::ServiceRequest {
                service,
                payload: frame.encode_to_vec(),
            };
            let plaintext = req.encode_to_vec();
            let total_chunks = plaintext.len().div_ceil(MAX_CHUNK_PAYLOAD).max(1);
            let chunk_id: i64 = rand::random();
            let mut out = Vec::with_capacity(total_chunks);
            for idx in 0..total_chunks {
                let start = idx * MAX_CHUNK_PAYLOAD;
                let end = (start + MAX_CHUNK_PAYLOAD).min(plaintext.len());
                let nf = proto::NoiseTransportFrame {
                    chunk_id: if total_chunks > 1 { chunk_id } else { 0 },
                    chunk_index: idx as u32,
                    total_chunks: total_chunks as u32,
                    payload: plaintext[start..end].to_vec(),
                };
                out.push(self.send.encrypt_with_ad(&[], &nf.encode_to_vec())?);
            }
            Ok(out)
        }

        pub fn decrypt_frame(
            &mut self,
            ciphertext: &[u8],
        ) -> Result<Option<DecryptedFrame>, NoiseError> {
            let plain = self.recv.decrypt_with_ad(&[], ciphertext)?;
            let nf = proto::NoiseTransportFrame::decode(plain.as_slice())
                .map_err(|_| NoiseError("invalid NoiseTransportFrame".into()))?;
            let assembled = if nf.total_chunks <= 1 {
                nf.payload
            } else {
                if nf.total_chunks as usize > MAX_TOTAL_CHUNKS || nf.chunk_index >= nf.total_chunks
                {
                    return Err(NoiseError("invalid chunk header".into()));
                }
                if !self.assemblies.contains_key(&nf.chunk_id)
                    && self.assemblies.len() >= MAX_PENDING_ASSEMBLIES
                {
                    return Err(NoiseError("too many pending noise assemblies".into()));
                }
                let entry = self
                    .assemblies
                    .entry(nf.chunk_id)
                    .or_insert_with(|| Assembly {
                        chunks: HashMap::new(),
                        total: nf.total_chunks,
                        total_bytes: 0,
                    });
                if entry.total != nf.total_chunks {
                    return Err(NoiseError("mismatched chunk total".into()));
                }
                if !entry.chunks.contains_key(&nf.chunk_index) {
                    entry.total_bytes += nf.payload.len();
                    if entry.total_bytes > MAX_ASSEMBLY_BYTES {
                        return Err(NoiseError("assembled noise message oversized".into()));
                    }
                    entry.chunks.insert(nf.chunk_index, nf.payload);
                }
                if entry.chunks.len() < entry.total as usize {
                    return Ok(None);
                }
                let mut completed = self.assemblies.remove(&nf.chunk_id).expect("present");
                let mut buf = Vec::with_capacity(completed.total_bytes);
                for idx in 0..completed.total {
                    if let Some(part) = completed.chunks.remove(&idx) {
                        buf.extend_from_slice(&part);
                    }
                }
                buf
            };
            let sr = proto::ServiceResponse::decode(assembled.as_slice())
                .map_err(|_| NoiseError("invalid ServiceResponse".into()))?;
            let sf = proto::ServiceFrame::decode(sr.payload.as_slice())
                .map_err(|_| NoiseError("invalid ServiceFrame".into()))?;
            let kind = if let Some(resp) = sf.response {
                DecryptedKind::Response(resp)
            } else if let Some(chunk) = sf.body_chunk {
                DecryptedKind::BodyChunk(chunk)
            } else if sf.reset.is_some() {
                DecryptedKind::Reset
            } else {
                return Ok(None);
            };
            Ok(Some(DecryptedFrame {
                stream_id: sf.stream_id,
                kind,
            }))
        }
    }
}

#[cfg(test)]
pub(crate) mod test_support {
    use super::*;

    pub async fn test_connection_against(
        config: &MuseConfig,
        api_root: &str,
        ws_url: &str,
    ) -> Result<Option<String>, MuseError> {
        test_connection_inner(
            config,
            Some(api_root),
            Some(ws_url),
            false,
            Instant::now() + Duration::from_secs(10),
        )
        .await
    }

    pub async fn ask_against(
        config: &MuseConfig,
        utterance: &str,
        kind: RequestKind,
        existing_session: Option<&str>,
        api_root: &str,
        ws_url: &str,
    ) -> Result<(MuseReply, Option<String>), MuseError> {
        let (reply, sid, _) = ask_inner(
            config,
            utterance,
            kind,
            existing_session,
            Some(api_root),
            Some(ws_url),
            false,
            Instant::now() + Duration::from_secs(10),
        )
        .await?;
        Ok((reply, sid))
    }
}
