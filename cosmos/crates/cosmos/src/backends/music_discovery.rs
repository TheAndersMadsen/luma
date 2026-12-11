//! Grounded semantic music discovery.
//!
//! The model chooses the intent fields. This module owns current-web discovery
//! and active-provider verification. Only a provider-confirmed title and artist
//! may become a device `PlayMusic` action.

use super::music::MusicProvider;
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};

use super::{http, key};

const CENTER_URL_VAR: &str = "COSMOS_CENTER_MUSIC_QUERY_URL";
const DEFAULT_CENTER_URL: &str = "http://center:4000/api/internal/music/query";
const MAX_TEXT_CHARACTERS: usize = 200;
const MAX_CENTER_RESPONSE_BYTES: usize = 64 * 1024;
const DEFAULT_DISCOVERY_BUDGET: Duration = Duration::from_secs(16);
const SETTLEMENT_RESERVE: Duration = Duration::from_millis(1_500);
const PROVIDER_ATTEMPT_MAX: Duration = Duration::from_millis(4_500);
pub(crate) const PROVIDER_MAX: Duration = Duration::from_secs(10);

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct MusicDiscoveryRequest {
    #[serde(default)]
    pub artist: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    pub criterion: String,
    #[serde(
        default = "current_timeframe",
        deserialize_with = "deserialize_timeframe"
    )]
    pub timeframe: String,
    #[serde(default, deserialize_with = "deserialize_optional_year")]
    pub year: Option<u16>,
    #[serde(default)]
    pub context: Option<String>,
}

fn current_timeframe() -> String {
    "current".to_owned()
}

fn deserialize_timeframe<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<String>::deserialize(deserializer)?;
    let trimmed = raw.as_deref().map(str::trim).unwrap_or_default();
    if trimmed.is_empty() {
        return Ok(current_timeframe());
    }
    let normalized = trimmed.to_ascii_lowercase().replace(['-', ' '], "_");
    Ok(match normalized.as_str() {
        "all_time" | "alltime" | "ever" | "any" => "all_time".to_owned(),
        "recent" | "latest" | "newest" => "recent".to_owned(),
        "current" | "now" | "today" => "current".to_owned(),
        _ => normalized,
    })
}

fn deserialize_optional_year<'de, D>(deserializer: D) -> Result<Option<u16>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum YearInput {
        Number(u64),
        Text(String),
    }

    match Option::<YearInput>::deserialize(deserializer)? {
        None => Ok(None),
        Some(YearInput::Number(value)) => u16::try_from(value)
            .map(Some)
            .map_err(|_| serde::de::Error::custom("year out of range")),
        Some(YearInput::Text(text)) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return Ok(None);
            }
            trimmed
                .parse::<u16>()
                .map(Some)
                .map_err(|_| serde::de::Error::custom("invalid year"))
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct GroundedMusicTrack {
    pub title: String,
    pub artist: String,
    pub provider: MusicProvider,
    pub ranking_provenance: String,
    pub discovery_provenance: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MusicDiscoveryError {
    InvalidRequest,
    NotConfigured,
    /// The wearer's music provider is not linked, or its sign-in lapsed.
    ProviderNotLinked,
    /// The provider cannot search yet: the Pin is not paired with Cosmos (a
    /// Spotify catalog is the Pin's own session), or the chosen provider
    /// cannot play on the Pin.
    ProviderNotReady,
    /// Spotify, the default provider, is turned off on the Pin (its switch in
    /// Center). Only Spotify's Pin session has that switch, so Center's 412
    /// always means Spotify (spotifyBridge.ts).
    ProviderDisabled,
    NoEvidence,
    Ambiguous,
    ProviderNoMatch,
    Deadline,
    Unavailable,
}

impl MusicDiscoveryError {
    const ALL: [Self; 10] = [
        Self::InvalidRequest,
        Self::NotConfigured,
        Self::ProviderNotLinked,
        Self::ProviderNotReady,
        Self::ProviderDisabled,
        Self::NoEvidence,
        Self::Ambiguous,
        Self::ProviderNoMatch,
        Self::Deadline,
        Self::Unavailable,
    ];

    pub fn observation(self) -> &'static str {
        match self {
            Self::InvalidRequest => "The music discovery request was invalid.",
            Self::NotConfigured => "Music discovery is not connected in this deployment.",
            Self::ProviderNotLinked => {
                "Your music provider isn't linked, or needs reconnecting. Link it in Center \
                 under Settings, Services, Music."
            }
            Self::ProviderNotReady => {
                "Music can't be looked up until your Pin is paired with Cosmos and a music \
                 provider that plays on the Pin is chosen in Center under Settings, Services, \
                 Music."
            }
            Self::ProviderDisabled => {
                "Spotify, your default music service, is turned off on your Pin. Turn it on, \
                 or choose another service and press Save, in Center under Settings, \
                 Services, Music."
            }
            Self::NoEvidence => "No well-supported answer was found for that music request.",
            Self::Ambiguous => "The available music evidence did not support one clear answer.",
            Self::ProviderNoMatch => {
                "A likely track was found, but it is not available on the active music provider."
            }
            Self::Deadline => "Music lookup took too long. Try again.",
            Self::Unavailable => "The music provider could not be reached. Try again shortly.",
        }
    }

    /// A short constant for metrics and logs.
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::InvalidRequest => "invalid_request",
            Self::NotConfigured => "not_configured",
            Self::ProviderNotLinked => "provider_not_linked",
            Self::ProviderNotReady => "provider_not_ready",
            Self::ProviderDisabled => "provider_disabled",
            Self::NoEvidence => "no_evidence",
            Self::Ambiguous => "ambiguous",
            Self::ProviderNoMatch => "provider_no_match",
            Self::Deadline => "deadline",
            Self::Unavailable => "unavailable",
        }
    }
}

#[tonic::async_trait]
pub trait MusicDiscoveryBackend: Send + Sync {
    async fn discover(
        &self,
        request: MusicDiscoveryRequest,
        principal: &str,
        deadline: Option<Instant>,
    ) -> Result<GroundedMusicTrack, MusicDiscoveryError>;
}

/// Runtime adapter. Keeping it explicit makes the injected test adapter and
/// production web/provider path cross the same seam.
///
/// It holds the account store because the provider a track is verified
/// against is the account's own choice (`music_api`), read here rather than
/// asked of Center or the Pin.
pub struct ProductionMusicDiscovery {
    store: Option<crate::store::SharedStore>,
}

impl ProductionMusicDiscovery {
    pub fn new(store: Option<crate::store::SharedStore>) -> Self {
        Self { store }
    }
}

#[tonic::async_trait]
impl MusicDiscoveryBackend for ProductionMusicDiscovery {
    async fn discover(
        &self,
        request: MusicDiscoveryRequest,
        principal: &str,
        deadline: Option<Instant>,
    ) -> Result<GroundedMusicTrack, MusicDiscoveryError> {
        let started = std::time::Instant::now();
        let criterion = criterion_label(&request);
        let result = discover_production(
            request,
            principal,
            deadline.unwrap_or_else(|| Instant::now() + DEFAULT_DISCOVERY_BUDGET),
            self.store.as_ref(),
        )
        .await;
        let (provider, ranking, outcome) = match &result {
            Ok(track) => (
                track.provider.as_str(),
                ranking_label(&track.ranking_provenance),
                "grounded",
            ),
            Err(error) => ("none", "none", error.label()),
        };
        crate::metrics::record_music_discovery(
            criterion,
            provider,
            ranking,
            outcome,
            started.elapsed(),
        );
        result
    }
}

async fn discover_production(
    request: MusicDiscoveryRequest,
    principal: &str,
    deadline: Instant,
    store: Option<&crate::store::SharedStore>,
) -> Result<GroundedMusicTrack, MusicDiscoveryError> {
    validate_verification_request(&request)?;
    if principal.trim().is_empty()
        || principal.chars().count() > 512
        || principal.chars().any(char::is_control)
    {
        return Err(MusicDiscoveryError::InvalidRequest);
    }
    let admin_token = key("COSMOS_ADMIN_TOKEN").ok_or(MusicDiscoveryError::NotConfigured)?;
    let store = store.ok_or(MusicDiscoveryError::NotConfigured)?;
    let catalog = CenterProviderCatalog {
        url: key(CENTER_URL_VAR).unwrap_or_else(|| DEFAULT_CENTER_URL.to_owned()),
        provider: catalog_provider(store, principal).await?,
    };
    verify_researched_candidate(request, principal, &admin_token, deadline, &catalog).await
}

/// The provider the account plays from, as a catalog Center can search.
///
/// Apple Music can be linked but has no playback runtime on the Pin, so a
/// track verified against it could never play: the provider is not ready, not
/// a catalog miss. INFERRED. Stock verified only against TIDAL.
async fn catalog_provider(
    store: &crate::store::SharedStore,
    principal: &str,
) -> Result<MusicProvider, MusicDiscoveryError> {
    match crate::music_api::active_provider(store, principal).await {
        Ok(MusicProvider::AppleMusic) => Err(MusicDiscoveryError::ProviderNotReady),
        Ok(provider) => Ok(provider),
        Err(_) => Err(MusicDiscoveryError::Unavailable),
    }
}

async fn verify_researched_candidate(
    request: MusicDiscoveryRequest,
    principal: &str,
    admin_token: &str,
    deadline: Instant,
    provider_catalog: &dyn ProviderCatalog,
) -> Result<GroundedMusicTrack, MusicDiscoveryError> {
    validate_verification_request(&request)?;
    let title = request
        .title
        .as_deref()
        .ok_or(MusicDiscoveryError::InvalidRequest)?
        .trim();
    let artist = request
        .artist
        .as_deref()
        .ok_or(MusicDiscoveryError::InvalidRequest)?
        .trim();
    let candidate = Candidate {
        title: title.to_owned(),
        artist: artist.to_owned(),
        release_year: request.year.unwrap_or(2000),
        rationale: request.criterion.clone(),
        support: 100,
        sources: Vec::new(),
    };
    let provider_budget = stage_budget(deadline, SETTLEMENT_RESERVE, PROVIDER_MAX)?;
    let provider_deadline = tokio::time::Instant::now() + provider_budget;
    let provider_started = Instant::now();
    let verified = verify_candidates(
        &[candidate],
        provider_catalog,
        principal,
        admin_token,
        provider_deadline,
        "foreground_agent_web",
    )
    .await;
    crate::metrics::record_music_discovery_stage(
        "provider",
        result_outcome(&verified),
        provider_started.elapsed(),
    );
    match verified {
        Ok((track, index)) => {
            crate::metrics::record_music_discovery_resolution(1, Some(index), false, false);
            Ok(track)
        }
        Err(error) => {
            crate::metrics::record_music_discovery_resolution(1, None, false, false);
            Err(error)
        }
    }
}

fn result_outcome<T>(result: &Result<T, MusicDiscoveryError>) -> &'static str {
    result
        .as_ref()
        .map(|_| "ok")
        .unwrap_or_else(|error| error.label())
}

#[tonic::async_trait]
trait ProviderCatalog: Send + Sync {
    async fn query(
        &self,
        candidate: &Candidate,
        principal: &str,
        admin_token: &str,
    ) -> Result<CenterCatalogResponse, MusicDiscoveryError>;
}

/// Center's provider catalog, asked for one provider Cosmos chose.
struct CenterProviderCatalog {
    url: String,
    provider: MusicProvider,
}

#[tonic::async_trait]
impl ProviderCatalog for CenterProviderCatalog {
    async fn query(
        &self,
        candidate: &Candidate,
        principal: &str,
        admin_token: &str,
    ) -> Result<CenterCatalogResponse, MusicDiscoveryError> {
        let response =
            query_center(&self.url, candidate, principal, self.provider, admin_token).await?;
        // An answer from another provider's catalog verifies nothing here.
        if response.provider != self.provider {
            return Err(MusicDiscoveryError::Unavailable);
        }
        Ok(response)
    }
}

async fn verify_candidates(
    candidates: &[Candidate],
    catalog: &dyn ProviderCatalog,
    principal: &str,
    admin_token: &str,
    provider_deadline: tokio::time::Instant,
    discovery_provenance: &str,
) -> Result<(GroundedMusicTrack, usize), MusicDiscoveryError> {
    // The Pin's provider-backed catalog is live search, not a stable database
    // snapshot. A single exact candidate has occasionally been absent from one
    // YouTube Music result page and present in the next response under a second
    // later. Retry only that one already-researched candidate. Multiple
    // candidates already give the provider independent exact-match chances.
    let passes = if candidates.len() == 1 { 2 } else { 1 };
    let mut last_error = MusicDiscoveryError::ProviderNoMatch;
    for pass in 0..passes {
        for (index, candidate) in candidates.iter().enumerate() {
            let attempt_deadline =
                provider_deadline.min(tokio::time::Instant::now() + PROVIDER_ATTEMPT_MAX);
            let response = match tokio::time::timeout_at(
                attempt_deadline,
                catalog.query(candidate, principal, admin_token),
            )
            .await
            {
                Ok(Ok(response)) => response,
                Ok(Err(error)) => {
                    last_error = error;
                    if candidates.len() == 1
                        && pass + 1 < passes
                        && matches!(
                            error,
                            MusicDiscoveryError::Deadline | MusicDiscoveryError::Unavailable
                        )
                    {
                        continue;
                    }
                    return Err(error);
                }
                Err(_) => {
                    last_error = MusicDiscoveryError::Deadline;
                    if candidates.len() == 1 && pass + 1 < passes {
                        continue;
                    }
                    return Err(MusicDiscoveryError::Deadline);
                }
            };
            if let Ok(track) = grounded_candidate(candidate, response, discovery_provenance) {
                return Ok((track, index));
            }
            last_error = MusicDiscoveryError::ProviderNoMatch;
        }
    }
    Err(last_error)
}

fn stage_budget(
    deadline: Instant,
    reserve: Duration,
    maximum: Duration,
) -> Result<Duration, MusicDiscoveryError> {
    let available = deadline
        .saturating_duration_since(Instant::now())
        .saturating_sub(reserve)
        .min(maximum);
    (!available.is_zero())
        .then_some(available)
        .ok_or(MusicDiscoveryError::Deadline)
}

fn criterion_label(request: &MusicDiscoveryRequest) -> &'static str {
    let value = normalized(&request.criterion);
    if value.contains("controvers") {
        "controversial"
    } else if value.contains("viral") {
        "viral"
    } else if value.contains("trend") {
        "trending"
    } else if value.contains("newest") || value.contains("latest") {
        "newest"
    } else if value.contains("underrated") {
        "underrated"
    } else if value.contains("similar") || value.contains("like") {
        "similar"
    } else if value.contains("mood") || value.contains("suitable") {
        "mood"
    } else if value.contains("top") || value.contains("best") || value.contains("most") {
        "top"
    } else if request.year.is_some() {
        "historical"
    } else {
        "other"
    }
}

fn ranking_label(value: &str) -> &'static str {
    match value {
        "not_ranked" => "not_ranked",
        _ => "invalid",
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
struct Candidate {
    title: String,
    artist: String,
    release_year: u16,
    rationale: String,
    support: u8,
    #[serde(default)]
    sources: Vec<EvidenceSource>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
struct EvidenceSource {
    url: String,
    #[serde(default)]
    published_at: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
struct CenterCatalogResponse {
    provider: MusicProvider,
    ranking_provenance: String,
    #[serde(default)]
    items: Vec<CenterTrack>,
}

#[derive(Clone, Debug, Deserialize)]
struct CenterTrack {
    title: String,
    #[serde(default)]
    artists: Vec<String>,
}

fn bounded_text(value: &str, maximum: usize) -> bool {
    let value = value.trim();
    !value.is_empty() && value.chars().count() <= maximum && !value.chars().any(char::is_control)
}

fn validate_request(request: &MusicDiscoveryRequest) -> Result<(), MusicDiscoveryError> {
    const TIMEFRAMES: [&str; 3] = ["current", "recent", "all_time"];
    if !bounded_text(&request.criterion, 80)
        || !TIMEFRAMES.contains(&request.timeframe.as_str())
        || request
            .year
            .is_some_and(|year| !(1900..=2100).contains(&year))
        || request
            .artist
            .as_deref()
            .is_some_and(|value| !bounded_text(value, 160))
        || request
            .context
            .as_deref()
            .is_some_and(|value| !bounded_text(value, 160))
        || (request.artist.is_none() && request.context.is_none())
    {
        return Err(MusicDiscoveryError::InvalidRequest);
    }
    Ok(())
}

fn validate_verification_request(
    request: &MusicDiscoveryRequest,
) -> Result<(), MusicDiscoveryError> {
    validate_request(request)?;
    if request
        .title
        .as_deref()
        .is_none_or(|value| !bounded_text(value, MAX_TEXT_CHARACTERS))
        || request
            .artist
            .as_deref()
            .is_none_or(|value| !bounded_text(value, MAX_TEXT_CHARACTERS))
    {
        return Err(MusicDiscoveryError::InvalidRequest);
    }
    Ok(())
}

fn catalog_query(candidate: &Candidate) -> String {
    let combined = format!("{} {}", candidate.title, candidate.artist);
    if combined.chars().count() <= 80 {
        combined
    } else if candidate.title.chars().count() <= 80 {
        candidate.title.clone()
    } else {
        candidate.title.chars().take(80).collect()
    }
}

async fn query_center(
    url: &str,
    candidate: &Candidate,
    principal: &str,
    provider: MusicProvider,
    admin_token: &str,
) -> Result<CenterCatalogResponse, MusicDiscoveryError> {
    let response = http()
        .post(url)
        .bearer_auth(admin_token)
        .json(&serde_json::json!({
            "principal": principal,
            "provider": provider,
            "query": catalog_query(candidate),
        }))
        .send()
        .await
        .map_err(|error| {
            tracing::warn!(
                provider = provider.as_str(),
                timeout = error.is_timeout(),
                "Center's music catalog could not be reached"
            );
            MusicDiscoveryError::Unavailable
        })?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        let reason: String = response
            .bytes()
            .await
            .ok()
            .and_then(|body| serde_json::from_slice::<CenterRefusal>(&body).ok())
            .map(|refusal| {
                refusal
                    .error
                    .chars()
                    .filter(|c| !c.is_control())
                    .take(160)
                    .collect()
            })
            .unwrap_or_default();
        let error = center_refusal(status);
        tracing::warn!(
            provider = provider.as_str(),
            status,
            reason = %reason,
            outcome = error.label(),
            "Center's music catalog refused the lookup"
        );
        return Err(error);
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !content_type.starts_with("application/json") {
        return Err(MusicDiscoveryError::Unavailable);
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|_| MusicDiscoveryError::Unavailable)?;
    if bytes.len() > MAX_CENTER_RESPONSE_BYTES {
        return Err(MusicDiscoveryError::Unavailable);
    }
    serde_json::from_slice(&bytes).map_err(|_| MusicDiscoveryError::Unavailable)
}

/// Center's own words for a refused catalog lookup. Logged, never spoken.
#[derive(Deserialize)]
struct CenterRefusal {
    #[serde(default)]
    error: String,
}

/// What a refused Center catalog lookup means for the wearer. Center answers
/// 401 when the provider account is missing or its sign-in lapsed ("Connect
/// YouTube Music in Center.", "Reconnect TIDAL in Center.", "Pair Spotify
/// with your Pin in Center."), 409 when the Pin is not paired ("Connect an Ai
/// Pin to Cosmos first.") or the provider cannot play on it, and 412 when
/// Spotify is turned off on the Pin. Anything else is an outage.
fn center_refusal(status: u16) -> MusicDiscoveryError {
    match status {
        401 => MusicDiscoveryError::ProviderNotLinked,
        409 => MusicDiscoveryError::ProviderNotReady,
        412 => MusicDiscoveryError::ProviderDisabled,
        _ => MusicDiscoveryError::Unavailable,
    }
}

fn fold_diacritic(character: char) -> char {
    match character {
        'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' | 'ă' | 'ą' => 'a',
        'ç' | 'ć' | 'ĉ' | 'ċ' | 'č' => 'c',
        'ď' | 'đ' => 'd',
        'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ĕ' | 'ė' | 'ę' | 'ě' => 'e',
        'ĝ' | 'ğ' | 'ġ' | 'ģ' => 'g',
        'ĥ' | 'ħ' => 'h',
        'ì' | 'í' | 'î' | 'ï' | 'ĩ' | 'ī' | 'ĭ' | 'į' | 'ı' => 'i',
        'ĵ' => 'j',
        'ķ' => 'k',
        'ĺ' | 'ļ' | 'ľ' | 'ŀ' | 'ł' => 'l',
        'ñ' | 'ń' | 'ņ' | 'ň' => 'n',
        'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ō' | 'ŏ' | 'ő' => 'o',
        'ŕ' | 'ŗ' | 'ř' => 'r',
        'ś' | 'ŝ' | 'ş' | 'š' => 's',
        'ţ' | 'ť' | 'ŧ' => 't',
        'ù' | 'ú' | 'û' | 'ü' | 'ũ' | 'ū' | 'ŭ' | 'ů' | 'ű' | 'ų' => 'u',
        'ŵ' => 'w',
        'ý' | 'ÿ' | 'ŷ' => 'y',
        'ź' | 'ż' | 'ž' => 'z',
        other => other,
    }
}

fn normalized(value: &str) -> String {
    // Collapse apostrophes inside words ("God's" -> "Gods"), dotted
    // single-letter initialisms ("D.R.E." -> "DRE"), and spaced conjunction
    // symbols ("Simon & Garfunkel" / "Florence + The Machine" -> "... and ...")
    // before splitting so catalog punctuation variants match cleanly.
    let collapsed = collapse_dotted_initialisms(value)
        .replace(" & ", " and ")
        .replace(" + ", " and ");
    collapsed
        .chars()
        .flat_map(char::to_lowercase)
        .filter(|character| !matches!(character, '\'' | '’' | '‘' | '`'))
        .map(|character| {
            let folded = fold_diacritic(character);
            if folded.is_alphanumeric() {
                folded
            } else {
                ' '
            }
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn collapse_dotted_initialisms(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let chars: Vec<char> = value.chars().collect();
    let mut index = 0;
    while index < chars.len() {
        // Match sequences like "D.R.E." or "N.W.A." (2+ single-letter dot groups)
        // without joining regular abbreviations like "Dr. Dre".
        if chars[index].is_alphabetic()
            && index + 1 < chars.len()
            && chars[index + 1] == '.'
            && (index == 0 || !chars[index - 1].is_alphanumeric())
        {
            let mut end = index;
            let mut letters = String::new();
            while end + 1 < chars.len() && chars[end].is_alphabetic() && chars[end + 1] == '.' {
                letters.push(chars[end]);
                end += 2;
            }
            if end < chars.len()
                && chars[end].is_alphabetic()
                && (end + 1 == chars.len() || !chars[end + 1].is_alphanumeric())
            {
                letters.push(chars[end]);
                end += 1;
            }
            if letters.chars().count() >= 2 {
                out.push_str(&letters);
                index = end;
                continue;
            }
        }
        out.push(chars[index]);
        index += 1;
    }
    out
}

/// Whether a parenthetical, bracketed, or dashed catalog qualifier is a benign
/// studio/release tag rather than an alternate recording (never strip remixes,
/// live sets, karaoke, instrumental, acoustic, or cover versions).
fn is_benign_edition_segment(segment: &str) -> bool {
    let tag = normalized(segment);
    if tag.is_empty() {
        return true;
    }
    let words: Vec<&str> = tag.split_whitespace().collect();
    if words.is_empty() {
        return true;
    }
    const DISALLOWED_WORDS: &[&str] = &[
        "remix",
        "live",
        "concert",
        "karaoke",
        "instrumental",
        "acoustic",
        "cover",
        "tribute",
        "slowed",
        "sped",
        "nightcore",
        "mashup",
        "demo",
        "unplugged",
        "orchestral",
        "acapella",
        "cappella",
        "reprise",
        "parody",
    ];
    if words.iter().any(|word| DISALLOWED_WORDS.contains(word)) {
        return false;
    }
    if matches!(words[0], "feat" | "featuring" | "ft" | "with") {
        return true;
    }
    // Soundtrack / vault release qualifiers such as `[From The Motion Picture "Barbie"]`
    // or `[From The Vault]` still identify the official studio track (disallowed live/
    // concert/remix words were already rejected above).
    if words[0] == "from" && words.len() >= 2 {
        return true;
    }
    // Re-recorded artist-owned studio editions (e.g. `(Taylor's Version)`).
    if words == ["taylors", "version"] {
        return true;
    }
    const ALLOWED_WORDS: &[&str] = &[
        "remaster",
        "remastered",
        "single",
        "album",
        "radio",
        "edit",
        "version",
        "explicit",
        "clean",
        "official",
        "audio",
        "video",
        "music",
        "lyric",
        "lyrics",
        "bonus",
        "track",
        "deluxe",
        "edition",
        "mono",
        "stereo",
        "original",
        "mix",
        "hd",
        "hq",
        "4k",
        "anniversary",
        "expanded",
        "standard",
        "digital",
        "from",
        "the",
    ];
    words.iter().all(|word| {
        ALLOWED_WORDS.contains(word)
            || (word.len() == 4
                && word.bytes().all(|b| b.is_ascii_digit())
                && (1900..=2100).contains(&word.parse::<u16>().unwrap_or(0)))
    })
}

fn is_benign_edition_tag(tag: &str) -> bool {
    let mut parts = vec![tag];
    for sep in [" - ", " – ", " — ", "; "] {
        parts = parts.into_iter().flat_map(|part| part.split(sep)).collect();
    }
    parts.into_iter().all(is_benign_edition_segment)
}

fn strip_benign_title_suffixes(value: &str) -> String {
    let mut current = value.trim().to_owned();
    loop {
        let before = current.clone();
        // Strip trailing parenthetical (...) or bracketed [...] benign tags.
        for (open, close) in [('(', ')'), ('[', ']')] {
            if let Some(trimmed) = current.strip_suffix(close)
                && let Some(start) = trimmed.rfind(open)
            {
                let inside = &trimmed[start + 1..];
                let head = trimmed[..start].trim_end();
                if !head.is_empty() && is_benign_edition_tag(inside) {
                    current = head.to_owned();
                }
            }
        }
        // Strip trailing " - Remastered 2011" / " - Single Version" suffixes.
        for sep in [" - ", " – ", " — "] {
            if let Some(idx) = current.rfind(sep) {
                let head = current[..idx].trim_end();
                let tail = current[idx + sep.len()..].trim();
                if !head.is_empty() && is_benign_edition_tag(tail) {
                    current = head.to_owned();
                }
            }
        }
        if current == before {
            break;
        }
    }
    current
}

fn normalized_title(value: &str) -> String {
    let stripped = strip_benign_title_suffixes(value);
    let value = normalized(&stripped);
    [" feat ", " featuring ", " ft "]
        .into_iter()
        .find_map(|marker| {
            value
                .split_once(marker)
                .map(|(title, _)| title.trim().to_owned())
        })
        .unwrap_or(value)
}

fn clean_provider_artist(artist: &str) -> String {
    let trimmed = artist.trim();
    for suffix in [" - Topic", " – Topic", " — Topic"] {
        if let Some(head) = trimmed.strip_suffix(suffix) {
            let head = head.trim();
            if !head.is_empty() {
                return head.to_owned();
            }
        }
    }
    trimmed.to_owned()
}

fn artist_credit_parts(value: &str) -> Vec<String> {
    let separators = [
        " feat. ",
        " feat ",
        " featuring ",
        " ft. ",
        " ft ",
        " with ",
        " and ",
        " & ",
        " x ",
        ", ",
    ];
    let mut remaining = value;
    let mut parts = Vec::new();
    loop {
        let lowered = remaining.to_ascii_lowercase();
        let split = separators
            .into_iter()
            .filter_map(|separator| {
                lowered
                    .find(separator)
                    .map(|index| (index, separator.len()))
            })
            .min_by_key(|(index, _)| *index);
        let Some((index, separator_len)) = split else {
            let part = normalized(remaining);
            if !part.is_empty() {
                parts.push(part);
            }
            return parts;
        };
        let part = normalized(&remaining[..index]);
        if !part.is_empty() {
            parts.push(part);
        }
        remaining = &remaining[index + separator_len..];
    }
}

fn contains_normalized_phrase(text: &str, phrase: &str) -> bool {
    format!(" {text} ").contains(&format!(" {phrase} "))
}

fn grounded_provider_artist(
    expected: &str,
    provider_title: &str,
    provider_artists: &[String],
) -> Option<String> {
    let cleaned_artists: Vec<(String, String, Vec<String>)> = provider_artists
        .iter()
        .map(|artist| {
            let clean = clean_provider_artist(artist);
            let norm = normalized(&clean);
            let parts = artist_credit_parts(&clean);
            (clean, norm, parts)
        })
        .collect();
    let expected_normalized = normalized(expected);
    if let Some((clean, _, _)) = cleaned_artists
        .iter()
        .find(|(_, norm, _)| norm == &expected_normalized)
    {
        return Some(clean.clone());
    }
    let credits = artist_credit_parts(expected);
    if credits.len() == 1 {
        if let Some((clean, _, _)) = cleaned_artists
            .iter()
            .find(|(_, _, parts)| parts.iter().any(|part| part == &credits[0]))
        {
            return Some(clean.clone());
        }
        return None;
    }
    if credits.len() < 2 {
        return None;
    }
    let primary_match = cleaned_artists
        .iter()
        .find(|(_, norm, parts)| {
            norm == &credits[0] || parts.iter().any(|part| part == &credits[0])
        })
        .map(|(clean, _, _)| clean.clone())?;
    let title = normalized(provider_title);
    credits[1..]
        .iter()
        .all(|credit| {
            cleaned_artists
                .iter()
                .any(|(_, norm, parts)| norm == credit || parts.iter().any(|part| part == credit))
                || contains_normalized_phrase(&title, credit)
        })
        .then_some(primary_match)
}

fn grounded_candidate(
    candidate: &Candidate,
    response: CenterCatalogResponse,
    discovery_provenance: &str,
) -> Result<GroundedMusicTrack, MusicDiscoveryError> {
    // Apple Music has no playback runtime on the Pin (see `catalog_provider`).
    if response.provider == MusicProvider::AppleMusic || response.ranking_provenance != "not_ranked"
    {
        return Err(MusicDiscoveryError::ProviderNoMatch);
    }
    let expected_title = normalized_title(&candidate.title);
    let track = response.items.into_iter().find_map(|track| {
        if normalized_title(&track.title) != expected_title {
            return None;
        }
        let artist = grounded_provider_artist(&candidate.artist, &track.title, &track.artists)?;
        Some((track, artist))
    });
    let Some((track, artist)) = track else {
        return Err(MusicDiscoveryError::ProviderNoMatch);
    };
    if !bounded_text(&track.title, MAX_TEXT_CHARACTERS) {
        return Err(MusicDiscoveryError::ProviderNoMatch);
    }
    Ok(GroundedMusicTrack {
        title: track.title,
        artist,
        provider: response.provider,
        ranking_provenance: response.ranking_provenance,
        discovery_provenance: discovery_provenance.to_owned(),
    })
}

pub fn observation(result: &GroundedMusicTrack) -> String {
    serde_json::json!({
        "status": "grounded",
        "track": {
            "title": result.title,
            "artist": result.artist,
        },
        "provider": result.provider,
        "ranking_provenance": result.ranking_provenance,
        "discovery_provenance": result.discovery_provenance,
    })
    .to_string()
}

pub fn play_music_arguments(observation: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(observation).ok()?;
    if value.get("status")?.as_str()? != "grounded" {
        return None;
    }
    let track = value.get("track")?;
    let title = track.get("title")?.as_str()?.trim();
    let artist = track.get("artist")?.as_str()?.trim();
    if title.is_empty() || artist.is_empty() {
        return None;
    }
    Some(serde_json::json!({ "Artist": artist, "Track": title }).to_string())
}

/// A failed discovery, in the same machine-readable shape as a grounded one:
/// the metric label as `status` and the sentence the wearer hears as
/// `message`. The production evaluation reads `status` to tell an owner
/// action (link or turn on a provider, pair the Pin) from a regression.
pub fn failure_observation(error: MusicDiscoveryError) -> String {
    serde_json::json!({
        "status": error.label(),
        "message": error.observation(),
    })
    .to_string()
}

/// The failure a `music_discover` observation reports, or `None` for a
/// grounded result or text this module did not write.
pub fn failure(observation: &str) -> Option<MusicDiscoveryError> {
    let value: serde_json::Value = serde_json::from_str(observation).ok()?;
    let status = value.get("status")?.as_str()?;
    MusicDiscoveryError::ALL
        .into_iter()
        .find(|error| error.label() == status)
}

/// The sentence for a failed discovery. It is always this module's own
/// constant, never text carried in the observation.
pub fn spoken_failure(observation: &str) -> Option<&'static str> {
    failure(observation).map(MusicDiscoveryError::observation)
}

#[cfg(test)]
mod discovery_grounding_tests {
    use super::*;

    fn candidate(title: &str, artist: &str) -> Candidate {
        Candidate {
            title: title.to_owned(),
            artist: artist.to_owned(),
            release_year: 2000,
            rationale: "most popular".to_owned(),
            support: 100,
            sources: Vec::new(),
        }
    }

    fn catalog(title: &str, artists: &[&str]) -> CenterCatalogResponse {
        CenterCatalogResponse {
            provider: MusicProvider::YoutubeMusic,
            ranking_provenance: "not_ranked".to_owned(),
            items: vec![CenterTrack {
                title: title.to_owned(),
                artists: artists.iter().map(|artist| (*artist).to_owned()).collect(),
            }],
        }
    }

    #[test]
    fn request_deserialization_normalizes_timeframe_and_string_year() {
        let parsed: MusicDiscoveryRequest = serde_json::from_str(
            r#"{"artist":"Drake","title":"Started From the Bottom","criterion":"most controversial","timeframe":"All-Time","year":"2013"}"#,
        )
        .expect("stringified year and hyphenated timeframe should parse");
        assert_eq!(parsed.year, Some(2013));
        assert_eq!(parsed.timeframe, "all_time");
        assert!(validate_verification_request(&parsed).is_ok());

        let blank_year: MusicDiscoveryRequest = serde_json::from_str(
            r#"{"artist":"Queen","title":"Bohemian Rhapsody","criterion":"most popular","timeframe":"all time","year":""}"#,
        )
        .expect("blank string year and spaced timeframe should parse");
        assert_eq!(blank_year.year, None);
        assert_eq!(blank_year.timeframe, "all_time");
        assert!(validate_verification_request(&blank_year).is_ok());
    }

    #[test]
    fn grounding_handles_remasters_editions_acronyms_diacritics_and_topic_channels() {
        let cases = [
            (
                "Bohemian Rhapsody",
                "Queen",
                "Bohemian Rhapsody - Remastered 2011",
                &["Queen"][..],
                "Queen",
            ),
            (
                "Hotel California",
                "Eagles",
                "Hotel California (2013 Remaster)",
                &["Eagles"][..],
                "Eagles",
            ),
            (
                "Still D.R.E.",
                "Dr. Dre",
                "Still DRE (ft. Snoop Dogg)",
                &["Dr. Dre - Topic", "Snoop Dogg"][..],
                "Dr. Dre",
            ),
            (
                "God's Plan",
                "Drake",
                "Gods Plan (Explicit) [Official Audio]",
                &["Drake"][..],
                "Drake",
            ),
            (
                "Crazy in Love",
                "Beyonce",
                "Crazy in Love (Single Version)",
                &["Beyoncé", "JAY-Z"][..],
                "Beyoncé",
            ),
            (
                "One Dance",
                "Drake, WizKid, Kyla",
                "One Dance",
                &["Drake", "WizKid", "Kyla"][..],
                "Drake",
            ),
            (
                "Ya Hit",
                "Drake",
                "Ya Hit (feat. Drake & Travis Scott)",
                &["Loe Shimmy", "Drake", "Travis Scott"][..],
                "Drake",
            ),
            (
                "What Was I Made For?",
                "Billie Eilish",
                "What Was I Made For? [From The Motion Picture \"Barbie\"]",
                &["Billie Eilish"][..],
                "Billie Eilish",
            ),
            (
                "All Too Well",
                "Taylor Swift",
                "All Too Well (Taylor's Version)",
                &["Taylor Swift"][..],
                "Taylor Swift",
            ),
            (
                "Young, Wild and Free",
                "Snoop Dogg",
                "Young, Wild & Free (feat. Bruno Mars)",
                &["Snoop Dogg", "Wiz Khalifa"][..],
                "Snoop Dogg",
            ),
            (
                "The Sound of Silence",
                "Simon and Garfunkel",
                "The Sound of Silence",
                &["Simon & Garfunkel"][..],
                "Simon & Garfunkel",
            ),
            (
                "Dog Days Are Over",
                "Florence and the Machine",
                "Dog Days Are Over",
                &["Florence + The Machine"][..],
                "Florence + The Machine",
            ),
            (
                "Under Pressure",
                "Queen and David Bowie",
                "Under Pressure",
                &["Queen & David Bowie"][..],
                "Queen & David Bowie",
            ),
            (
                "Get Lucky",
                "Daft Punk",
                "Get Lucky (Radio Edit - feat. Pharrell Williams and Nile Rodgers)",
                &["Daft Punk", "Pharrell Williams", "Nile Rodgers"][..],
                "Daft Punk",
            ),
        ];

        for (req_title, req_artist, cat_title, cat_artists, expected_artist) in cases {
            let grounded = grounded_candidate(
                &candidate(req_title, req_artist),
                catalog(cat_title, cat_artists),
                "foreground_agent_web",
            )
            .unwrap_or_else(|err| {
                panic!("expected match for ({req_title:?}, {req_artist:?}) vs ({cat_title:?}, {cat_artists:?}): {err:?}")
            });
            assert_eq!(grounded.artist, expected_artist);
        }
    }

    #[test]
    fn grounding_rejects_remixes_live_karaoke_and_instrumental_mismatches() {
        for cat_title in [
            "Bohemian Rhapsody (Karaoke Version)",
            "Bohemian Rhapsody (Live at Wembley)",
            "Bohemian Rhapsody (Instrumental)",
            "Bohemian Rhapsody (Club Remix)",
            "Bohemian Rhapsody (Acoustic Cover)",
            "Bohemian Rhapsody [From The Live Concert]",
            "Bohemian Rhapsody (Radio Edit - Acoustic)",
            "Don't Stop Me Now",
        ] {
            let result = grounded_candidate(
                &candidate("Bohemian Rhapsody", "Queen"),
                catalog(cat_title, &["Queen"]),
                "foreground_agent_web",
            );
            assert_eq!(
                result,
                Err(MusicDiscoveryError::ProviderNoMatch),
                "must reject non-studio or mismatched track: {cat_title:?}"
            );
        }
    }
}
