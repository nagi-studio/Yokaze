use std::{
    io::{self, Read, Seek, SeekFrom, Write},
    path::PathBuf,
    pin::Pin,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};

use axum::{
    body::Body,
    extract::{DefaultBodyLimit, Multipart, Path, Query, State},
    http::{header, HeaderMap, HeaderValue, Method, Response, StatusCode},
    response::IntoResponse,
    routing::{get, post, put},
    Json, Router,
};
use bytes::Bytes;
use futures_util::{Stream, StreamExt};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::mpsc;
use yesplaymusic_core::cache::{
    AudioCodec, AudioQuality, CacheError, CacheKey, CacheLease, CacheMetadata, CacheWriteRequest,
    CacheWriter, TrackCache,
};

const MAX_IMPORT_BODY_BYTES: usize = 513 * 1024 * 1024;
const AUDIO_CODEC_HEADER: &str = "x-ypm-audio-codec";
const AUDIO_BITRATE_HEADER: &str = "x-ypm-audio-bitrate";
// Absorb short scheduling delays without tying playback to disk throughput.
const CACHE_QUEUE_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(50);

#[derive(Clone)]
pub struct SharedCacheState {
    cache_root: Arc<PathBuf>,
    client: reqwest::Client,
    enabled: Arc<AtomicBool>,
}

impl SharedCacheState {
    pub fn production() -> Result<Self, reqwest::Error> {
        let base_root = dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join(".cache/ypm");
        Self::new(base_root, reqwest::Client::builder().build()?)
    }

    fn new(base_root: PathBuf, client: reqwest::Client) -> Result<Self, reqwest::Error> {
        Ok(Self {
            cache_root: Arc::new(base_root.join("audio")),
            client,
            enabled: Arc::new(AtomicBool::new(false)),
        })
    }

    #[cfg(test)]
    fn testing(base_root: PathBuf) -> Self {
        Self::new(base_root, reqwest::Client::new()).expect("build shared cache test state")
    }

    fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::Acquire)
    }

    /// True only when the shared tracks directory holds published files.
    /// Checked per request: the TUI creates the directory skeleton on every
    /// launch, and the cache can fill up or be wiped while the sidecar runs.
    fn terminal_cache_detected(&self) -> bool {
        std::fs::read_dir(self.cache_root.join("tracks"))
            .map(|mut entries| entries.next().is_some())
            .unwrap_or(false)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SharedCacheStatus {
    enabled: bool,
    terminal_cache_detected: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SharedCacheSettings {
    enabled: bool,
    /// Size cap in MiB, stored in the shared index so the TUI honors it too.
    cache_limit_mib: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AudioQuery {
    quality: u32,
    source: Option<String>,
    codec: Option<String>,
    actual_bitrate: Option<u32>,
    duration_ms: Option<u64>,
    cache: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImportMetadata {
    track_id: i64,
    quality: u32,
    codec: String,
    actual_bitrate: u32,
    name: String,
    artist: String,
}

enum CacheWriteMessage {
    Chunk(Bytes),
    Complete,
}

type UpstreamStream = Pin<Box<dyn Stream<Item = Result<Bytes, reqwest::Error>> + Send + 'static>>;

pub fn router(state: SharedCacheState) -> Router {
    Router::new()
        .route("/native/shared-cache/status", get(status_handler))
        .route("/native/shared-cache/settings", put(settings_handler))
        .route(
            "/native/shared-cache/import",
            post(import_handler).layer(DefaultBodyLimit::max(MAX_IMPORT_BODY_BYTES)),
        )
        .route(
            "/native/shared-cache/audio/{track_id}",
            get(audio_handler)
                .head(audio_handler)
                .delete(delete_audio_handler),
        )
        .with_state(state)
}

async fn status_handler(State(state): State<SharedCacheState>) -> Json<SharedCacheStatus> {
    Json(SharedCacheStatus {
        enabled: state.is_enabled(),
        terminal_cache_detected: state.terminal_cache_detected() && !state.is_enabled(),
    })
}

async fn settings_handler(
    State(state): State<SharedCacheState>,
    Json(settings): Json<SharedCacheSettings>,
) -> Response<Body> {
    if settings.enabled {
        let root = state.cache_root.as_ref().clone();
        let run_maintenance = !state.is_enabled();
        let limit_mib = settings.cache_limit_mib;
        let opened = tokio::task::spawn_blocking(move || {
            let cache = TrackCache::open(root)?;
            if let Some(limit_mib) = limit_mib {
                match limit_mib.checked_mul(1024 * 1024) {
                    Some(max_bytes) => cache.set_max_bytes(max_bytes)?,
                    None => tracing::warn!("shared audio cache limit is too large"),
                }
            }
            // One sweep per enable, not per request: reconcile is O(entries)
            // and used to run on every open, stalling playback for users
            // with a large terminal-side cache.
            if run_maintenance {
                cache.maintain()?;
            }
            Ok::<_, yesplaymusic_core::cache::CacheError>(())
        })
        .await;
        match opened {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                tracing::warn!(%error, "shared audio cache initialization failed");
                return json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "shared audio cache is unavailable",
                );
            }
            Err(error) => {
                tracing::warn!(%error, "shared audio cache worker failed");
                return json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "shared audio cache is unavailable",
                );
            }
        }
    }
    state.enabled.store(settings.enabled, Ordering::Release);
    Json(SharedCacheStatus {
        enabled: settings.enabled,
        terminal_cache_detected: state.terminal_cache_detected() && !settings.enabled,
    })
    .into_response()
}

async fn import_handler(
    State(state): State<SharedCacheState>,
    mut multipart: Multipart,
) -> Response<Body> {
    if let Some(response) = disabled_response(&state) {
        return response;
    }

    let mut metadata = None;
    let mut audio = None;
    loop {
        let field = match multipart.next_field().await {
            Ok(Some(field)) => field,
            Ok(None) => break,
            Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid multipart body"),
        };
        match field.name() {
            Some("metadata") => {
                let value = match field.text().await {
                    Ok(value) => value,
                    Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid cache metadata"),
                };
                metadata = serde_json::from_str::<ImportMetadata>(&value).ok();
            }
            Some("audio") => {
                audio = match field.bytes().await {
                    Ok(bytes) => Some(bytes),
                    Err(_) => return json_error(StatusCode::BAD_REQUEST, "invalid audio body"),
                };
            }
            _ => {}
        }
    }

    let Some(metadata) = metadata else {
        return json_error(StatusCode::BAD_REQUEST, "cache metadata is required");
    };
    let Some(audio) = audio.filter(|bytes| !bytes.is_empty()) else {
        return json_error(StatusCode::BAD_REQUEST, "audio bytes are required");
    };
    let request = match cache_write_request(
        metadata.track_id,
        metadata.quality,
        &metadata.codec,
        metadata.actual_bitrate,
        Some(audio.len() as u64),
    ) {
        Ok(request) => request,
        Err(message) => return json_error(StatusCode::BAD_REQUEST, message),
    };
    if metadata.name.len() > 1024 || metadata.artist.len() > 1024 {
        return json_error(StatusCode::BAD_REQUEST, "song metadata is too long");
    }

    let root = state.cache_root.as_ref().clone();
    let result = tokio::task::spawn_blocking(move || {
        let cache = TrackCache::open(root)?;
        let mut writer = cache.begin_write(request)?;
        writer.write_all(&audio)?;
        publish_upgrade(&cache, request, writer)
    })
    .await;
    match result {
        Ok(Ok(None)) => StatusCode::NO_CONTENT.into_response(),
        Ok(Ok(Some(saved))) => (
            StatusCode::CREATED,
            Json(json!({ "imported": true, "bytes": saved.bytes })),
        )
            .into_response(),
        Ok(Err(error)) => {
            tracing::warn!(track_id = metadata.track_id, %error, "shared cache import failed");
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "could not import the cached track",
            )
        }
        Err(error) => {
            tracing::warn!(track_id = metadata.track_id, %error, "shared cache import worker failed");
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "could not import the cached track",
            )
        }
    }
}

async fn audio_handler(
    State(state): State<SharedCacheState>,
    Path(track_id): Path<i64>,
    Query(query): Query<AudioQuery>,
    method: Method,
    headers: HeaderMap,
) -> Response<Body> {
    if let Some(response) = disabled_response(&state) {
        return response;
    }
    let Some(quality) = AudioQuality::from_bitrate(query.quality) else {
        return json_error(StatusCode::BAD_REQUEST, "unsupported audio quality");
    };
    let key = CacheKey::new(track_id, quality);
    let codec = query.codec.as_deref().and_then(|codec| codec.parse().ok());
    match lookup_cache(state.cache_root.as_ref().clone(), key).await {
        Ok(Some(lease)) => {
            if query.source.is_none()
                || !is_audio_upgrade(lease.metadata(), codec, query.actual_bitrate)
            {
                return cached_audio_response(lease, method, headers.get(header::RANGE)).await;
            }
        }
        Ok(None) => {}
        Err(error) => {
            tracing::warn!(track_id, %error, "shared audio cache lookup failed");
        }
    }

    proxy_upstream(state, key, query, codec, headers).await
}

fn is_audio_upgrade(
    cached: &CacheMetadata,
    codec: Option<AudioCodec>,
    actual_bitrate: Option<u32>,
) -> bool {
    let kbps = |bitrate: u32| (u64::from(bitrate) + 500) / 1000;
    match codec {
        Some(AudioCodec::Flac) => cached.codec != AudioCodec::Flac,
        Some(codec) => {
            codec == cached.codec
                && actual_bitrate.is_some_and(|bitrate| kbps(bitrate) > kbps(cached.actual_bitrate))
        }
        None => false,
    }
}

// A prefetch or IndexedDB import can finish after playback has cached a better file.
fn publish_upgrade(
    cache: &TrackCache,
    request: CacheWriteRequest,
    writer: CacheWriter<'_>,
) -> Result<Option<CacheMetadata>, CacheError> {
    if let Some(lease) = cache.lookup(request.key)? {
        if !is_audio_upgrade(
            lease.metadata(),
            Some(request.codec),
            Some(request.actual_bitrate),
        ) {
            return Ok(None);
        }
    }
    writer.finish().map(Some)
}

async fn delete_audio_handler(
    State(state): State<SharedCacheState>,
    Path(track_id): Path<i64>,
    Query(query): Query<AudioQuery>,
) -> Response<Body> {
    if let Some(response) = disabled_response(&state) {
        return response;
    }
    let Some(quality) = AudioQuality::from_bitrate(query.quality) else {
        return json_error(StatusCode::BAD_REQUEST, "unsupported audio quality");
    };
    let root = state.cache_root.as_ref().clone();
    let result = tokio::task::spawn_blocking(move || {
        let cache = TrackCache::open(&root)?;
        let Some(lease) = cache.lookup(CacheKey::new(track_id, quality))? else {
            return Ok(false);
        };
        let metadata = *lease.metadata();
        drop(lease);
        cache.invalidate(&metadata)
    })
    .await;
    match result {
        Ok(Ok(_)) => StatusCode::NO_CONTENT.into_response(),
        Ok(Err(error)) => {
            tracing::warn!(track_id, %error, "shared audio cache invalidation failed");
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "could not invalidate the cached track",
            )
        }
        Err(error) => {
            tracing::warn!(track_id, %error, "shared audio cache invalidation worker failed");
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "could not invalidate the cached track",
            )
        }
    }
}

async fn lookup_cache(root: PathBuf, key: CacheKey) -> Result<Option<CacheLease>, String> {
    tokio::task::spawn_blocking(move || {
        TrackCache::open(root)
            .and_then(|cache| cache.lookup(key))
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

async fn cached_audio_response(
    mut lease: CacheLease,
    method: Method,
    range: Option<&HeaderValue>,
) -> Response<Body> {
    let metadata = *lease.metadata();
    let selected = match parse_range(range, metadata.bytes) {
        Ok(selected) => selected,
        Err(()) => return range_not_satisfiable(metadata.bytes),
    };
    let (start, end) = selected.unwrap_or_else(|| (0, metadata.bytes.saturating_sub(1)));
    let length = if metadata.bytes == 0 {
        0
    } else {
        end - start + 1
    };
    if start != 0 && lease.seek(SeekFrom::Start(start)).is_err() {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "could not read the cached track",
        );
    }
    let partial = selected.is_some();
    let body = if method == Method::HEAD || length == 0 {
        Body::empty()
    } else {
        lease_body(lease, length)
    };
    let mut response = Response::new(body);
    *response.status_mut() = if partial {
        StatusCode::PARTIAL_CONTENT
    } else {
        StatusCode::OK
    };
    insert_audio_headers(&mut response, &metadata, length);
    if partial {
        response.headers_mut().insert(
            header::CONTENT_RANGE,
            HeaderValue::from_str(&format!("bytes {start}-{end}/{}", metadata.bytes))
                .expect("valid content range"),
        );
    }
    response
}

fn lease_body(lease: CacheLease, remaining: u64) -> Body {
    let stream =
        futures_util::stream::try_unfold((lease, remaining), |(mut lease, remaining)| async move {
            if remaining == 0 {
                return Ok(None);
            }
            tokio::task::spawn_blocking(move || {
                let buffer_size = usize::try_from(remaining.min(64 * 1024)).unwrap_or(64 * 1024);
                let mut buffer = vec![0_u8; buffer_size];
                let read = lease.read(&mut buffer)?;
                if read == 0 {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "cached audio ended early",
                    ));
                }
                buffer.truncate(read);
                Ok(Some((
                    Bytes::from(buffer),
                    (lease, remaining - read as u64),
                )))
            })
            .await
            .map_err(io::Error::other)?
        });
    Body::from_stream(stream)
}

async fn proxy_upstream(
    state: SharedCacheState,
    key: CacheKey,
    query: AudioQuery,
    codec: Option<AudioCodec>,
    headers: HeaderMap,
) -> Response<Body> {
    let Some(source) = query.source.as_deref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let source = match Url::parse(source) {
        Ok(source) if matches!(source.scheme(), "http" | "https") => source,
        _ => return json_error(StatusCode::BAD_REQUEST, "invalid upstream audio URL"),
    };
    let mut request = state.client.get(source);
    if let Some(range) = headers.get(header::RANGE) {
        request = request.header(header::RANGE, range);
    }
    let upstream = match request.send().await {
        Ok(response) => response,
        Err(_) => return json_error(StatusCode::BAD_GATEWAY, "upstream audio is unavailable"),
    };
    let status = upstream.status();
    let (total_bytes, complete_response) = match status {
        StatusCode::OK => (upstream.content_length(), true),
        StatusCode::PARTIAL_CONTENT => content_range_total(upstream.headers())
            .map_or((None, false), |(total, complete)| (Some(total), complete)),
        _ => (None, false),
    };
    let actual_bitrate = query
        .actual_bitrate
        .filter(|&bitrate| bitrate > 0)
        .or_else(|| {
            // Convert bytes per millisecond to bits per second.
            let estimated =
                (u128::from(total_bytes?) * 8_000).checked_div(u128::from(query.duration_ms?))?;
            u32::try_from(estimated).ok().filter(|&bitrate| bitrate > 0)
        });
    let cache_sender = match (codec, actual_bitrate) {
        (Some(codec), Some(actual_bitrate)) if query.cache == Some(true) && complete_response => {
            if key.track_id <= 0 {
                return json_error(StatusCode::BAD_REQUEST, "invalid track ID");
            }
            let request = CacheWriteRequest {
                expected_bytes: total_bytes,
                ..CacheWriteRequest::new(key, codec, actual_bitrate)
            };
            Some(spawn_cache_writer(
                state.cache_root.as_ref().clone(),
                request,
            ))
        }
        _ => None,
    };

    let mut response = Response::new(Body::empty());
    *response.status_mut() = status;
    copy_upstream_audio_headers(upstream.headers(), response.headers_mut());
    if let Some(actual_bitrate) = actual_bitrate.filter(|_| status.is_success()) {
        response
            .headers_mut()
            .insert(AUDIO_BITRATE_HEADER, HeaderValue::from(actual_bitrate));
    }
    let stream: UpstreamStream = Box::pin(upstream.bytes_stream());
    *response.body_mut() = proxy_body(stream, cache_sender);
    response
}

fn proxy_body(
    stream: UpstreamStream,
    cache_sender: Option<mpsc::Sender<CacheWriteMessage>>,
) -> Body {
    let body_stream = futures_util::stream::try_unfold(
        (stream, cache_sender),
        |(mut stream, mut sender)| async move {
            match stream.next().await {
                Some(Ok(chunk)) => {
                    if let Some(tx) = &sender {
                        if tx
                            .send_timeout(
                                CacheWriteMessage::Chunk(chunk.clone()),
                                CACHE_QUEUE_TIMEOUT,
                            )
                            .await
                            .is_err()
                        {
                            // Only Complete can publish. Disconnect after a missed chunk.
                            tracing::debug!("abandoning stalled or closed audio cache writer");
                            sender = None;
                        }
                    }
                    Ok(Some((chunk, (stream, sender))))
                }
                Some(Err(error)) => Err(io::Error::other(error)),
                None => {
                    if let Some(sender) = sender {
                        let _ = sender
                            .send_timeout(CacheWriteMessage::Complete, CACHE_QUEUE_TIMEOUT)
                            .await;
                    }
                    Ok(None)
                }
            }
        },
    );
    Body::from_stream(body_stream)
}

fn spawn_cache_writer(
    root: PathBuf,
    request: CacheWriteRequest,
) -> mpsc::Sender<CacheWriteMessage> {
    let track_id = request.key.track_id;
    let (sender, mut receiver) = mpsc::channel(8);
    tokio::task::spawn_blocking(move || {
        let result = (|| {
            let cache = TrackCache::open(root)?;
            let mut writer = cache.begin_write(request)?;
            while let Some(message) = receiver.blocking_recv() {
                match message {
                    CacheWriteMessage::Chunk(bytes) => writer.write_all(&bytes)?,
                    CacheWriteMessage::Complete => {
                        publish_upgrade(&cache, request, writer)?;
                        return Ok::<(), CacheError>(());
                    }
                }
            }
            Ok(())
        })();
        if let Err(error) = result {
            tracing::warn!(track_id, %error, "shared audio cache write failed");
        }
    });
    sender
}

fn cache_write_request(
    track_id: i64,
    quality: u32,
    codec: &str,
    actual_bitrate: u32,
    expected_bytes: Option<u64>,
) -> Result<CacheWriteRequest, &'static str> {
    if track_id <= 0 {
        return Err("invalid track ID");
    }
    let Some(quality) = AudioQuality::from_bitrate(quality) else {
        return Err("unsupported audio quality");
    };
    let codec = codec
        .parse::<AudioCodec>()
        .map_err(|_| "unsupported audio codec")?;
    let mut request =
        CacheWriteRequest::new(CacheKey::new(track_id, quality), codec, actual_bitrate);
    if let Some(expected_bytes) = expected_bytes {
        request = request.with_expected_bytes(expected_bytes);
    }
    Ok(request)
}

fn parse_range(range: Option<&HeaderValue>, total: u64) -> Result<Option<(u64, u64)>, ()> {
    let Some(range) = range else {
        return Ok(None);
    };
    let value = range.to_str().map_err(|_| ())?;
    let value = value.strip_prefix("bytes=").ok_or(())?;
    if value.contains(',') || total == 0 {
        return Err(());
    }
    let (start, end) = value.split_once('-').ok_or(())?;
    if start.is_empty() {
        let suffix = end.parse::<u64>().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        let length = suffix.min(total);
        return Ok(Some((total - length, total - 1)));
    }
    let start = start.parse::<u64>().map_err(|_| ())?;
    if start >= total {
        return Err(());
    }
    let end = if end.is_empty() {
        total - 1
    } else {
        end.parse::<u64>().map_err(|_| ())?.min(total - 1)
    };
    if end < start {
        return Err(());
    }
    Ok(Some((start, end)))
}

fn content_range_total(headers: &HeaderMap) -> Option<(u64, bool)> {
    let value = headers.get(header::CONTENT_RANGE)?.to_str().ok()?;
    let value = value.strip_prefix("bytes ")?;
    let (range, total) = value.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let start = start.parse::<u64>().ok()?;
    let end = end.parse::<u64>().ok()?;
    let total = total.parse::<u64>().ok()?;
    if start > end || end >= total {
        return None;
    }
    Some((total, start == 0 && end + 1 == total))
}

fn range_not_satisfiable(total: u64) -> Response<Body> {
    let mut response = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
    response.headers_mut().insert(
        header::CONTENT_RANGE,
        HeaderValue::from_str(&format!("bytes */{total}")).expect("valid content range"),
    );
    response
}

fn insert_audio_headers(response: &mut Response<Body>, metadata: &CacheMetadata, length: u64) {
    let content_type = match metadata.codec {
        AudioCodec::Mp3 => "audio/mpeg",
        AudioCodec::Flac => "audio/flac",
        AudioCodec::Aac => "audio/aac",
        AudioCodec::M4a => "audio/mp4",
    };
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    response.headers_mut().insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&length.to_string()).expect("valid content length"),
    );
    response
        .headers_mut()
        .insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    response.headers_mut().insert(
        AUDIO_CODEC_HEADER,
        HeaderValue::from_static(metadata.codec.extension()),
    );
    response.headers_mut().insert(
        AUDIO_BITRATE_HEADER,
        HeaderValue::from(metadata.actual_bitrate),
    );
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
}

fn copy_upstream_audio_headers(source: &HeaderMap, target: &mut HeaderMap) {
    for name in [
        header::CONTENT_TYPE,
        header::CONTENT_LENGTH,
        header::CONTENT_RANGE,
        header::ACCEPT_RANGES,
        header::CACHE_CONTROL,
        header::ETAG,
        header::LAST_MODIFIED,
    ] {
        if let Some(value) = source.get(&name) {
            target.insert(name, value.clone());
        }
    }
}

fn disabled_response(state: &SharedCacheState) -> Option<Response<Body>> {
    (!state.is_enabled())
        .then(|| json_error(StatusCode::CONFLICT, "shared audio cache is not enabled"))
}

fn json_error(status: StatusCode, message: &'static str) -> Response<Body> {
    (
        status,
        [(header::CONTENT_TYPE, "application/json; charset=utf-8")],
        Json(json!({ "message": message })),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use std::{
        io::{Read, Write},
        sync::atomic::{AtomicUsize, Ordering},
    };

    use axum::{body::to_bytes, routing::get, Router};
    use http_body_util::BodyExt;
    use tempfile::tempdir;
    use tokio::net::TcpListener;
    use tower::ServiceExt;

    use super::*;

    async fn enable(app: &Router) {
        let response = app
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .method(Method::PUT)
                    .uri("/native/shared-cache/settings")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"enabled":true}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }

    async fn status(app: &Router) -> serde_json::Value {
        let response = app
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .uri("/native/shared-cache/status")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap()
    }

    #[tokio::test]
    async fn terminal_cache_detection_requires_real_cached_audio() {
        let directory = tempdir().unwrap();
        let base_root = directory.path().join("ypm");
        // The TUI creates this skeleton on every launch, even with nothing cached.
        TrackCache::open(base_root.join("audio")).unwrap();
        let app = router(SharedCacheState::testing(base_root.clone()));
        assert_eq!(status(&app).await["terminalCacheDetected"], false);

        let cache = TrackCache::open(base_root.join("audio")).unwrap();
        let request = CacheWriteRequest::new(
            CacheKey::new(99, AudioQuality::High320),
            AudioCodec::Mp3,
            320_000,
        );
        let mut writer = cache.begin_write(request).unwrap();
        writer.write_all(b"terminal audio").unwrap();
        writer.finish().unwrap();
        assert_eq!(status(&app).await["terminalCacheDetected"], true);
    }

    #[tokio::test]
    async fn audio_proxy_only_bypasses_cached_mp3_for_higher_bitrate() {
        let directory = tempdir().unwrap();
        let base_root = directory.path().join("ypm");
        let cache = TrackCache::open(base_root.join("audio")).unwrap();
        let request = CacheWriteRequest::new(
            CacheKey::new(42, AudioQuality::High320),
            AudioCodec::Mp3,
            256_000,
        );
        let mut writer = cache.begin_write(request).unwrap();
        writer.write_all(b"cached audio").unwrap();
        writer.finish().unwrap();

        let upstream_hits = Arc::new(AtomicUsize::new(0));
        let handler_hits = upstream_hits.clone();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let upstream = Router::new().route(
            "/audio",
            get(move || {
                handler_hits.fetch_add(1, Ordering::Relaxed);
                async { "network audio" }
            }),
        );
        let task = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });

        let app = router(SharedCacheState::testing(base_root));
        enable(&app).await;
        let source = format!("http://{address}/audio");
        for (incoming_bitrate, expected_audio, expected_bitrate) in [
            ("256000", "cached audio", "256000"),
            ("256001", "cached audio", "256000"),
            ("192000", "cached audio", "256000"),
            ("320000", "network audio", "320000"),
        ] {
            let query = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("quality", "320000")
                .append_pair("source", &source)
                .append_pair("codec", "mp3")
                .append_pair("actualBitrate", incoming_bitrate)
                .append_pair("cache", "false")
                .finish();
            let response = app
                .clone()
                .oneshot(
                    axum::http::Request::builder()
                        .uri(format!("/native/shared-cache/audio/42?{query}"))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(response.headers()[AUDIO_BITRATE_HEADER], expected_bitrate);
            assert_eq!(
                response.into_body().collect().await.unwrap().to_bytes(),
                expected_audio
            );
        }
        assert_eq!(upstream_hits.load(Ordering::Relaxed), 1);

        let response = app
            .oneshot(
                axum::http::Request::builder()
                    .method(Method::HEAD)
                    .uri("/native/shared-cache/audio/42?quality=320000")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[AUDIO_CODEC_HEADER], "mp3");
        assert_eq!(response.headers()[AUDIO_BITRATE_HEADER], "256000");
        task.abort();
    }

    #[tokio::test]
    async fn stalled_cache_cannot_block_playback_or_commit_partial_audio() {
        use tokio::time::{timeout, Duration};

        let (tx, mut rx) = mpsc::channel(1);
        let chunks = [b"first".as_slice(), b"second", b"last"];
        let stream = futures_util::stream::iter(chunks.map(|part| Ok(Bytes::from_static(part))));
        let body = proxy_body(Box::pin(stream), Some(tx));
        // The first chunk fills the queue and the writer never drains it.
        let audio = timeout(Duration::from_secs(1), to_bytes(body, 64))
            .await
            .expect("a slow cache writer blocked playback")
            .unwrap();
        assert_eq!(audio, "firstsecondlast");
        assert!(
            matches!(rx.recv().await, Some(CacheWriteMessage::Chunk(chunk)) if chunk == "first")
        );
        assert!(rx.recv().await.is_none(), "must not publish a partial file");
    }

    #[tokio::test]
    async fn full_queue_at_eof_does_not_block_or_publish() {
        let (tx, mut rx) = mpsc::channel(1);
        let stream = futures_util::stream::iter([Ok(Bytes::from_static(b"single"))]);
        let audio = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            to_bytes(proxy_body(Box::pin(stream), Some(tx)), 64),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(audio, "single");
        assert!(matches!(rx.recv().await, Some(CacheWriteMessage::Chunk(_))));
        assert!(rx.recv().await.is_none());
    }

    #[tokio::test]
    async fn complete_range_caches_m4a_and_upgrades_mp3_to_flac_without_bitrate_hints() {
        let directory = tempdir().unwrap();
        let base_root = directory.path().join("ypm");
        let key = CacheKey::new(43, AudioQuality::Lossless);
        let cache = TrackCache::open(base_root.join("audio")).unwrap();
        let mut writer = cache
            .begin_write(CacheWriteRequest::new(key, AudioCodec::Mp3, 320_000))
            .unwrap();
        writer.write_all(b"cached mp3").unwrap();
        writer.finish().unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let upstream = Router::new().route(
            "/audio",
            get(|headers: HeaderMap| async move {
                assert_eq!(headers[header::RANGE], "bytes=0-");
                (
                    StatusCode::PARTIAL_CONTENT,
                    [(header::CONTENT_RANGE, "bytes 0-15/16")],
                    "downloaded audio",
                )
            }),
        );
        let task = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });

        let app = router(SharedCacheState::testing(base_root));
        enable(&app).await;
        let source = format!("http://{address}/audio");
        for (track_id, codec, expected_total) in
            [(43, AudioCodec::Flac, 16), (44, AudioCodec::M4a, 32)]
        {
            let query = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("quality", "350000")
                .append_pair("source", &source)
                .append_pair("codec", codec.extension())
                .append_pair("durationMs", "1")
                .append_pair("cache", "true")
                .finish();
            let response = app
                .clone()
                .oneshot(
                    axum::http::Request::builder()
                        .uri(format!("/native/shared-cache/audio/{track_id}?{query}"))
                        .header(header::RANGE, "bytes=0-")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
            assert_eq!(response.headers()[header::CONTENT_RANGE], "bytes 0-15/16");
            assert_eq!(response.headers()[AUDIO_BITRATE_HEADER], "128000");
            assert_eq!(
                response.into_body().collect().await.unwrap().to_bytes(),
                "downloaded audio"
            );

            // Ten seconds, not two: a loaded Windows CI runner has blown the
            // shorter window while the writer task was starved.
            tokio::time::timeout(std::time::Duration::from_secs(10), async {
                while cache.total_bytes().unwrap() != expected_total {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("completed proxy response should publish the cache");
            let key = CacheKey::new(track_id, AudioQuality::Lossless);
            let mut lease = cache.lookup(key).unwrap().unwrap();
            assert_eq!(lease.metadata().codec, codec);
            assert_eq!(lease.metadata().actual_bitrate, 128_000);
            let mut audio = Vec::new();
            lease.read_to_end(&mut audio).unwrap();
            assert_eq!(audio, b"downloaded audio");
        }
        task.abort();
    }

    #[tokio::test]
    async fn import_endpoint_publishes_through_track_cache() {
        let directory = tempdir().unwrap();
        let base_root = directory.path().join("ypm");
        let app = router(SharedCacheState::testing(base_root.clone()));
        enable(&app).await;

        let boundary = "ypm-test-boundary";
        let metadata = json!({
            "trackId": 77,
            "quality": 192000,
            "codec": "mp3",
            "actualBitrate": 191000,
            "name": "Imported",
            "artist": "Tester"
        });
        let mut body = Vec::new();
        write!(
            body,
            "--{boundary}\r\nContent-Disposition: form-data; name=\"metadata\"\r\n\r\n{metadata}\r\n"
        )
        .unwrap();
        write!(
            body,
            "--{boundary}\r\nContent-Disposition: form-data; name=\"audio\"; filename=\"77.mp3\"\r\nContent-Type: audio/mpeg\r\n\r\n"
        )
        .unwrap();
        body.extend_from_slice(b"imported audio");
        write!(body, "\r\n--{boundary}--\r\n").unwrap();

        let import = |body| {
            app.clone().oneshot(
                axum::http::Request::builder()
                    .method(Method::POST)
                    .uri("/native/shared-cache/import")
                    .header(
                        header::CONTENT_TYPE,
                        format!("multipart/form-data; boundary={boundary}"),
                    )
                    .body(Body::from(body))
                    .unwrap(),
            )
        };
        let body = String::from_utf8(body).unwrap();
        let lower = body
            .replace("191000", "128000")
            .replace("imported audio", "lower");
        assert_eq!(import(body).await.unwrap().status(), StatusCode::CREATED);
        assert_eq!(
            import(lower).await.unwrap().status(),
            StatusCode::NO_CONTENT
        );

        let cache = TrackCache::open(base_root.join("audio")).unwrap();
        let mut lease = cache
            .lookup(CacheKey::new(77, AudioQuality::Medium192))
            .unwrap()
            .unwrap();
        let mut audio = Vec::new();
        lease.read_to_end(&mut audio).unwrap();
        assert_eq!(audio, b"imported audio");
    }

    #[test]
    fn parses_single_http_byte_ranges() {
        assert_eq!(parse_range(None, 10), Ok(None));
        assert_eq!(
            parse_range(Some(&HeaderValue::from_static("bytes=2-5")), 10),
            Ok(Some((2, 5)))
        );
        assert_eq!(
            parse_range(Some(&HeaderValue::from_static("bytes=-3")), 10),
            Ok(Some((7, 9)))
        );
        assert_eq!(
            parse_range(Some(&HeaderValue::from_static("bytes=10-")), 10),
            Err(())
        );
    }

    #[test]
    fn only_a_full_206_range_is_cacheable() {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::CONTENT_RANGE,
            HeaderValue::from_static("bytes 0-9/10"),
        );
        assert_eq!(content_range_total(&headers), Some((10, true)));

        headers.insert(
            header::CONTENT_RANGE,
            HeaderValue::from_static("bytes 5-9/10"),
        );
        assert_eq!(content_range_total(&headers), Some((10, false)));
    }
}
