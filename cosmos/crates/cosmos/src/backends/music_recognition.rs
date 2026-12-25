//! Song recognition, AudD (`https://api.audd.io/`).
//!
//! INFERRED: stock firmware 45.20 has no song recognition, neither an action
//! nor a cloud call, so this is a Luma addition. The Pin records a few seconds
//! of the room after "what song is this" and uploads them (`http/admin.rs`
//! `device_music_recognition`); this adapter asks AudD which song that is.
//!
//! The credential is an API token the owner saves in Center. It travels in the
//! request body, never in a URL, and is never logged.

use super::{BackendError, http, key};

const API_TOKEN_VAR: &str = "COSMOS_AUDD_API_TOKEN";
const ENDPOINT: &str = "https://api.audd.io/";

/// The Pin records what stock's `Microphone` records: 16 kHz mono PCM16.
pub const SAMPLE_RATE_HZ: u32 = 16_000;
/// Shorter than this and a fingerprint has nothing to match.
pub const MIN_PCM_BYTES: usize = 2 * SAMPLE_RATE_HZ as usize * 2;
/// Twelve seconds: more than the Pin ever records.
pub const MAX_PCM_BYTES: usize = 12 * SAMPLE_RATE_HZ as usize * 2;

/// Every song-recognition observation starts with this, so the assistant can
/// tell one from stock `PlaySound`'s own observation on a Pin release that
/// does not record (`assistant/intents.rs` `song_recognition_answer`).
pub const OBSERVATION_PREFIX: &str = "Song recognition: ";

/// A title or artist longer than this is not something to read aloud.
const MAX_NAME_CHARS: usize = 120;

/// The song a recording matched.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecognizedSong {
    pub title: String,
    pub artist: String,
}

/// Identify the song in headerless 16 kHz mono PCM16.
pub async fn identify(pcm: &[u8]) -> Result<RecognizedSong, BackendError> {
    let token = key(API_TOKEN_VAR).ok_or(BackendError::NotConfigured)?;
    let boundary = format!("luma-{}", uuid::Uuid::new_v4().simple());
    let body = multipart(&boundary, &token, &wav(pcm));
    let response = http()
        .post(ENDPOINT)
        .header(
            reqwest::header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(body)
        .send()
        .await
        .map_err(|error| {
            tracing::warn!(timeout = error.is_timeout(), "AudD could not be reached");
            BackendError::Unavailable
        })?;
    let status = response.status().as_u16();
    let body = response
        .text()
        .await
        .map_err(|_| BackendError::Unavailable)?;
    decode(status, &body)
}

/// A canonical 44-byte RIFF header in front of the samples.
fn wav(pcm: &[u8]) -> Vec<u8> {
    let data_len = pcm.len() as u32;
    let mut out = Vec::with_capacity(44 + pcm.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_len).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&1u16.to_le_bytes()); // mono
    out.extend_from_slice(&SAMPLE_RATE_HZ.to_le_bytes());
    out.extend_from_slice(&(SAMPLE_RATE_HZ * 2).to_le_bytes()); // byte rate
    out.extend_from_slice(&2u16.to_le_bytes()); // block align
    out.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    out.extend_from_slice(pcm);
    out
}

/// AudD's documented upload: `api_token` and the audio as `file`.
fn multipart(boundary: &str, token: &str, wav: &[u8]) -> Vec<u8> {
    let mut body = Vec::with_capacity(wav.len() + 512);
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"api_token\"\r\n\r\n{token}\r\n\
             --{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"pin.wav\"\r\n\
             Content-Type: audio/wav\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(wav);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    body
}

/// AudD answers 200 with `status: "success"` and a `result` that is null when
/// nothing matched, or `status: "error"` with an `error_code`. 900 and 901 are
/// a token it does not accept or one that is out of requests, which the owner
/// fixes; 300 and 500 are audio it could not fingerprint, an honest no-result.
/// AudD documents the codes but not the error body's field names, so
/// `error.error_code` is INFERRED; a body without it is an outage.
fn decode(status: u16, body: &str) -> Result<RecognizedSong, BackendError> {
    if !(200..=299).contains(&status) {
        return Err(super::refused("audd", status));
    }
    let value: serde_json::Value =
        serde_json::from_str(body).map_err(|_| BackendError::Unavailable)?;
    match value["status"].as_str() {
        Some("success") => {
            let name = |field: &str| {
                value["result"][field]
                    .as_str()
                    .map(str::trim)
                    .filter(|text| !text.is_empty() && text.chars().count() <= MAX_NAME_CHARS)
                    .filter(|text| !text.chars().any(char::is_control))
                    .map(str::to_owned)
            };
            match (name("title"), name("artist")) {
                (Some(title), Some(artist)) => Ok(RecognizedSong { title, artist }),
                _ => Err(BackendError::NoResult),
            }
        }
        Some("error") => {
            let code = value["error"]["error_code"].as_u64().unwrap_or(0);
            tracing::warn!(code, "AudD refused the request");
            Err(match code {
                900 | 901 => BackendError::NotConfigured,
                300 | 500 => BackendError::NoResult,
                _ => BackendError::Unavailable,
            })
        }
        _ => Err(BackendError::Unavailable),
    }
}

#[cfg(test)]
mod tests {
    //! Ways this adapter could fail, written before the code:
    //! 1. A no-match (`result: null`) is reported as an outage, or as a song.
    //! 2. A refused token is reported as "no song", so the owner never fixes it.
    //! 3. A match with a blank, oversized, or control-character name is spoken.
    //! 4. The WAV header disagrees with the samples, so AudD rejects the file.
    //! 5. The token or the audio lands outside its multipart field.
    //!
    //! The response bodies follow AudD's documented shape; none is a recorded
    //! response. Recording one with a real token is an owner step.
    use super::*;

    #[test]
    fn a_match_is_the_title_and_artist() {
        let body = r#"{"status":"success","result":{"artist":"Imagine Dragons","title":"Warriors","album":"Warriors","release_date":"2014-09-18","label":"Universal Music","timecode":"00:40","song_link":"https://lis.tn/Warriors"}}"#;
        assert_eq!(
            decode(200, body),
            Ok(RecognizedSong {
                title: "Warriors".to_owned(),
                artist: "Imagine Dragons".to_owned(),
            })
        );
    }

    #[test]
    fn no_match_is_no_result() {
        assert_eq!(
            decode(200, r#"{"status":"success","result":null}"#),
            Err(BackendError::NoResult)
        );
    }

    #[test]
    fn a_refused_token_is_not_connected() {
        for code in [900, 901] {
            let body = format!(
                r#"{{"status":"error","error":{{"error_code":{code},"error_message":"x"}}}}"#
            );
            assert_eq!(decode(200, &body), Err(BackendError::NotConfigured));
        }
        assert_eq!(decode(403, ""), Err(BackendError::NotConfigured));
    }

    #[test]
    fn unreadable_audio_is_no_result_and_other_errors_are_outages() {
        let error = |code: u32| {
            format!(r#"{{"status":"error","error":{{"error_code":{code},"error_message":"x"}}}}"#)
        };
        assert_eq!(decode(200, &error(300)), Err(BackendError::NoResult));
        assert_eq!(decode(200, &error(100)), Err(BackendError::Unavailable));
        assert_eq!(decode(500, ""), Err(BackendError::Unavailable));
        assert_eq!(decode(200, "<html>"), Err(BackendError::Unavailable));
    }

    #[test]
    fn a_name_that_cannot_be_read_aloud_is_no_result() {
        let with = |title: &str| {
            serde_json::json!({"status": "success", "result": {"artist": "A", "title": title}})
                .to_string()
        };
        assert_eq!(decode(200, &with("  ")), Err(BackendError::NoResult));
        assert_eq!(
            decode(200, &with(&"x".repeat(MAX_NAME_CHARS + 1))),
            Err(BackendError::NoResult)
        );
        assert_eq!(decode(200, &with("a\nb")), Err(BackendError::NoResult));
    }

    #[test]
    fn the_wav_header_describes_the_samples() {
        let pcm = vec![0u8; 3200];
        let file = wav(&pcm);
        assert_eq!(file.len(), 44 + 3200);
        assert_eq!(&file[0..4], b"RIFF");
        assert_eq!(
            u32::from_le_bytes(file[4..8].try_into().unwrap()),
            36 + 3200
        );
        assert_eq!(u32::from_le_bytes(file[24..28].try_into().unwrap()), 16_000);
        assert_eq!(u32::from_le_bytes(file[40..44].try_into().unwrap()), 3200);
    }

    #[test]
    fn the_upload_carries_the_token_and_the_file_in_their_fields() {
        let body = multipart("b", "token-value", b"WAVDATA");
        let text = String::from_utf8_lossy(&body);
        assert!(text.starts_with(
            "--b\r\nContent-Disposition: form-data; name=\"api_token\"\r\n\r\ntoken-value\r\n--b\r\n"
        ));
        assert!(text.contains("name=\"file\"; filename=\"pin.wav\""));
        assert!(text.ends_with("\r\n\r\nWAVDATA\r\n--b--\r\n"));
    }
}
