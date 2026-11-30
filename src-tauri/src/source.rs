use crate::error::{AppError, AppResult};
use crate::model::{
    EpisodeData, EpisodeSummary, ProgressPayload, RawStateRecord, ScanResult, StateRecord,
    StreamSummary, TaskProgressEvent, VideoSource, STREAM_NAMES,
};
use crate::segment_bin::{self, SegmentEpisodeIndex};
use crate::storage;
use blake3::Hasher;
use image::ImageReader;
use rayon::prelude::*;
use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;
use tauri::{AppHandle, Emitter};
use walkdir::WalkDir;

pub(crate) const SOURCE_INDEX_MAX_EPISODES: usize = 64;
pub(crate) const SOURCE_INDEX_MAX_FRAME_PATHS: usize = 250_000;

thread_local! {
    static PROGRESS_OPERATION_ID: Cell<Option<u64>> = const { Cell::new(None) };
}

static MP4_MEDIA_FPS_CACHE: OnceLock<Mutex<BTreeMap<PathBuf, f64>>> = OnceLock::new();

fn probed_mp4_fps(path: &Path, app: Option<&AppHandle>) -> Option<f64> {
    let cache = MP4_MEDIA_FPS_CACHE.get_or_init(|| Mutex::new(BTreeMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(fps) = guard.get(path) {
            return Some(*fps);
        }
    }
    let fps = crate::mp4_clock::fps(path)
        .or_else(|| {
            crate::export::lerobot::ffmpeg_candidates(app)
                .into_iter()
                .find_map(|ffmpeg| {
                    let output = Command::new(ffmpeg)
                        .args(["-hide_banner", "-i"])
                        .arg(path)
                        .output()
                        .ok()?;
                    let text = String::from_utf8_lossy(&output.stderr).replace(['\r', '\n'], " ");
                    let fps_marker = text.find(" fps")?;
                    text[..fps_marker]
                        .rsplit_once(',')
                        .and_then(|(_, value)| value.trim().parse::<f64>().ok())
                })
        })
        .filter(|value| value.is_finite() && *value > 0.0);
    if let Some(value) = fps {
        if let Ok(mut guard) = cache.lock() {
            guard.insert(path.to_path_buf(), value);
        }
    }
    fps
}

pub struct ProgressOperationScope {
    previous: Option<u64>,
}

pub fn enter_operation_progress(operation_id: u64) -> ProgressOperationScope {
    let previous = PROGRESS_OPERATION_ID.with(|current| current.replace(Some(operation_id)));
    ProgressOperationScope { previous }
}

impl Drop for ProgressOperationScope {
    fn drop(&mut self) {
        PROGRESS_OPERATION_ID.with(|current| current.set(self.previous));
    }
}

#[derive(Clone)]
pub struct StreamFiles {
    pub frames: Vec<(u64, PathBuf)>,
    pub invalid_names: Vec<String>,
    pub duplicate_ids: Vec<u64>,
}

#[derive(Clone)]
pub struct EpisodeIndex {
    pub summary: EpisodeSummary,
    pub fingerprint: String,
    pub stream_files: BTreeMap<String, StreamFiles>,
    pub segment: Option<SegmentEpisodeIndex>,
}

struct IndexedFile {
    path: PathBuf,
    relative: String,
    len: u64,
    modified_ns: u128,
    content_fingerprint: Option<blake3::Hash>,
}

impl EpisodeIndex {
    pub fn frame_path_count(&self) -> usize {
        self.stream_files
            .values()
            .map(|files| files.frames.len())
            .sum()
    }
}

pub fn scan_source_catalog(
    root: &Path,
    app: Option<&AppHandle>,
    cancelled: &AtomicBool,
) -> AppResult<ScanResult> {
    scan_source_catalog_with_hint(root, app, cancelled, None)
}

#[derive(serde::Deserialize)]
pub struct CatalogHint {
    selected: String,
    siblings: Vec<String>,
}

pub fn scan_source_catalog_with_hint(
    root: &Path,
    app: Option<&AppHandle>,
    cancelled: &AtomicBool,
    hint: Option<&CatalogHint>,
) -> AppResult<ScanResult> {
    let remote = storage::network_source_filter()(root);
    let indexed = match hint.filter(|_| remote) {
        Some(hint) => indexed_episode_roots(root, hint, cancelled)?,
        None => None,
    };
    let episode_roots = if let Some(roots) = indexed {
        roots
    } else {
        let pool = remote
            .then(|| rayon::ThreadPoolBuilder::new().num_threads(8).build())
            .transpose()
            .map_err(|error| AppError::Message(error.to_string()))?;
        discover_episode_roots(root, cancelled, pool.as_ref(), app)?
    };
    if episode_roots.is_empty() {
        return Err(AppError::NoEpisodes(root.display().to_string()));
    }
    let volume = storage::source_volume_info(root)?;
    let episodes = episode_roots
        .iter()
        .map(|episode_root| catalog_episode_summary(episode_root))
        .collect::<Vec<_>>();
    emit_progress(
        app,
        ProgressPayload {
            task: "scan".into(),
            phase: "已发现记录".into(),
            current: episodes.len() as u64,
            total: episodes.len() as u64,
            bytes_done: 0,
            total_bytes: 0,
            current_path: root.display().to_string(),
            elapsed_ms: 0,
        },
    );
    Ok(ScanResult {
        source_root: root.display().to_string(),
        episodes,
        total_files: 0,
        total_bytes: 0,
        volume,
    })
}

fn indexed_episode_roots(
    root: &Path,
    hint: &CatalogHint,
    cancelled: &AtomicBool,
) -> AppResult<Option<Vec<PathBuf>>> {
    if !(1..=100_000).contains(&hint.siblings.len()) {
        return Ok(None);
    }
    let mut expected = BTreeSet::new();
    for name in &hint.siblings {
        check_cancelled(cancelled)?;
        let mut components = Path::new(name).components();
        if !matches!(components.next(), Some(std::path::Component::Normal(part)) if part == OsStr::new(name))
            || components.next().is_some()
            || name.contains(['/', '\\'])
            || !expected.insert(OsStr::new(name))
        {
            return Ok(None);
        }
    }
    if !expected.contains(OsStr::new(&hint.selected)) {
        return Ok(None);
    }
    // One directory listing checks for missing/new entries. Verify the selected
    // recording live; siblings remain unindexed until explicitly opened.
    let (is_recording, mut children) = inspect_episode_directory(root, cancelled)?;
    if is_recording
        || children.len() != expected.len()
        || !children
            .iter()
            .all(|path| path.file_name().is_some_and(|name| expected.contains(name)))
        || !inspect_episode_directory(&root.join(&hint.selected), cancelled)?.0
    {
        return Ok(None);
    }
    children.sort();
    Ok(Some(children))
}

#[cfg(test)]
pub fn load_episode(
    root: &Path,
    app: Option<&AppHandle>,
    cancelled: &AtomicBool,
) -> AppResult<EpisodeData> {
    let index = scan_episode_index(root, app, cancelled)?;
    load_episode_with_index(root, &index, cancelled)
}

fn recording_preview_states(
    root: &Path,
    cancelled: &AtomicBool,
) -> AppResult<Option<Vec<StateRecord>>> {
    const LIMIT: u64 = 128 * 1024;
    let path = root.join("states.jsonl");
    if !is_regular_file(&root.join(".session_meta/manifest.json"))
        || !is_regular_file(&path)
        || fs::metadata(&path)?.len() < 512 * 1024
    {
        return Ok(None);
    }
    let Some(manifest) = read_mp4_manifest(root)? else {
        return Ok(None);
    };
    if manifest.hybrid {
        return Ok(None);
    }
    let mut states = Vec::new();
    for line in BufReader::new(File::open(&path)?.take(LIMIT))
        .lines()
        .take(32)
    {
        check_cancelled(cancelled)?;
        if let Ok(state) = serde_json::from_str::<RawStateRecord>(&line?) {
            states.push(StateRecord::from(state));
        }
    }
    let mut tail = File::open(&path)?;
    tail.seek(SeekFrom::End(-(LIMIT as i64)))?;
    let mut bytes = Vec::new();
    tail.take(LIMIT).read_to_end(&mut bytes)?;
    let Some(newline) = bytes.iter().position(|byte| *byte == b'\n') else {
        return Ok(None);
    };
    let last = bytes[newline + 1..]
        .split(|byte| *byte == b'\n')
        .rev()
        .filter(|line| !line.iter().all(u8::is_ascii_whitespace))
        .find_map(|line| serde_json::from_slice::<RawStateRecord>(line).ok());
    if let Some(last) = last {
        if states
            .first()
            .is_some_and(|first| last.frame_id > first.frame_id)
            && states
                .last()
                .is_some_and(|state| last.frame_id > state.frame_id)
        {
            states.push(StateRecord::from(last));
            return Ok(Some(states));
        }
    }
    Ok(None)
}

#[cfg(test)]
pub fn load_episode_preview(
    root: &Path,
    app: Option<&AppHandle>,
    cancelled: &AtomicBool,
) -> AppResult<EpisodeData> {
    load_episode_initial(root, app, cancelled, true)
}

/// Open for review without decoding sample images or running a health report.
/// Complete states and skeletons remain available to the existing editors.
pub fn load_episode_for_review(
    root: &Path,
    app: Option<&AppHandle>,
    cancelled: &AtomicBool,
) -> AppResult<EpisodeData> {
    load_episode_initial(root, app, cancelled, false)
}

fn load_episode_initial(
    root: &Path,
    app: Option<&AppHandle>,
    cancelled: &AtomicBool,
    preview: bool,
) -> AppResult<EpisodeData> {
    if !root.is_dir() {
        return Err(AppError::MissingPath(root.display().to_string()));
    }
    emit_read_stage(app, "识别采集记录格式", root);
    if is_segment_episode(root) {
        let index = scan_episode_index(root, app, cancelled)?;
        return load_episode_with_index(root, &index, cancelled);
    }
    emit_read_stage(app, "读取预览状态记录", &root.join("states.jsonl"));
    let partial = if preview {
        recording_preview_states(root, cancelled)?
    } else {
        None
    };
    let states_partial = partial.is_some();
    let states = match partial {
        Some(states) => states,
        None => read_states(&root.join("states.jsonl"), cancelled)?,
    };
    let mut streams = Vec::with_capacity(STREAM_NAMES.len());
    let mut frame_file_count = 0_u64;
    let mp4_manifest = read_mp4_manifest(root)?;
    let stream_names = episode_stream_names(root, mp4_manifest.as_ref())?;
    for (index, stream_name) in stream_names.iter().enumerate() {
        check_cancelled(cancelled)?;
        if let Some(manifest) = mp4_manifest.as_ref() {
            let summary = mp4_stream_summary_mode(root, stream_name, manifest, false);
            frame_file_count = frame_file_count.saturating_add(summary.frame_count);
            streams.push(summary);
        } else {
            let files = collect_stream_files(root, stream_name, cancelled)?;
            frame_file_count = frame_file_count.saturating_add(files.frames.len() as u64);
            streams.push(preview_stream_summary(stream_name, &files));
        }
        emit_progress(
            app,
            ProgressPayload {
                task: "scan".into(),
                phase: "准备预览".into(),
                current: (index + 1) as u64,
                total: stream_names.len() as u64,
                bytes_done: 0,
                total_bytes: 0,
                current_path: root.join(stream_name).display().to_string(),
                elapsed_ms: 0,
            },
        );
    }
    let state_count = states.len() as u64;
    let start_time_ns = states.first().map(|state| state.capture_time_ns.clone());
    let end_time_ns = states.last().map(|state| state.capture_time_ns.clone());
    let (skeleton, skeleton_error) = if states_partial {
        (None, None)
    } else {
        crate::skeleton::load_optional_skeleton(root, &states, cancelled)?
    };
    Ok(EpisodeData {
        states_partial,
        timeline_fps: mp4_manifest.as_ref().map(|manifest| manifest.timeline_fps),
        summary: EpisodeSummary {
            root: root.display().to_string(),
            name: episode_name(root),
            indexed: false,
            total_files: frame_file_count
                .saturating_add(u64::from(is_regular_file(&root.join("states.jsonl")))),
            total_bytes: 0,
            state_count,
            start_time_ns,
            end_time_ns,
            streams,
        },
        states,
        skeleton,
        skeleton_error,
    })
}

pub fn load_episode_with_index(
    root: &Path,
    index: &EpisodeIndex,
    cancelled: &AtomicBool,
) -> AppResult<EpisodeData> {
    if let Some(segment) = index.segment.as_ref() {
        if !root.is_dir() {
            return Err(AppError::MissingPath(root.display().to_string()));
        }
        let states = segment
            .states
            .iter()
            .cloned()
            .map(StateRecord::from)
            .collect::<Vec<_>>();
        let (skeleton, skeleton_error) =
            crate::skeleton::load_optional_skeleton(root, &states, cancelled)?;
        return Ok(EpisodeData {
            states_partial: false,
            timeline_fps: None,
            summary: index.summary.clone(),
            states,
            skeleton,
            skeleton_error,
        });
    }
    load_episode_with_summary(root, index.summary.clone(), cancelled)
}

pub fn load_episode_with_summary(
    root: &Path,
    summary: EpisodeSummary,
    cancelled: &AtomicBool,
) -> AppResult<EpisodeData> {
    if !root.is_dir() {
        return Err(AppError::MissingPath(root.display().to_string()));
    }
    let states_path = root.join("states.jsonl");
    let states = read_states(&states_path, cancelled)?;
    let (skeleton, skeleton_error) =
        crate::skeleton::load_optional_skeleton(root, &states, cancelled)?;
    Ok(EpisodeData {
        states_partial: false,
        timeline_fps: read_mp4_manifest(root)?.map(|manifest| manifest.timeline_fps),
        summary,
        states,
        skeleton,
        skeleton_error,
    })
}

#[cfg(test)]
pub fn read_frame(
    root: &Path,
    stream: &str,
    frame_id: u64,
    app: Option<&AppHandle>,
) -> AppResult<(String, Vec<u8>)> {
    read_frame_with_index(root, stream, frame_id, None, app)
}

pub fn read_frame_with_index(
    root: &Path,
    stream: &str,
    frame_id: u64,
    index: Option<&EpisodeIndex>,
    app: Option<&AppHandle>,
) -> AppResult<(String, Vec<u8>)> {
    if !supported_stream(stream) {
        return Err(AppError::InvalidStream(stream.to_string()));
    }
    if let Some(segment) = index
        .and_then(|index| index.segment.as_ref())
        .filter(|segment| segment.streams.contains_key(stream))
    {
        return Ok((
            "image/jpeg".into(),
            segment_bin::read_frame_payload(segment, stream, frame_id)?,
        ));
    }
    if is_segment_episode(root) {
        let cancelled = AtomicBool::new(false);
        let index = scan_episode_index(root, None, &cancelled)?;
        let segment = index
            .segment
            .as_ref()
            .ok_or_else(|| AppError::Message("segment 索引建立失败".into()))?;
        if segment.streams.contains_key(stream) {
            return Ok((
                "image/jpeg".into(),
                segment_bin::read_frame_payload(segment, stream, frame_id)?,
            ));
        }
    }
    let stream_root = root.join(stream);
    if !is_regular_directory(&stream_root) {
        return Err(AppError::MissingPath(stream_root.display().to_string()));
    }
    let path = stream_root.join(format!("{frame_id}.jpg"));
    if is_regular_file(&path) {
        let bytes = fs::read(&path)?;
        return Ok(("image/jpeg".into(), bytes));
    }
    read_mp4_frame(root, stream, frame_id, app)
}

pub fn jpeg_stream_directory(root: &Path, stream: &str) -> AppResult<Option<PathBuf>> {
    if !supported_stream(stream) {
        return Err(AppError::InvalidStream(stream.to_string()));
    }
    // MP4 streams use the same per-stream directory as legacy JPEG sources.
    // Do not expose that directory as a JPEG URL: native playback may fall
    // back to `read_frame`, which must invoke the MP4 decoder instead.
    if is_mp4_stream(root, stream) {
        return Ok(None);
    }
    let stream_root = root.join(stream);
    let Ok(metadata) = fs::symlink_metadata(&stream_root) else {
        return Ok(None);
    };
    if !metadata.file_type().is_dir() {
        return Ok(None);
    }
    Ok(Some(stream_root.canonicalize()?))
}

fn read_mp4_frame(
    root: &Path,
    stream: &str,
    frame_id: u64,
    app: Option<&AppHandle>,
) -> AppResult<(String, Vec<u8>)> {
    let manifest = read_mp4_manifest(root)?.ok_or_else(|| {
        AppError::MissingPath(
            root.join(stream)
                .join(format!("{frame_id}.jpg"))
                .display()
                .to_string(),
        )
    })?;
    let stream_info = manifest
        .streams
        .get(stream)
        .ok_or_else(|| AppError::InvalidStream(stream.to_string()))?;
    let declared_fps = stream_info
        .get("fps")
        .and_then(|value| value.as_f64())
        .unwrap_or(60.0);
    let relative_frame = frame_id.saturating_sub(manifest.stream_start_frame(stream));
    let capture_times = crate::recording_timing::load(
        root,
        stream,
        stream_info["frame_count"].as_u64().unwrap_or(0),
        manifest.timeline_fps,
    )
    .ok()
    .flatten();
    let target_index = capture_times.as_ref().map_or_else(
        || ((relative_frame as f64) * declared_fps / manifest.timeline_fps.max(1.0)).floor() as u64,
        |times| crate::recording_timing::index_for(times, frame_id),
    );
    let frame_count = stream_info
        .get("frame_count")
        .and_then(|value| value.as_u64())
        .unwrap_or_default();
    if target_index >= frame_count {
        return Err(AppError::MissingPath(format!(
            "{stream} MP4 帧 {target_index}"
        )));
    }
    let segments = stream_info
        .get("segments")
        .and_then(|value| value.as_array())
        .ok_or_else(|| AppError::Message(format!("{stream} 的 MP4 清单缺少 segments")))?;
    let segment_seconds = manifest.segment_seconds.unwrap_or(300.0).max(1.0);
    let declared_timestamp = target_index as f64 / declared_fps.max(1.0);
    let segment_index = (declared_timestamp / segment_seconds).floor() as usize;
    let relative_path = segments
        .get(segment_index)
        .and_then(|value| value.get("path"))
        .and_then(|value| value.as_str())
        .ok_or_else(|| AppError::Message(format!("{stream} 找不到对应的 MP4 分段")))?;
    let video_path = root.join(relative_path);
    if !is_regular_file(&video_path) {
        return Err(AppError::MissingPath(video_path.display().to_string()));
    }
    let media_fps = probed_mp4_fps(&video_path, app).unwrap_or(declared_fps);
    let local_timestamp = target_index as f64 / media_fps.max(1.0)
        - segment_index as f64 * segment_seconds * declared_fps / media_fps.max(1.0);
    let mut failures = Vec::new();
    for ffmpeg in crate::export::lerobot::ffmpeg_candidates(app) {
        let output = Command::new(&ffmpeg)
            .args(["-v", "error", "-ss", &format!("{local_timestamp:.6}"), "-i"])
            .arg(&video_path)
            .args([
                "-frames:v",
                "1",
                "-f",
                "image2pipe",
                "-vcodec",
                "mjpeg",
                "pipe:1",
            ])
            .output();
        match output {
            Ok(output) if output.status.success() && !output.stdout.is_empty() => {
                return Ok(("image/jpeg".into(), output.stdout));
            }
            Ok(output) => failures.push(format!(
                "{}: {}",
                ffmpeg.display(),
                String::from_utf8_lossy(&output.stderr).trim()
            )),
            Err(error) => failures.push(format!("{}: {error}", ffmpeg.display())),
        }
    }
    Err(AppError::Message(format!(
        "没有可用的 FFmpeg 能解码该 MP4: {}",
        failures.join("；")
    )))
}

pub(crate) fn read_mp4_preview_batch(
    root: &Path,
    stream: &str,
    start_frame_id: u64,
    app: Option<&AppHandle>,
) -> AppResult<Vec<(u64, Arc<Vec<u8>>)>> {
    read_mp4_frame_batch(
        root,
        stream,
        start_frame_id,
        start_frame_id.saturating_add(239),
        app,
    )
}

pub(crate) fn read_mp4_export_stream(
    root: &Path,
    stream: &str,
    frame_ids: impl Iterator<Item = u64>,
    app: Option<&AppHandle>,
    cancelled: &AtomicBool,
    mut write: impl FnMut(u64, &[u8]) -> AppResult<()>,
) -> AppResult<()> {
    let manifest = read_mp4_manifest(root)?
        .ok_or_else(|| AppError::Message("当前记录不是 MP4 视频格式".into()))?;
    let info = manifest
        .streams
        .get(stream)
        .ok_or_else(|| AppError::InvalidStream(stream.to_string()))?;
    let segments = info["segments"]
        .as_array()
        .ok_or_else(|| AppError::Message(format!("{stream} 的 MP4 清单缺少 segments")))?;
    let count = info["frame_count"].as_u64().unwrap_or_default();
    let fps = info["fps"].as_f64().unwrap_or(60.0).max(1.0);
    let segment_seconds = manifest.segment_seconds.unwrap_or(300.0).max(1.0);
    let start_frame = manifest.stream_start_frame(stream);
    let capture_times = crate::recording_timing::load(root, stream, count, manifest.timeline_fps)
        .ok()
        .flatten();
    let mut by_segment = BTreeMap::<usize, Vec<(u64, u64)>>::new();
    for frame in frame_ids {
        let relative = frame.saturating_sub(start_frame);
        let target = capture_times.as_ref().map_or_else(
            || (relative as f64 * fps / manifest.timeline_fps.max(1.0)).floor() as u64,
            |times| crate::recording_timing::index_for(times, frame),
        );
        if target < count {
            let segment = (target as f64 / fps / segment_seconds).floor() as usize;
            by_segment.entry(segment).or_default().push((frame, target));
        }
    }
    let canonical_root = root.canonicalize()?;
    for (segment, targets) in by_segment {
        check_cancelled(cancelled)?;
        let relative = segments
            .get(segment)
            .and_then(|entry| entry["path"].as_str())
            .ok_or_else(|| AppError::Message(format!("{stream} 找不到对应的 MP4 分段")))?;
        let video = root.join(relative).canonicalize()?;
        if !video.starts_with(&canonical_root) || !is_regular_file(&video) {
            return Err(AppError::MissingPath(video.display().to_string()));
        }
        let media_fps = probed_mp4_fps(&video, app).unwrap_or(fps).max(1.0);
        let first = targets[0].1;
        let last = targets[targets.len() - 1].1;
        let timestamp =
            ((first as f64 - segment as f64 * segment_seconds * fps - 0.25) / media_fps).max(0.0);
        let mut positions = targets.into_iter().peekable();
        decode_mp4_export_segment(
            &video,
            timestamp,
            last - first + 1,
            app,
            cancelled,
            |offset, jpeg| {
                while let Some((frame, _)) =
                    positions.next_if(|(_, target)| *target == first + offset)
                {
                    write(frame, jpeg)?;
                }
                Ok(())
            },
        )?;
    }
    Ok(())
}

fn decode_mp4_export_segment(
    video: &Path,
    timestamp: f64,
    count: u64,
    app: Option<&AppHandle>,
    cancelled: &AtomicBool,
    mut write: impl FnMut(u64, &[u8]) -> AppResult<()>,
) -> AppResult<()> {
    let mut child = crate::export::lerobot::ffmpeg_candidates(app)
        .into_iter()
        .find_map(|ffmpeg| {
            Command::new(ffmpeg)
                .args([
                    "-nostdin",
                    "-xerror",
                    "-v",
                    "error",
                    "-threads",
                    "2",
                    "-ss",
                    &format!("{timestamp:.6}"),
                    "-i",
                ])
                .arg(video)
                .args([
                    "-map",
                    "0:v:0",
                    "-frames:v",
                    &count.to_string(),
                    "-fps_mode",
                    "passthrough",
                    "-threads",
                    "2",
                    "-f",
                    "image2pipe",
                    "-vcodec",
                    "mjpeg",
                    "-q:v",
                    "2",
                    "pipe:1",
                ])
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .ok()
        })
        .ok_or_else(|| AppError::Message("找不到可运行的导出 FFmpeg".into()))?;
    let stdout = child.stdout.take().expect("piped FFmpeg stdout");
    let stderr = child.stderr.take().expect("piped FFmpeg stderr");
    std::thread::scope(|scope| {
        let (send, receive) = std::sync::mpsc::sync_channel(2);
        let frames = scope.spawn(move || {
            let mut input = BufReader::new(stdout);
            for _ in 0..count {
                if send.send(read_export_jpeg(&mut input)).is_err() {
                    break;
                }
            }
        });
        let errors = scope.spawn(move || {
            let mut input = BufReader::new(stderr);
            let mut message = Vec::new();
            let _ = (&mut input).take(8192).read_to_end(&mut message);
            let _ = std::io::copy(&mut input, &mut std::io::sink());
            message
        });
        let result = (|| {
            for offset in 0..count {
                loop {
                    check_cancelled(cancelled)?;
                    match receive.recv_timeout(std::time::Duration::from_millis(100)) {
                        Ok(frame) => {
                            write(offset, &frame?)?;
                            break;
                        }
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                        Err(error) => return Err(AppError::Message(error.to_string())),
                    }
                }
            }
            Ok(())
        })();
        drop(receive);
        if result.is_err() {
            let _ = child.kill();
        }
        let status = child.wait()?;
        let _ = frames.join();
        let stderr = errors.join().unwrap_or_default();
        if !stderr.is_empty() && !status.success() && !cancelled.load(Ordering::Relaxed) {
            return Err(AppError::Message(format!(
                "{}: {}",
                video.display(),
                String::from_utf8_lossy(&stderr).trim()
            )));
        }
        result?;
        if status.success() {
            Ok(())
        } else {
            Err(AppError::Message(format!(
                "{}: FFmpeg 退出 {status}",
                video.display()
            )))
        }
    })
}

fn read_export_jpeg(reader: &mut impl BufRead) -> AppResult<Vec<u8>> {
    const MAX_JPEG_BYTES: u64 = 32 * 1024 * 1024;
    let mut frame = Vec::new();
    let mut input = reader.take(MAX_JPEG_BYTES);
    while input.read_until(0xd9, &mut frame)? > 0 {
        if frame.ends_with(&[0xff, 0xd9]) && frame.starts_with(&[0xff, 0xd8]) {
            return Ok(frame);
        }
    }
    Err(AppError::Message("MP4 未解码出完整导出画面".into()))
}

fn read_mp4_frame_batch(
    root: &Path,
    stream: &str,
    start_frame_id: u64,
    end_frame_id: u64,
    app: Option<&AppHandle>,
) -> AppResult<Vec<(u64, Arc<Vec<u8>>)>> {
    let manifest = read_mp4_manifest(root)?
        .ok_or_else(|| AppError::Message("当前记录不是 MP4 视频格式".into()))?;
    let stream_info = manifest
        .streams
        .get(stream)
        .ok_or_else(|| AppError::InvalidStream(stream.to_string()))?;
    let fps = stream_info
        .get("fps")
        .and_then(|value| value.as_f64())
        .unwrap_or(60.0)
        .max(1.0);
    let frame_count = stream_info
        .get("frame_count")
        .and_then(|value| value.as_u64())
        .unwrap_or_default();
    let segments = stream_info
        .get("segments")
        .and_then(|value| value.as_array())
        .ok_or_else(|| AppError::Message(format!("{stream} 的 MP4 清单缺少 segments")))?;
    let segment_seconds = manifest.segment_seconds.unwrap_or(300.0).max(1.0);
    let timeline_fps = manifest.timeline_fps.max(1.0);
    let capture_times =
        crate::recording_timing::load(root, stream, frame_count, manifest.timeline_fps)
            .ok()
            .flatten();
    let target_for = |timeline_frame: u64| {
        let relative = timeline_frame.saturating_sub(manifest.stream_start_frame(stream));
        capture_times.as_ref().map_or_else(
            || ((relative as f64) * fps / timeline_fps).floor() as u64,
            |times| crate::recording_timing::index_for(times, timeline_frame),
        )
    };

    let first_target = target_for(start_frame_id);
    if first_target >= frame_count {
        return Err(AppError::MissingPath(format!(
            "{stream} MP4 帧 {first_target}"
        )));
    }
    let declared_first_timestamp = first_target as f64 / fps;
    let segment_index = (declared_first_timestamp / segment_seconds).floor() as usize;
    let mut timeline_targets = Vec::new();
    for frame_id in start_frame_id..=end_frame_id {
        let target = target_for(frame_id);
        if target >= frame_count {
            break;
        }
        let target_segment = ((target as f64 / fps) / segment_seconds).floor() as usize;
        if target_segment != segment_index {
            break;
        }
        timeline_targets.push((frame_id, target));
    }
    let last_target = timeline_targets
        .last()
        .map(|(_, target)| *target)
        .ok_or_else(|| AppError::MissingPath(format!("{stream} MP4 帧 {start_frame_id}")))?;
    let decode_count = last_target.saturating_sub(first_target).saturating_add(1);
    let relative_path = segments
        .get(segment_index)
        .and_then(|value| value.get("path"))
        .and_then(|value| value.as_str())
        .ok_or_else(|| AppError::Message(format!("{stream} 找不到对应的 MP4 分段")))?;
    let video_path = root.join(relative_path);
    if !is_regular_file(&video_path) {
        return Err(AppError::MissingPath(video_path.display().to_string()));
    }
    let media_fps = probed_mp4_fps(&video_path, app).unwrap_or(fps);
    let local_timestamp = first_target as f64 / media_fps.max(1.0)
        - segment_index as f64 * segment_seconds * fps / media_fps.max(1.0);
    let downscale = stream_info
        .get("width")
        .and_then(|value| value.as_u64())
        .is_some_and(|width| width > 1280);
    let mut failures = Vec::new();
    for ffmpeg in crate::export::lerobot::ffmpeg_candidates(app) {
        let mut command = Command::new(&ffmpeg);
        command
            .args(["-v", "error", "-ss", &format!("{local_timestamp:.6}"), "-i"])
            .arg(&video_path)
            .args(["-frames:v", &decode_count.to_string()]);
        if downscale {
            command.args(["-vf", "scale=1280:-2"]);
        }
        let output = command
            .args([
                "-f",
                "image2pipe",
                "-vcodec",
                "mjpeg",
                "-q:v",
                "5",
                "pipe:1",
            ])
            .output();
        match output {
            Ok(output) if output.status.success() && !output.stdout.is_empty() => {
                let decoded = split_mjpeg_frames(&output.stdout, decode_count as usize)?;
                return Ok(timeline_targets
                    .into_iter()
                    .map(|(timeline_frame, target)| {
                        let decoded_index = target.saturating_sub(first_target) as usize;
                        (timeline_frame, decoded[decoded_index].clone())
                    })
                    .collect());
            }
            Ok(output) => failures.push(format!(
                "{}: {}",
                ffmpeg.display(),
                String::from_utf8_lossy(&output.stderr).trim()
            )),
            Err(error) => failures.push(format!("{}: {error}", ffmpeg.display())),
        }
    }
    Err(AppError::Message(format!(
        "没有可用的 FFmpeg 能连续解码该 MP4: {}",
        failures.join("；")
    )))
}

fn split_mjpeg_frames(bytes: &[u8], expected: usize) -> AppResult<Vec<Arc<Vec<u8>>>> {
    let mut frames = Vec::with_capacity(expected);
    let mut cursor = 0;
    while cursor + 1 < bytes.len() && frames.len() < expected {
        let Some(relative_start) = bytes[cursor..]
            .windows(2)
            .position(|pair| pair == [0xff, 0xd8])
        else {
            break;
        };
        let start = cursor + relative_start;
        let Some(relative_end) = bytes[start + 2..]
            .windows(2)
            .position(|pair| pair == [0xff, 0xd9])
        else {
            break;
        };
        let end = start + 2 + relative_end + 2;
        frames.push(Arc::new(bytes[start..end].to_vec()));
        cursor = end;
    }
    if frames.len() != expected {
        return Err(AppError::Message(format!(
            "MP4 连续预览期望 {expected} 帧，实际解码 {} 帧",
            frames.len()
        )));
    }
    Ok(frames)
}

struct Mp4Manifest {
    segment_seconds: Option<f64>,
    streams: serde_json::Map<String, serde_json::Value>,
    timeline_start_frame: u64,
    timeline_fps: f64,
    hybrid: bool,
    stream_start_frames: BTreeMap<String, u64>,
}

fn supported_stream(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('.')
        && !name
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\' | ':'))
}

fn episode_stream_names(root: &Path, manifest: Option<&Mp4Manifest>) -> AppResult<Vec<String>> {
    let mut extra = BTreeSet::new();
    if let Some(manifest) = manifest {
        for name in manifest.streams.keys() {
            if supported_stream(name) && !STREAM_NAMES.contains(&name.as_str()) {
                extra.insert(name.clone());
            }
        }
    } else {
        for entry in fs::read_dir(root)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if !entry.file_type()?.is_dir()
                || !supported_stream(&name)
                || STREAM_NAMES.contains(&name.as_str())
            {
                continue;
            }
            for file in fs::read_dir(entry.path())? {
                let file = file?;
                let path = file.path();
                if file.file_type()?.is_file()
                    && path
                        .extension()
                        .and_then(OsStr::to_str)
                        .is_some_and(|extension| extension.eq_ignore_ascii_case("jpg"))
                    && path
                        .file_stem()
                        .and_then(OsStr::to_str)
                        .is_some_and(|stem| stem.parse::<u64>().is_ok())
                {
                    extra.insert(name);
                    break;
                }
            }
        }
    }
    Ok(STREAM_NAMES
        .into_iter()
        .map(String::from)
        .chain(extra)
        .collect())
}

impl Mp4Manifest {
    fn stream_start_frame(&self, stream: &str) -> u64 {
        self.stream_start_frames
            .get(stream)
            .copied()
            .unwrap_or(self.timeline_start_frame)
    }
}

fn read_mp4_manifest(root: &Path) -> AppResult<Option<Mp4Manifest>> {
    let root_path = root.join("manifest.json");
    let nested_path = root.join(".session_meta/manifest.json");
    let nested = !is_regular_file(&root_path)
        && is_regular_directory(&root.join(".session_meta"))
        && is_regular_file(&nested_path);
    let path = if nested { nested_path } else { root_path };
    if !is_regular_file(&path) {
        return Ok(None);
    }
    let value: serde_json::Value = serde_json::from_reader(BufReader::new(File::open(path)?))?;
    let storage_format = value.get("storage_format").and_then(|item| item.as_str());
    let hybrid = storage_format == Some("hybrid-h264-jpeg-segment-v1");
    if storage_format != Some("h264-split-mp4-v1") && !hybrid {
        return Ok(None);
    }
    let streams = value
        .get("streams")
        .and_then(|item| item.as_object())
        .cloned()
        .ok_or_else(|| AppError::Message("MP4 manifest.json 缺少 streams".into()))?;
    let (timeline_fps, stream_start_frames) = if nested {
        recording_timeline(root, &streams)?
    } else {
        (if hybrid { 30.0 } else { 60.0 }, BTreeMap::new())
    };
    Ok(Some(Mp4Manifest {
        segment_seconds: value.get("segment_seconds").and_then(|item| item.as_f64()),
        streams,
        timeline_start_frame: if hybrid {
            hybrid_timeline_start_frame(root).unwrap_or_default()
        } else {
            0
        },
        timeline_fps,
        hybrid,
        stream_start_frames,
    }))
}

type RecordingClock = (f64, BTreeMap<String, u64>);
type RecordingClockCache = Option<(PathBuf, u64, std::time::SystemTime, String, RecordingClock)>;
static RECORDING_CLOCK_CACHE: OnceLock<Mutex<RecordingClockCache>> = OnceLock::new();

// New recording manifests moved under .session_meta. Their state cadence is
// independent of camera FPS, and startup batches may contain no encoded frames.
fn recording_timeline(
    root: &Path,
    streams: &serde_json::Map<String, serde_json::Value>,
) -> AppResult<(f64, BTreeMap<String, u64>)> {
    let nominal = streams
        .values()
        .filter_map(|info| info["fps"].as_f64())
        .filter(|fps| fps.is_finite() && *fps > 0.0)
        .fold(30.0_f64, f64::max);
    let path = root.join("states.jsonl");
    if !is_regular_file(&path) {
        return Ok((nominal, BTreeMap::new()));
    }
    let path = path.canonicalize()?;
    let meta = fs::metadata(&path)?;
    let modified = meta.modified()?;
    let streams_key = serde_json::to_string(streams)?;
    // Serialize only this small prefix read, not full episode loading. Seven
    // simultaneous video-source requests must not reread it seven times.
    let mut cached = RECORDING_CLOCK_CACHE
        .get_or_init(|| Mutex::new(None))
        .lock()
        .map_err(|_| AppError::Message("录制时间索引不可用".into()))?;
    if let Some((cached_path, bytes, time, key, result)) = cached.as_ref() {
        if cached_path == &path && *bytes == meta.len() && *time == modified && key == &streams_key
        {
            return Ok(result.clone());
        }
    }
    let mut first = None;
    let mut last = None;
    let mut starts = BTreeMap::new();
    for line in BufReader::new(File::open(&path)?.take(128 * 1024))
        .lines()
        .take(128)
    {
        let line = line?;
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        let Some(frame) = value
            .get("batch_id")
            .or_else(|| value.get("frame_id"))
            .and_then(|item| item.as_u64())
        else {
            continue;
        };
        if let Some(time) = value["capture_time_ns"].as_i64() {
            first.get_or_insert((frame, time));
            last = Some((frame, time));
        }
        for stream in streams.keys() {
            if value["availability"][stream].as_bool() == Some(true) {
                starts.entry(stream.clone()).or_insert(frame);
            }
        }
    }
    let measured = first.zip(last).and_then(|((a, start), (b, end))| {
        (b > a && end > start).then(|| (b - a) as f64 * 1e9 / (end as i128 - start as i128) as f64)
    });
    let fps = measured
        .and_then(|rate| {
            [15.0_f64, 24.0, 25.0, 30.0, 50.0, 60.0, 90.0, 120.0]
                .into_iter()
                .min_by(|a, b| (a - rate).abs().total_cmp(&(b - rate).abs()))
                .filter(|fps| (fps - rate).abs() / fps < 0.1)
        })
        .unwrap_or(nominal);
    let after = fs::metadata(&path)?;
    if after.len() == meta.len() && after.modified()? == modified {
        *cached = Some((
            path,
            meta.len(),
            modified,
            streams_key,
            (fps, starts.clone()),
        ));
    }
    Ok((fps, starts))
}

fn hybrid_timeline_start_frame(root: &Path) -> Option<u64> {
    let path = root.join("t265/manifest.json");
    let value: serde_json::Value =
        serde_json::from_reader(BufReader::new(File::open(path).ok()?)).ok()?;
    value
        .get("segments")?
        .as_array()?
        .first()?
        .get("first_batch_id")?
        .as_u64()
}

fn segment_folder_for_episode(root: &Path) -> Option<PathBuf> {
    if segment_bin::is_segment_folder(root) {
        return Some(root.to_path_buf());
    }
    let nested = root.join("t265/segments");
    read_mp4_manifest(root)
        .ok()
        .flatten()
        .is_some_and(|manifest| manifest.hybrid && segment_bin::is_segment_folder(&nested))
        .then_some(nested)
}

pub(crate) fn is_mp4_episode(root: &Path) -> bool {
    read_mp4_manifest(root).ok().flatten().is_some()
}

/// Pipeline SMPL IDs index encoded cam0 frames, not acquisition state batches.
/// Reuse the player's capture clock; no decoding or duration stretching.
pub(crate) fn skeleton_cam0_positions(root: &Path, ids: &[i64]) -> AppResult<Option<Vec<f64>>> {
    let Some(manifest) = read_mp4_manifest(root)? else {
        return Ok(None);
    };
    let Some(info) = manifest.streams.get("cam0") else {
        return Ok(None);
    };
    let count = info["frame_count"].as_u64().unwrap_or(0);
    let fps = info["fps"].as_f64().unwrap_or(60.0);
    if !fps.is_finite() || fps <= 0.0 || ids.iter().any(|id| *id < 0 || *id as u64 >= count) {
        return Err(AppError::Message(
            "骨架 cam0 索引超出当前相机范围，无法可靠同步".into(),
        ));
    }
    let capture = if is_regular_file(&root.join(".session_meta/manifest.json")) {
        // Same explicit nominal-clock fallback as video_source on invalid times.
        crate::recording_timing::load(root, "cam0", count, manifest.timeline_fps)
            .ok()
            .flatten()
    } else {
        None
    };
    Ok(Some(
        ids.iter()
            .map(|id| {
                capture.as_ref().map_or_else(
                    || {
                        manifest.stream_start_frame("cam0") as f64
                            + *id as f64 * manifest.timeline_fps / fps
                    },
                    |times| times[*id as usize],
                )
            })
            .collect(),
    ))
}

pub(crate) fn is_segment_episode(root: &Path) -> bool {
    segment_folder_for_episode(root).is_some()
}

pub(crate) fn is_mp4_stream(root: &Path, stream: &str) -> bool {
    read_mp4_manifest(root)
        .ok()
        .flatten()
        .and_then(|manifest| manifest.streams.get(stream).cloned())
        .and_then(|info| info.get("frame_count").and_then(|value| value.as_u64()))
        .is_some_and(|frame_count| frame_count > 0)
}

pub(crate) fn video_source(
    root: &Path,
    stream: &str,
    app: Option<&AppHandle>,
) -> AppResult<VideoSource> {
    if !supported_stream(stream) {
        return Err(AppError::InvalidStream(stream.to_string()));
    }
    let canonical_root = root.canonicalize()?;
    let manifest = read_mp4_manifest(&canonical_root)?
        .ok_or_else(|| AppError::Message("当前记录不是 MP4 视频格式".into()))?;
    let info = manifest
        .streams
        .get(stream)
        .ok_or_else(|| AppError::InvalidStream(stream.to_string()))?;
    let fps = info
        .get("fps")
        .and_then(|value| value.as_f64())
        .unwrap_or(60.0);
    let segments = info
        .get("segments")
        .and_then(|value| value.as_array())
        .ok_or_else(|| AppError::Message(format!("{stream} 的 MP4 清单缺少 segments")))?;
    let mut paths = Vec::with_capacity(segments.len());
    for segment in segments {
        let relative = segment
            .get("path")
            .and_then(|value| value.as_str())
            .ok_or_else(|| AppError::Message(format!("{stream} 的 MP4 分段路径无效")))?;
        let path = canonical_root.join(relative).canonicalize()?;
        if !path.starts_with(&canonical_root) || !is_regular_file(&path) {
            return Err(AppError::Message(format!(
                "MP4 分段不在当前记录内: {relative}"
            )));
        }
        paths.push(path.display().to_string());
    }
    if paths.is_empty() {
        return Err(AppError::Message(format!("{stream} 没有 MP4 分段")));
    }
    let media_fps = paths
        .first()
        .and_then(|path| probed_mp4_fps(Path::new(path), app))
        .unwrap_or(fps);
    let (capture_timeline, timing_error) =
        if is_regular_file(&root.join(".session_meta/manifest.json")) {
            match crate::recording_timing::load(
                root,
                stream,
                info["frame_count"].as_u64().unwrap_or(0),
                manifest.timeline_fps,
            ) {
                Ok(times) => (times.map(|times| times.as_ref().clone()), None),
                Err(error) => (
                    None,
                    Some(format!("真实采集时间读取失败，暂按标称帧率播放：{error}")),
                ),
            }
        } else {
            (None, None)
        };
    Ok(VideoSource {
        local_playback: false,
        capture_timeline,
        timing_error,
        adaptive_paths: None,
        preview_error: None,
        fps,
        media_fps,
        segment_seconds: manifest.segment_seconds.unwrap_or(300.0).max(1.0),
        start_frame: manifest.stream_start_frame(stream),
        paths,
    })
}

/// Diagnose only the requested stream after playback fails. Never rewrites media
/// or changes frame counts/validation gates, and does not invoke another decoder.
pub(crate) fn diagnose_video_failure(
    root: &Path,
    stream: &str,
    frame_id: u64,
) -> AppResult<Option<String>> {
    if !supported_stream(stream) {
        return Err(AppError::InvalidStream(stream.to_string()));
    }
    let root = root.canonicalize()?;
    if let Some(manifest) = read_mp4_manifest(&root)? {
        if let Some(info) = manifest.streams.get(stream) {
            let fps = info["fps"].as_f64().unwrap_or(30.0).max(1.0);
            let relative_frame = frame_id.saturating_sub(manifest.stream_start_frame(stream));
            let timestamp = relative_frame as f64 / manifest.timeline_fps.max(1.0);
            let segment =
                (timestamp / manifest.segment_seconds.unwrap_or(300.0).max(1.0)).floor() as usize;
            if relative_frame as f64 * fps / manifest.timeline_fps.max(1.0)
                >= info["frame_count"].as_u64().unwrap_or(0) as f64
            {
                return Ok(None);
            }
            if let Some(entry) = info["segments"]
                .as_array()
                .and_then(|entries| entries.get(segment))
            {
                if let Some(relative) = entry["path"].as_str() {
                    return crate::media_diagnostics::inspect_mp4(
                        &root,
                        Path::new(relative),
                        entry["size"].as_u64(),
                    );
                }
            }
            return Ok(Some(
                "VIDEO_MANIFEST_INVALID: 视频清单异常：找不到当前帧对应的 MP4 分段。".into(),
            ));
        }
    }
    // Recovery manifests may incorrectly declare JPEG despite leftover MP4s.
    // Inspect a bounded directory listing, but never fabricate playback metadata.
    let directory = root.join(stream);
    match fs::symlink_metadata(&directory) {
        Ok(metadata) if metadata.file_type().is_dir() => {}
        Ok(_) => return Ok(None),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    }
    let mut paths = Vec::new();
    for entry in fs::read_dir(&directory)?.take(128) {
        let entry = entry?;
        if entry
            .path()
            .extension()
            .is_some_and(|value| value.eq_ignore_ascii_case("mp4"))
        {
            paths.push(Path::new(stream).join(entry.file_name()));
        }
    }
    paths.sort();
    if let Some(path) = paths.first() {
        if let Some(reason) = crate::media_diagnostics::inspect_mp4(&root, path, None)? {
            return Ok(Some(reason));
        }
        return Ok(Some(
            "VIDEO_MANIFEST_INVALID: 视频清单异常：目录含 MP4，但清单未声明可播放的 MP4 数据。"
                .into(),
        ));
    }
    Ok(None)
}

pub(crate) fn review_camera_summary(root: &Path) -> AppResult<StreamSummary> {
    if let Some(manifest) = read_mp4_manifest(root)? {
        return Ok(mp4_stream_summary(root, "cam0", &manifest));
    }
    let cancelled = AtomicBool::new(false);
    if let Some(folder) = segment_folder_for_episode(root) {
        if let Some(segment) = segment_bin::scan_segment_folder(&folder, &cancelled)? {
            return segment_stream_summary(&segment, "cam0");
        }
    }
    let files = collect_stream_files(root, "cam0", &cancelled)?;
    Ok(preview_stream_summary("cam0", &files))
}

pub fn scan_episode(
    root: &Path,
    app: Option<&AppHandle>,
    cancelled: &AtomicBool,
) -> AppResult<EpisodeSummary> {
    scan_episode_index(root, app, cancelled).map(|index| index.summary)
}

pub fn scan_episode_index(
    root: &Path,
    app: Option<&AppHandle>,
    cancelled: &AtomicBool,
) -> AppResult<EpisodeIndex> {
    if !root.is_dir() {
        return Err(AppError::MissingPath(root.display().to_string()));
    }

    emit_read_stage(app, "读取采集清单与分段索引", root);
    let segment_folder = segment_folder_for_episode(root);
    let segment = match segment_folder.as_deref() {
        Some(folder) => segment_bin::scan_segment_folder(folder, cancelled)?,
        None => None,
    };
    let direct_segment = segment_folder.as_deref() == Some(root);
    emit_read_stage(app, "读取目录及文件元数据", root);
    let indexed_files = if direct_segment {
        collect_segment_indexed_files(root, cancelled)?
    } else {
        collect_indexed_files(root, cancelled)?
    };
    let total_files = indexed_files.len() as u64;
    let total_bytes = indexed_files
        .iter()
        .map(|file| file.len)
        .fold(0_u64, u64::saturating_add);
    let fingerprint = fingerprint_indexed_files(&indexed_files);
    if let Some(segment) = segment {
        let mp4_manifest = read_mp4_manifest(root)?;
        let streams = episode_stream_names(root, mp4_manifest.as_ref())?
            .iter()
            .map(|stream_name| {
                if segment.streams.contains_key(stream_name) {
                    segment_stream_summary(&segment, stream_name)
                } else if let Some(manifest) = mp4_manifest.as_ref() {
                    Ok(mp4_stream_summary(root, stream_name, manifest))
                } else {
                    Ok(empty_stream_summary(stream_name))
                }
            })
            .collect::<AppResult<Vec<_>>>()?;
        let state_count = segment.states.len() as u64;
        let start_time_ns = segment
            .states
            .first()
            .map(|state| state.capture_time_ns.to_string());
        let end_time_ns = segment
            .states
            .last()
            .map(|state| state.capture_time_ns.to_string());
        return Ok(EpisodeIndex {
            summary: EpisodeSummary {
                root: root.display().to_string(),
                name: episode_name(root),
                indexed: true,
                total_files,
                total_bytes,
                state_count,
                start_time_ns,
                end_time_ns,
                streams,
            },
            fingerprint,
            stream_files: BTreeMap::new(),
            segment: Some(segment),
        });
    }
    let states_path = root.join("states.jsonl");
    emit_read_stage(app, "读取完整状态记录", &states_path);
    let (state_count, start_time_ns, end_time_ns) = summarize_states(&states_path, cancelled)?;

    emit_read_stage(app, "读取视频流清单", root);
    let mp4_manifest = read_mp4_manifest(root)?;
    let stream_names = episode_stream_names(root, mp4_manifest.as_ref())?;
    let mut streams = Vec::with_capacity(STREAM_NAMES.len());
    let mut stream_files_by_name = BTreeMap::new();
    for (index, stream_name) in stream_names.iter().enumerate() {
        if cancelled.load(Ordering::Relaxed) {
            return Err(AppError::Cancelled);
        }
        let (stream_files, stream_total_bytes) =
            collect_stream_files_from_index(root, stream_name, &indexed_files);
        streams.push(if let Some(manifest) = mp4_manifest.as_ref() {
            mp4_stream_summary(root, stream_name, manifest)
        } else {
            scan_stream_from_files(
                root,
                stream_name,
                &stream_files,
                stream_total_bytes,
                cancelled,
            )?
        });
        stream_files_by_name.insert((*stream_name).to_string(), stream_files);
        emit_progress(
            app,
            ProgressPayload {
                task: "scan".into(),
                phase: "读取流索引".into(),
                current: (index + 1) as u64,
                total: stream_names.len() as u64,
                bytes_done: 0,
                total_bytes,
                current_path: root.join(stream_name).display().to_string(),
                elapsed_ms: 0,
            },
        );
    }

    Ok(EpisodeIndex {
        summary: EpisodeSummary {
            root: root.display().to_string(),
            name: episode_name(root),
            indexed: true,
            total_files,
            total_bytes,
            state_count,
            start_time_ns,
            end_time_ns,
            streams,
        },
        fingerprint,
        stream_files: stream_files_by_name,
        segment: None,
    })
}

fn emit_read_stage(app: Option<&AppHandle>, phase: &str, path: &Path) {
    emit_progress(
        app,
        ProgressPayload {
            task: "scan".into(),
            phase: phase.into(),
            current: 0,
            total: 0,
            bytes_done: 0,
            total_bytes: 0,
            current_path: path.display().to_string(),
            elapsed_ms: 0,
        },
    );
}

fn segment_stream_summary(
    segment: &SegmentEpisodeIndex,
    stream_name: &str,
) -> AppResult<StreamSummary> {
    let Some(frames) = segment.streams.get(stream_name) else {
        return Ok(empty_stream_summary(stream_name));
    };
    let frame_ids = frames
        .iter()
        .map(|frame| frame.frame_id)
        .collect::<BTreeSet<_>>();
    let first_frame = frame_ids.first().copied();
    let last_frame = frame_ids.last().copied();
    let missing_frame_count = match (first_frame, last_frame) {
        (Some(first), Some(last)) => (u128::from(last) - u128::from(first) + 1)
            .saturating_sub(frame_ids.len() as u128)
            .min(u128::from(u64::MAX)) as u64,
        _ => 0,
    };
    let missing_frames = match (first_frame, last_frame) {
        (Some(first), Some(last)) => (first..=last)
            .filter(|frame| !frame_ids.contains(frame))
            .take(2048)
            .collect(),
        _ => Vec::new(),
    };
    let dimensions = frames.first().map_or(Ok(None), |frame| {
        let bytes = segment_bin::read_frame_at(segment, frame)?;
        let image = image::load_from_memory(&bytes).map_err(|error| {
            AppError::Message(format!(
                "SEGMENT_BIN_INVALID: {stream_name} 首帧 {} 无法解码: {error}",
                frame.frame_id
            ))
        })?;
        Ok::<Option<(u32, u32, u8)>, AppError>(Some((
            image.width(),
            image.height(),
            image.color().channel_count(),
        )))
    })?;
    Ok(StreamSummary {
        name: stream_name.to_string(),
        label: stream_label(stream_name).to_string(),
        frame_count: frame_ids.len() as u64,
        first_frame,
        last_frame,
        missing_frames,
        missing_frame_count,
        total_bytes: frames
            .iter()
            .map(|frame| u64::from(frame.payload_len))
            .sum(),
        width: dimensions.map(|value| value.0),
        height: dimensions.map(|value| value.1),
        channels: dimensions.map(|value| value.2),
    })
}

fn mp4_stream_summary(root: &Path, stream_name: &str, manifest: &Mp4Manifest) -> StreamSummary {
    mp4_stream_summary_mode(root, stream_name, manifest, true)
}

fn mp4_stream_summary_mode(
    root: &Path,
    stream_name: &str,
    manifest: &Mp4Manifest,
    measure_bytes: bool,
) -> StreamSummary {
    let info = manifest.streams.get(stream_name);
    let fps = info
        .and_then(|item| item.get("fps"))
        .and_then(|item| item.as_f64())
        .unwrap_or(manifest.timeline_fps)
        .max(1.0);
    let frame_count = info
        .and_then(|item| item.get("frame_count"))
        .and_then(|item| item.as_u64())
        .unwrap_or_default();
    let total_bytes = info
        .and_then(|item| item.get("size"))
        .and_then(|item| item.as_u64())
        .unwrap_or_else(|| {
            if !measure_bytes {
                return 0; // Preview sizes are unknown until the complete index arrives.
            }
            info.and_then(|item| item.get("segments"))
                .and_then(|item| item.as_array())
                .into_iter()
                .flatten()
                .filter_map(|segment| segment.get("path").and_then(|path| path.as_str()))
                .filter_map(|relative| fs::metadata(root.join(relative)).ok())
                .map(|metadata| metadata.len())
                .sum()
        });
    let first_frame = (frame_count > 0).then_some(manifest.stream_start_frame(stream_name));
    let last_frame = mp4_stream_last_timeline_frame(
        manifest.stream_start_frame(stream_name),
        manifest.timeline_fps,
        fps,
        frame_count,
    );
    StreamSummary {
        name: stream_name.to_string(),
        label: stream_label(stream_name).to_string(),
        frame_count,
        first_frame,
        last_frame,
        missing_frames: Vec::new(),
        missing_frame_count: 0,
        total_bytes,
        width: info
            .and_then(|item| item.get("width"))
            .and_then(|item| item.as_u64())
            .and_then(|value| u32::try_from(value).ok()),
        height: info
            .and_then(|item| item.get("height"))
            .and_then(|item| item.as_u64())
            .and_then(|value| u32::try_from(value).ok()),
        channels: Some(3),
    }
}

fn mp4_stream_last_timeline_frame(
    timeline_start_frame: u64,
    timeline_fps: f64,
    stream_fps: f64,
    frame_count: u64,
) -> Option<u64> {
    if frame_count == 0 {
        return None;
    }
    let timeline_span =
        ((frame_count as f64) * timeline_fps.max(1.0) / stream_fps.max(1.0)).ceil() as u64;
    timeline_start_frame.checked_add(timeline_span.saturating_sub(1))
}

pub fn collect_files(root: &Path, cancelled: &AtomicBool) -> AppResult<Vec<PathBuf>> {
    let mut files = Vec::new();
    for entry in WalkDir::new(root).follow_links(false) {
        check_cancelled(cancelled)?;
        let entry = entry.map_err(|error| AppError::Message(error.to_string()))?;
        if entry.file_type().is_file()
            && !is_platform_metadata_file_name(entry.file_name())
            && !crate::episode_metadata::is_description_partial_path(root, entry.path())
        {
            files.push(entry.path().to_path_buf());
        }
    }
    files.sort_by(|left, right| {
        left.strip_prefix(root)
            .unwrap_or(left)
            .to_string_lossy()
            .cmp(&right.strip_prefix(root).unwrap_or(right).to_string_lossy())
    });
    Ok(files)
}

pub fn episode_fingerprint(root: &Path, cancelled: &AtomicBool) -> AppResult<String> {
    let files = if segment_bin::is_segment_folder(root) {
        collect_segment_indexed_files(root, cancelled)?
    } else {
        collect_indexed_files(root, cancelled)?
    };
    Ok(fingerprint_indexed_files(&files))
}

fn collect_segment_indexed_files(
    root: &Path,
    cancelled: &AtomicBool,
) -> AppResult<Vec<IndexedFile>> {
    let mut files = Vec::new();
    for entry in fs::read_dir(root)? {
        check_cancelled(cancelled)?;
        let entry = entry?;
        if !entry.file_type()?.is_file()
            || segment_bin::segment_number_from_name(&entry.file_name()).is_none()
        {
            continue;
        }
        let metadata = entry.metadata()?;
        let modified_ns = metadata
            .modified()
            .ok()
            .and_then(|value| value.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_nanos())
            .unwrap_or_default();
        files.push(IndexedFile {
            path: entry.path(),
            relative: entry.file_name().to_string_lossy().into_owned(),
            len: metadata.len(),
            modified_ns,
            content_fingerprint: None,
        });
    }
    files.sort_by(|left, right| left.relative.cmp(&right.relative));
    Ok(files)
}

fn collect_indexed_files(root: &Path, cancelled: &AtomicBool) -> AppResult<Vec<IndexedFile>> {
    let mut files = Vec::new();
    for entry in WalkDir::new(root).follow_links(false) {
        check_cancelled(cancelled)?;
        let entry = entry.map_err(|error| AppError::Message(error.to_string()))?;
        if !entry.file_type().is_file()
            || is_platform_metadata_file_name(entry.file_name())
            || crate::episode_metadata::is_description_path(root, entry.path())
            || crate::episode_metadata::is_description_partial_path(root, entry.path())
            || crate::machine_review::is_review_path(root, entry.path())
        {
            continue;
        }
        let metadata = entry
            .metadata()
            .map_err(|error| AppError::Message(error.to_string()))?;
        let relative = entry
            .path()
            .strip_prefix(root)
            .map_err(|error| AppError::Message(error.to_string()))?
            .to_string_lossy()
            .replace('\\', "/");
        let modified_ns = metadata
            .modified()
            .ok()
            .and_then(|value| value.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_nanos())
            .unwrap_or_default();
        // Review QC is mutable, while capture fields in session.json must still
        // invalidate the source identity if they change.
        let content_fingerprint = if relative == "session.json" {
            let bytes = crate::machine_annotation::read_bytes(entry.path())?;
            let document = bytes
                .as_deref()
                .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(bytes).ok());
            if let Some(serde_json::Value::Object(mut fields)) = document {
                fields.remove("qc");
                fields.remove("reviewerName");
                fields.remove("reviewerUsername");
                fields.remove("qcReviewers");
                fields.remove("reviewedAt");
                fields.remove("revision");
                fields.remove("appVersion");
                fields.remove("decision");
                fields.remove("deleted");
                if fields.is_empty() {
                    continue;
                }
                Some(blake3::hash(&serde_json::to_vec(&fields)?))
            } else {
                None
            }
        } else {
            None
        };
        files.push(IndexedFile {
            path: entry.path().to_path_buf(),
            relative,
            len: metadata.len(),
            modified_ns,
            content_fingerprint,
        });
    }
    files.sort_by(|left, right| left.relative.cmp(&right.relative));
    Ok(files)
}

fn fingerprint_indexed_files(files: &[IndexedFile]) -> String {
    let mut hasher = Hasher::new();
    for path in files {
        hasher.update(path.relative.as_bytes());
        hasher.update(&[0]);
        if let Some(fingerprint) = path.content_fingerprint {
            hasher.update(fingerprint.as_bytes());
        } else {
            hasher.update(&path.len.to_le_bytes());
            hasher.update(&path.modified_ns.to_le_bytes());
        }
    }
    hasher.finalize().to_hex().to_string()
}

fn discover_episode_roots(
    root: &Path,
    cancelled: &AtomicBool,
    pool: Option<&rayon::ThreadPool>,
    app: Option<&AppHandle>,
) -> AppResult<Vec<PathBuf>> {
    const MAX_DIRS: usize = 100_000;
    let mut roots = Vec::new();
    let mut pending = vec![(root.to_path_buf(), 0)];
    let mut visited = 0;
    let started = Instant::now();
    let mut last_progress = started;
    while !pending.is_empty() {
        check_cancelled(cancelled)?;
        let count = pending.len().min(if pool.is_some() { 32 } else { 1 });
        let group = pending.split_off(pending.len() - count);
        if visited + count > MAX_DIRS || group.iter().any(|(_, depth)| *depth > 32) {
            return Err(AppError::Message(
                "源目录超过扫描上限，请选择具体批次".into(),
            ));
        }
        let inspect = |(path, _): &(PathBuf, usize)| inspect_episode_directory(path, cancelled);
        let results: Vec<_> = if let Some(pool) = pool.filter(|_| group.len() > 1) {
            // A network directory lookup costs a round trip even when it is
            // healthy. Overlap independent reads without scanning media files.
            pool.install(|| group.par_iter().map(inspect).collect())
        } else {
            group.iter().map(inspect).collect()
        };
        for ((path, depth), result) in group.into_iter().zip(results) {
            check_cancelled(cancelled)?;
            let (episode, children) = result?;
            if episode {
                roots.push(path);
            } else {
                pending.extend(children.into_iter().map(|p| (p, depth + 1)));
            }
        }
        visited += count;
        let now = Instant::now();
        if pool.is_some() && (visited == 1 || now.duration_since(last_progress).as_millis() >= 300)
        {
            emit_progress(
                app,
                ProgressPayload {
                    task: "scan".into(),
                    phase: "正在扫描记录目录".into(),
                    current: visited as u64,
                    total: 0,
                    bytes_done: 0,
                    total_bytes: 0,
                    current_path: root.display().to_string(),
                    elapsed_ms: now.duration_since(started).as_millis(),
                },
            );
            last_progress = now;
        }
    }
    roots.sort();
    Ok(roots)
}

fn inspect_episode_directory(
    root: &Path,
    cancelled: &AtomicBool,
) -> AppResult<(bool, Vec<PathBuf>)> {
    // Directory entries already carry file types. Avoid two extra SMB metadata
    // round trips for every recording before doing this same directory read.
    let mut session_meta = false;
    let mut child_directories = Vec::new();
    for entry in fs::read_dir(root)? {
        check_cancelled(cancelled)?;
        let entry = entry?;
        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            let name = entry.file_name();
            if name == OsStr::new(".session_meta") {
                session_meta = true;
            }
            if name.to_str().is_some_and(|value| value.starts_with('.'))
                || name == OsStr::new("System Volume Information")
                || matches!(
                    name.to_str(),
                    Some(
                        "@eaDir" | "#recycle" | "Delta-Viewer-Previews" | "Delta-Viewer-TaskIndex"
                    )
                )
            {
                continue;
            }
            if STREAM_NAMES
                .iter()
                .any(|stream_name| name == OsStr::new(stream_name))
            {
                return Ok((true, Vec::new()));
            }
            child_directories.push(entry.path());
        } else if file_type.is_file() {
            let name = entry.file_name();
            if name == OsStr::new("manifest.json")
                || name == OsStr::new("states.jsonl")
                || name == OsStr::new("session.json")
                || segment_bin::segment_number_from_name(&name).is_some()
            {
                return Ok((true, Vec::new()));
            }
        }
    }
    if session_meta && is_regular_file(&root.join(".session_meta/manifest.json")) {
        return Ok((true, Vec::new()));
    }
    Ok((false, child_directories))
}

fn catalog_episode_summary(root: &Path) -> EpisodeSummary {
    EpisodeSummary {
        root: root.display().to_string(),
        name: episode_name(root),
        indexed: false,
        total_files: 0,
        total_bytes: 0,
        state_count: 0,
        start_time_ns: None,
        end_time_ns: None,
        streams: STREAM_NAMES
            .iter()
            .map(|name| empty_stream_summary(name))
            .collect(),
    }
}

fn episode_name(root: &Path) -> String {
    root.file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("episode")
        .to_string()
}

fn stream_label(stream_name: &str) -> &str {
    match stream_name {
        "cam0" => "Camera 0",
        "cam1" => "Camera 1",
        "cam2" => "Camera 2",
        "t265_left" => "T265 Left",
        "t265_right" => "T265 Right",
        _ => stream_name,
    }
}

fn empty_stream_summary(stream_name: &str) -> StreamSummary {
    StreamSummary {
        name: stream_name.to_string(),
        label: stream_label(stream_name).to_string(),
        frame_count: 0,
        first_frame: None,
        last_frame: None,
        missing_frames: Vec::new(),
        missing_frame_count: 0,
        total_bytes: 0,
        width: None,
        height: None,
        channels: None,
    }
}

fn preview_stream_summary(stream_name: &str, stream_files: &StreamFiles) -> StreamSummary {
    let frame_ids = stream_files
        .frames
        .iter()
        .map(|(frame_id, _)| *frame_id)
        .collect::<BTreeSet<_>>();
    let first_frame = frame_ids.first().copied();
    let last_frame = frame_ids.last().copied();
    let missing_frame_count = match (first_frame, last_frame) {
        (Some(first), Some(last)) => (u128::from(last) - u128::from(first) + 1)
            .saturating_sub(frame_ids.len() as u128)
            .min(u128::from(u64::MAX)) as u64,
        _ => 0,
    };
    let missing_frames = match (first_frame, last_frame) {
        (Some(first), Some(last)) => (first..=last)
            .filter(|frame| !frame_ids.contains(frame))
            .take(2048)
            .collect(),
        _ => Vec::new(),
    };
    StreamSummary {
        name: stream_name.to_string(),
        label: stream_label(stream_name).to_string(),
        frame_count: frame_ids.len() as u64,
        first_frame,
        last_frame,
        missing_frames,
        missing_frame_count,
        total_bytes: 0,
        width: None,
        height: None,
        channels: None,
    }
}

fn collect_stream_files_from_index(
    root: &Path,
    stream_name: &str,
    indexed_files: &[IndexedFile],
) -> (StreamFiles, u64) {
    let stream_root = root.join(stream_name);
    let mut frames = Vec::new();
    let mut invalid_names = Vec::new();
    let mut total_bytes = 0_u64;
    for file in indexed_files {
        if file.path.parent() != Some(stream_root.as_path())
            || !file
                .path
                .extension()
                .and_then(|value| value.to_str())
                .is_some_and(|extension| extension.eq_ignore_ascii_case("jpg"))
        {
            continue;
        }
        let Some(stem) = file.path.file_stem().and_then(|value| value.to_str()) else {
            invalid_names.push(
                file.path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned(),
            );
            continue;
        };
        match stem.parse::<u64>() {
            Ok(frame_id) => {
                frames.push((frame_id, file.path.clone()));
                total_bytes = total_bytes.saturating_add(file.len);
            }
            Err(_) => invalid_names.push(
                file.path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned(),
            ),
        }
    }
    (finish_stream_files(frames, invalid_names), total_bytes)
}

fn scan_stream_from_files(
    root: &Path,
    stream_name: &str,
    stream_files: &StreamFiles,
    total_bytes: u64,
    cancelled: &AtomicBool,
) -> AppResult<StreamSummary> {
    let stream_root = root.join(stream_name);
    let label = stream_label(stream_name);
    if !is_regular_directory(&stream_root) {
        return Ok(StreamSummary {
            name: stream_name.to_string(),
            label: label.to_string(),
            frame_count: 0,
            first_frame: None,
            last_frame: None,
            missing_frames: Vec::new(),
            missing_frame_count: 0,
            total_bytes: 0,
            width: None,
            height: None,
            channels: None,
        });
    }

    let mut frames = BTreeMap::<u64, PathBuf>::new();
    for (frame_id, path) in &stream_files.frames {
        check_cancelled(cancelled)?;
        frames.entry(*frame_id).or_insert_with(|| path.clone());
    }

    let first_frame = frames.keys().next().copied();
    let last_frame = frames.keys().next_back().copied();
    let missing_frame_count = match (first_frame, last_frame) {
        (Some(first), Some(last)) => (u128::from(last) - u128::from(first) + 1)
            .saturating_sub(frames.len() as u128)
            .min(u128::from(u64::MAX)) as u64,
        _ => 0,
    };
    let missing_frames = match (first_frame, last_frame) {
        (Some(first), Some(last)) if last >= first => {
            let frame_set: BTreeSet<u64> = frames.keys().copied().collect();
            (first..=last)
                .filter(|frame| !frame_set.contains(frame))
                .take(2048)
                .collect()
        }
        _ => Vec::new(),
    };

    let (width, height) = frames
        .values()
        .next()
        .and_then(|path| {
            ImageReader::open(path)
                .ok()?
                .with_guessed_format()
                .ok()?
                .into_dimensions()
                .ok()
        })
        .map_or((None, None), |(width, height)| (Some(width), Some(height)));

    Ok(StreamSummary {
        name: stream_name.to_string(),
        label: label.to_string(),
        frame_count: frames.len() as u64,
        first_frame,
        last_frame,
        missing_frames,
        missing_frame_count,
        total_bytes,
        width,
        height,
        channels: None,
    })
}

fn summarize_states(
    path: &Path,
    cancelled: &AtomicBool,
) -> AppResult<(u64, Option<String>, Option<String>)> {
    if !is_regular_file(path) {
        return Ok((0, None, None));
    }
    let snapshot = crate::state_snapshot::read(path, cancelled)?;
    Ok((
        snapshot.rows,
        snapshot.first_time.clone(),
        snapshot.last_time.clone(),
    ))
}

fn read_states(path: &Path, cancelled: &AtomicBool) -> AppResult<Vec<StateRecord>> {
    if !is_regular_file(path) {
        return Ok(Vec::new());
    }
    Ok(crate::state_snapshot::read(path, cancelled)?
        .states
        .iter()
        .cloned()
        .map(StateRecord::from)
        .collect())
}

pub fn collect_stream_files(
    root: &Path,
    stream_name: &str,
    cancelled: &AtomicBool,
) -> AppResult<StreamFiles> {
    let stream_root = root.join(stream_name);
    if !is_regular_directory(&stream_root) {
        return Ok(StreamFiles {
            frames: Vec::new(),
            invalid_names: Vec::new(),
            duplicate_ids: Vec::new(),
        });
    }

    let mut frames = Vec::new();
    let mut invalid_names = Vec::new();
    for entry in fs::read_dir(stream_root)? {
        check_cancelled(cancelled)?;
        let entry = entry?;
        if !entry.file_type()?.is_file() {
            continue;
        }
        if is_platform_metadata_file_name(&entry.file_name()) {
            continue;
        }
        let path = entry.path();
        if !path
            .extension()
            .and_then(|value| value.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("jpg"))
        {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|value| value.to_str()) else {
            invalid_names.push(entry.file_name().to_string_lossy().into_owned());
            continue;
        };
        match stem.parse::<u64>() {
            Ok(frame_id) => frames.push((frame_id, path)),
            Err(_) => invalid_names.push(entry.file_name().to_string_lossy().into_owned()),
        }
    }
    Ok(finish_stream_files(frames, invalid_names))
}

fn finish_stream_files(
    mut frames: Vec<(u64, PathBuf)>,
    mut invalid_names: Vec<String>,
) -> StreamFiles {
    frames.sort_by(|left, right| {
        left.0
            .cmp(&right.0)
            .then_with(|| left.1.as_os_str().cmp(right.1.as_os_str()))
    });
    invalid_names.sort();
    let mut duplicate_ids = frames
        .windows(2)
        .filter_map(|pair| (pair[0].0 == pair[1].0).then_some(pair[0].0))
        .collect::<Vec<_>>();
    duplicate_ids.dedup();
    StreamFiles {
        frames,
        invalid_names,
        duplicate_ids,
    }
}

fn is_platform_metadata_file_name(name: &OsStr) -> bool {
    name == OsStr::new(".DS_Store") || name.to_str().is_some_and(|name| name.starts_with("._"))
}

pub fn is_regular_file(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|metadata| metadata.file_type().is_file())
        .unwrap_or(false)
}

pub(crate) fn is_regular_directory(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|metadata| metadata.file_type().is_dir())
        .unwrap_or(false)
}

fn check_cancelled(cancelled: &AtomicBool) -> AppResult<()> {
    if cancelled.load(Ordering::Relaxed) {
        Err(AppError::Cancelled)
    } else {
        Ok(())
    }
}

pub fn emit_progress_for_operation(
    app: Option<&AppHandle>,
    operation_id: u64,
    payload: ProgressPayload,
) {
    if let Some(app) = app {
        let _ = app.emit(
            "task-progress",
            TaskProgressEvent {
                progress: payload,
                operation_id,
            },
        );
    }
}

pub fn emit_progress(app: Option<&AppHandle>, payload: ProgressPayload) {
    if let Some(operation_id) = PROGRESS_OPERATION_ID.with(Cell::get) {
        emit_progress_for_operation(app, operation_id, payload);
    }
}

#[cfg(test)]
mod tests {
    use super::{
        collect_files, collect_stream_files, load_episode, load_episode_preview,
        load_episode_with_index, mp4_stream_last_timeline_frame, read_frame, read_frame_with_index,
        read_mp4_preview_batch, scan_episode, scan_episode_index, scan_source_catalog,
        split_mjpeg_frames, video_source,
    };
    use super::{episode_fingerprint, read_states};
    use std::fs::{self, File};
    use std::path::PathBuf;
    use std::sync::atomic::AtomicBool;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn indexed_catalog_checks_directory_membership_and_selected_recording() {
        let root = test_output("indexed-catalog");
        fs::create_dir_all(root.join("reviewed/cam0")).unwrap();
        fs::create_dir_all(root.join("selected/cam0")).unwrap();
        let cancel = AtomicBool::new(false);
        let hint = super::CatalogHint {
            selected: "selected".into(),
            siblings: vec!["selected".into(), "reviewed".into()],
        };
        assert_eq!(
            super::indexed_episode_roots(&root, &hint, &cancel).unwrap(),
            Some(vec![root.join("reviewed"), root.join("selected")])
        );
        fs::create_dir(root.join("new")).unwrap();
        assert!(super::indexed_episode_roots(&root, &hint, &cancel)
            .unwrap()
            .is_none());
        fs::remove_dir(root.join("new")).unwrap();
        fs::remove_dir(root.join("selected/cam0")).unwrap();
        assert!(super::indexed_episode_roots(&root, &hint, &cancel)
            .unwrap()
            .is_none());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn network_catalog_keeps_nested_recordings_and_skips_media_subtrees() {
        let root = test_output("network-catalog");
        for i in 0..40 {
            let recording = root.join(format!("batch/recording-{i:02}"));
            fs::create_dir_all(recording.join("cam0")).unwrap();
            fs::write(recording.join("cam0/session.json"), "").unwrap();
        }
        fs::create_dir_all(root.join(".ignored/cam0")).unwrap();
        let cancel = AtomicBool::new(false);
        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(8)
            .build()
            .unwrap();
        let sequential = super::discover_episode_roots(&root, &cancel, None, None).unwrap();
        let parallel = super::discover_episode_roots(&root, &cancel, Some(&pool), None).unwrap();
        assert_eq!(parallel.len(), 40);
        assert_eq!(parallel, sequential);
        cancel.store(true, std::sync::atomic::Ordering::Relaxed);
        assert!(matches!(
            super::discover_episode_roots(&root, &cancel, Some(&pool), None),
            Err(crate::error::AppError::Cancelled)
        ));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn long_recording_preview_is_bounded_but_full_load_preserves_middle_errors() {
        use std::io::{Seek, SeekFrom, Write};
        let root = std::env::temp_dir().join(format!(
            "delta-bounded-preview-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(root.join(".session_meta")).unwrap();
        fs::write(root.join(".session_meta/manifest.json"), r#"{"storage_format":"h264-split-mp4-v1","streams":{"cam0":{"fps":30,"frame_count":1000,"segments":[]}}}"#).unwrap();
        let path = root.join("states.jsonl");
        let mut file = fs::File::create(&path).unwrap();
        file.write_all(b"{\"batch_id\":0,\"capture_time_ns\":1000000000}\n")
            .unwrap();
        file.seek(SeekFrom::Start(9 * 1024 * 1024)).unwrap();
        file.write_all(b"\n{\"batch_id\":999,\"capture_time_ns\":34300000000}\n")
            .unwrap();
        drop(file);
        let cancelled = AtomicBool::new(false);
        let preview = super::load_episode_preview(&root, None, &cancelled).unwrap();
        assert!(preview.states_partial);
        assert_eq!(preview.states.len(), 2);
        assert_eq!(preview.states.last().unwrap().frame_id, 999);
        let report = crate::validation::validate_episode(&root, None, &cancelled).unwrap();
        assert!(report
            .issues
            .iter()
            .any(|issue| issue.code == "INVALID_STATE_JSON"));
        let full = super::load_episode(&root, None, &cancelled).unwrap();
        assert!(!full.states_partial);
        assert_eq!(full.states.len(), 2);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn diagnoses_manifest_media_and_recovery_leftovers_without_mutation() {
        let root = test_output("media-diagnostics");
        fs::create_dir_all(root.join("cam0")).unwrap();
        let manifest = serde_json::json!({"storage_format":"h264-split-mp4-v1","streams":{"cam0":{"fps":30,"frame_count":10,"segments":[{"path":"cam0/clip.mp4","size":64}]}}});
        fs::write(root.join("manifest.json"), manifest.to_string()).unwrap();
        let diagnose = || {
            super::diagnose_video_failure(&root, "cam0", 0)
                .unwrap()
                .unwrap()
        };
        assert!(diagnose().starts_with("VIDEO_FILE_MISSING:"));
        let truncated = b"\0\0\0\x40mdatpayload";
        fs::write(root.join("cam0/clip.mp4"), truncated).unwrap();
        assert!(diagnose().starts_with("VIDEO_FILE_DAMAGED:"));
        fs::write(
            root.join("manifest.json"),
            r#"{"storage_format":"jpeg-stream-v1","streams":{}}"#,
        )
        .unwrap();
        assert!(diagnose().starts_with("VIDEO_FILE_DAMAGED:"));
        assert_eq!(fs::read(root.join("cam0/clip.mp4")).unwrap(), truncated);
        assert!(super::diagnose_video_failure(&root, "../cam0", 0).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn maps_mp4_source_counts_to_the_shared_timeline_end() {
        assert_eq!(
            mp4_stream_last_timeline_frame(0, 60.0, 30.0, 527),
            Some(1053)
        );
        assert_eq!(
            mp4_stream_last_timeline_frame(0, 60.0, 15.0, 263),
            Some(1051)
        );
        assert_eq!(
            mp4_stream_last_timeline_frame(10_000, 30.0, 30.0, 527),
            Some(10_526)
        );
        assert_eq!(mp4_stream_last_timeline_frame(0, 60.0, 60.0, 0), None);
    }

    #[test]
    fn nested_recording_manifest_loads_all_streams_without_treating_mp4_as_empty_jpeg() {
        let root = test_output("nested-mp4");
        fs::create_dir_all(root.join(".session_meta")).unwrap();
        let mut streams = serde_json::Map::new();
        for name in crate::model::STREAM_NAMES {
            let slow = name == "cam1" || name == "cam2";
            fs::create_dir_all(root.join(name)).unwrap();
            fs::write(
                root.join(name).join(format!("{name}-00000.mp4")),
                b"fixture media",
            )
            .unwrap();
            streams.insert(name.into(), serde_json::json!({"fps":if slow {15} else {30},"frame_count":if slow {3} else {7},"width":320,"height":180,"segments":[{"path":format!("{name}/{name}-00000.mp4")}]}));
        }
        fs::write(root.join(".session_meta/manifest.json"), serde_json::to_vec(&serde_json::json!({"storage_format":"h264-split-mp4-v1","segment_seconds":300,"streams":streams})).unwrap()).unwrap();
        let states = (0..8).map(|batch| serde_json::json!({"batch_id":batch,"capture_time_ns":1_000_000_000_i64+batch*33_333_333,"pose":null,"availability":{"cam0":batch>0,"cam1":batch>0&&batch%2==0,"cam2":batch>0&&batch%2==0,"t265_left":batch>0,"t265_right":batch>0}}).to_string()).collect::<Vec<_>>().join("\n");
        fs::write(root.join("states.jsonl"), states).unwrap();
        let cancelled = AtomicBool::new(false);
        let before = episode_fingerprint(&root, &cancelled).unwrap();
        let preview = load_episode_preview(&root, None, &cancelled).unwrap();
        let loaded = load_episode(&root, None, &cancelled).unwrap();
        assert_eq!(loaded.states.len(), 8);
        for (index, stream) in loaded.summary.streams.iter().enumerate() {
            assert!(stream.frame_count > 0);
            assert_eq!(
                preview.summary.streams[index].frame_count,
                stream.frame_count
            );
            assert_eq!(
                stream.first_frame,
                Some(if index == 1 || index == 2 { 2 } else { 1 })
            );
            assert_eq!(stream.last_frame, Some(7));
        }
        assert!(super::is_mp4_episode(&root));
        let report = crate::validation::validate_episode(&root, None, &cancelled).unwrap();
        assert!(report
            .issues
            .iter()
            .all(|issue| issue.code != "EMPTY_STREAM" && issue.code != "COUNT_MISMATCH"));
        assert!(!root.join("manifest.json").exists());
        assert_eq!(episode_fingerprint(&root, &cancelled).unwrap(), before);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    #[ignore = "requires an explicitly selected NAS recording; reads source only"]
    fn loads_selected_nested_mp4_recording_and_decodes_each_camera() {
        let root = PathBuf::from(std::env::var_os("DOHC_NESTED_MP4_SAMPLE_ROOT").unwrap());
        let cancelled = AtomicBool::new(false);
        let before = episode_fingerprint(&root, &cancelled).unwrap();
        let data = load_episode(&root, None, &cancelled).unwrap();
        let report = crate::validation::validate_episode(&root, None, &cancelled).unwrap();
        assert!(report
            .issues
            .iter()
            .all(|issue| issue.code != "EMPTY_STREAM"));
        assert_eq!(data.summary.streams.len(), 5);
        let mut videos = std::collections::BTreeMap::new();
        for stream in &data.summary.streams {
            assert!(stream.frame_count > 0);
            let source = video_source(&root, &stream.name, None).unwrap();
            for frame in [stream.first_frame.unwrap(), stream.last_frame.unwrap()] {
                let (_, bytes) = read_frame(&root, &stream.name, frame, None).unwrap();
                assert!(image::load_from_memory(&bytes).is_ok());
            }
            println!(
                "{}: {} frames, timeline {:?}..{:?}, {} fps",
                stream.name,
                stream.frame_count,
                stream.first_frame,
                stream.last_frame,
                source.media_fps
            );
            videos.insert(stream.name.clone(), source);
        }
        if let Some(path) = std::env::var_os("DOHC_NESTED_MP4_EVIDENCE") {
            fs::write(
                path,
                serde_json::to_vec(
                    &serde_json::json!({"data":data,"report":report,"videos":videos}),
                )
                .unwrap(),
            )
            .unwrap();
        }
        assert_eq!(episode_fingerprint(&root, &cancelled).unwrap(), before);
    }

    #[test]
    fn splits_concatenated_mjpeg_preview_frames() {
        let bytes = [
            0xff, 0xd8, 1, 2, 0xff, 0xd9, 0xff, 0xd8, 3, 4, 5, 0xff, 0xd9,
        ];
        let frames = split_mjpeg_frames(&bytes, 2).unwrap();
        assert_eq!(frames[0].as_slice(), &[0xff, 0xd8, 1, 2, 0xff, 0xd9]);
        assert_eq!(frames[1].as_slice(), &[0xff, 0xd8, 3, 4, 5, 0xff, 0xd9]);
        assert!(split_mjpeg_frames(&bytes, 3).is_err());
    }

    #[test]
    fn loads_valid_states_around_a_corrupt_line() {
        let path = test_output("states");
        fs::write(
            &path,
            concat!(
                "{\"frame_id\":0,\"capture_time_ns\":1,\"position\":[0,0,0],",
                "\"velocity\":[0,0,0],\"quaternion\":[0,0,0,1],\"euler\":[0,0,0],",
                "\"omega\":[0,0,0],\"confidence\":1}\n",
                "not json\n",
                "{\"frame_id\":2,\"capture_time_ns\":3,\"position\":[0,0,0],",
                "\"velocity\":[0,0,0],\"quaternion\":[0,0,0,1],\"euler\":[0,0,0],",
                "\"omega\":[0,0,0],\"confidence\":1}\n"
            ),
        )
        .unwrap();

        let states = read_states(&path, &AtomicBool::new(false)).unwrap();
        assert_eq!(states.len(), 2);
        assert_eq!(states[0].frame_id, 0);
        assert_eq!(states[1].frame_id, 2);

        fs::remove_file(path).unwrap();
    }

    #[test]
    fn fingerprint_changes_when_episode_files_change() {
        let root = test_output("fingerprint");
        fs::create_dir(&root).unwrap();
        let path = root.join("states.jsonl");
        fs::write(&path, b"one").unwrap();
        let cancelled = AtomicBool::new(false);
        let before = episode_fingerprint(&root, &cancelled).unwrap();
        fs::write(path, b"different length").unwrap();
        let after = episode_fingerprint(&root, &cancelled).unwrap();
        assert_ne!(before, after);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn optional_cameras_load_jpeg_and_mp4_without_changing_legacy_streams() {
        use super::jpeg_stream_directory;
        use std::collections::BTreeMap;
        const OPTIONAL_STREAM_NAMES: [&str; 2] = ["extension_left", "extension_right"];
        let root = test_output("optional-cameras");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("states.jsonl"), "").unwrap();
        let cancelled = AtomicBool::new(false);
        assert_eq!(
            load_episode_preview(&root, None, &cancelled)
                .unwrap()
                .summary
                .streams
                .len(),
            5
        );
        for (index, name) in OPTIONAL_STREAM_NAMES.into_iter().enumerate() {
            fs::create_dir(root.join(name)).unwrap();
            image::RgbImage::from_pixel(8 + index as u32 * 2, 6, image::Rgb([100, 150, 200]))
                .save(root.join(name).join("0.jpg"))
                .unwrap();
        }
        let preview = load_episode_preview(&root, None, &cancelled).unwrap();
        let index = scan_episode_index(&root, None, &cancelled).unwrap();
        assert_eq!(preview.summary.streams.len(), 7);
        assert_eq!(index.summary.streams.len(), 7);
        for (stream_index, name) in OPTIONAL_STREAM_NAMES.into_iter().enumerate() {
            let summary = index
                .summary
                .streams
                .iter()
                .find(|stream| stream.name == name)
                .unwrap();
            assert_eq!(summary.frame_count, 1);
            let width = 8 + stream_index as u32 * 2;
            assert_eq!(summary.label, name);
            assert_eq!(summary.width, Some(width));
            assert_eq!(summary.height, Some(6));
            let (_, bytes) = read_frame_with_index(&root, name, 0, Some(&index), None).unwrap();
            assert_eq!(image::load_from_memory(&bytes).unwrap().width(), width);
            assert!(jpeg_stream_directory(&root, name).unwrap().is_some());
            fs::remove_file(root.join(name).join("0.jpg")).unwrap();
            fs::write(root.join(name).join("video.mp4"), b"placeholder").unwrap();
        }
        fs::create_dir(root.join(".session_meta")).unwrap();
        let streams = OPTIONAL_STREAM_NAMES
            .into_iter()
            .map(|name| {
                (
                    name,
                    serde_json::json!({
                        "fps":30, "frame_count":30, "width":1280, "height":720,
                        "segments":[{"path":format!("{name}/video.mp4"),"size":11}], "size":11
                    }),
                )
            })
            .collect::<BTreeMap<_, _>>();
        fs::write(
            root.join(".session_meta/manifest.json"),
            serde_json::to_vec(&serde_json::json!({
                "storage_format":"h264-split-mp4-v1", "segment_seconds":1, "streams":streams
            }))
            .unwrap(),
        )
        .unwrap();
        let index = scan_episode_index(&root, None, &cancelled).unwrap();
        for name in OPTIONAL_STREAM_NAMES {
            assert_eq!(
                index
                    .summary
                    .streams
                    .iter()
                    .find(|stream| stream.name == name)
                    .unwrap()
                    .frame_count,
                30
            );
            assert_eq!(
                video_source(&root, name, None).unwrap().paths,
                vec![root
                    .join(name)
                    .join("video.mp4")
                    .canonicalize()
                    .unwrap()
                    .display()
                    .to_string()]
            );
            let summary = index
                .summary
                .streams
                .iter()
                .find(|stream| stream.name == name)
                .unwrap();
            assert_eq!((summary.width, summary.height), (Some(1280), Some(720)));
            assert!(jpeg_stream_directory(&root, name).unwrap().is_none());
        }
        assert!(read_frame(&root, "../cam3", 0, None).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn catalog_and_preview_avoid_deep_episode_metadata() {
        let source = test_output("catalog-preview");
        let episode = source.join("episode-a");
        fs::create_dir_all(episode.join("cam0")).unwrap();
        fs::write(
            episode.join("states.jsonl"),
            concat!(
                "{\"frame_id\":0,\"capture_time_ns\":1,\"position\":[0,0,0],",
                "\"velocity\":[0,0,0],\"quaternion\":[0,0,0,1],\"euler\":[0,0,0],",
                "\"omega\":[0,0,0],\"confidence\":1}\n"
            ),
        )
        .unwrap();
        fs::write(episode.join("cam0/0.jpg"), b"preview does not decode JPEG").unwrap();
        let cancelled = AtomicBool::new(false);

        let catalog = scan_source_catalog(&source, None, &cancelled).unwrap();
        assert_eq!(catalog.episodes.len(), 1);
        assert!(!catalog.episodes[0].indexed);
        assert_eq!(catalog.episodes[0].total_files, 0);
        assert_eq!(catalog.episodes[0].state_count, 0);
        assert_eq!(catalog.episodes[0].streams.len(), 5);
        assert!(
            !catalog.volume.capacity_known,
            "read-only discovery never needs capacity"
        );

        let preview = load_episode_preview(&episode, None, &cancelled).unwrap();
        assert!(!preview.summary.indexed);
        assert_eq!(preview.states.len(), 1);
        assert_eq!(preview.summary.streams[0].frame_count, 1);
        assert_eq!(preview.summary.streams[0].width, None);

        fs::remove_dir_all(source).unwrap();
    }

    #[test]
    fn loads_hybrid_mp4_and_nested_segment_fixture_from_the_record_root() {
        let root = test_output("hybrid-record-root");
        fs::create_dir_all(root.join("cam0")).unwrap();
        fs::create_dir_all(root.join("t265/segments")).unwrap();
        fs::write(root.join("cam0/cam0-00000.mp4"), b"test mp4 placeholder").unwrap();
        fs::write(
            root.join("manifest.json"),
            serde_json::to_vec(&serde_json::json!({
                "storage_format": "hybrid-h264-jpeg-segment-v1",
                "batch_count": 1,
                "streams": {
                    "cam0": {
                        "fps": 30,
                        "frame_count": 1,
                        "segments": [{"path": "cam0/cam0-00000.mp4", "size": 20}],
                        "size": 20
                    },
                    "cam1": {"fps": 15, "frame_count": 0, "segments": [], "size": 0},
                    "cam2": {"fps": 15, "frame_count": 0, "segments": [], "size": 0}
                }
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            root.join("t265/manifest.json"),
            br#"{"storage_format":"jpeg-segment-v1","segments":[{"first_batch_id":1}]}"#,
        )
        .unwrap();
        crate::segment_bin::write_test_segment(&root.join("t265/segments/segment-000000.bin"), 1);

        let cancelled = AtomicBool::new(false);
        let index = scan_episode_index(&root, None, &cancelled).unwrap();
        assert!(index.segment.is_some());
        assert_eq!(index.summary.state_count, 1);
        assert_eq!(index.summary.streams[0].frame_count, 1);
        assert_eq!(index.summary.streams[0].first_frame, Some(1));
        assert_eq!(index.summary.streams[3].frame_count, 1);
        let data = load_episode_with_index(&root, &index, &cancelled).unwrap();
        assert_eq!(data.states[0].frame_id, 1);
        let video = video_source(&root, "cam0", None).unwrap();
        assert_eq!(video.start_frame, 1);
        assert_eq!(video.paths.len(), 1);
        let (_, bytes) = read_frame_with_index(&root, "t265_left", 1, Some(&index), None).unwrap();
        let image = image::load_from_memory(&bytes).unwrap();
        assert_eq!((image.width(), image.height()), (1, 1));
        let report =
            crate::validation::validate_episode_with_index(&root, &index, None, &cancelled)
                .unwrap();
        assert!(report
            .issues
            .iter()
            .all(|issue| issue.severity != crate::model::Severity::Error));

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn ignores_macos_metadata_in_stats_streams_and_fingerprint() {
        let root = test_output("macos-metadata");
        let stream = root.join("cam0");
        fs::create_dir_all(&stream).unwrap();
        fs::write(root.join("states.jsonl"), b"state\n").unwrap();
        fs::write(stream.join("0.jpg"), b"frame").unwrap();
        let cancelled = AtomicBool::new(false);

        let fingerprint_before = episode_fingerprint(&root, &cancelled).unwrap();
        fs::write(root.join(".DS_Store"), b"finder metadata").unwrap();
        fs::write(root.join("._states.jsonl"), b"appledouble state metadata").unwrap();
        fs::write(stream.join("._0.jpg"), b"appledouble image metadata").unwrap();

        let files = collect_files(&root, &cancelled).unwrap();
        assert_eq!(files, vec![stream.join("0.jpg"), root.join("states.jsonl")]);
        let stream_files = collect_stream_files(&root, "cam0", &cancelled).unwrap();
        assert_eq!(stream_files.frames.len(), 1);
        assert!(stream_files.invalid_names.is_empty());
        let summary = scan_episode(&root, None, &cancelled).unwrap();
        assert_eq!(summary.total_files, 2);
        assert_eq!(summary.total_bytes, 11);
        assert_eq!(summary.streams[0].frame_count, 1);
        assert_eq!(
            episode_fingerprint(&root, &cancelled).unwrap(),
            fingerprint_before
        );

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn description_metadata_is_importable_but_does_not_change_capture_fingerprint() {
        let root = test_output("description-metadata");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("states.jsonl"), b"state\n").unwrap();
        let cancelled = AtomicBool::new(false);
        let fingerprint_before = episode_fingerprint(&root, &cancelled).unwrap();

        fs::write(
            root.join("description.json"),
            b"{\"formatVersion\":1,\"description\":\"test\"}\n",
        )
        .unwrap();
        fs::write(root.join(".description.json.partial-stale"), b"partial").unwrap();

        let files = collect_files(&root, &cancelled).unwrap();
        assert_eq!(
            files,
            vec![root.join("description.json"), root.join("states.jsonl")]
        );
        let summary = scan_episode(&root, None, &cancelled).unwrap();
        assert_eq!(summary.total_files, 1);
        assert_eq!(summary.total_bytes, 6);
        assert_eq!(
            episode_fingerprint(&root, &cancelled).unwrap(),
            fingerprint_before
        );

        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn scan_does_not_follow_file_or_stream_symlinks() {
        use std::os::unix::fs::symlink;

        let root = test_output("symlinks");
        let outside = test_output("symlinks-outside");
        fs::create_dir_all(root.join("cam0")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(root.join("states.jsonl"), b"\n").unwrap();
        fs::write(outside.join("0.jpg"), b"external").unwrap();
        symlink(outside.join("0.jpg"), root.join("cam0/0.jpg")).unwrap();
        symlink(&outside, root.join("cam1")).unwrap();
        let cancelled = AtomicBool::new(false);

        let files = collect_files(&root, &cancelled).unwrap();
        assert_eq!(files.len(), 1);
        let summary = scan_episode(&root, None, &cancelled).unwrap();
        assert_eq!(summary.streams[0].frame_count, 0);
        assert_eq!(summary.streams[1].frame_count, 0);

        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(outside).unwrap();
    }

    #[test]
    #[ignore = "requires a private h264-split-mp4-v1 episode and FFmpeg"]
    fn loads_private_mp4_episode_and_decodes_a_synchronized_frame() {
        let root = PathBuf::from(
            std::env::var_os("DOHC_MP4_SAMPLE_ROOT")
                .expect("DOHC_MP4_SAMPLE_ROOT must point to the mounted episode"),
        );
        let cancelled = AtomicBool::new(false);
        let catalog = scan_source_catalog(root.parent().unwrap(), None, &cancelled).unwrap();
        assert!(catalog
            .episodes
            .iter()
            .any(|episode| episode.root == root.display().to_string()));
        assert!(catalog
            .episodes
            .iter()
            .all(|episode| !episode.name.starts_with('.')));
        let data = load_episode(&root, None, &cancelled).unwrap();
        assert_eq!(data.states.len(), 1055);
        assert_eq!(data.summary.streams[0].frame_count, 527);
        assert_eq!(data.summary.streams[0].last_frame, Some(1053));
        assert_eq!(data.summary.streams[1].last_frame, Some(1051));
        assert_eq!(data.summary.streams[2].last_frame, Some(1051));
        assert_eq!(data.summary.streams[3].frame_count, 1054);
        assert_eq!(data.summary.streams[3].last_frame, Some(1053));
        let native_video = video_source(&root, "cam0", None).unwrap();
        assert_eq!(native_video.paths.len(), 1);
        assert_eq!(native_video.fps, 30.0);
        let (mime, bytes) = read_frame(&root, "cam0", 60, None).unwrap();
        assert_eq!(mime, "image/jpeg");
        let image = image::load_from_memory(&bytes).unwrap();
        assert_eq!((image.width(), image.height()), (3840, 2160));
        let preview = read_mp4_preview_batch(&root, "cam0", 60, None).unwrap();
        assert_eq!(preview.len(), 240);
        assert_eq!(preview.first().unwrap().0, 60);
        assert_eq!(preview.last().unwrap().0, 299);
        let preview_image = image::load_from_memory(preview.first().unwrap().1.as_slice()).unwrap();
        assert_eq!(preview_image.width(), 1280);
        let report = crate::validation::validate_episode(&root, None, &cancelled).unwrap();
        assert!(report
            .issues
            .iter()
            .all(|issue| issue.code != "COUNT_MISMATCH"));
    }

    #[test]
    #[ignore = "requires a private jpeg-segment-v1 folder"]
    fn loads_private_segment_folder_as_one_continuous_episode() {
        let root = PathBuf::from(
            std::env::var_os("DOHC_SEGMENT_SAMPLE_ROOT")
                .expect("DOHC_SEGMENT_SAMPLE_ROOT must point to the mounted segments folder"),
        );
        let cancelled = AtomicBool::new(false);
        let catalog = scan_source_catalog(&root, None, &cancelled).unwrap();
        assert_eq!(catalog.episodes.len(), 1);
        assert_eq!(catalog.episodes[0].root, root.display().to_string());

        let index = scan_episode_index(&root, None, &cancelled).unwrap();
        assert_eq!(index.summary.total_files, 6);
        assert_eq!(index.summary.total_bytes, 1_385_226_321);
        assert_eq!(index.summary.state_count, 10_229);
        assert_eq!(
            index.summary.start_time_ns.as_deref(),
            Some("1787292420820316679")
        );
        assert_eq!(
            index.summary.end_time_ns.as_deref(),
            Some("1787292761793255497")
        );
        assert_eq!(index.summary.streams[3].frame_count, 10_229);
        assert_eq!(index.summary.streams[4].frame_count, 10_229);
        assert_eq!(index.summary.streams[3].first_frame, Some(1));
        assert_eq!(index.summary.streams[3].last_frame, Some(10_229));
        assert_eq!(
            (
                index.summary.streams[3].width,
                index.summary.streams[3].height
            ),
            (Some(848), Some(800))
        );

        let data = load_episode_with_index(&root, &index, &cancelled).unwrap();
        assert_eq!(data.states.len(), 10_229);
        assert_eq!(data.states.first().unwrap().frame_id, 1);
        assert_eq!(data.states.last().unwrap().frame_id, 10_229);
        for frame_id in [1, 10_229] {
            let (_, bytes) =
                read_frame_with_index(&root, "t265_left", frame_id, Some(&index), None).unwrap();
            let image = image::load_from_memory(&bytes).unwrap();
            assert_eq!((image.width(), image.height()), (848, 800));
        }

        let report =
            crate::validation::validate_episode_with_index(&root, &index, None, &cancelled)
                .unwrap();
        assert_eq!(report.parsed_state_count, 10_229);
        assert!(report.streams[..3]
            .iter()
            .all(|stream| stream.checked_frames == 0));
        assert_eq!(
            report
                .streams
                .iter()
                .find(|stream| stream.name == "t265_left")
                .unwrap()
                .checked_frames,
            5
        );
        assert!(report
            .issues
            .iter()
            .all(|issue| issue.severity != crate::model::Severity::Error));
    }

    #[test]
    #[ignore = "requires the private dated recording batch"]
    fn loads_private_dated_hybrid_recordings_from_their_top_level_folders() {
        let batch_root = PathBuf::from(
            std::env::var_os("DOHC_DATED_BATCH_ROOT")
                .expect("DOHC_DATED_BATCH_ROOT must point to the mounted recording batch"),
        );
        let cancelled = AtomicBool::new(false);
        let catalog = scan_source_catalog(&batch_root, None, &cancelled).unwrap();
        assert_eq!(catalog.episodes.len(), 19);
        assert!(catalog
            .episodes
            .iter()
            .all(|episode| episode.name.starts_with("2026")));

        let mut hybrid_count = 0;
        let mut incomplete_count = 0;
        let mut legacy_mp4_count = 0;
        for episode in &catalog.episodes {
            let manifest: serde_json::Value = serde_json::from_reader(
                File::open(PathBuf::from(&episode.root).join("manifest.json")).unwrap(),
            )
            .unwrap();
            match manifest
                .get("storage_format")
                .and_then(|value| value.as_str())
                .unwrap_or_default()
            {
                "hybrid-h264-jpeg-segment-v1" => {
                    hybrid_count += 1;
                    let root = PathBuf::from(&episode.root);
                    let index = scan_episode_index(&root, None, &cancelled).unwrap();
                    assert!(index.segment.is_some(), "{}", episode.name);
                    assert!(index.summary.state_count > 0, "{}", episode.name);
                    assert!(index.summary.streams[0].frame_count > 0, "{}", episode.name);
                    assert!(index.summary.streams[3].frame_count > 0, "{}", episode.name);
                    assert!(index.summary.streams[4].frame_count > 0, "{}", episode.name);
                    let first_frame = index.summary.streams[3].first_frame.unwrap();
                    let last_frame = index.summary.streams[3].last_frame.unwrap();
                    assert_eq!(index.summary.streams[0].first_frame, Some(first_frame));
                    let video = video_source(&root, "cam0", None).unwrap();
                    assert_eq!(video.start_frame, first_frame);
                    assert!(!video.paths.is_empty());
                    for frame_id in [first_frame, last_frame] {
                        let (_, bytes) =
                            read_frame_with_index(&root, "t265_left", frame_id, Some(&index), None)
                                .unwrap();
                        image::load_from_memory(&bytes).unwrap();
                    }
                    let report = crate::validation::validate_episode_with_index(
                        &root, &index, None, &cancelled,
                    )
                    .unwrap();
                    assert!(
                        report
                            .issues
                            .iter()
                            .all(|issue| issue.severity != crate::model::Severity::Error),
                        "{}: {:?}",
                        episode.name,
                        report.issues
                    );
                }
                "jpeg-stream-v1" => {
                    incomplete_count += 1;
                    let root = PathBuf::from(&episode.root);
                    let report =
                        crate::validation::validate_episode(&root, None, &cancelled).unwrap();
                    assert_eq!(report.status, "error");
                }
                "h264-split-mp4-v1" => legacy_mp4_count += 1,
                format => panic!("unexpected storage format {format}"),
            }
        }
        assert_eq!(hybrid_count, 15);
        assert_eq!(incomplete_count, 3);
        assert_eq!(legacy_mp4_count, 1);
    }

    fn test_output(label: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("dohc-viewer-{label}-{nonce}"))
    }
}
