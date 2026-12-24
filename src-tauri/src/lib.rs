#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod adaptive_preview;
mod annotations;
mod assigned_source;
mod batch_rename;
mod cloud_qc;
mod d1;
mod d1_device;
pub mod d1_link;
mod d1_logs;
mod d1_ota;
mod d1_ota_log;
mod d1_page;
#[cfg(test)]
mod d1_service_test;
mod d1_services;
mod d1_ssh;
mod d1_wifi;
mod dataset_layout;
mod episode_metadata;
mod error;
mod export;
mod identity;
mod importer;
mod machine_annotation;
mod machine_review;
mod media_diagnostics;
mod media_origins;
mod media_stream_server;
mod model;
mod mp4_clock;
mod mp4_preview_cache;
mod operation_history;
mod outbound_cache;
mod outbound_clip;
mod outbound_media;
mod outbound_review;
mod playback_cache;
mod recording_timing;
mod review_catalog;
mod review_outbox;
mod segment_bin;
mod skeleton;
mod skeleton_library;
mod source;
mod source_index_cache;
mod source_path_probe;
mod source_review_queue;
mod source_writeback;
mod state_snapshot;
mod storage;
pub mod stress;
mod supervision;
mod supervision_report;
mod task_center;
mod task_index;
mod text_quality;
mod updater;
mod user_center;
mod validation;
mod validation_cache;
mod video_recovery;
mod workspace_mode;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use error::AppError;
use identity::AuthState;
use media_stream_server::MediaStreamServer;
use model::{
    AnnotatedEpisodeSummary, AnnotationAuditRequest, AppUpdateInfo, AssignmentPlan,
    AssignmentTransferResult, AuthStatus, BatchAccountInput, BatchExportCommandRequest,
    BatchExportResult, CreateTaskRequest, EpisodeAnnotation, EpisodeData, EpisodeValidationResult,
    ExportCommandRequest, ExportResult, FramePayload, ImportPreflight, ImportResult, LoginRequest,
    OperationErrorRecord, PartialImport, ProgressPayload, QualityReview, QualityReviewRequest,
    RecordOperationErrorRequest, RegisterRequest, ReportExportResult, SaveAnnotationRequest,
    ScanResult, SupervisionAccount, SupervisionAnnotationCatalog, SupervisionDashboardData,
    SupervisionReportExportResult, SupervisionTaskCatalog, SupervisionTaskDetail, TaskDefinition,
    UpdateDisplayNameRequest, UserCenterStatus, UserIdentity, VideoSource, WorkspaceMode,
};
use mp4_preview_cache::Mp4PreviewCache;
use source_index_cache::SourceIndexCache;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;
use validation_cache::ValidationCache;

#[derive(Clone)]
pub struct TaskControl {
    active: Arc<Mutex<Option<ActiveTask>>>,
}

struct ActiveTask {
    operation_id: u64,
    cancelled: Arc<AtomicBool>,
    download_pause: Option<tokio::sync::watch::Sender<bool>>,
}

impl Default for TaskControl {
    fn default() -> Self {
        Self {
            active: Arc::new(Mutex::new(None)),
        }
    }
}

impl TaskControl {
    fn start(&self, operation_id: u64) -> Result<TaskGuard, String> {
        self.start_task(operation_id, None)
    }

    fn start_task(
        &self,
        operation_id: u64,
        download_pause: Option<tokio::sync::watch::Sender<bool>>,
    ) -> Result<TaskGuard, String> {
        if operation_id == 0 {
            return Err("操作标识无效".to_string());
        }
        let mut active = self
            .active
            .lock()
            .map_err(|_| "任务控制状态不可用，请重试".to_string())?;
        if active.is_some() {
            return Err("已有任务正在运行，请先等待或取消当前任务".to_string());
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        *active = Some(ActiveTask {
            operation_id,
            cancelled: cancelled.clone(),
            download_pause,
        });
        Ok(TaskGuard {
            active: self.active.clone(),
            operation_id,
            cancelled,
        })
    }

    fn pause_download(&self, operation_id: u64, paused: bool) -> bool {
        let Ok(active) = self.active.lock() else {
            return false;
        };
        active.as_ref().is_some_and(|task| {
            task.operation_id == operation_id
                && !task.cancelled.load(Ordering::Acquire)
                && task
                    .download_pause
                    .as_ref()
                    .is_some_and(|pause| pause.send(paused).is_ok())
        })
    }

    fn cancel(&self, operation_id: u64) -> bool {
        let Ok(active) = self.active.lock() else {
            return false;
        };
        let Some(active) = active.as_ref() else {
            return false;
        };
        if active.operation_id != operation_id {
            return false;
        }
        active.cancelled.store(true, Ordering::Release);
        true
    }
}

struct TaskGuard {
    active: Arc<Mutex<Option<ActiveTask>>>,
    operation_id: u64,
    cancelled: Arc<AtomicBool>,
}

impl TaskGuard {
    fn cancelled(&self) -> Arc<AtomicBool> {
        self.cancelled.clone()
    }

    #[cfg(test)]
    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }
}

impl Drop for TaskGuard {
    fn drop(&mut self) {
        let Ok(mut active) = self.active.lock() else {
            return;
        };
        if active.as_ref().is_some_and(|current| {
            current.operation_id == self.operation_id
                && Arc::ptr_eq(&current.cancelled, &self.cancelled)
        }) {
            *active = None;
        }
    }
}

fn emit_task_start(app: &AppHandle, operation_id: u64, task: &str, phase: &str, path: &str) {
    source::emit_progress_for_operation(
        Some(app),
        operation_id,
        ProgressPayload {
            task: task.into(),
            phase: phase.into(),
            current: 0,
            total: 1,
            bytes_done: 0,
            total_bytes: 0,
            current_path: path.into(),
            elapsed_ms: 0,
        },
    );
}

fn app_data_root(app: &AppHandle) -> Result<PathBuf, String> {
    app.state::<AuthState>()
        .data_root(&base_app_data_root(app)?)
        .map_err(|e| e.to_string())
}

fn base_app_data_root(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map_err(|error| format!("无法定位应用本地数据目录: {error}"))
}

async fn ensure_source_directory_responsive(path: &str) -> Result<(), String> {
    let path = PathBuf::from(path);
    tauri::async_runtime::spawn_blocking(move || {
        source_path_probe::ensure_directory_responsive(&path)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

pub fn run_review_storage_probe_if_requested() {
    source_path_probe::run_review_probe_if_requested();
}

async fn ensure_review_storage_responsive(path: &str) -> Result<(), String> {
    let path = PathBuf::from(path);
    tauri::async_runtime::spawn_blocking(move || {
        source_path_probe::ensure_review_storage_responsive(&path)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

fn d1_owner(auth: &AuthState) -> Result<String, String> {
    let user = auth.require_user().map_err(|error| error.to_string())?;
    match auth.workspace_mode().map_err(|error| error.to_string())? {
        Some(WorkspaceMode::Offline) => Ok("offline-local".into()),
        Some(WorkspaceMode::Managed) => {
            // Session-specific hash is memory-only; no token enters a report/log/config.
            use sha2::{Digest, Sha256};
            let token = auth.managed_token().map_err(|error| error.to_string())?;
            Ok(format!(
                "{}:{:x}",
                user.username,
                Sha256::digest(token.as_bytes())
            ))
        }
        None => Err("WORKSPACE_MODE_REQUIRED".into()),
    }
}

#[tauri::command]
async fn d1_ota_service(
    auth: State<'_, AuthState>,
) -> Result<d1_services::OtaServiceStatus, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    d1_ota::service_status()
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn d1_ota_preview(
    state: State<'_, d1_ota::OtaState>,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    operation_id: u64,
) -> Result<d1_ota::OtaPreview, String> {
    let owner = d1_owner(&auth)?;
    let task = control.start(operation_id)?;
    let result = d1_ota::preview(&state, &owner, &task.cancelled()).await;
    if d1_owner(&auth)? != owner {
        return Err("D1_SESSION_CHANGED".into());
    }
    result
}

#[tauri::command]
async fn d1_ota_submit(
    state: State<'_, d1_ota::OtaState>,
    app: AppHandle,
    preview_id: String,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    request: d1_device::DeviceRequest,
    operation_id: u64,
) -> Result<d1_ota::OtaSubmitResult, String> {
    let owner = d1_owner(&auth)?;
    let root = base_app_data_root(&app)?;
    let history = user_center::d1_history_owner(&root, &auth).map_err(|e| e.to_string())?;
    let task = control.start(operation_id)?;
    let ssh = app.state::<d1_ssh::SshState>();
    let result = d1_ssh::submit(
        &ssh,
        &state,
        d1_ssh::UpgradeContext {
            root: &root,
            owner: &owner,
            history_owner: &history,
        },
        &preview_id,
        &request,
        &task.cancelled(),
    )
    .await;
    if d1_owner(&auth)? != owner {
        return Err("D1_SESSION_CHANGED".into());
    }
    result
}

#[tauri::command]
async fn d1_ota_status(
    ssh: State<'_, d1_ssh::SshState>,
    app: AppHandle,
    auth: State<'_, AuthState>,
    request: d1_device::DeviceRequest,
) -> Result<d1_ssh::SshStatus, String> {
    let owner = d1_owner(&auth)?;
    let root = base_app_data_root(&app)?;
    let history = user_center::d1_history_owner(&root, &auth).map_err(|e| e.to_string())?;
    let mut status = d1_ssh::status(&ssh, &root, &owner, &request).await?;
    if d1_owner(&auth)? != owner {
        return Err("D1_SESSION_CHANGED".into());
    }
    let snapshot = status.clone();
    let saved = tauri::async_runtime::spawn_blocking(move || {
        d1_ota_log::sync_ssh(&root, &history, &snapshot)
    })
    .await
    .map_err(|e| e.to_string());
    status.log_error = match saved {
        Ok(Ok(())) => None,
        Ok(Err(error)) | Err(error) => Some(format!("升级状态已读取，但本机日志保存失败：{error}")),
    };
    Ok(status)
}

#[tauri::command]
async fn d1_ota_check_device(
    ota: State<'_, d1_ota::OtaState>,
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    operation_id: u64,
    preview_id: String,
    request: d1_device::DeviceRequest,
) -> Result<d1_ssh::SshStatus, String> {
    let ssh = app.state::<d1_ssh::SshState>();
    let owner = d1_owner(&auth)?;
    let root = base_app_data_root(&app)?;
    let history = user_center::d1_history_owner(&root, &auth).map_err(|e| e.to_string())?;
    let task = control.start(operation_id)?;
    let mut status = d1_ssh::check_release(
        &ssh,
        &ota,
        &root,
        &owner,
        &preview_id,
        &request,
        &task.cancelled(),
    )
    .await?;
    if d1_owner(&auth)? != owner {
        return Err("D1_SESSION_CHANGED".into());
    }
    let snapshot = status.clone();
    let saved = tauri::async_runtime::spawn_blocking(move || {
        d1_ota_log::sync_ssh(&root, &history, &snapshot)
    })
    .await
    .map_err(|e| e.to_string());
    status.log_error = match saved {
        Ok(Ok(())) => None,
        Ok(Err(error)) | Err(error) => Some(format!("设备版本已核对，但本机日志保存失败：{error}")),
    };
    Ok(status)
}

#[tauri::command]
async fn d1_ota_history(
    app: AppHandle,
    auth: State<'_, AuthState>,
) -> Result<Vec<d1_ota_log::OtaLogRecord>, String> {
    let session = d1_owner(&auth)?;
    let root = base_app_data_root(&app)?;
    let owner = user_center::d1_history_owner(&root, &auth).map_err(|e| e.to_string())?;
    let result = tauri::async_runtime::spawn_blocking(move || d1_ota_log::list(&root, &owner))
        .await
        .map_err(|e| e.to_string())?;
    if d1_owner(&auth)? != session {
        return Err("D1_SESSION_CHANGED".into());
    }
    result
}

#[tauri::command]
async fn d1_ota_log_preview(
    app: AppHandle,
    auth: State<'_, AuthState>,
    reports: State<'_, d1_logs::ReportState>,
    control: State<'_, TaskControl>,
    operation_id: u64,
    record_id: String,
    source: Option<String>,
) -> Result<d1_logs::LogPreview, String> {
    let session = d1_owner(&auth)?;
    let root = base_app_data_root(&app)?;
    let owner = user_center::d1_history_owner(&root, &auth).map_err(|e| e.to_string())?;
    let task = control.start(operation_id)?;
    let cancelled = task.cancelled();
    let reports = reports.inner().clone();
    let worker_session = session.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        if cancelled.load(Ordering::Acquire) {
            return Err("DIAGNOSTIC_CANCELLED".into());
        }
        let record = d1_ota_log::get(&root, &owner, &record_id)?;
        d1_logs::preview_ota_source(
            &reports,
            &worker_session,
            source.as_deref().unwrap_or(""),
            &record,
        )
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?;
    if d1_owner(&auth)? != session {
        return Err("D1_SESSION_CHANGED".into());
    }
    result
}

#[tauri::command]
async fn d1_logs_service(
    auth: State<'_, AuthState>,
) -> Result<d1_services::DiagnosticServiceStatus, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    d1_logs::service_status()
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn d1_logs_preview(
    reports: State<'_, d1_logs::ReportState>,
    devices: State<'_, d1::DeviceState>,
    run_id: Option<String>,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    source: String,
    operation_id: u64,
) -> Result<d1_logs::LogPreview, String> {
    let owner = d1_owner(&auth)?;
    let task = control.start(operation_id)?;
    let cancelled = task.cancelled();
    let run = run_id
        .as_deref()
        .map(|id| devices.get(&owner, id))
        .transpose()
        .map_err(|e| e.to_string())?;
    let reports = reports.inner().clone();
    let worker_owner = owner.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        if cancelled.load(Ordering::Acquire) {
            return Err("DIAGNOSTIC_CANCELLED: 日志预览已取消".to_string());
        }
        d1_logs::preview_source(&reports, &worker_owner, &source, run.as_ref())
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?;
    if d1_owner(&auth)? != owner {
        return Err("D1_SESSION_CHANGED".into());
    }
    result
}

#[tauri::command]
async fn d1_logs_upload(
    reports: State<'_, d1_logs::ReportState>,
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    request: d1_logs::UploadRequest,
    operation_id: u64,
) -> Result<d1_logs::UploadReceipt, String> {
    let owner = d1_owner(&auth)?;
    let task = control.start(operation_id)?;
    let root = base_app_data_root(&app)?;
    let history_owner = user_center::d1_history_owner(&root, &auth).map_err(|e| e.to_string())?;
    let ota_source = d1_logs::ota_source(&reports, &owner, &request.preview_id);
    let mut result = d1_logs::upload(&reports, &owner, request, task.cancelled()).await?;
    if d1_owner(&auth)? != owner {
        return Err("D1_SESSION_CHANGED".into());
    }
    // Server success remains success even when local receipt storage fails.
    let receipt = result.clone();
    let saved = tauri::async_runtime::spawn_blocking(move || {
        d1_logs::remember(&root, &receipt).map_err(|e| e.to_string())?;
        if let Some((id, revision)) = ota_source {
            d1_ota_log::remember_receipt(&root, &history_owner, &id, &revision, &receipt)?;
        }
        Ok::<(), String>(())
    })
    .await;
    if !matches!(saved, Ok(Ok(()))) {
        result
            .message
            .push_str("；售后已接收，但本机回执保存失败，请保留报告编号。");
    }
    Ok(result)
}

#[tauri::command]
async fn d1_wifi_inventory(
    auth: State<'_, AuthState>,
    refresh: bool,
) -> Result<d1_wifi::Snapshot, String> {
    let owner = d1_owner(&auth)?;
    let result = tauri::async_runtime::spawn_blocking(move || d1_wifi::inventory(refresh))
        .await
        .map_err(|_| "Wi-Fi 列表读取失败。")??;
    if d1_owner(&auth)? != owner {
        return Err("D1_SESSION_CHANGED".into());
    }
    Ok(result)
}
#[tauri::command]
async fn d1_wifi_connect(
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    request: d1_wifi::ConnectRequest,
    operation_id: u64,
) -> Result<d1_wifi::Network, String> {
    let owner = d1_owner(&auth)?;
    let task = control.start(operation_id)?;
    let cancelled = task.cancelled();
    let worker_auth = auth.inner().clone();
    let worker_owner = owner.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let _guard = task;
        if d1_owner(&worker_auth)? != worker_owner {
            return Err("D1_SESSION_CHANGED".into());
        }
        d1_wifi::connect(request, &cancelled)
    })
    .await
    .map_err(|_| "热点连接未完成。")??;
    if d1_owner(&auth)? != owner {
        return Err("D1_SESSION_CHANGED".into());
    }
    Ok(result)
}
#[tauri::command]
async fn d1_read_page(
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    request: d1_device::DeviceRequest,
    operation_id: u64,
) -> Result<d1_page::DevicePage, String> {
    let owner = d1_owner(&auth)?;
    let task = control.start(operation_id)?;
    let result = d1_page::read(request, &task.cancelled()).await?;
    if d1_owner(&auth)? != owner {
        return Err("D1_SESSION_CHANGED".into());
    }
    Ok(result)
}
#[tauri::command]
async fn d1_device_page_read_batch(
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    request: d1_device::DeviceRequest,
    apis: Vec<d1_page::PageApiRequest>,
    operation_id: u64,
) -> Result<Vec<d1_page::PageApiResponse>, String> {
    let owner = d1_owner(&auth)?;
    let task = control.start(operation_id)?;
    let result = d1_page::read_batch(request, apis, &task.cancelled()).await?;
    if d1_owner(&auth)? != owner {
        return Err("D1_SESSION_CHANGED".into());
    }
    Ok(result)
}
#[tauri::command]
async fn d1_device_page_request(
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    request: d1_device::DeviceRequest,
    api: d1_page::PageApiRequest,
    operation_id: u64,
) -> Result<d1_page::PageApiResponse, String> {
    let owner = d1_owner(&auth)?;
    let task = control.start(operation_id)?;
    let result = d1_page::api_request(request, api, &task.cancelled()).await?;
    if d1_owner(&auth)? != owner {
        return Err("D1_SESSION_CHANGED".into());
    }
    Ok(result)
}
#[tauri::command]
async fn d1_renew_usb_address(
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    interface_id: String,
    operation_id: u64,
) -> Result<(), String> {
    let owner = d1_owner(&auth)?;
    let task = control.start(operation_id)?;
    let cancelled = task.cancelled();
    let worker_auth = auth.inner().clone();
    let worker_owner = owner.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = task;
        if d1_owner(&worker_auth)? != worker_owner {
            return Err("D1_SESSION_CHANGED".into());
        }
        d1_link::renew_usb_address(&interface_id, &cancelled)
    })
    .await
    .map_err(|_| "USB 地址恢复未完成。")??;
    if d1_owner(&auth)? != owner {
        return Err("D1_SESSION_CHANGED".into());
    }
    Ok(())
}

#[tauri::command]
async fn d1_availability(
    auth: State<'_, AuthState>,
    interface_id: Option<String>,
    ap_address: Option<String>,
    connection_mode: Option<d1_device::ConnectionMode>,
) -> Result<serde_json::Value, String> {
    let owner = d1_owner(&auth)?;
    let result = d1::availability(interface_id, ap_address, connection_mode)
        .await
        .map_err(|error| error.to_string())?;
    if d1_owner(&auth)? != owner {
        return Err("D1_SESSION_CHANGED".into());
    }
    Ok(result)
}

#[tauri::command]
async fn d1_run_diagnostics(
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    devices: State<'_, d1::DeviceState>,
    request: d1_device::DeviceRequest,
    operation_id: u64,
) -> Result<d1::DiagnosticRun, String> {
    let owner = d1_owner(&auth)?;
    let task = control.start(operation_id)?;
    let cancelled = task.cancelled();
    let result = d1::run(request, &cancelled)
        .await
        .map_err(|error| error.to_string())?;
    if d1_owner(&auth)? != owner {
        return Err("D1_SESSION_CHANGED".into());
    }
    devices
        .remember(&owner, result.clone())
        .map_err(|error| error.to_string())?;
    Ok(result)
}

#[tauri::command]
async fn video_recovery_environment(
    app: AppHandle,
    auth: State<'_, AuthState>,
) -> Result<video_recovery::RecoveryEnvironment, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    Ok(video_recovery::environment(&app))
}

#[tauri::command]
async fn run_video_recovery(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    request: video_recovery::RecoveryRequest,
    operation_id: u64,
) -> Result<video_recovery::RecoveryResult, String> {
    let user = auth.require_user().map_err(|error| error.to_string())?;
    let task = control
        .start(operation_id)
        .map_err(|error| error.to_string())?;
    let cancelled = task.cancelled();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let _task = task;
        video_recovery::run(&app, request, operation_id, cancelled)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?;
    if auth.require_user().map_err(|error| error.to_string())? != user {
        return Err("当前登录账号已变化，请重新确认恢复任务结果。".into());
    }
    result
}

#[tauri::command]
fn d1_clear_session(
    auth: State<'_, AuthState>,
    devices: State<'_, d1::DeviceState>,
) -> Result<(), String> {
    auth.require_user().map_err(|error| error.to_string())?;
    devices.clear();
    Ok(())
}

#[tauri::command]
fn d1_preview_bundle(
    auth: State<'_, AuthState>,
    devices: State<'_, d1::DeviceState>,
    request: d1::BundleRequest,
) -> Result<d1::BundlePreview, String> {
    let owner = d1_owner(&auth)?;
    d1::preview(&devices, &owner, &request).map_err(|error| error.to_string())
}

#[tauri::command]
async fn d1_export_bundle(
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    devices: State<'_, d1::DeviceState>,
    request: d1::BundleRequest,
    destination_parent: String,
    preview_hash: String,
    operation_id: u64,
) -> Result<String, String> {
    let owner = d1_owner(&auth)?;
    let task = control.start(operation_id)?;
    let cancelled = task.cancelled();
    let devices = devices.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        d1::export(
            &devices,
            &owner,
            &request,
            Path::new(&destination_parent),
            &preview_hash,
            &cancelled,
        )
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn list_historical_installers(
    auth: State<'_, AuthState>,
    version: String,
) -> Result<Vec<updater::history::Installer>, String> {
    auth.require_user().map_err(|e| e.to_string())?;
    updater::history::list(&version)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn download_historical_installer(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    version: String,
    platform: String,
    destination: String,
    operation_id: u64,
) -> Result<String, String> {
    auth.require_user().map_err(|e| e.to_string())?;
    let (pause, pause_receiver) = tokio::sync::watch::channel(false);
    let task = control.start_task(operation_id, Some(pause))?;
    let cancelled = task.cancelled();
    emit_task_start(
        &app,
        operation_id,
        "update-history",
        "下载历史版本安装包",
        &version,
    );
    tauri::async_runtime::spawn_blocking(move || {
        let _task = task;
        tauri::async_runtime::block_on(updater::history::download(
            &app,
            &version,
            &platform,
            Path::new(&destination),
            operation_id,
            &cancelled,
            pause_receiver,
        ))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn pause_historical_installer(
    control: State<'_, TaskControl>,
    operation_id: u64,
    paused: bool,
) -> bool {
    control.pause_download(operation_id, paused)
}

#[tauri::command]
async fn check_for_app_update(
    app: AppHandle,
    updates: State<'_, updater::UpdateState>,
    auth: State<'_, AuthState>,
    source: Option<updater::UpdateSource>,
) -> Result<AppUpdateInfo, String> {
    let github_only = app_update_requires_github(&auth)?;
    require_stable_update_channel()?;
    updater::check(&app, &updates, source.unwrap_or_default(), github_only)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn download_app_update(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    updates: State<'_, updater::UpdateState>,
    operation_id: u64,
) -> Result<(), String> {
    let github_only = app_update_requires_github(&auth)?;
    require_stable_update_channel()?;
    let task = control.start(operation_id)?;
    let cancelled = task.cancelled();
    emit_task_start(
        &app,
        operation_id,
        "update",
        "下载应用更新",
        updater::RELEASE_API,
    );
    updater::download(&app, &updates, operation_id, &cancelled, github_only)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn install_app_update(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    updates: State<'_, updater::UpdateState>,
    operation_id: u64,
) -> Result<bool, String> {
    let github_only = app_update_requires_github(&auth)?;
    require_stable_update_channel()?;
    let task = control.start(operation_id)?;
    let cancelled = task.cancelled();
    emit_task_start(
        &app,
        operation_id,
        "update",
        "验证缓存并安装更新",
        updater::RELEASE_API,
    );
    updater::install(&app, &updates, &cancelled, github_only)
        .await
        .map_err(|e| e.to_string())?;
    drop(task);
    app.restart();
}

fn app_update_requires_github(auth: &AuthState) -> Result<bool, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    Ok(auth.workspace_mode().map_err(|error| error.to_string())? == Some(WorkspaceMode::Offline))
}

fn require_stable_update_channel() -> Result<(), String> {
    if env!("CARGO_PKG_VERSION").contains("-dev.") {
        return Err(
            "DEVELOPMENT_UPDATE_DISABLED: 开发版不安装正式版更新，请使用开发版安装包升级".into(),
        );
    }
    Ok(())
}

#[tauri::command]
async fn get_auth_status(app: AppHandle, auth: State<'_, AuthState>) -> Result<AuthStatus, String> {
    let data_root = base_app_data_root(&app)?;
    workspace_mode::restore(&data_root, auth.inner()).map_err(|error| error.to_string())?;
    user_center::auth_status(&data_root, auth.inner()).map_err(|error| error.to_string())
}

#[tauri::command]
async fn select_workspace_mode(
    app: AppHandle,
    auth: State<'_, AuthState>,
    devices: State<'_, d1::DeviceState>,
    mode: WorkspaceMode,
) -> Result<AuthStatus, String> {
    let data_root = base_app_data_root(&app)?;
    workspace_mode::select(&data_root, auth.inner(), Some(mode))
        .map_err(|error| error.to_string())?;
    devices.clear();
    user_center::auth_status(&data_root, auth.inner()).map_err(|error| error.to_string())
}

#[tauri::command]
async fn clear_workspace_mode(
    app: AppHandle,
    auth: State<'_, AuthState>,
    devices: State<'_, d1::DeviceState>,
) -> Result<AuthStatus, String> {
    let data_root = base_app_data_root(&app)?;
    workspace_mode::select(&data_root, auth.inner(), None).map_err(|error| error.to_string())?;
    devices.clear();
    user_center::auth_status(&data_root, auth.inner()).map_err(|error| error.to_string())
}

#[tauri::command]
async fn configure_user_center(
    app: AppHandle,
    auth: State<'_, AuthState>,
    config_path: String,
) -> Result<UserCenterStatus, String> {
    auth.require_managed_mode()
        .map_err(|error| error.to_string())?;
    let data_root = app_data_root(&app)?;
    user_center::configure(&data_root, Path::new(&config_path))
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn login_account(
    app: AppHandle,
    auth: State<'_, AuthState>,
    request: LoginRequest,
) -> Result<UserIdentity, String> {
    let data_root = app_data_root(&app)?;
    let auth = auth.inner().clone();
    user_center::login(&data_root, &auth, request)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn register_account(
    app: AppHandle,
    auth: State<'_, AuthState>,
    request: RegisterRequest,
) -> Result<UserIdentity, String> {
    let data_root = app_data_root(&app)?;
    let auth = auth.inner().clone();
    user_center::register(&data_root, &auth, request)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn update_current_display_name(
    app: AppHandle,
    auth: State<'_, AuthState>,
    request: UpdateDisplayNameRequest,
) -> Result<UserIdentity, String> {
    let data_root = app_data_root(&app)?;
    let auth = auth.inner().clone();
    user_center::update_display_name(&data_root, &auth, request)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn logout_account(
    auth: State<'_, AuthState>,
    devices: State<'_, d1::DeviceState>,
) -> Result<(), String> {
    identity::logout_account(auth.inner()).map_err(|error| error.to_string())?;
    devices.clear();
    Ok(())
}

#[tauri::command]
async fn record_annotation_audit(
    app: AppHandle,
    auth: State<'_, AuthState>,
    request: AnnotationAuditRequest,
) -> Result<(), String> {
    let data_root = app_data_root(&app)?;
    user_center::record_annotation_audit(&data_root, auth.inner(), request)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn record_review_audit(
    app: AppHandle,
    auth: State<'_, AuthState>,
    username: String,
    service_id: String,
    events: serde_json::Value,
) -> Result<serde_json::Value, String> {
    user_center::review_audit(
        &app_data_root(&app)?,
        auth.inner(),
        &username,
        &service_id,
        events,
    )
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn persist_review_audit(
    app: AppHandle,
    auth: State<'_, AuthState>,
    username: String,
    service_id: String,
    events: Vec<serde_json::Value>,
) -> Result<review_outbox::OutboxStatus, String> {
    let root = app_data_root(&app)?;
    user_center::check_review_owner(&root, auth.inner(), &username, &service_id)
        .map_err(|error| error.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        review_outbox::enqueue(&root, &service_id, &username, &events)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn client_management(
    app: AppHandle,
    auth: State<'_, AuthState>,
    request: user_center::ClientManagementRequest,
) -> Result<serde_json::Value, String> {
    user_center::client_management(&app_data_root(&app)?, auth.inner(), request)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn source_writeback_management(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    username: String,
    service_id: String,
    request: source_writeback::Request,
) -> Result<serde_json::Value, String> {
    let root = app_data_root(&app)?;
    if !matches!(
        &request,
        source_writeback::Request::Overview | source_writeback::Request::Push { .. }
    ) {
        user_center::check_review_owner(&root, auth.inner(), &username, &service_id)
            .map_err(|e| e.to_string())?;
    }
    let state = auth.inner().clone();
    let result: crate::error::AppResult<serde_json::Value> = async {
        match request {
            source_writeback::Request::Overview => user_center::source_writeback_request(&root,&state,"overview",serde_json::Value::Null).await,
            source_writeback::Request::Push { all, usernames } => user_center::source_writeback_request(&root,&state,"push",serde_json::json!({"all":all,"usernames":usernames})).await,
            source_writeback::Request::Poll { client_id, busy } => {
                if !user_center::valid_client_identifier(&client_id) { return Err(AppError::Message("WRITEBACK_CLIENT_INVALID".into())); }
                let data=root.clone(); let service=service_id.clone(); let user=username.clone(); let client=client_id.clone();
                let local = tauri::async_runtime::spawn_blocking(move || {
                    Ok::<_,AppError>((source_writeback::summary(&data,&service,&user)?,source_writeback::report(&data,&service,&user,&client)?))
                }).await.map_err(|e|AppError::Message(e.to_string()))?;
                let body = match local {
                    Ok((summary,report)) => serde_json::json!({"clientId":client_id,"version":env!("CARGO_PKG_VERSION"),"pending":summary.pending,"skipped":summary.skipped,"availability":if busy {"busy"} else {"idle"},"report":report}),
                    Err(error) => serde_json::json!({"clientId":client_id,"version":env!("CARGO_PKG_VERSION"),"pending":0,"skipped":0,"availability":"busy","localIssue":if source_writeback::error_code(&error.to_string())=="local_storage" {"local_storage"} else {"unknown"}}),
                };
                user_center::check_review_owner(&root,&state,&username,&service_id)?;
                user_center::source_writeback_request(&root,&state,"poll",body).await
            }
            source_writeback::Request::Step { client_id, request_id } => {
                if !user_center::valid_client_identifier(&client_id) || !user_center::valid_client_identifier(&request_id) { return Err(AppError::Message("WRITEBACK_REQUEST_INVALID".into())); }
                // Acquire serialization BEFORE the network await; the UI also rechecks its idle state.
                let task = control.start(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64).map_err(AppError::Message)?;
                let allowed=user_center::source_writeback_request(&root,&state,"step",serde_json::json!({"clientId":client_id,"requestId":request_id})).await?;
                if allowed["allowed"] != true { return Err(AppError::Message("WRITEBACK_NOT_AUTHORIZED".into())); }
                user_center::check_review_owner(&root,&state,&username,&service_id)?;
                let user=state.require_managed_user()?;
                tauri::async_runtime::spawn_blocking(move || {
                    let _task=task;
                    source_writeback::step(&root,&service_id,&user,&client_id,&request_id,&state)
                }).await.map_err(|e|AppError::Message(e.to_string()))?
            }
        }
    }.await;
    result.map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_review_audit_queue_status(
    app: AppHandle,
    auth: State<'_, AuthState>,
    username: String,
    service_id: String,
) -> Result<review_outbox::OutboxStatus, String> {
    let root = app_data_root(&app)?;
    user_center::check_review_owner(&root, auth.inner(), &username, &service_id)
        .map_err(|error| error.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        review_outbox::status(&root, &service_id, &username)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn flush_review_audit_queue(
    app: AppHandle,
    auth: State<'_, AuthState>,
    outbox: State<'_, review_outbox::OutboxState>,
    username: String,
    service_id: String,
    retry_blocked: bool,
) -> Result<review_outbox::OutboxStatus, String> {
    user_center::flush_review_outbox(
        &app_data_root(&app)?,
        auth.inner(),
        outbox.inner(),
        &username,
        &service_id,
        retry_blocked,
    )
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn get_review_dashboard(
    app: AppHandle,
    auth: State<'_, AuthState>,
    query: std::collections::BTreeMap<String, String>,
) -> Result<serde_json::Value, String> {
    user_center::review_dashboard(&app_data_root(&app)?, auth.inner(), query)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn get_supervision_dashboard(
    app: AppHandle,
    auth: State<'_, AuthState>,
) -> Result<SupervisionDashboardData, String> {
    let data_root = app_data_root(&app)?;
    user_center::supervision_dashboard(&data_root, auth.inner())
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn batch_create_supervision_accounts(
    app: AppHandle,
    auth: State<'_, AuthState>,
    accounts: Vec<BatchAccountInput>,
) -> Result<Vec<SupervisionAccount>, String> {
    user_center::batch_create_accounts(&app_data_root(&app)?, auth.inner(), accounts)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn set_supervision_account_status(
    app: AppHandle,
    auth: State<'_, AuthState>,
    usernames: Vec<String>,
    status: String,
) -> Result<Vec<SupervisionAccount>, String> {
    user_center::set_account_status(&app_data_root(&app)?, auth.inner(), usernames, &status)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn delete_supervision_account(
    app: AppHandle,
    auth: State<'_, AuthState>,
    username: String,
) -> Result<(), String> {
    user_center::delete_account(&app_data_root(&app)?, auth.inner(), &username)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn export_supervision_report(
    auth: State<'_, AuthState>,
    destination_parent: String,
    kind: String,
    format: String,
    report_date: String,
    generated_at_ms: u64,
    content: String,
) -> Result<SupervisionReportExportResult, String> {
    let user = auth
        .require_managed_user()
        .map_err(|error| error.to_string())?;
    if !user.is_manager() {
        return Err("SUPERVISOR_REQUIRED: 当前账号不是监管账号".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        supervision_report::export(
            Path::new(&destination_parent),
            &kind,
            &format,
            &report_date,
            generated_at_ms,
            &content,
        )
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn scan_reviewed_sessions(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    cache: State<'_, review_catalog::ReviewCatalogCache>,
    source_root: String,
    operation_id: u64,
) -> Result<review_catalog::ReviewCatalog, String> {
    let user = auth.require_managed_user().map_err(|e| e.to_string())?;
    if !user.is_manager() {
        return Err("SUPERVISOR_REQUIRED".into());
    }
    *cache.0.lock().map_err(|e| e.to_string())? = None;
    ensure_source_directory_responsive(&source_root).await?;
    let task = control.start(operation_id)?;
    let cancelled = task.cancelled();
    let catalog = tauri::async_runtime::spawn_blocking(move || {
        let _task = task;
        review_catalog::scan(Path::new(&source_root), &cancelled, &mut |_, path| {
            emit_task_start(
                &app,
                operation_id,
                "review-scan",
                "扫描 QC 和人工时长",
                path,
            )
        })
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    *cache.0.lock().map_err(|e| e.to_string())? = Some((user.username, catalog.clone()));
    Ok(catalog)
}

#[tauri::command]
async fn export_reviewed_sessions(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    cache: State<'_, review_catalog::ReviewCatalogCache>,
    scan_id: String,
    destination_parent: String,
    operation_id: u64,
) -> Result<review_catalog::ReviewExport, String> {
    let user = auth.require_managed_user().map_err(|e| e.to_string())?;
    if !user.is_manager() {
        return Err("SUPERVISOR_REQUIRED: 当前账号不是监管账号".into());
    }
    let catalog = cache
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .as_ref()
        .filter(|(username, value)| username == &user.username && value.scan_id == scan_id)
        .map(|(_, value)| value.clone())
        .ok_or("请先扫描源目录")?;
    ensure_source_directory_responsive(&catalog.source_root).await?;
    ensure_source_directory_responsive(&destination_parent).await?;
    let task = control.start(operation_id)?;
    let cancelled = task.cancelled();
    tauri::async_runtime::spawn_blocking(move || {
        let _task = task;
        review_catalog::export(
            &catalog,
            Path::new(&destination_parent),
            &cancelled,
            &mut |_, path| {
                emit_task_start(
                    &app,
                    operation_id,
                    "review-export",
                    "核验并复制通过数据",
                    path,
                )
            },
        )
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn set_supervision_assigned_tasks(
    app: AppHandle,
    auth: State<'_, AuthState>,
    username: String,
    assigned_task_quantities: std::collections::BTreeMap<String, u64>,
    assignment_plans: Option<Vec<AssignmentPlan>>,
) -> Result<SupervisionAccount, String> {
    let data_root = app_data_root(&app)?;
    user_center::set_assigned_tasks(
        &data_root,
        auth.inner(),
        &username,
        assigned_task_quantities,
        assignment_plans,
    )
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn update_operations_alert(
    app: AppHandle,
    auth: State<'_, AuthState>,
    alert_id: String,
    status: String,
    note: String,
) -> Result<(), String> {
    let data_root = app_data_root(&app)?;
    user_center::update_operations_alert(&data_root, auth.inner(), &alert_id, &status, &note)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn transfer_supervision_assignment(
    app: AppHandle,
    auth: State<'_, AuthState>,
    from_username: String,
    to_username: String,
    task: String,
) -> Result<AssignmentTransferResult, String> {
    let data_root = app_data_root(&app)?;
    user_center::transfer_assignment(
        &data_root,
        auth.inner(),
        &from_username,
        &to_username,
        &task,
    )
    .await
    .map(|(source, target)| AssignmentTransferResult { source, target })
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn create_quality_review(
    app: AppHandle,
    auth: State<'_, AuthState>,
    request: QualityReviewRequest,
) -> Result<QualityReview, String> {
    let data_root = app_data_root(&app)?;
    user_center::create_quality_review(&data_root, auth.inner(), request)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn scan_supervision_tasks(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    source_path: String,
    operation_id: u64,
) -> Result<SupervisionTaskCatalog, String> {
    let user = auth
        .require_managed_user()
        .map_err(|error| error.to_string())?;
    if !user.is_manager() {
        return Err("SUPERVISOR_REQUIRED: 当前账号不是监管账户".into());
    }
    emit_task_start(&app, operation_id, "scan", "检查任务目录响应", &source_path);
    ensure_source_directory_responsive(&source_path).await?;
    let task = control.start(operation_id)?;
    let cancelled = task.cancelled();
    emit_task_start(&app, operation_id, "scan", "读取任务目录", &source_path);
    tauri::async_runtime::spawn_blocking(move || {
        let _task = task;
        let _progress = source::enter_operation_progress(operation_id);
        supervision::scan_task_catalog(Path::new(&source_path), &cancelled)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn update_supervision_task_detail(
    app: AppHandle,
    auth: State<'_, AuthState>,
    task: String,
    detail: String,
) -> Result<Vec<SupervisionTaskDetail>, String> {
    let data_root = app_data_root(&app)?;
    user_center::update_task_detail(&data_root, auth.inner(), &task, &detail)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn import_supervision_task_details(
    app: AppHandle,
    auth: State<'_, AuthState>,
    config_path: String,
) -> Result<crate::model::SupervisionTaskImportResult, String> {
    let data_root = app_data_root(&app)?;
    user_center::import_task_details(&data_root, auth.inner(), Path::new(&config_path))
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn import_supervision_annotations(
    auth: State<'_, AuthState>,
    config_path: String,
) -> Result<SupervisionAnnotationCatalog, String> {
    let user = auth
        .require_managed_user()
        .map_err(|error| error.to_string())?;
    if !user.is_manager() {
        return Err("SUPERVISOR_REQUIRED: 当前账号不是监管账户".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        supervision::import_annotation_catalog(Path::new(&config_path))
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn list_task_definitions(
    app: AppHandle,
    auth: State<'_, AuthState>,
) -> Result<Vec<TaskDefinition>, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    let data_root = app_data_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || annotations::task_definitions(&data_root))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn list_assigned_task_definitions(
    app: AppHandle,
    auth: State<'_, AuthState>,
) -> Result<Vec<TaskDefinition>, String> {
    let user = auth
        .require_managed_user()
        .map_err(|error| error.to_string())?;
    let data_root = app_data_root(&app)?;
    let assigned = user_center::assigned_tasks(&data_root, auth.inner())
        .await
        .map_err(|error| error.to_string())?;
    if assigned.is_empty() {
        // Operators without an active server assignment still need to be able
        // to inspect a configured source and demonstrate the viewer. This is
        // read-only preview access; annotation saves continue to use the
        // normal task and account checks.
        return tauri::async_runtime::spawn_blocking(move || {
            annotations::task_definitions(&data_root)
        })
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string());
    }
    let requested = assigned
        .iter()
        .map(|task| (task.task.clone(), task.detail.clone()))
        .collect::<Vec<_>>();
    tauri::async_runtime::spawn_blocking(move || {
        // Ensure server-provided task definitions exist locally, then expose
        // the complete local catalog. Assignment ranges are for queueing and
        // default selection, not a read-only visualization permission gate.
        annotations::ensure_assigned_tasks(&data_root, &user, &requested)
            .and_then(|_| annotations::task_definitions(&data_root))
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn get_assigned_tasks(
    app: AppHandle,
    auth: State<'_, AuthState>,
) -> Result<Vec<crate::model::AssignedTask>, String> {
    auth.require_managed_user()
        .map_err(|error| error.to_string())?;
    user_center::assigned_tasks(&app_data_root(&app)?, auth.inner())
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn get_assigned_task_activity(
    app: AppHandle,
    auth: State<'_, AuthState>,
    date: String,
) -> Result<crate::model::AssignedTaskActivity, String> {
    auth.require_managed_user()
        .map_err(|error| error.to_string())?;
    user_center::assigned_task_activity(&app_data_root(&app)?, auth.inner(), &date)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn get_task_center_root(
    app: AppHandle,
    auth: State<'_, AuthState>,
) -> Result<Option<String>, String> {
    let user = auth
        .require_managed_user()
        .map_err(|error| error.to_string())?;
    let data_root = app_data_root(&app)?.join("task-center");
    tauri::async_runtime::spawn_blocking(move || {
        assigned_source::load_for_user(&data_root, &user.username).map(|root| {
            root.or_else(task_center::default_source).map(|value| {
                dataset_layout::task_center_root(Path::new(&value))
                    .to_string_lossy()
                    .into_owned()
            })
        })
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn set_task_center_root(
    app: AppHandle,
    auth: State<'_, AuthState>,
    source_root: String,
) -> Result<String, String> {
    let user = auth
        .require_managed_user()
        .map_err(|error| error.to_string())?;
    ensure_source_directory_responsive(&source_root).await?;
    let data_root = app_data_root(&app)?.join("task-center");
    tauri::async_runtime::spawn_blocking(move || {
        assigned_source::save_for_user(
            &data_root,
            &user.username,
            &dataset_layout::task_center_root(Path::new(&source_root)),
        )
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn read_task_index(
    auth: State<'_, AuthState>,
    source_root: String,
    relative_path: String,
    refresh_id: Option<String>,
) -> Result<serde_json::Value, String> {
    auth.require_managed_user()
        .map_err(|error| error.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let resolved = dataset_layout::resolve(Path::new(&source_root))?;
        task_index::load_with_receipt(&resolved, &relative_path, refresh_id.as_deref())
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn refresh_task_index(
    auth: State<'_, AuthState>,
    source_root: String,
    relative_paths: Vec<String>,
) -> Result<String, String> {
    auth.require_managed_user()
        .map_err(|error| error.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let resolved = dataset_layout::resolve(Path::new(&source_root))?;
        task_index::request_refresh(&resolved, &relative_paths)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn rebuild_task_index(auth: State<'_, AuthState>, source_root: String) -> Result<(), String> {
    let user = auth
        .require_managed_user()
        .map_err(|error| error.to_string())?;
    if !user.is_manager() {
        return Err("ADMIN_REQUIRED: 仅管理员可启动服务器统计".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let resolved = dataset_layout::resolve(Path::new(&source_root))?;
        task_index::request_rebuild(&resolved)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn scan_task_center(
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    cache: State<'_, Arc<task_center::QcCache>>,
    source_root: String,
    operation_id: u64,
    force: bool,
    on_update: tauri::ipc::Channel<task_center::ScanUpdate>,
) -> Result<task_center::TaskCatalog, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    let task = control.start(operation_id)?;
    let cancelled = task.cancelled();
    let cache = cache.inner().clone();
    ensure_source_directory_responsive(&source_root).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let _task = task;
        task_center::scan_streaming(
            Path::new(&source_root),
            &cache,
            force,
            &cancelled,
            &|update| {
                if on_update.send(update).is_err() {
                    cancelled.store(true, Ordering::Release);
                }
            },
        )
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn task_center_claims(
    app: AppHandle,
    auth: State<'_, AuthState>,
    action: String,
    body: serde_json::Value,
) -> Result<serde_json::Value, String> {
    user_center::task_claims(&app_data_root(&app)?, auth.inner(), &action, body)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn cloud_qc_configure(
    app: AppHandle,
    auth: State<'_, AuthState>,
    config_path: String,
) -> Result<serde_json::Value, String> {
    cloud_qc::configure(&app_data_root(&app)?, auth.inner(), Path::new(&config_path))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn cloud_qc_call(
    app: AppHandle,
    auth: State<'_, AuthState>,
    action: String,
    payload: serde_json::Value,
) -> Result<serde_json::Value, String> {
    cloud_qc::call(&app_data_root(&app)?, auth.inner(), &action, payload)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn outbound_review_call(
    app: AppHandle,
    auth: State<'_, AuthState>,
    media: State<'_, Option<outbound_media::OutboundMediaServer>>,
    input: serde_json::Value,
) -> Result<serde_json::Value, String> {
    outbound_review::call(
        &app_data_root(&app)?,
        auth.inner(),
        media.inner().as_ref(),
        input,
    )
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn outbound_clip_export(
    app: AppHandle,
    auth: State<'_, AuthState>,
    media: State<'_, Option<outbound_media::OutboundMediaServer>>,
    control: State<'_, TaskControl>,
    request: outbound_clip::ClipRequest,
    operation_id: u64,
) -> Result<outbound_clip::ClipResult, String> {
    auth.require_managed_user().map_err(|e| e.to_string())?;
    let data = app_data_root(&app)?;
    let media = media
        .inner()
        .as_ref()
        .ok_or("OUTBOUND_MEDIA_TRANSPORT_UNAVAILABLE")?;
    let guard = control.start(operation_id)?;
    outbound_clip::export(
        &app,
        &data,
        auth.inner(),
        media,
        request,
        operation_id,
        &guard.cancelled(),
    )
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn cloud_qc_fetch(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    job_id: String,
    recording_id: String,
    operation_id: u64,
) -> Result<String, String> {
    auth.require_managed_user().map_err(|e| e.to_string())?;
    let task = control.start(operation_id)?;
    let data = app_data_root(&app)?;
    let auth = auth.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        tauri::async_runtime::block_on(cloud_qc::fetch(
            &data,
            &auth,
            &job_id,
            &recording_id,
            &task.cancelled(),
        ))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn cloud_qc_sync(
    app: AppHandle,
    auth: State<'_, AuthState>,
    directory: String,
) -> Result<serde_json::Value, String> {
    let data = app_data_root(&app)?;
    let auth = auth.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        tauri::async_runtime::block_on(cloud_qc::sync(&data, &auth, Path::new(&directory)))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn cloud_qc_access(
    app: AppHandle,
    auth: State<'_, AuthState>,
    directory: String,
    claim: bool,
) -> Result<serde_json::Value, String> {
    let data = app_data_root(&app)?;
    let auth = auth.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        tauri::async_runtime::block_on(cloud_qc::access(&data, &auth, Path::new(&directory), claim))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn cloud_qc_pending(
    app: AppHandle,
    auth: State<'_, AuthState>,
) -> Result<serde_json::Value, String> {
    let data = app_data_root(&app)?;
    let auth = auth.inner().clone();
    tauri::async_runtime::spawn_blocking(move || cloud_qc::pending(&data, &auth))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn get_assigned_source_root(
    app: AppHandle,
    auth: State<'_, AuthState>,
) -> Result<Option<String>, String> {
    let user = auth
        .require_managed_user()
        .map_err(|error| error.to_string())?;
    assigned_source::load_for_user(&app_data_root(&app)?, &user.username)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn set_assigned_source_root(
    app: AppHandle,
    auth: State<'_, AuthState>,
    source_path: String,
) -> Result<String, String> {
    let user = auth
        .require_managed_user()
        .map_err(|error| error.to_string())?;
    assigned_source::save_for_user(
        &app_data_root(&app)?,
        &user.username,
        Path::new(&source_path),
    )
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn create_task_definition(
    app: AppHandle,
    auth: State<'_, AuthState>,
    request: CreateTaskRequest,
) -> Result<TaskDefinition, String> {
    let user = auth.require_user().map_err(|error| error.to_string())?;
    let data_root = app_data_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        annotations::create_task(&data_root, &user, request)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn import_task_template_config(
    app: AppHandle,
    auth: State<'_, AuthState>,
    config_path: String,
) -> Result<Vec<TaskDefinition>, String> {
    let user = auth.require_user().map_err(|error| error.to_string())?;
    let data_root = app_data_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        annotations::import_task_template_config(&data_root, &user, Path::new(&config_path))
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn delete_task_definition(
    app: AppHandle,
    auth: State<'_, AuthState>,
    task_id: String,
) -> Result<(), String> {
    let user = auth.require_user().map_err(|error| error.to_string())?;
    let data_root = app_data_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        annotations::delete_task(&data_root, &user, &task_id)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn suggest_trajectory_code(
    app: AppHandle,
    auth: State<'_, AuthState>,
    task_id: String,
) -> Result<String, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    let data_root = app_data_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        annotations::suggest_trajectory_code(&data_root, &task_id)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn load_episode_annotation(
    app: AppHandle,
    auth: State<'_, AuthState>,
    cache: State<'_, ValidationCache>,
    source_path: String,
) -> Result<Option<EpisodeAnnotation>, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    let data_root = app_data_root(&app)?;
    let cache = cache.inner().clone();
    tauri::async_runtime::spawn_blocking(move || -> error::AppResult<Option<EpisodeAnnotation>> {
        let root = std::fs::canonicalize(Path::new(&source_path))?;
        annotations::load_annotation_on_demand(&data_root, &root, || {
            match cache.fingerprint_for(&root)? {
                Some(fingerprint) => Ok(fingerprint),
                None => source::episode_fingerprint(&root, &AtomicBool::new(false)),
            }
        })
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn list_machine_annotation_sources(
    auth: State<'_, AuthState>,
    source_path: String,
) -> Result<Vec<String>, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        machine_annotation::list_sources(Path::new(&source_path))
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn load_machine_annotation(
    auth: State<'_, AuthState>,
    source_path: String,
    source_name: Option<String>,
) -> Result<Option<model::MachineAnnotation>, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    ensure_source_directory_responsive(&source_path).await?;
    tauri::async_runtime::spawn_blocking(move || {
        machine_annotation::load_for_review(Path::new(&source_path), source_name.as_deref())
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn load_machine_review(
    app: AppHandle,
    auth: State<'_, AuthState>,
    source_path: String,
    source_name: Option<String>,
) -> Result<machine_review::ReviewView, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    let data_root = app_data_root(&app)?;
    let auth_user = auth.current_user().map_err(|e| e.to_string())?;
    let owner = user_center::source_review_owner(&data_root, auth.inner()).ok();
    ensure_source_directory_responsive(&source_path).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let view = machine_review::load_selected(
            &data_root,
            Path::new(&source_path),
            source_name.as_deref(),
        )
        .map(|state| {
            machine_review::view_for_source(Path::new(&source_path), source_name.as_deref(), state)
        })?;
        if let Some((user, service)) = owner {
            if !source_name
                .as_deref()
                .is_some_and(machine_annotation::is_skeleton_source)
            {
                if let Some(entry) = source_review_queue::pending_batch_rejection(
                    &data_root,
                    &service,
                    &user.username,
                    &source_path,
                )? {
                    return Ok(source_review_queue::local_view(&entry, &user, Some(view)));
                }
            }
            if let Some(entry) = source_review_queue::get(
                &data_root,
                &service,
                &user.username,
                &source_path,
                source_name.as_deref(),
            )? {
                let mut local = source_review_queue::local_view(&entry, &user, Some(view));
                cloud_qc::decorate_view(
                    &data_root,
                    &user.username,
                    Path::new(&source_path),
                    &mut local,
                )?;
                return Ok(local);
            }
        }
        let mut view = view;
        if let Some(user) = auth_user {
            cloud_qc::decorate_view(
                &data_root,
                &user.username,
                Path::new(&source_path),
                &mut view,
            )?;
        }
        Ok::<_, error::AppError>(view)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn reopen_machine_review(
    app: AppHandle,
    auth: State<'_, AuthState>,
    source_path: String,
    source_name: Option<String>,
    expected_event_id: String,
) -> Result<machine_review::ReviewView, String> {
    let data = app_data_root(&app)?;
    let (user, service) =
        user_center::source_review_owner(&data, auth.inner()).map_err(|e| e.to_string())?;
    cloud_qc::require_editable(&data, auth.inner(), Path::new(&source_path))
        .await
        .map_err(|e| e.to_string())?;
    ensure_source_directory_responsive(&source_path).await?;
    tauri::async_runtime::spawn_blocking(move || {
        source_review_queue::reopen_action(
            &data,
            &service,
            &user,
            &source_path,
            source_name.as_deref(),
            &expected_event_id,
        )
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn save_machine_review(
    app: AppHandle,
    auth: State<'_, AuthState>,
    request: machine_review::SaveReviewRequest,
    commit_event: Option<(String, u64)>,
    local_entry: Option<source_review_queue::DeferredReview>,
) -> Result<machine_review::ReviewView, String> {
    let user = auth.require_user().map_err(|error| error.to_string())?;
    let data_root = app_data_root(&app)?;
    let (_, service) =
        user_center::source_review_owner(&data_root, auth.inner()).map_err(|e| e.to_string())?;
    cloud_qc::require_editable(&data_root, auth.inner(), Path::new(&request.source_path))
        .await
        .map_err(|e| e.to_string())?;
    if !request
        .source_name
        .as_deref()
        .is_some_and(machine_annotation::is_skeleton_source)
    {
        let mut entry = local_entry.ok_or_else(|| {
            "ACTION_DRAFT_REQUIRED: 动作修改必须先保存本机草稿，请使用新版客户端".to_string()
        })?;
        entry.request = request;
        return tauri::async_runtime::spawn_blocking(move || {
            let directory = entry.request.source_path.clone();
            let mut view = source_review_queue::submit_action(&data_root, &service, &user, entry)?;
            if service != "offline-local-v1" {
                cloud_qc::decorate_view(
                    &data_root,
                    &user.username,
                    Path::new(&directory),
                    &mut view,
                )?;
            }
            Ok::<_, error::AppError>(view)
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string());
    }
    let existing = {
        let (root, name, data, username) = (
            request.source_path.clone(),
            request.source_name.clone(),
            data_root.clone(),
            user.username.clone(),
        );
        let service = service.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let entry = source_review_queue::get(&data, &service, &username, &root, name.as_deref())?;
            if entry.is_none() && source_review_queue::contains_related(&data, &service, &username, &root, name.as_deref())? {
                return Err(error::AppError::Message("SOURCE_REVIEW_EXISTS: 此数据有另一来源或批量待写结果，请先在待写回提示中确认处理".into()));
            }
            Ok(entry)
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?
    };
    if existing.is_some() {
        return Err(
            "SOURCE_REVIEW_DEFERRED: 此数据有本机待写结果，继续保存到本机，等待确认写回".into(),
        );
    }
    ensure_review_storage_responsive(&request.source_path).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let root = std::path::PathBuf::from(&request.source_path);
        let source_name = request.source_name.clone();
        machine_review::save_with_event_for_user(
            &data_root,
            request,
            &user.display_name,
            &user.username,
            commit_event,
        )
        .map(|state| machine_review::view_for_source(&root, source_name.as_deref(), state))
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn defer_machine_review(
    app: AppHandle,
    auth: State<'_, AuthState>,
    entry: source_review_queue::DeferredReview,
) -> Result<machine_review::ReviewView, String> {
    if auth.workspace_mode().map_err(|e| e.to_string())? == Some(WorkspaceMode::Offline) {
        return Err(entry.error);
    }
    let data = app_data_root(&app)?;
    let (user, service) =
        user_center::source_review_owner(&data, auth.inner()).map_err(|e| e.to_string())?;
    cloud_qc::require_editable(&data, auth.inner(), Path::new(&entry.request.source_path))
        .await
        .map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        source_review_queue::store(&data, &service, &user.username, entry)
            .map(|saved| source_review_queue::local_view(&saved, &user, None))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}
#[tauri::command]
async fn get_pending_source_reviews(
    app: AppHandle,
    auth: State<'_, AuthState>,
    check_storage: bool,
    source_paths: Option<Vec<String>>,
) -> Result<source_review_queue::PendingStatus, String> {
    let data = app_data_root(&app)?;
    let (user, service) =
        user_center::source_review_owner(&data, auth.inner()).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(paths) = source_paths {
            source_review_queue::status_for_paths(&data, &service, &user.username, &paths)
        } else {
            source_review_queue::status(
                &data,
                &service,
                &user.username,
                check_storage && service != "offline-local-v1",
            )
        }
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}
#[tauri::command]
async fn publish_pending_source_reviews(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    operation_id: u64,
) -> Result<source_review_queue::PublishResult, String> {
    let data = app_data_root(&app)?;
    let (user, service) =
        user_center::source_review_owner(&data, auth.inner()).map_err(|e| e.to_string())?;
    let task = control.start(operation_id)?;
    let auth = auth.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _task = &task;
        if !data.join("cloud-qc/data").exists() {
            return source_review_queue::publish(&data, &service, &user, &task.cancelled());
        }
        source_review_queue::publish_with_probe(
            &data,
            &service,
            &user,
            &task.cancelled(),
            &|path| {
                tauri::async_runtime::block_on(cloud_qc::require_editable(&data, &auth, path))?;
                source_path_probe::ensure_review_storage_responsive(path)
            },
        )
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn scan_description_issues(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    source_root: String,
    operation_id: u64,
) -> Result<text_quality::ScanResult, String> {
    let user = auth.require_managed_user().map_err(|e| e.to_string())?;
    if !user.is_manager() {
        return Err("SUPERVISOR_REQUIRED".into());
    }
    let task = control.start(operation_id)?;
    let cancelled = task.cancelled();
    let data = app_data_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _task = task;
        let policy = text_quality::get_policy(&data, Some(Path::new(&source_root)))?.policy;
        text_quality::scan(
            Path::new(&source_root),
            &policy,
            &cancelled,
            &mut |_, path| emit_task_start(&app, operation_id, "text-scan", "扫描人工描述", path),
        )
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn apply_description_corrections(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    source_root: String,
    corrections: Vec<text_quality::Correction>,
    mode: String,
    reason: String,
    operation_id: u64,
) -> Result<Vec<text_quality::ApplyResult>, String> {
    let user = auth.require_managed_user().map_err(|e| e.to_string())?;
    if !user.is_manager() {
        return Err("SUPERVISOR_REQUIRED".into());
    }
    let data = app_data_root(&app)?;
    let task = control.start(operation_id)?;
    let cancelled = task.cancelled();
    tauri::async_runtime::spawn_blocking(move || {
        let _task = task;
        text_quality::apply(
            &data,
            Path::new(&source_root),
            corrections,
            &mode,
            &reason,
            &user.username,
            &cancelled,
        )
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_text_policy(
    app: AppHandle,
    auth: State<'_, AuthState>,
    source_root: Option<String>,
) -> Result<text_quality::PolicyResult, String> {
    auth.require_user().map_err(|e| e.to_string())?;
    let data = app_data_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        text_quality::get_policy(&data, source_root.as_deref().map(Path::new))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}
#[tauri::command]
async fn save_text_policy(
    app: AppHandle,
    auth: State<'_, AuthState>,
    source_root: Option<String>,
    policy: text_quality::Policy,
    revision: String,
) -> Result<text_quality::PolicyResult, String> {
    let user = auth.require_managed_user().map_err(|e| e.to_string())?;
    if !user.is_manager() {
        return Err("SUPERVISOR_REQUIRED".into());
    }
    let data = app_data_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        text_quality::save_policy(
            &data,
            source_root.as_deref().map(Path::new),
            policy,
            &revision,
        )
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}
#[tauri::command]
async fn description_correction_history(
    app: AppHandle,
    auth: State<'_, AuthState>,
) -> Result<Vec<text_quality::History>, String> {
    let user = auth.require_managed_user().map_err(|e| e.to_string())?;
    if !user.is_manager() {
        return Err("SUPERVISOR_REQUIRED".into());
    }
    let data = app_data_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || text_quality::history(&data))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}
#[tauri::command]
async fn undo_description_correction(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    id: String,
    operation_id: u64,
) -> Result<(), String> {
    let user = auth.require_managed_user().map_err(|e| e.to_string())?;
    if !user.is_manager() {
        return Err("SUPERVISOR_REQUIRED".into());
    }
    let data = app_data_root(&app)?;
    let task = control.start(operation_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _task = task;
        text_quality::undo(&data, &id, &user.username)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn reject_pending_machine_review(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    source_path: String,
    reason: String,
    operation_id: u64,
    commit_event: Option<(String, u64)>,
) -> Result<machine_review::RejectionResult, String> {
    let user = auth.require_user().map_err(|error| error.to_string())?;
    if user.role.as_deref() != Some("operator") {
        return Err("REVIEWER_REQUIRED".into());
    }
    let task = control.start(operation_id)?;
    let data_root = app_data_root(&app)?;
    cloud_qc::require_editable(&data_root, auth.inner(), Path::new(&source_path))
        .await
        .map_err(|e| e.to_string())?;
    let (_, service) =
        user_center::source_review_owner(&data_root, auth.inner()).map_err(|e| e.to_string())?;
    let (data, path, username) = (
        data_root.clone(),
        source_path.clone(),
        user.username.clone(),
    );
    let submitted = tauri::async_runtime::spawn_blocking(move || {
        source_review_queue::submitted_review(&data, &service, &username, &path)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    if let Some(submitted) = submitted {
        return Ok(machine_review::RejectionResult::skipped(
            machine_review::RejectionSkip {
                source: "localQueue".into(),
                file: None,
                status: submitted.status,
                reason: format!(
                    "{}{}",
                    submitted.rejection_reason,
                    if submitted.error.is_empty() {
                        String::new()
                    } else {
                        format!("；写回状态：{}", submitted.error)
                    }
                ),
                reviewer: submitted.reviewer,
                updated_at_ms: submitted.created_at_ms,
            },
        ));
    }
    ensure_review_storage_responsive(&source_path).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let _task = task;
        if let Some(event) = commit_event {
            return machine_review::reject_pending_deferred_detailed(
                &data_root,
                Path::new(&source_path),
                &reason,
                &user.display_name,
                &user.username,
                event,
            );
        }
        machine_review::reject_pending_for_user_detailed(
            &data_root,
            Path::new(&source_path),
            &reason,
            &user.display_name,
            &user.username,
        )
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn list_my_machine_reviews(
    app: AppHandle,
    auth: State<'_, AuthState>,
    source_paths: Vec<String>,
) -> Result<Vec<machine_review::AccountReview>, String> {
    let user = auth.require_user().map_err(|error| error.to_string())?;
    let data_root = app_data_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        machine_review::list_account_reviews(&data_root, &source_paths, &user.username)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn save_episode_annotation(
    app: AppHandle,
    auth: State<'_, AuthState>,
    request: SaveAnnotationRequest,
) -> Result<EpisodeAnnotation, String> {
    let user = auth.require_user().map_err(|error| error.to_string())?;
    let data_root = app_data_root(&app)?;
    let saved = tauri::async_runtime::spawn_blocking({
        let data_root = data_root.clone();
        move || -> error::AppResult<EpisodeAnnotation> {
            let root = std::fs::canonicalize(Path::new(&request.source_path))?;
            let fingerprint = source::episode_fingerprint(&root, &AtomicBool::new(false))?;
            annotations::save_annotation_with_source_description(
                &data_root,
                &root,
                &fingerprint,
                &user,
                request,
            )
        }
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())?;
    Ok(saved)
}

#[tauri::command]
async fn list_annotated_episodes(
    app: AppHandle,
    auth: State<'_, AuthState>,
) -> Result<Vec<AnnotatedEpisodeSummary>, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    let data_root = app_data_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || annotations::list_annotations(&data_root))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn resolve_source_path(
    app: AppHandle,
    auth: State<'_, AuthState>,
    path: String,
    batch_root: Option<bool>,
) -> Result<String, String> {
    auth.require_user().map_err(|e| e.to_string())?;
    let probe_root = dataset_layout::share_root(Path::new(&path))
        .or_else(|| Path::new(&path).parent())
        .unwrap_or(Path::new(&path));
    ensure_source_directory_responsive(&probe_root.to_string_lossy()).await?;
    let data_root = app_data_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let resolved = dataset_layout::resolve(Path::new(&path))?;
        dataset_layout::cache_registry(&data_root, &resolved)?;
        Ok::<String, error::AppError>(if batch_root.unwrap_or(false) {
            dataset_layout::batch_root(&resolved)
                .map(|root| root.to_string_lossy().into_owned())
                .unwrap_or_default()
        } else {
            resolved.to_string_lossy().into_owned()
        })
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn review_identity_path(
    app: AppHandle,
    auth: State<'_, AuthState>,
    path: String,
) -> Result<String, String> {
    auth.require_user().map_err(|e| e.to_string())?;
    let data = app_data_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || -> error::AppResult<String> {
        let old = dataset_layout::historical_paths_cached(&data, Path::new(&path))?;
        Ok(old
            .last()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or(path))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn rename_batch_folder(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    index_cache: State<'_, SourceIndexCache>,
    source_path: String,
    name: String,
    operation_id: u64,
) -> Result<batch_rename::RenameResult, String> {
    let user = auth.require_user().map_err(|e| e.to_string())?;
    let task = control.start(operation_id)?;
    let data = app_data_root(&app)?;
    let (source, key) = tauri::async_runtime::spawn_blocking({
        let data = data.clone();
        move || -> error::AppResult<_> {
            let source = batch_rename::source(Path::new(&source_path), &data)?;
            let key = batch_rename::claim_key(&source)?;
            Ok((source, key))
        }
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    if auth.workspace_mode().map_err(|e| e.to_string())? == Some(WorkspaceMode::Offline)
        && key.is_some()
    {
        return Err("MANAGED_MODE_REQUIRED: 共享审核批次更名需要登录核对领取归属；离线模式可更名普通本地批次".into());
    }
    if !user.is_manager() {
        if let Some(key) = key {
            let claims = user_center::task_claims(
                &data,
                auth.inner(),
                "lookup",
                serde_json::json!({"keys":[key]}),
            )
            .await
            .map_err(|e| e.to_string())?;
            let values = claims["claims"]
                .as_array()
                .ok_or("无法核对批次领取归属，请重试")?;
            if values
                .iter()
                .any(|claim| claim["username"].as_str() != Some(user.username.as_str()))
            {
                return Err("BATCH_RENAME_FAILED: 该批次由其他审核员领取，请联系管理员更名".into());
            }
        }
    }
    let index_cache = index_cache.inner().clone();
    tauri::async_runtime::spawn_blocking(move || -> error::AppResult<_> {
        let _task = task;
        if _task.cancelled.load(Ordering::Acquire) {
            return Err(error::AppError::Cancelled);
        }
        let mut renamed = batch_rename::rename(&data, &source, &name)?;
        if let Err(error) = index_cache.clear() {
            renamed
                .warning
                .push_str(&format!(" 本机读取缓存清理失败，请重新加载：{error}"));
        }
        Ok(renamed)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn scan_source(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    index_cache: State<'_, SourceIndexCache>,
    path: String,
    operation_id: u64,
    catalog_hint: Option<source::CatalogHint>,
) -> Result<ScanResult, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    let task = control.start(operation_id)?;
    let cancelled = task.cancelled();
    let index_cache = index_cache.inner().clone();
    emit_task_start(&app, operation_id, "scan", "准备扫描", &path);
    tauri::async_runtime::spawn_blocking(move || -> error::AppResult<ScanResult> {
        let _task = task;
        let _progress = source::enter_operation_progress(operation_id);
        let root = Path::new(&path);
        let result = match catalog_hint.as_ref() {
            Some(hint) => {
                source::scan_source_catalog_with_hint(root, Some(&app), &cancelled, Some(hint))?
            }
            None => source::scan_source_catalog(root, Some(&app), &cancelled)?,
        };
        index_cache.clear()?;
        Ok(result)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn skeleton_model_library(
    app: AppHandle,
    auth: State<'_, AuthState>,
    root: Option<String>,
) -> Result<skeleton_library::LibraryInfo, String> {
    auth.require_user().map_err(|e| e.to_string())?;
    let data = base_app_data_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || match root {
        Some(root) => skeleton_library::configure(&data, &root),
        None => skeleton_library::info(&data),
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn load_skeleton_model(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    source_path: String,
    revision: String,
    operation_id: u64,
) -> Result<model::SkeletonSeries, String> {
    auth.require_user().map_err(|e| e.to_string())?;
    let task = control.start(operation_id)?;
    let data = base_app_data_root(&app)?;
    let alias_data = app_data_root(&app)?;
    ensure_source_directory_responsive(&source_path).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let _task = &task;
        skeleton_library::load_with_aliases(
            &data,
            &alias_data,
            Path::new(&source_path),
            &revision,
            &task.cancelled(),
        )
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn load_episode(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    index_cache: State<'_, SourceIndexCache>,
    path: String,
    operation_id: u64,
) -> Result<EpisodeData, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    let task = control.start(operation_id)?;
    let cancelled = task.cancelled();
    let index_cache = index_cache.inner().clone();
    emit_task_start(&app, operation_id, "scan", "准备加载记录", &path);
    tauri::async_runtime::spawn_blocking(move || {
        let _task = task;
        let _progress = source::enter_operation_progress(operation_id);
        let root = Path::new(&path);
        match index_cache.index_for(root)? {
            Some(index) => source::load_episode_with_index(root, &index, &cancelled),
            None if source::is_segment_episode(root) => {
                let index = source::scan_episode_index(root, Some(&app), &cancelled)?;
                let data = source::load_episode_with_index(root, &index, &cancelled)?;
                index_cache.store(index)?;
                Ok(data)
            }
            None => source::load_episode_for_review(root, Some(&app), &cancelled),
        }
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn validate_episode(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    cache: State<'_, ValidationCache>,
    index_cache: State<'_, SourceIndexCache>,
    path: String,
    operation_id: u64,
) -> Result<EpisodeValidationResult, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    let task = control.start(operation_id)?;
    let cancelled = task.cancelled();
    let cache = cache.inner().clone();
    let index_cache = index_cache.inner().clone();
    let reports_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|error| format!("无法定位应用报告目录: {error}"))?
        .join("reports");
    emit_task_start(&app, operation_id, "validate", "准备数据检查", &path);
    tauri::async_runtime::spawn_blocking(move || -> error::AppResult<EpisodeValidationResult> {
        let _task = task;
        let _progress = source::enter_operation_progress(operation_id);
        let root = Path::new(&path);
        let index = match index_cache.index_for(root)? {
            Some(index) => index,
            None => source::scan_episode_index(root, Some(&app), &cancelled)?,
        };
        let before = index.fingerprint.clone();
        let summary = index.summary.clone();
        let mut report =
            validation::validate_episode_with_index(root, &index, Some(&app), &cancelled)?;
        emit_task_start(&app, operation_id, "validate", "复核源数据变更", &path);
        let after = source::episode_fingerprint(root, &cancelled)?;
        if before != after {
            return Err(error::AppError::Message(
                "数据在扫描或检查后发生变化，请重新扫描后检查".into(),
            ));
        }
        validation::persist_background_report(&mut report, &after, &reports_dir, &cancelled)?;
        cache.store(root, after, report.clone())?;
        index_cache.store(index)?;
        Ok(EpisodeValidationResult { report, summary })
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn import_episode(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    source_path: String,
    destination_parent: String,
    operation_id: u64,
) -> Result<ImportResult, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    let task = control.start(operation_id)?;
    let cancelled = task.cancelled();
    let reports_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|error| format!("无法定位应用报告目录: {error}"))?
        .join("reports");
    emit_task_start(
        &app,
        operation_id,
        "import",
        "导入预检",
        &destination_parent,
    );
    tauri::async_runtime::spawn_blocking(move || -> error::AppResult<ImportResult> {
        let _task = task;
        let _progress = source::enter_operation_progress(operation_id);
        let source_path = Path::new(&source_path);
        let before = source::episode_fingerprint(source_path, &cancelled)?;
        let mut report =
            validation::validate_episode_full_for_import(source_path, Some(&app), &cancelled)?;
        let after = source::episode_fingerprint(source_path, &cancelled)?;
        if before != after {
            return Err(error::AppError::Message(
                "数据在导入检查过程中发生变化，请重新导入".into(),
            ));
        }
        validation::persist_background_report(&mut report, &after, &reports_dir, &cancelled)?;
        let mut result = importer::import_episode(
            source_path,
            Path::new(&destination_parent),
            Some(&app),
            &cancelled,
        )?;
        result.validation_report = Some(report);
        Ok(result)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn prepare_import_workspace(
    app: AppHandle,
    auth: State<'_, AuthState>,
    source_path: String,
) -> Result<String, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    let data_root = app_data_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        storage::managed_import_root(&data_root, Path::new(&source_path))
            .map(|path| path.display().to_string())
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn record_operation_error(
    app: AppHandle,
    auth: State<'_, AuthState>,
    request: RecordOperationErrorRequest,
) -> Result<OperationErrorRecord, String> {
    let user = auth.require_user().map_err(|error| error.to_string())?;
    let data_root = app_data_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        operation_history::record_error(&data_root, user, request)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn list_operation_errors(
    app: AppHandle,
    auth: State<'_, AuthState>,
) -> Result<Vec<OperationErrorRecord>, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    let data_root = app_data_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || operation_history::list_errors(&data_root))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn inspect_import_destination(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    source_path: String,
    destination_parent: String,
    operation_id: u64,
) -> Result<ImportPreflight, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    let task = control.start(operation_id)?;
    let cancelled = task.cancelled();
    emit_task_start(
        &app,
        operation_id,
        "import",
        "检查导入目标",
        &destination_parent,
    );
    tauri::async_runtime::spawn_blocking(move || {
        let _task = task;
        let _progress = source::enter_operation_progress(operation_id);
        storage::inspect_import(
            Path::new(&source_path),
            Path::new(&destination_parent),
            &cancelled,
        )
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn cleanup_partial_import(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    destination_parent: String,
    partial_path: String,
    operation_id: u64,
) -> Result<(), String> {
    auth.require_user().map_err(|error| error.to_string())?;
    let task = control.start(operation_id)?;
    let cancelled = task.cancelled();
    emit_task_start(
        &app,
        operation_id,
        "import",
        "清理未完成导入",
        &partial_path,
    );
    tauri::async_runtime::spawn_blocking(move || -> error::AppResult<()> {
        let _task = task;
        let _progress = source::enter_operation_progress(operation_id);
        if cancelled.load(Ordering::Acquire) {
            return Err(error::AppError::Cancelled);
        }
        storage::cleanup_partial_import(Path::new(&destination_parent), Path::new(&partial_path))?;
        if cancelled.load(Ordering::Acquire) {
            return Err(error::AppError::Cancelled);
        }
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}
#[tauri::command]
async fn list_partial_imports(
    auth: State<'_, AuthState>,
    destination_parent: String,
) -> Result<Vec<PartialImport>, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        storage::list_partial_imports(Path::new(&destination_parent))
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[derive(Default)]
struct ExportOutputs {
    owner: String,
    single: Vec<String>,
    batch: Vec<String>,
}

fn remember_export_outputs(app: &AppHandle, owner: String, paths: Vec<String>, batch: bool) {
    if let Ok(mut outputs) = app.state::<Mutex<ExportOutputs>>().lock() {
        if outputs.owner != owner {
            *outputs = ExportOutputs {
                owner,
                ..Default::default()
            };
        }
        if batch {
            outputs.batch = paths;
        } else {
            outputs.single = paths;
        }
    }
}

#[tauri::command]
async fn open_export_output(
    app: AppHandle,
    auth: State<'_, AuthState>,
    outputs: State<'_, Mutex<ExportOutputs>>,
    path: String,
) -> Result<(), String> {
    let user = auth.require_user().map_err(|error| error.to_string())?;
    let permitted = outputs.lock().is_ok_and(|outputs| {
        outputs.owner == user.username
            && (outputs.single.contains(&path) || outputs.batch.contains(&path))
    });
    if !permitted {
        return Err("此路径不是当前账号本次导出的文件。".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let info = std::fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
        if !info.is_file() && !info.is_dir() {
            return Err("导出结果已被移走或替换。".into());
        }
        app.opener()
            .open_path(path, None::<&str>)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn export_episode(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    cache: State<'_, ValidationCache>,
    request: ExportCommandRequest,
    operation_id: u64,
) -> Result<ExportResult, String> {
    let exported_by = auth.require_user().map_err(|error| error.to_string())?;
    let ExportCommandRequest {
        source_path,
        destination_parent,
        format,
        acknowledge_warnings,
        range,
    } = request;
    let task = control.start(operation_id)?;
    let cancelled = task.cancelled();
    let cache = cache.inner().clone();
    let data_root = app_data_root(&app)?;
    emit_task_start(&app, operation_id, "export", "准备导出", &source_path);
    tauri::async_runtime::spawn_blocking(move || -> error::AppResult<ExportResult> {
        let _task = task;
        let _progress = source::enter_operation_progress(operation_id);
        let root = Path::new(&source_path);
        let index = source::scan_episode_index(root, None, &cancelled)?;
        let report = cache.report_for(root, &index.fingerprint)?;
        let canonical_root = std::fs::canonicalize(root)?;
        let annotation =
            annotations::load_annotation(&data_root, &canonical_root, &index.fingerprint)?;
        let result = export::export_episode_with_index(
            export::ExportJob {
                format,
                source_path: root,
                destination_parent: Path::new(&destination_parent),
                validation_report: &report,
                annotation: annotation.as_ref(),
                exported_by: &exported_by,
                acknowledge_warnings,
                requested_range: range,
                app: Some(&app),
                cancelled: &cancelled,
            },
            &index,
        )?;
        remember_export_outputs(
            &app,
            exported_by.username,
            vec![result.output_path.clone()],
            false,
        );
        Ok(result)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn export_annotated_episodes(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    cache: State<'_, ValidationCache>,
    request: BatchExportCommandRequest,
    operation_id: u64,
) -> Result<BatchExportResult, String> {
    let user = auth.require_user().map_err(|error| error.to_string())?;
    let destination_parent = request.destination_parent.clone();
    let task = control.start(operation_id)?;
    let cancelled = task.cancelled();
    let cache = cache.inner().clone();
    let data_root = app_data_root(&app)?;
    let reports_dir = data_root.join("reports");
    emit_task_start(
        &app,
        operation_id,
        "export",
        "准备批量导出",
        &destination_parent,
    );
    tauri::async_runtime::spawn_blocking(move || -> error::AppResult<BatchExportResult> {
        let _task = task;
        let _progress = source::enter_operation_progress(operation_id);
        let owner = user.username.clone();
        let result = export::export_annotated_episodes(export::BatchExportJob {
            request,
            data_root: &data_root,
            reports_dir: &reports_dir,
            cache: &cache,
            processed_by: user,
            app: Some(&app),
            cancelled: &cancelled,
        })?;
        remember_export_outputs(
            &app,
            owner,
            result
                .items
                .iter()
                .filter_map(|item| {
                    item.result
                        .as_ref()
                        .map(|output| output.output_path.clone())
                })
                .collect(),
            true,
        );
        Ok(result)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn export_validation_report(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    cache: State<'_, ValidationCache>,
    source_path: String,
    destination_parent: String,
    operation_id: u64,
) -> Result<ReportExportResult, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    let task = control.start(operation_id)?;
    let cancelled = task.cancelled();
    let cache = cache.inner().clone();
    emit_task_start(
        &app,
        operation_id,
        "export",
        "准备导出检查报告",
        &source_path,
    );
    tauri::async_runtime::spawn_blocking(move || -> error::AppResult<ReportExportResult> {
        let _task = task;
        let _progress = source::enter_operation_progress(operation_id);
        let root = Path::new(&source_path);
        let fingerprint = source::episode_fingerprint(root, &cancelled)?;
        let report = cache.report_for(root, &fingerprint)?;
        validation::export_report(
            &report,
            root,
            Path::new(&destination_parent),
            Some(&app),
            &cancelled,
        )
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
fn cancel_task(control: State<'_, TaskControl>, operation_id: u64) -> bool {
    control.cancel(operation_id)
}

#[tauri::command]
async fn get_preview_location(
    app: AppHandle,
    auth: State<'_, AuthState>,
) -> Result<adaptive_preview::PreviewLocation, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    let data_root = app_data_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        adaptive_preview::read_location(&data_root).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn set_preview_location(
    app: AppHandle,
    auth: State<'_, AuthState>,
    location: adaptive_preview::PreviewLocation,
) -> Result<adaptive_preview::PreviewLocation, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    let data_root = app_data_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        adaptive_preview::save_location(&data_root, location).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn get_video_source(
    app: AppHandle,
    auth: State<'_, AuthState>,
    media_stream_server: State<'_, Option<MediaStreamServer>>,
    playback_cache: State<'_, playback_cache::PlaybackCache>,
    root: String,
    stream: String,
) -> Result<VideoSource, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    let data_root = app_data_root(&app)?;
    let media_stream_server = media_stream_server.inner().clone();
    let playback_cache = playback_cache.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut source = source::video_source(Path::new(&root), &stream, Some(&app))
            .map_err(|error| error.to_string())?;
        source.local_playback = playback_cache
            .resolve(Path::new(&root), &mut source.paths)
            .map_err(|error| error.to_string())?;
        if let Some(server) = media_stream_server
            .as_ref()
            .filter(|_| !source.local_playback)
        {
            match adaptive_preview::register_preview(
                &data_root,
                Path::new(&root),
                &stream,
                &source,
                server,
            ) {
                Ok(paths) => source.adaptive_paths = paths,
                Err(error) => source.preview_error = Some(error.to_string()),
            }
        }
        let scope = app.asset_protocol_scope();
        for path in &mut source.paths {
            let file_path = PathBuf::from(path.as_str());
            if let Some(server) = media_stream_server.as_ref() {
                // The loopback route already restricts access to this exact file.
                // Asset-protocol registration duplicates filesystem work and is
                // only needed when the loopback service is unavailable.
                *path = server
                    .register(&file_path, &stream)
                    .map_err(|error| error.to_string())?;
            } else {
                scope
                    .allow_file(&file_path)
                    .map_err(|error| error.to_string())?;
            }
        }
        Ok(source)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn prepare_local_playback(
    app: AppHandle,
    auth: State<'_, AuthState>,
    control: State<'_, TaskControl>,
    playback_cache: State<'_, playback_cache::PlaybackCache>,
    root: String,
    streams: Vec<String>,
    operation_id: u64,
) -> Result<playback_cache::CacheResult, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    if streams.is_empty() || streams.len() > 7 {
        return Err("请选择当前录制中可用的相机".into());
    }
    let task = control.start(operation_id)?;
    let cancelled = task.cancelled();
    let cache = playback_cache.inner().clone();
    let data_root = app_data_root(&app)?;
    emit_task_start(
        &app,
        operation_id,
        "playback-cache",
        "准备本地流畅播放",
        &root,
    );
    tauri::async_runtime::spawn_blocking(
        move || -> error::AppResult<playback_cache::CacheResult> {
            let _task = task;
            let _progress = source::enter_operation_progress(operation_id);
            let started = std::time::Instant::now();
            let mut paths = Vec::new();
            for stream in streams {
                if cancelled.load(Ordering::Acquire) {
                    return Err(error::AppError::Cancelled);
                }
                paths.extend(
                    source::video_source(Path::new(&root), &stream, Some(&app))?
                        .paths
                        .into_iter()
                        .map(PathBuf::from),
                );
            }
            cache.prepare(
                &data_root,
                Path::new(&root),
                paths,
                &cancelled,
                |phase, done, total, path| {
                    source::emit_progress(
                        Some(&app),
                        ProgressPayload {
                            task: "playback-cache".into(),
                            phase: phase.into(),
                            current: done,
                            total,
                            bytes_done: done,
                            total_bytes: total,
                            current_path: path.display().to_string(),
                            elapsed_ms: started.elapsed().as_millis(),
                        },
                    );
                },
            )
        },
    )
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn get_jpeg_stream_source(
    auth: State<'_, AuthState>,
    media_stream_server: State<'_, Option<MediaStreamServer>>,
    root: String,
    stream: String,
) -> Result<Option<String>, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    let media_stream_server = media_stream_server.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Some(directory) = source::jpeg_stream_directory(Path::new(&root), &stream)
            .map_err(|error| error.to_string())?
        else {
            return Ok(None);
        };
        let Some(server) = media_stream_server.as_ref() else {
            return Ok(None);
        };
        server
            .register_jpeg_directory(&directory)
            .map(Some)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn diagnose_video_failure(
    auth: State<'_, AuthState>,
    root: String,
    stream: String,
    frame_id: u64,
) -> Result<Option<String>, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    ensure_source_directory_responsive(&root).await?;
    tauri::async_runtime::spawn_blocking(move || {
        source::diagnose_video_failure(Path::new(&root), &stream, frame_id)
            .map_err(media_diagnostics::diagnostic_io_error)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn read_frame(
    app: AppHandle,
    auth: State<'_, AuthState>,
    index_cache: State<'_, SourceIndexCache>,
    mp4_preview_cache: State<'_, Mp4PreviewCache>,
    root: String,
    stream: String,
    frame_id: u64,
) -> Result<FramePayload, String> {
    auth.require_user().map_err(|error| error.to_string())?;
    let index_cache = index_cache.inner().clone();
    let mp4_preview_cache = mp4_preview_cache.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let root_path = Path::new(&root);
        if source::is_mp4_stream(root_path, &stream) {
            let bytes = if let Some(bytes) = mp4_preview_cache.get(root_path, &stream, frame_id)? {
                bytes
            } else {
                let frames =
                    source::read_mp4_preview_batch(root_path, &stream, frame_id, Some(&app))?;
                mp4_preview_cache.insert_batch(root_path, &stream, frames)?;
                mp4_preview_cache
                    .get(root_path, &stream, frame_id)?
                    .ok_or_else(|| {
                        error::AppError::MissingPath(format!("{stream} MP4 帧 {frame_id}"))
                    })?
            };
            return Ok::<FramePayload, error::AppError>(FramePayload {
                mime_type: "image/jpeg".into(),
                data: BASE64.encode(bytes.as_slice()),
            });
        }
        let mut index = index_cache.index_for(root_path)?;
        if index.is_none() && source::is_segment_episode(root_path) {
            let cancelled = AtomicBool::new(false);
            let scanned = source::scan_episode_index(root_path, Some(&app), &cancelled)?;
            index_cache.store(scanned.clone())?;
            index = Some(scanned);
        }
        let (mime_type, bytes) = source::read_frame_with_index(
            root_path,
            &stream,
            frame_id,
            index.as_ref(),
            Some(&app),
        )?;
        Ok::<FramePayload, error::AppError>(FramePayload {
            mime_type,
            data: BASE64.encode(bytes),
        })
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

pub fn run() {
    let _ = rustls::crypto::ring::default_provider().install_default();

    let media_stream_server = MediaStreamServer::start().ok();
    let outbound_media_server = outbound_media::OutboundMediaServer::start().ok();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(AuthState::default())
        .manage(d1::DeviceState::default())
        .manage(d1_ota::OtaState::default())
        .manage(d1_ssh::SshState::default())
        .manage(d1_logs::ReportState::default())
        .manage(TaskControl::default())
        .manage(Mutex::new(ExportOutputs::default()))
        .manage(updater::UpdateState::default())
        .manage(review_outbox::OutboxState::default())
        .manage(Arc::new(task_center::QcCache::default()))
        .manage(ValidationCache::default())
        .manage(SourceIndexCache::default())
        .manage(Mp4PreviewCache::default())
        .manage(media_stream_server)
        .manage(outbound_media_server)
        .manage(playback_cache::PlaybackCache::default())
        .manage(review_catalog::ReviewCatalogCache::default())
        .setup(|app| {
            if let (Some(media), Ok(data)) = (
                app.state::<Option<outbound_media::OutboundMediaServer>>()
                    .inner(),
                base_app_data_root(app.handle()),
            ) {
                media.start_cache_maintenance(data);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            d1_availability,
            d1_renew_usb_address,
            d1_wifi_inventory,
            d1_wifi_connect,
            d1_read_page,
            d1_device_page_request,
            d1_device_page_read_batch,
            d1_run_diagnostics,
            video_recovery_environment,
            run_video_recovery,
            d1_ota_service,
            d1_ota_preview,
            d1_ota_submit,
            d1_ota_status,
            d1_ota_check_device,
            d1_ota_history,
            d1_ota_log_preview,
            d1_logs_service,
            d1_logs_preview,
            d1_logs_upload,
            d1_clear_session,
            d1_preview_bundle,
            d1_export_bundle,
            get_auth_status,
            select_workspace_mode,
            clear_workspace_mode,
            check_for_app_update,
            list_historical_installers,
            download_historical_installer,
            pause_historical_installer,
            download_app_update,
            install_app_update,
            configure_user_center,
            login_account,
            register_account,
            update_current_display_name,
            logout_account,
            record_annotation_audit,
            record_review_audit,
            persist_review_audit,
            flush_review_audit_queue,
            get_review_audit_queue_status,
            client_management,
            source_writeback_management,
            get_review_dashboard,
            get_supervision_dashboard,
            batch_create_supervision_accounts,
            set_supervision_account_status,
            delete_supervision_account,
            export_supervision_report,
            export_reviewed_sessions,
            scan_reviewed_sessions,
            set_supervision_assigned_tasks,
            update_operations_alert,
            transfer_supervision_assignment,
            create_quality_review,
            scan_supervision_tasks,
            update_supervision_task_detail,
            import_supervision_task_details,
            import_supervision_annotations,
            list_task_definitions,
            list_assigned_task_definitions,
            get_assigned_tasks,
            get_assigned_task_activity,
            get_assigned_source_root,
            scan_task_center,
            read_task_index,
            refresh_task_index,
            rebuild_task_index,
            get_task_center_root,
            set_task_center_root,
            task_center_claims,
            cloud_qc_configure,
            cloud_qc_call,
            outbound_review_call,
            outbound_clip_export,
            cloud_qc_fetch,
            cloud_qc_sync,
            cloud_qc_pending,
            cloud_qc_access,
            set_assigned_source_root,
            create_task_definition,
            import_task_template_config,
            delete_task_definition,
            suggest_trajectory_code,
            load_episode_annotation,
            load_machine_annotation,
            list_machine_annotation_sources,
            load_machine_review,
            save_machine_review,
            reopen_machine_review,
            defer_machine_review,
            get_pending_source_reviews,
            publish_pending_source_reviews,
            scan_description_issues,
            apply_description_corrections,
            get_text_policy,
            save_text_policy,
            description_correction_history,
            undo_description_correction,
            reject_pending_machine_review,
            list_my_machine_reviews,
            save_episode_annotation,
            list_annotated_episodes,
            scan_source,
            resolve_source_path,
            rename_batch_folder,
            review_identity_path,
            load_episode,
            skeleton_model_library,
            load_skeleton_model,
            validate_episode,
            prepare_import_workspace,
            inspect_import_destination,
            import_episode,
            list_partial_imports,
            cleanup_partial_import,
            record_operation_error,
            list_operation_errors,
            export_episode,
            open_export_output,
            export_annotated_episodes,
            export_validation_report,
            cancel_task,
            get_video_source,
            prepare_local_playback,
            get_jpeg_stream_source,
            read_frame,
            diagnose_video_failure,
            get_preview_location,
            set_preview_location
        ])
        .build(tauri::generate_context!())
        .expect("error while building Delta Viewer")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                // Tauri exits the process directly, so managed-state Drop is
                // insufficient for normal-exit cleanup.
                app.state::<playback_cache::PlaybackCache>().clear();
                if let Some(media) = app
                    .state::<Option<outbound_media::OutboundMediaServer>>()
                    .inner()
                {
                    media.close_cache();
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::TaskControl;

    #[test]
    fn allows_only_one_long_task() {
        let control = TaskControl::default();
        let first = control.start(1).unwrap();
        assert!(control.start(2).is_err());
        drop(first);
        assert!(control.start(2).is_ok());
    }

    #[test]
    fn delayed_cancellation_cannot_target_a_new_operation() {
        let control = TaskControl::default();
        let first = control.start(101).unwrap();

        assert!(!control.cancel(202));
        assert!(!first.is_cancelled());
        assert!(control.cancel(101));
        assert!(first.is_cancelled());

        drop(first);
        let second = control.start(202).unwrap();
        assert!(!control.cancel(101));
        assert!(!second.is_cancelled());
    }
}
