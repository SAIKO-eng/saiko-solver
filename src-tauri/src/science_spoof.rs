//! Discord `/science` playtime injection.
//!
//! Ports the technique used by `discord-badge-spoofer` (`spoofer.py`): post
//! `launch_game` and `running_game_heartbeat` analytics events to
//! `POST /api/v9/science`, the endpoint the official client uses to credit
//! Game Time and Games Played.
//!
//! This module is self-contained and lazy: it performs no work at startup,
//! touches none of the quest/CDP/gateway locks, and runs only while an explicit
//! injection task is active.
//!
//! Security & deltas from the Python original:
//!
//! * Super properties, user-agent, locale, and timezone come from the app's
//!   own `SUPER_PROPERTIES_MANAGER`, matching the rest of the app's traffic.
//! * Neither the account token nor the optional `cf_clearance` cookie is ever
//!   written to disk; only non-secret per-account progress (`used_games`,
//!   claimed totals, and optional `executable_fingerprint`) is persisted.
//! * `executable_fingerprint` is computed natively in pure Rust on Windows
//!   without spawning a C#-compiling PowerShell process.
//! * `event_sequence_number` is monotonic across the whole run, and 429 rate
//!   limits are honoured via `retry_after`.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use chrono::Utc;
use once_cell::sync::Lazy;
use reqwest::header::{
    ACCEPT, ACCEPT_LANGUAGE, AUTHORIZATION, COOKIE, ORIGIN, REFERER, USER_AGENT,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{Manager, State};

use crate::AppState;

const SCIENCE_URL: &str = "https://discord.com/api/v9/science";
const ME_URL: &str = "https://discord.com/api/v9/users/@me?with_analytics_token=true";
const DETECTABLE_URL: &str = "https://discord.com/api/v9/applications/detectable";
const GAMES_CDN_URL: &str = "https://cdn.discordapp.com/detectables/games.json";
const STATE_FILE_NAME: &str = "science-spoof-state.v1.json";

/// Real clients post one batch at a time and pause between batches.
const BATCH_SIZE: usize = 50;
const BATCH_DELAY: Duration = Duration::from_millis(300);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
/// The analytics token is session-scoped; re-fetch once it ages out.
const ANALYTICS_TTL_MS: i64 = 12 * 60 * 60 * 1000;
/// Upper bound for a single run, in hours.
const MAX_HOURS: f64 = 10_000.0;

static RUNNING: AtomicBool = AtomicBool::new(false);
static CANCELLED: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Default, Clone, Serialize)]
pub struct SciencePlaytimeStatus {
    pub running: bool,
    pub total: usize,
    pub processed: usize,
    pub failed: usize,
    pub hours: f64,
    pub started_at_ms: Option<i64>,
    pub finished_at_ms: Option<i64>,
    pub last_server_code: Option<u16>,
    pub last_error: Option<String>,
}

#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SciencePlaytimeConfig {
    pub used_games_count: usize,
    pub total_games_claimed: u64,
    pub total_hours_claimed: f64,
    pub fingerprint_set: bool,
    pub fingerprint_preview: Option<String>,
    pub has_cookie: bool,
    pub has_analytics_token: bool,
}

static STATUS: Lazy<Mutex<SciencePlaytimeStatus>> =
    Lazy::new(|| Mutex::new(SciencePlaytimeStatus::default()));

struct AnalyticsCache {
    user_id: String,
    analytics_token: String,
    fetched_at_ms: i64,
}

static ANALYTICS: Lazy<Mutex<Option<AnalyticsCache>>> = Lazy::new(|| Mutex::new(None));

/// Ephemeral in-memory cookie cache (`cf_clearance`). Never persisted to disk.
#[derive(Default)]
struct EphemeralCookie {
    user_id: String,
    cookie: String,
}

static COOKIE_CACHE: Lazy<Mutex<EphemeralCookie>> =
    Lazy::new(|| Mutex::new(EphemeralCookie::default()));

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountPersistedState {
    #[serde(default)]
    used_games: Vec<String>,
    #[serde(default)]
    fingerprint: String,
    #[serde(default)]
    total_games_claimed: u64,
    #[serde(default)]
    total_hours_claimed: f64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct PersistedScienceState {
    #[serde(default)]
    accounts: HashMap<String, AccountPersistedState>,
}

static PERSISTED_LOCK: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(()));

/// Clears the running flag when a run ends, however it ends.
struct RunGuard;

impl Drop for RunGuard {
    fn drop(&mut self) {
        RUNNING.store(false, Ordering::SeqCst);
        with_status(|status| {
            status.running = false;
            status.finished_at_ms = Some(now_ms());
        });
    }
}

enum RunError {
    Cancelled,
    Failed(String),
}

#[derive(Debug, Clone)]
struct ScienceGame {
    id: String,
    name: String,
    exe: String,
}

struct ClientContext {
    user_agent: String,
    locale: String,
    timezone: String,
    accept_language: String,
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn with_status(update: impl FnOnce(&mut SciencePlaytimeStatus)) {
    let mut status = STATUS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    update(&mut status);
}

fn decode_user_id_from_token(token: &str) -> Option<String> {
    let first = token.split('.').next()?.trim();
    if first.is_empty() {
        return None;
    }
    let padded = match first.len() % 4 {
        0 => first.to_string(),
        rem => format!("{first}{}", "=".repeat(4 - rem)),
    };
    let bytes = BASE64
        .decode(padded.as_bytes())
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(padded.as_bytes()))
        .ok()?;
    let id = String::from_utf8(bytes).ok()?;
    let trimmed = id.trim().to_string();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

fn active_auth(state: &State<'_, AppState>) -> Result<(String, String), String> {
    let token = {
        let guard = state
            .client
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .as_ref()
            .ok_or_else(|| "Not authenticated".to_string())?
            .get_token()
            .to_owned()
    };

    let user_id = {
        let guard = state
            .authenticated_user
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.as_ref().map(|user| user.id.clone())
    }
    .or_else(|| decode_user_id_from_token(&token))
    .ok_or_else(|| "Could not determine active user ID".to_string())?;

    Ok((token, user_id))
}

fn state_file_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|error| format!("Failed to resolve app data directory: {error}"))?;
    Ok(dir.join(STATE_FILE_NAME))
}

fn load_persisted_state(path: &Path) -> PersistedScienceState {
    let _guard = PERSISTED_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let Ok(bytes) = std::fs::read(path) else {
        return PersistedScienceState::default();
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn mutate_account_state<T>(
    path: &Path,
    user_id: &str,
    mutate: impl FnOnce(&mut AccountPersistedState) -> T,
) -> Result<T, String> {
    let _guard = PERSISTED_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut root: PersistedScienceState = std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();

    let account = root.accounts.entry(user_id.to_string()).or_default();
    let result = mutate(account);

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("Failed to create state directory: {error}"))?;
    }
    let raw = serde_json::to_vec_pretty(&root)
        .map_err(|error| format!("Failed to serialize science state: {error}"))?;
    std::fs::write(path, raw).map_err(|error| format!("Failed to write science state: {error}"))?;

    Ok(result)
}

fn current_cookie(user_id: &str) -> String {
    let guard = COOKIE_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if guard.user_id == user_id {
        guard.cookie.clone()
    } else {
        String::new()
    }
}

fn fingerprint_preview(fp: &str) -> Option<String> {
    let trimmed = fp.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.len() <= 20 {
        return Some(trimmed.to_string());
    }
    Some(format!(
        "{}…{} ({} chars)",
        &trimmed[..8],
        &trimmed[trimmed.len() - 6..],
        trimmed.len()
    ))
}

fn build_config_snapshot(path: &Path, user_id: &str) -> SciencePlaytimeConfig {
    let root = load_persisted_state(path);
    let account = root.accounts.get(user_id).cloned().unwrap_or_default();
    let has_cookie = !current_cookie(user_id).trim().is_empty();
    let has_analytics_token = cached_analytics_token(user_id).is_some();

    SciencePlaytimeConfig {
        used_games_count: account.used_games.len(),
        total_games_claimed: account.total_games_claimed,
        total_hours_claimed: account.total_hours_claimed,
        fingerprint_set: !account.fingerprint.trim().is_empty(),
        fingerprint_preview: fingerprint_preview(&account.fingerprint),
        has_cookie,
        has_analytics_token,
    }
}

fn client_context() -> ClientContext {
    let manager = crate::SUPER_PROPERTIES_MANAGER
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let profile = manager.get_header_profile();
    let identity = manager.get_client_identity_snapshot();
    ClientContext {
        user_agent: identity.user_agent,
        locale: profile.locale.clone(),
        timezone: profile.timezone.clone(),
        accept_language: profile.accept_language.clone(),
    }
}

/// Kick off a run. Returns as soon as the run is spawned; progress is read
/// back through `get_science_playtime_status`.
#[tauri::command]
pub async fn start_science_playtime(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    hours: f64,
    games_limit: Option<usize>,
    rotate_games: Option<bool>,
) -> Result<(), String> {
    let (token, user_id) = active_auth(&state)?;
    let state_path = state_file_path(&app)?;
    let cookie = current_cookie(&user_id);

    let persisted = load_persisted_state(&state_path);
    let account_state = persisted
        .accounts
        .get(&user_id)
        .cloned()
        .unwrap_or_default();

    if RUNNING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("A science playtime run is already active".into());
    }

    let hours = hours.clamp(0.0, MAX_HOURS);
    let rotate = rotate_games.unwrap_or(true);
    CANCELLED.store(false, Ordering::SeqCst);
    with_status(|status| {
        *status = SciencePlaytimeStatus {
            running: true,
            hours,
            started_at_ms: Some(now_ms()),
            ..Default::default()
        };
    });

    tokio::spawn(async move {
        let _guard = RunGuard;
        match run_science_playtime(
            token,
            user_id,
            cookie,
            account_state.fingerprint,
            account_state.used_games,
            state_path,
            hours,
            games_limit,
            rotate,
        )
        .await
        {
            Ok(()) | Err(RunError::Cancelled) => {}
            Err(RunError::Failed(error)) => {
                with_status(|status| status.last_error = Some(error));
            }
        }
    });

    Ok(())
}

#[tauri::command]
pub fn get_science_playtime_status() -> SciencePlaytimeStatus {
    STATUS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

/// Ask the running task to stop at the next batch boundary. Returns true
/// when a stop was requested.
#[tauri::command]
pub fn cancel_science_playtime() -> bool {
    let was_running = RUNNING.load(Ordering::SeqCst);
    CANCELLED.store(true, Ordering::SeqCst);
    was_running
}

#[tauri::command]
pub fn get_science_playtime_config(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<SciencePlaytimeConfig, String> {
    let (_token, user_id) = active_auth(&state)?;
    let path = state_file_path(&app)?;
    Ok(build_config_snapshot(&path, &user_id))
}

#[tauri::command]
pub fn set_science_cookie(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    cookie: String,
) -> Result<SciencePlaytimeConfig, String> {
    let (_token, user_id) = active_auth(&state)?;
    let path = state_file_path(&app)?;
    {
        let mut guard = COOKIE_CACHE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.user_id = user_id.clone();
        guard.cookie = cookie.trim().to_string();
    }
    Ok(build_config_snapshot(&path, &user_id))
}

#[tauri::command]
pub fn set_science_fingerprint(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    fingerprint: String,
) -> Result<SciencePlaytimeConfig, String> {
    let (_token, user_id) = active_auth(&state)?;
    let path = state_file_path(&app)?;
    let cleaned = fingerprint.trim().to_string();
    mutate_account_state(&path, &user_id, |account| {
        account.fingerprint = cleaned;
    })?;
    Ok(build_config_snapshot(&path, &user_id))
}

#[tauri::command]
pub fn generate_science_fingerprint(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    path_or_pid: String,
) -> Result<SciencePlaytimeConfig, String> {
    let (_token, user_id) = active_auth(&state)?;
    let state_path = state_file_path(&app)?;
    let trimmed = path_or_pid.trim().trim_matches('"').to_string();
    if trimmed.is_empty() {
        return Err("Provide a Windows .exe path or running PID".into());
    }

    let fp = generate_executable_fingerprint(&user_id, &trimmed)?;
    mutate_account_state(&state_path, &user_id, |account| {
        account.fingerprint = fp;
    })?;
    Ok(build_config_snapshot(&state_path, &user_id))
}

#[tauri::command]
pub async fn refresh_science_auth(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<SciencePlaytimeConfig, String> {
    let (token, user_id) = active_auth(&state)?;
    let state_path = state_file_path(&app)?;
    let cookie = current_cookie(&user_id);
    let ctx = client_context();
    let launch_id = uuid::Uuid::new_v4().to_string();
    let launch_signature = crate::super_properties::generate_clean_launch_signature();
    let heartbeat_session = uuid::Uuid::new_v4().to_string();
    let super_props = super_properties_header(&launch_id, &launch_signature, &heartbeat_session);

    let http = reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|error| error.to_string())?;

    let _ =
        fetch_analytics_token(&http, &token, &user_id, &cookie, &super_props, &ctx, true).await?;
    Ok(build_config_snapshot(&state_path, &user_id))
}

#[tauri::command]
pub fn reset_science_used_games(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<SciencePlaytimeConfig, String> {
    let (_token, user_id) = active_auth(&state)?;
    let path = state_file_path(&app)?;
    mutate_account_state(&path, &user_id, |account| {
        account.used_games.clear();
    })?;
    Ok(build_config_snapshot(&path, &user_id))
}

#[allow(clippy::too_many_arguments)]
async fn run_science_playtime(
    token: String,
    user_id: String,
    cookie: String,
    fingerprint: String,
    used_games: Vec<String>,
    state_path: PathBuf,
    hours: f64,
    games_limit: Option<usize>,
    rotate_games: bool,
) -> Result<(), RunError> {
    let http = reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|error| RunError::Failed(error.to_string()))?;

    let ctx = client_context();
    let launch_id = uuid::Uuid::new_v4().to_string();
    let launch_signature = crate::super_properties::generate_clean_launch_signature();
    let heartbeat_session = uuid::Uuid::new_v4().to_string();
    let super_properties =
        super_properties_header(&launch_id, &launch_signature, &heartbeat_session);

    let analytics = fetch_analytics_token(
        &http,
        &token,
        &user_id,
        &cookie,
        &super_properties,
        &ctx,
        false,
    )
    .await
    .map_err(RunError::Failed)?;

    let catalog = fetch_catalog(&http, &token, &ctx.user_agent)
        .await
        .map_err(RunError::Failed)?;
    if catalog.is_empty() {
        return Err(RunError::Failed(
            "No detectable games with a win32 executable were found".into(),
        ));
    }

    let count = match games_limit {
        Some(limit) if limit > 0 => limit.min(catalog.len()),
        _ => catalog.len(),
    };

    let games = if rotate_games {
        select_games_with_rotation(catalog, count, &used_games)
    } else {
        catalog.into_iter().take(count).collect()
    };

    let duration_ms = (hours * 3_600_000.0).round() as i64;
    let fingerprint_opt = (!fingerprint.trim().is_empty()).then_some(fingerprint.trim());

    with_status(|status| status.total = games.len());

    let mut sequence: u64 = 0;
    let mut processed: usize = 0;
    let mut failed: usize = 0;

    for chunk in games.chunks(BATCH_SIZE) {
        if CANCELLED.load(Ordering::SeqCst) {
            return Err(RunError::Cancelled);
        }

        let mut events = Vec::with_capacity(chunk.len() * 3);
        for game in chunk {
            let (batch, next) = build_events(
                game,
                duration_ms,
                &heartbeat_session,
                &launch_signature,
                &ctx.locale,
                fingerprint_opt,
                sequence,
            );
            sequence = next;
            events.extend(batch);
        }

        let mut attempts = 0u8;
        loop {
            let (code, body) = match post_science(
                &http,
                &token,
                &analytics,
                &cookie,
                &super_properties,
                &ctx,
                &events,
            )
            .await
            {
                Ok(response) => response,
                Err(error) => {
                    with_status(|status| status.last_error = Some(error.clone()));
                    return Err(RunError::Failed(error));
                }
            };

            match code {
                204 => {
                    let chunk_ids: Vec<String> = chunk.iter().map(|g| g.id.clone()).collect();
                    let _ = mutate_account_state(&state_path, &user_id, |account| {
                        record_used_games(&mut account.used_games, &chunk_ids);
                        account.total_games_claimed += chunk_ids.len() as u64;
                        account.total_hours_claimed += (chunk_ids.len() as f64) * hours;
                    });
                    with_status(|status| status.last_server_code = Some(204));
                    break;
                }
                429 if attempts == 0 => {
                    attempts += 1;
                    if !sleep_cancellable(retry_delay(&body)).await {
                        return Err(RunError::Cancelled);
                    }
                    continue;
                }
                401 | 403 => {
                    with_status(|status| status.last_server_code = Some(code));
                    let hint = if code == 403 {
                        " (if Cloudflare blocked the request, paste a fresh cf_clearance cookie)"
                    } else {
                        " (refresh analytics token or re-login)"
                    };
                    return Err(RunError::Failed(format!(
                        "Discord rejected the session (HTTP {code}){hint}"
                    )));
                }
                _ => {
                    with_status(|status| status.last_server_code = Some(code));
                    failed += chunk.len();
                    break;
                }
            }
        }

        processed += chunk.len();
        with_status(|status| {
            status.processed = processed;
            status.failed = failed;
        });

        if !sleep_cancellable(BATCH_DELAY).await {
            return Err(RunError::Cancelled);
        }
    }

    Ok(())
}

/// Select `count` games, preferring unused IDs first and rotating through
/// previously used IDs only when unused games are exhausted.
fn select_games_with_rotation(
    catalog: Vec<ScienceGame>,
    count: usize,
    used_games: &[String],
) -> Vec<ScienceGame> {
    if count == 0 || catalog.is_empty() {
        return Vec::new();
    }

    let used_set: HashSet<&str> = used_games.iter().map(String::as_str).collect();
    let mut by_id: HashMap<String, ScienceGame> = catalog
        .iter()
        .map(|game| (game.id.clone(), game.clone()))
        .collect();

    let mut selected = Vec::with_capacity(count);
    for game in &catalog {
        if selected.len() >= count {
            break;
        }
        if !used_set.contains(game.id.as_str()) {
            if let Some(entry) = by_id.remove(&game.id) {
                selected.push(entry);
            }
        }
    }

    if selected.len() < count {
        let valid_used: Vec<&String> = used_games
            .iter()
            .filter(|id| by_id.contains_key(id.as_str()))
            .collect();
        if !valid_used.is_empty() {
            let remaining = count - selected.len();
            let shift = remaining % valid_used.len();
            for id in valid_used
                .iter()
                .skip(shift)
                .chain(valid_used.iter().take(shift))
            {
                if selected.len() >= count {
                    break;
                }
                if let Some(entry) = by_id.remove(id.as_str()) {
                    selected.push(entry);
                }
            }
        }
    }

    selected
}

fn record_used_games(used_games: &mut Vec<String>, newly_used: &[String]) {
    let newly_set: HashSet<&str> = newly_used.iter().map(String::as_str).collect();
    used_games.retain(|id| !newly_set.contains(id.as_str()));
    used_games.extend(newly_used.iter().cloned());
}

/// Build the three events the official client emits for one play session:
/// an initial heartbeat, the launch record, and a final heartbeat carrying
/// the credited duration.
fn build_events(
    game: &ScienceGame,
    duration_ms: i64,
    heartbeat_session: &str,
    launch_signature: &str,
    rendered_locale: &str,
    executable_fingerprint: Option<&str>,
    mut sequence: u64,
) -> (Vec<Value>, u64) {
    let now = now_ms();
    let start = now.saturating_sub(duration_ms);
    let game_session = uuid::Uuid::new_v4().to_string();

    sequence += 1;
    let initial = json!({
        "type": "running_game_heartbeat",
        "properties": {
            "client_track_timestamp": start,
            "client_heartbeat_session_id": heartbeat_session,
            "event_sequence_number": sequence,
            "game_id": game.id,
            "game_name": game.name,
            "game_metadata": Value::Null,
            "game_executable": game.exe,
            "game_detection_enabled": true,
            "initial_heartbeat": true,
            "final_heartbeat": false,
            "game_session_id": game_session,
            "duration_tracked_ms": 0,
            "rtc_connection_id": Value::Null,
            "media_session_id": Value::Null,
            "launch_signature": launch_signature,
            "client_app_state": "focused",
            "client_send_timestamp": start
        }
    });

    sequence += 1;
    let mut launch_props = json!({
        "client_track_timestamp": now,
        "client_heartbeat_session_id": heartbeat_session,
        "event_sequence_number": sequence,
        "game": game.name,
        "game_id": game.id,
        "verified": true,
        "elevated": false,
        "is_launcher": false,
        "game_platform": "desktop",
        "detection_method": "verified_game",
        "is_overlay_enabled": false,
        "is_overlay_game_enabled": true,
        "is_overlay_game_source": "OOP_DEFAULT_DATABASE",
        "fullscreen_type": "UNKNOWN",
        "hardware_display_count": 1,
        "overlay_method": "Disabled",
        "activity_status_enabled": true,
        "activity_status_shared_guilds": [],
        "current_user_status": "online",
        "game_detection_enabled": true,
        "executable_path": game.exe,
        "voice_channel_id": Value::Null,
        "voice_channel_type": Value::Null,
        "voice_channel_bitrate": Value::Null,
        "voice_channel_guild_id": Value::Null,
        "hidden_by_distributor": false,
        "game_metadata": Value::Null,
        "client_performance_cpu": Value::Null,
        "client_performance_memory": Value::Null,
        "cpu_core_count": Value::Null,
        "accessibility_features": 0,
        "rendered_locale": rendered_locale,
        "launch_signature": launch_signature,
        "client_rtc_state": Value::Null,
        "client_app_state": "focused",
        "client_send_timestamp": now
    });
    if let Some(fp) = executable_fingerprint {
        if let Value::Object(map) = &mut launch_props {
            map.insert("executable_fingerprint".to_string(), json!(fp));
        }
    }
    let launch = json!({
        "type": "launch_game",
        "properties": launch_props
    });

    sequence += 1;
    let final_heartbeat = json!({
        "type": "running_game_heartbeat",
        "properties": {
            "client_track_timestamp": now,
            "client_heartbeat_session_id": heartbeat_session,
            "event_sequence_number": sequence,
            "game_id": game.id,
            "game_name": game.name,
            "game_metadata": Value::Null,
            "game_executable": game.exe,
            "game_detection_enabled": true,
            "initial_heartbeat": false,
            "final_heartbeat": true,
            "game_session_id": game_session,
            "duration_tracked_ms": duration_ms,
            "rtc_connection_id": Value::Null,
            "media_session_id": Value::Null,
            "launch_signature": launch_signature,
            "client_app_state": "focused",
            "client_send_timestamp": now
        }
    });

    (vec![initial, launch, final_heartbeat], sequence)
}

/// The app's own super properties, with this run's launch identifiers
/// stamped in so the header agrees with the events it ships alongside.
fn super_properties_header(
    launch_id: &str,
    launch_signature: &str,
    heartbeat_session: &str,
) -> String {
    let base64_value = {
        let manager = crate::SUPER_PROPERTIES_MANAGER
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        manager.get_super_properties_base64()
    };

    let mut properties: Value = BASE64
        .decode(base64_value.as_bytes())
        .ok()
        .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok())
        .unwrap_or_else(|| json!({}));

    if let Value::Object(map) = &mut properties {
        map.insert("client_launch_id".to_string(), json!(launch_id));
        map.insert("launch_signature".to_string(), json!(launch_signature));
        map.insert(
            "client_heartbeat_session_id".to_string(),
            json!(heartbeat_session),
        );
    }

    match serde_json::to_vec(&properties) {
        Ok(raw) => BASE64.encode(raw),
        Err(_) => base64_value,
    }
}

async fn post_science(
    http: &reqwest::Client,
    token: &str,
    analytics_token: &str,
    cookie: &str,
    super_properties: &str,
    ctx: &ClientContext,
    events: &[Value],
) -> Result<(u16, Value), String> {
    let mut request = http
        .post(SCIENCE_URL)
        .header(AUTHORIZATION, token)
        .header(ACCEPT, "*/*")
        .header(ACCEPT_LANGUAGE, &ctx.accept_language)
        .header(ORIGIN, "https://discord.com")
        .header(REFERER, "https://discord.com/channels/@me")
        .header(USER_AGENT, &ctx.user_agent)
        .header("x-debug-options", "bugReporterEnabled")
        .header("x-super-properties", super_properties)
        .header("x-discord-locale", &ctx.locale)
        .header("x-discord-timezone", &ctx.timezone);

    if !cookie.trim().is_empty() {
        request = request.header(COOKIE, cookie.trim());
    }

    let response = request
        .json(&json!({ "token": analytics_token, "events": events }))
        .send()
        .await
        .map_err(|error| error.to_string())?;

    let code = response.status().as_u16();
    let body = response.text().await.unwrap_or_default();
    let parsed = serde_json::from_str::<Value>(&body).unwrap_or(Value::Null);
    Ok((code, parsed))
}

/// `retry_after` is the one field on a 429 worth reading; everything else
/// falls back to a fixed pause.
fn retry_delay(body: &Value) -> Duration {
    let seconds = body
        .get("retry_after")
        .and_then(Value::as_f64)
        .filter(|seconds| seconds.is_finite() && *seconds > 0.0)
        .unwrap_or(1.5);

    Duration::from_millis((seconds * 1_000.0).round().clamp(0.0, 5_000.0) as u64)
}

/// Sleep in small slices so a cancel lands within 50ms instead of after the
/// whole batch delay. Returns false when cancelled.
async fn sleep_cancellable(duration: Duration) -> bool {
    const STEP: Duration = Duration::from_millis(50);
    let mut remaining = duration;

    while !remaining.is_zero() {
        if CANCELLED.load(Ordering::SeqCst) {
            return false;
        }
        let wait = remaining.min(STEP);
        tokio::time::sleep(wait).await;
        remaining -= wait;
    }

    !CANCELLED.load(Ordering::SeqCst)
}

async fn fetch_analytics_token(
    http: &reqwest::Client,
    token: &str,
    user_id: &str,
    cookie: &str,
    super_properties: &str,
    ctx: &ClientContext,
    force_refresh: bool,
) -> Result<String, String> {
    if !force_refresh {
        if let Some(cached) = cached_analytics_token(user_id) {
            return Ok(cached);
        }
    }

    let mut request = http
        .get(ME_URL)
        .header(AUTHORIZATION, token)
        .header(USER_AGENT, &ctx.user_agent)
        .header("x-super-properties", super_properties);

    if !cookie.trim().is_empty() {
        request = request.header(COOKIE, cookie.trim());
    }

    let response = request.send().await.map_err(|error| error.to_string())?;

    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    let parsed = serde_json::from_str::<Value>(&body).unwrap_or(Value::Null);

    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        return Err("Discord rejected the session (bad or expired token)".into());
    }

    let analytics_token = parsed
        .get("analytics_token")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| {
            format!(
                "Discord did not return an analytics token (HTTP {})",
                status.as_u16()
            )
        })?;

    *ANALYTICS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(AnalyticsCache {
        user_id: user_id.to_string(),
        analytics_token: analytics_token.clone(),
        fetched_at_ms: now_ms(),
    });

    Ok(analytics_token)
}

fn cached_analytics_token(user_id: &str) -> Option<String> {
    let cache = ANALYTICS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    cache
        .as_ref()
        .filter(|entry| {
            entry.user_id == user_id && now_ms() - entry.fetched_at_ms < ANALYTICS_TTL_MS
        })
        .map(|entry| entry.analytics_token.clone())
}

/// The game catalog comes from Discord's public CDN first (no auth, no rate
/// budget spent); the authenticated endpoint is the fallback.
async fn fetch_catalog(
    http: &reqwest::Client,
    token: &str,
    user_agent: &str,
) -> Result<Vec<ScienceGame>, String> {
    let mut games = fetch_json(http, GAMES_CDN_URL, None, user_agent)
        .await
        .map(|value| parse_games(&value));

    if games.as_deref().map_or(true, |list| list.is_empty()) {
        games = fetch_json(http, DETECTABLE_URL, Some(token), user_agent)
            .await
            .map(|value| parse_games(&value));
    }

    games
}

async fn fetch_json(
    http: &reqwest::Client,
    url: &str,
    token: Option<&str>,
    user_agent: &str,
) -> Result<Value, String> {
    let mut request = http.get(url).header(USER_AGENT, user_agent);
    if let Some(token) = token {
        request = request.header(AUTHORIZATION, token);
    }

    let response = request.send().await.map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err(format!(
            "GET {url} failed (HTTP {})",
            response.status().as_u16()
        ));
    }

    let body = response.text().await.map_err(|error| error.to_string())?;
    serde_json::from_str::<Value>(&body).map_err(|error| error.to_string())
}

/// Keep only numeric, deduplicated ids with a win32 executable - that is the
/// shape `running_game_heartbeat` can name.
fn parse_games(value: &Value) -> Vec<ScienceGame> {
    let Some(list) = value.as_array() else {
        return Vec::new();
    };

    let mut games = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    for entry in list {
        let id = entry
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();

        if id.is_empty() || !id.chars().all(|character| character.is_ascii_digit()) {
            continue;
        }
        if !seen.insert(id.clone()) {
            continue;
        }

        let exe = entry
            .get("executables")
            .and_then(Value::as_array)
            .and_then(|executables| {
                executables.iter().find(|executable| {
                    executable.get("os").and_then(Value::as_str) == Some("win32")
                        && executable
                            .get("name")
                            .and_then(Value::as_str)
                            .is_some_and(|name| !name.is_empty())
                })
            })
            .and_then(|executable| executable.get("name").and_then(Value::as_str));

        let Some(exe) = exe else {
            continue;
        };

        games.push(ScienceGame {
            id,
            name: entry
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("Unknown")
                .to_string(),
            exe: exe.to_owned(),
        });
    }

    games
}

#[cfg_attr(not(windows), allow(dead_code))]
struct PeMetadata {
    timestamp: u32,
    size_of_image: u32,
    header_hash: [u8; 32],
    section_hash: [u8; 32],
}

#[cfg_attr(not(windows), allow(dead_code))]
fn parse_pe32_plus_metadata(buf: &[u8]) -> Result<PeMetadata, String> {
    if buf.len() < 0x40 {
        return Err("File prefix is too small.".into());
    }
    if u16::from_le_bytes([buf[0], buf[1]]) != 0x5A4D {
        return Err("Not an MZ executable.".into());
    }

    let pe_raw = i32::from_le_bytes([buf[0x3C], buf[0x3D], buf[0x3E], buf[0x3F]]);
    if pe_raw < 0 {
        return Err("Not a PE executable.".into());
    }
    let pe = pe_raw as usize;
    if pe + 24 > buf.len() {
        return Err("PE header extends past read prefix.".into());
    }
    if u32::from_le_bytes([buf[pe], buf[pe + 1], buf[pe + 2], buf[pe + 3]]) != 0x4550 {
        return Err("Not a PE executable.".into());
    }

    let fh = pe + 4;
    let sections = u16::from_le_bytes([buf[fh + 2], buf[fh + 3]]) as usize;
    let timestamp = u32::from_le_bytes([buf[fh + 4], buf[fh + 5], buf[fh + 6], buf[fh + 7]]);
    let opt_size = u16::from_le_bytes([buf[fh + 16], buf[fh + 17]]) as usize;
    let opt = fh + 20;

    if opt + 60 > buf.len() || opt + opt_size > buf.len() {
        return Err("Optional header extends past read prefix.".into());
    }
    if u16::from_le_bytes([buf[opt], buf[opt + 1]]) != 0x20B {
        return Err("Discord only fingerprints PE32+.".into());
    }
    let size_of_image =
        u32::from_le_bytes([buf[opt + 56], buf[opt + 57], buf[opt + 58], buf[opt + 59]]);

    let section_table = opt + opt_size;
    let section_bytes = sections
        .checked_mul(40)
        .ok_or_else(|| "Section table size overflow.".to_string())?;
    let section_end = section_table
        .checked_add(section_bytes)
        .ok_or_else(|| "Section table offset overflow.".to_string())?;
    if section_end > buf.len() {
        return Err("Section table extends past read prefix.".into());
    }

    let header_hash: [u8; 32] = Sha256::digest(&buf[..section_table]).into();
    let section_hash: [u8; 32] = Sha256::digest(&buf[section_table..section_end]).into();

    Ok(PeMetadata {
        timestamp,
        size_of_image,
        header_hash,
        section_hash,
    })
}

#[cfg_attr(not(windows), allow(dead_code))]
fn encode_executable_fingerprint(
    user_id: &str,
    file_size: u64,
    pe: &PeMetadata,
    machine_guid: &str,
    cert_hash: Option<[u8; 32]>,
) -> String {
    let machine_user_hash: [u8; 32] =
        Sha256::digest(format!("{machine_guid}{user_id}").as_bytes()).into();
    let signed = cert_hash.is_some();
    let cert_bytes = cert_hash.unwrap_or([0u8; 32]);
    let flags: u8 = u8::from(signed) + 2; // PE32+ is always required

    let mut out = Vec::with_capacity(146);
    out.push(1);
    out.push(flags);
    out.extend_from_slice(&file_size.to_le_bytes());
    out.extend_from_slice(&pe.timestamp.to_le_bytes());
    out.extend_from_slice(&pe.size_of_image.to_le_bytes());
    out.extend_from_slice(&pe.header_hash);
    out.extend_from_slice(&machine_user_hash);
    out.extend_from_slice(&pe.section_hash);
    out.extend_from_slice(&cert_bytes);

    let key: [u8; 32] =
        Sha256::digest(format!("{user_id}https://discord.com/careers").as_bytes()).into();
    for (idx, byte) in out.iter_mut().enumerate().skip(1) {
        *byte ^= key[(idx - 1) & 31];
    }

    BASE64.encode(out)
}

#[cfg(windows)]
fn generate_executable_fingerprint(user_id: &str, path_or_pid: &str) -> Result<String, String> {
    use std::io::Read;

    let resolved_path: PathBuf = if path_or_pid.chars().all(|c| c.is_ascii_digit()) {
        resolve_pid_executable_path(path_or_pid)?
    } else {
        PathBuf::from(path_or_pid)
    };

    if !resolved_path.exists() {
        return Err(format!("File not found: {}", resolved_path.display()));
    }

    let mut file = std::fs::File::open(&resolved_path)
        .map_err(|error| format!("Could not open {}: {error}", resolved_path.display()))?;
    let file_size = file
        .metadata()
        .map_err(|error| format!("Could not stat {}: {error}", resolved_path.display()))?
        .len();

    let read_size = usize::try_from(file_size.min(0x10000)).unwrap_or(0x10000);
    let mut buf = vec![0u8; read_size];
    let mut total_read = 0usize;
    while total_read < read_size {
        match file.read(&mut buf[total_read..]) {
            Ok(0) => break,
            Ok(n) => total_read += n,
            Err(error) => return Err(format!("Failed reading PE header: {error}")),
        }
    }
    buf.truncate(total_read);

    let pe = parse_pe32_plus_metadata(&buf)?;
    let machine_guid = windows_registry::LOCAL_MACHINE
        .open("SOFTWARE\\Microsoft\\Cryptography")
        .and_then(|key| key.get_string("MachineGuid"))
        .map_err(|error| format!("Could not read Windows MachineGuid: {error}"))?;

    let cert_hash = authenticode_cert_hash(&resolved_path);
    Ok(encode_executable_fingerprint(
        user_id,
        file_size,
        &pe,
        &machine_guid,
        cert_hash,
    ))
}

#[cfg(windows)]
fn resolve_pid_executable_path(pid: &str) -> Result<PathBuf, String> {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let command = format!("(Get-Process -Id {pid}).Path");
    let output = std::process::Command::new("powershell")
        .args(["-NoProfile", "-Command", &command])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|error| format!("Failed to resolve PID {pid}: {error}"))?;

    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if err.is_empty() {
            format!("Could not find running process with PID {pid}")
        } else {
            err
        });
    }

    let resolved = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if resolved.is_empty() {
        return Err(format!("Could not resolve executable path for PID {pid}"));
    }
    Ok(PathBuf::from(resolved))
}

#[cfg(windows)]
fn authenticode_cert_hash(path: &Path) -> Option<[u8; 32]> {
    use std::ffi::c_void;
    use windows::Win32::Security::Cryptography::{
        CertCloseStore, CertFindCertificateInStore, CertFreeCertificateContext, CertGetNameStringW,
        CryptHashPublicKeyInfo, CryptMsgClose, CryptMsgGetParam, CryptQueryObject, CALG_SHA_256,
        CERT_CONTEXT, CERT_FIND_SUBJECT_CERT, CERT_INFO, CERT_NAME_SIMPLE_DISPLAY_TYPE,
        CERT_QUERY_CONTENT_FLAG_PKCS7_SIGNED_EMBED, CERT_QUERY_FORMAT_FLAG_BINARY,
        CERT_QUERY_OBJECT_FILE, CMSG_SIGNER_INFO, CMSG_SIGNER_INFO_PARAM, HCERTSTORE,
        PKCS_7_ASN_ENCODING, X509_ASN_ENCODING,
    };

    struct StoreGuard(HCERTSTORE);
    impl Drop for StoreGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                // SAFETY: `self.0` came from `CryptQueryObject` and is closed once.
                unsafe {
                    let _ = CertCloseStore(Some(self.0), 0);
                }
            }
        }
    }

    struct MsgGuard(*mut c_void);
    impl Drop for MsgGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` came from `CryptQueryObject` and is closed once.
                unsafe {
                    let _ = CryptMsgClose(Some(self.0));
                }
            }
        }
    }

    struct CertGuard(*const CERT_CONTEXT);
    impl Drop for CertGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` came from `CertFindCertificateInStore` and is freed once.
                unsafe {
                    let _ = CertFreeCertificateContext(Some(self.0));
                }
            }
        }
    }

    let wide_path: Vec<u16> = path
        .as_os_str()
        .to_string_lossy()
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();

    let mut store = HCERTSTORE::default();
    let mut msg: *mut c_void = std::ptr::null_mut();

    // SAFETY: `wide_path` is NUL-terminated for the duration of the call and out pointers are valid.
    let query_ok = unsafe {
        CryptQueryObject(
            CERT_QUERY_OBJECT_FILE,
            wide_path.as_ptr().cast(),
            CERT_QUERY_CONTENT_FLAG_PKCS7_SIGNED_EMBED,
            CERT_QUERY_FORMAT_FLAG_BINARY,
            0,
            None,
            None,
            None,
            Some(&mut store),
            Some(&mut msg),
            None,
        )
    };
    let _store_guard = StoreGuard(store);
    let _msg_guard = MsgGuard(msg);
    if query_ok.is_err() || msg.is_null() || store.is_invalid() {
        return None;
    }

    let mut signer_len = 0u32;
    // SAFETY: `msg` is a valid HCRYPTMSG handle.
    unsafe {
        CryptMsgGetParam(msg, CMSG_SIGNER_INFO_PARAM, 0, None, &mut signer_len).ok()?;
    }
    if signer_len < std::mem::size_of::<CMSG_SIGNER_INFO>() as u32 {
        return None;
    }

    let mut signer_buf = vec![0u8; signer_len as usize];
    // SAFETY: `signer_buf` is sized to `signer_len` bytes as reported by `CryptMsgGetParam`.
    unsafe {
        CryptMsgGetParam(
            msg,
            CMSG_SIGNER_INFO_PARAM,
            0,
            Some(signer_buf.as_mut_ptr().cast()),
            &mut signer_len,
        )
        .ok()?;
    }

    // SAFETY: `signer_buf` contains a valid `CMSG_SIGNER_INFO` at offset 0.
    let signer_info: CMSG_SIGNER_INFO =
        unsafe { std::ptr::read_unaligned(signer_buf.as_ptr().cast()) };

    let find_info = CERT_INFO {
        Issuer: signer_info.Issuer,
        SerialNumber: signer_info.SerialNumber,
        ..Default::default()
    };

    // SAFETY: `store` is valid and `find_info` references blobs living inside `signer_buf`.
    let cert_ctx = unsafe {
        CertFindCertificateInStore(
            store,
            X509_ASN_ENCODING | PKCS_7_ASN_ENCODING,
            0,
            CERT_FIND_SUBJECT_CERT,
            Some((&find_info as *const CERT_INFO).cast()),
            None,
        )
    };
    let _cert_guard = CertGuard(cert_ctx);
    if cert_ctx.is_null() {
        return None;
    }

    // SAFETY: `cert_ctx` is a valid non-null `CERT_CONTEXT`.
    let name_len =
        unsafe { CertGetNameStringW(cert_ctx, CERT_NAME_SIMPLE_DISPLAY_TYPE, 0, None, None) };
    if name_len <= 1 {
        return None;
    }
    let mut name_buf = vec![0u16; name_len as usize];
    // SAFETY: `name_buf` has `name_len` UTF-16 code units.
    let written = unsafe {
        CertGetNameStringW(
            cert_ctx,
            CERT_NAME_SIMPLE_DISPLAY_TYPE,
            0,
            None,
            Some(&mut name_buf),
        )
    };
    if written <= 1 {
        return None;
    }
    let simple_name = String::from_utf16_lossy(&name_buf[..(written as usize - 1)]);

    // SAFETY: `cert_ctx` and its `pCertInfo` come from Windows `CertFindCertificateInStore`.
    let cert_info = unsafe { &*(*cert_ctx).pCertInfo };
    let mut pubkey_hash = [0u8; 32];
    let mut hash_len = 32u32;
    // SAFETY: `pubkey_hash` has 32 bytes for SHA-256 and `cert_info.SubjectPublicKeyInfo` is valid.
    unsafe {
        CryptHashPublicKeyInfo(
            None,
            CALG_SHA_256,
            0,
            X509_ASN_ENCODING | PKCS_7_ASN_ENCODING,
            &cert_info.SubjectPublicKeyInfo,
            Some(pubkey_hash.as_mut_ptr()),
            &mut hash_len,
        )
        .ok()?;
    }
    if hash_len != 32 {
        return None;
    }

    let mut hasher = Sha256::new();
    hasher.update(simple_name.as_bytes());
    hasher.update(pubkey_hash);
    Some(hasher.finalize().into())
}

#[cfg(not(windows))]
fn generate_executable_fingerprint(_user_id: &str, _path_or_pid: &str) -> Result<String, String> {
    Err(
        "Executable fingerprint generation is Windows-only; you can still paste a fingerprint manually."
            .into(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_games_keeps_only_win32_executables() {
        let catalog = json!([
            {
                "id": "356875632244871179",
                "name": "Hades II",
                "executables": [{ "os": "win32", "name": "Hades2.exe" }, { "os": "macos", "name": "Hades2" }]
            },
            {
                "id": "not-a-number",
                "name": "Skipped",
                "executables": [{ "os": "win32", "name": "skipped.exe" }]
            },
            {
                "id": "415000000000000001",
                "name": "No win32",
                "executables": [{ "os": "linux", "name": "game.bin" }]
            },
            {
                "id": "356875632244871179",
                "name": "Duplicate",
                "executables": [{ "os": "win32", "name": "dup.exe" }]
            }
        ]);

        let games = parse_games(&catalog);

        assert_eq!(games.len(), 1);
        assert_eq!(games[0].id, "356875632244871179");
        assert_eq!(games[0].name, "Hades II");
        assert_eq!(games[0].exe, "Hades2.exe");
    }

    #[test]
    fn parse_games_tolerates_non_array_payloads() {
        assert!(parse_games(&json!({ "error": "rate limited" })).is_empty());
        assert!(parse_games(&json!(null)).is_empty());
    }

    #[test]
    fn build_events_is_three_events_with_a_running_sequence() {
        let game = ScienceGame {
            id: "1".into(),
            name: "Game".into(),
            exe: "game.exe".into(),
        };

        let (events, sequence) =
            build_events(&game, 3_600_000, "hb", "sig", "en-US", Some("fp-value"), 0);

        assert_eq!(events.len(), 3);
        assert_eq!(sequence, 3);

        let initial = &events[0];
        assert_eq!(initial["properties"]["event_sequence_number"], 1);
        assert_eq!(initial["properties"]["duration_tracked_ms"], 0);
        assert_eq!(initial["properties"]["initial_heartbeat"], true);

        let launch = &events[1];
        assert_eq!(launch["properties"]["event_sequence_number"], 2);
        assert_eq!(launch["type"], "launch_game");
        assert_eq!(launch["properties"]["executable_fingerprint"], "fp-value");
        assert_eq!(launch["properties"]["rendered_locale"], "en-US");

        let final_heartbeat = &events[2];
        assert_eq!(final_heartbeat["properties"]["event_sequence_number"], 3);
        assert_eq!(final_heartbeat["properties"]["final_heartbeat"], true);
        assert_eq!(
            final_heartbeat["properties"]["duration_tracked_ms"],
            3_600_000
        );

        // The initial and final heartbeat share one game session.
        assert_eq!(
            initial["properties"]["game_session_id"],
            final_heartbeat["properties"]["game_session_id"]
        );
    }

    #[test]
    fn build_events_omits_fingerprint_when_none() {
        let game = ScienceGame {
            id: "1".into(),
            name: "Game".into(),
            exe: "game.exe".into(),
        };
        let (events, _) = build_events(&game, 60_000, "hb", "sig", "en-GB", None, 0);
        assert!(events[1]["properties"]
            .get("executable_fingerprint")
            .is_none());
    }

    #[test]
    fn select_games_rotates_unused_before_used() {
        let catalog = vec![
            ScienceGame {
                id: "1".into(),
                name: "A".into(),
                exe: "a.exe".into(),
            },
            ScienceGame {
                id: "2".into(),
                name: "B".into(),
                exe: "b.exe".into(),
            },
            ScienceGame {
                id: "3".into(),
                name: "C".into(),
                exe: "c.exe".into(),
            },
            ScienceGame {
                id: "4".into(),
                name: "D".into(),
                exe: "d.exe".into(),
            },
        ];
        let used = vec!["1".to_string(), "2".to_string()];
        let picked = select_games_with_rotation(catalog, 3, &used);
        let ids: Vec<&str> = picked.iter().map(|g| g.id.as_str()).collect();
        assert_eq!(ids[0], "3");
        assert_eq!(ids[1], "4");
        assert_eq!(ids.len(), 3);
    }

    #[test]
    fn parses_synthetic_pe32_plus_and_encodes_fingerprint() {
        let mut buf = vec![0u8; 512];
        buf[0..2].copy_from_slice(&0x5A4Du16.to_le_bytes());
        buf[0x3C..0x40].copy_from_slice(&0x80i32.to_le_bytes());
        let pe = 0x80usize;
        buf[pe..pe + 4].copy_from_slice(&0x4550u32.to_le_bytes());
        let fh = pe + 4;
        buf[fh + 2..fh + 4].copy_from_slice(&1u16.to_le_bytes()); // 1 section
        buf[fh + 4..fh + 8].copy_from_slice(&0x1234_5678u32.to_le_bytes());
        buf[fh + 16..fh + 18].copy_from_slice(&0xF0u16.to_le_bytes()); // opt_size
        let opt = fh + 20;
        buf[opt..opt + 2].copy_from_slice(&0x20Bu16.to_le_bytes()); // PE32+
        buf[opt + 56..opt + 60].copy_from_slice(&0x2000u32.to_le_bytes());

        let meta = parse_pe32_plus_metadata(&buf).expect("synthetic PE32+ should parse");
        assert_eq!(meta.timestamp, 0x1234_5678);
        assert_eq!(meta.size_of_image, 0x2000);

        let fp = encode_executable_fingerprint("123456789", 4096, &meta, "guid-1", None);
        let raw = BASE64.decode(fp.as_bytes()).expect("base64");
        assert_eq!(raw.len(), 146);
        assert_eq!(raw[0], 1);
    }

    #[test]
    fn decodes_user_id_from_discord_token_prefix() {
        let token = format!("{}.fake.sig", BASE64.encode(b"123456789012345678"));
        assert_eq!(
            decode_user_id_from_token(&token).as_deref(),
            Some("123456789012345678")
        );
    }

    #[test]
    fn super_properties_header_stamps_run_identifiers() {
        let encoded = super_properties_header("launch-id", "signature", "heartbeat-session");
        let decoded = BASE64
            .decode(encoded.as_bytes())
            .expect("header must be base64");
        let properties: Value =
            serde_json::from_slice(&decoded).expect("header must decode to JSON");

        assert_eq!(properties["client_launch_id"], "launch-id");
        assert_eq!(properties["launch_signature"], "signature");
        assert_eq!(
            properties["client_heartbeat_session_id"],
            "heartbeat-session"
        );
    }

    #[test]
    fn retry_delay_reads_retry_after_and_bounds_it() {
        assert_eq!(
            retry_delay(&json!({ "retry_after": 2.0 })),
            Duration::from_millis(2_000)
        );
        assert_eq!(
            retry_delay(&json!({ "retry_after": 120.0 })),
            Duration::from_millis(5_000)
        );
        assert_eq!(retry_delay(&json!({})), Duration::from_millis(1_500));
        assert_eq!(retry_delay(&Value::Null), Duration::from_millis(1_500));
    }

    #[tokio::test]
    async fn sleep_cancellable_returns_false_when_cancelled() {
        CANCELLED.store(true, Ordering::SeqCst);
        let result = sleep_cancellable(Duration::from_millis(200)).await;
        CANCELLED.store(false, Ordering::SeqCst);

        assert!(!result);
    }
}
