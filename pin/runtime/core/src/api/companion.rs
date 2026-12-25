//! Pairing for the companion phone app's Bluetooth link.
//!
//! INFERRED: stock has no phone companion, so the link and its pairing are
//! Luma's own. Device Services' Android process serves the link
//! (`CompanionLinkService.kt`) and trusts exactly the phone that holds the
//! 32-byte key in `companion-link.key` beside the config. These routes are the
//! only writer of that file. They sit inside the admin-auth middleware and
//! Center carries them over USB only, so reading a pairing key takes the Pin in
//! hand.

use std::io::Write as _;
use std::path::{Path, PathBuf};

use axum::extract::State;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use rand::TryRng as _;
use serde::Serialize;
use tracing::{info, warn};

use super::ApiState;

/// Read by `CompanionPairingKey` in Device Services' Android process.
const KEY_FILE_NAME: &str = "companion-link.key";
const KEY_BYTES: usize = 32;
const PROTOCOL: &str = "luma-companion-v1";

pub fn router() -> Router<ApiState> {
    Router::new()
        .route("/", get(status))
        .route("/pairing", post(pair).delete(unpair))
}

#[derive(Serialize)]
struct CompanionStatus {
    paired: bool,
    protocol: &'static str,
}

#[derive(Serialize)]
struct Pairing {
    /// What the phone app scans. Shown once; pairing again replaces the key.
    pairing_uri: String,
}

#[derive(Serialize)]
struct Deleted {
    deleted: bool,
}

fn key_path(state: &ApiState) -> Option<PathBuf> {
    Some(state.config_path.parent()?.join(KEY_FILE_NAME))
}

async fn status(State(state): State<ApiState>) -> Json<CompanionStatus> {
    Json(CompanionStatus {
        paired: key_path(&state).is_some_and(|path| path.is_file()),
        protocol: PROTOCOL,
    })
}

/// Creates the pairing key, replacing any earlier one: the phone paired before
/// fails its next handshake.
async fn pair(State(state): State<ApiState>) -> Response {
    let Some(path) = key_path(&state) else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    match write_new_key(&path) {
        Ok(key) => {
            info!("companion pairing key created");
            let mut response = Json(Pairing {
                pairing_uri: format!("luma-pin://pair?v=1&key={key}"),
            })
            .into_response();
            response.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("no-store, private"),
            );
            response
        }
        Err(error) => {
            warn!(error = %error, "companion pairing key could not be written");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

async fn unpair(State(state): State<ApiState>) -> Response {
    let Some(path) = key_path(&state) else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    match std::fs::remove_file(&path) {
        Ok(()) => {
            info!("companion pairing key removed");
            Json(Deleted { deleted: true }).into_response()
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Json(Deleted { deleted: false }).into_response()
        }
        Err(error) => {
            warn!(error = %error, "companion pairing key could not be removed");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

/// Writes 32 fresh random bytes as 64 lowercase hex characters, owner-only and
/// renamed into place, and returns that text.
fn write_new_key(path: &Path) -> std::io::Result<String> {
    let mut key = [0_u8; KEY_BYTES];
    rand::rngs::SysRng
        .try_fill_bytes(&mut key)
        .map_err(|_| std::io::Error::other("system randomness unavailable"))?;
    let text: String = key.iter().map(|byte| format!("{byte:02x}")).collect();

    let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let written = (|| {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary)?;
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
        std::fs::rename(&temporary, path)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    written.map(|()| text)
}
