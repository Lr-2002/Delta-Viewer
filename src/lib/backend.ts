export function isSkeletonAnnotationSource(name?: string): boolean {
  const file = (name ?? "").replace(/^(?:\.session_meta\/|\.\/)/, "");
  return !file.startsWith(".") && file.endsWith(".json") && file.toLowerCase().includes("skeleton") && !/[\\/:\0]/.test(file);
}
import { tr } from "./i18n";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { confirm, open } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import packageInfo from "../../package.json";
import d1Configuration from "../../config/d1-manager.json";
import type { DeviceAvailability, DeviceConnectionMode, DeviceBundlePreview, DeviceBundleRequest, DeviceRun, DevicePage, DevicePageApiRequest, DevicePageApiResponse, DevicePageRequest, DeviceUpgradeRequest, OtaLogRecord, WifiSnapshot, WifiNetwork, OtaServiceStatus, OtaPreview, OtaSubmitResult, DeviceOtaStatus, DiagnosticServiceStatus, LogPreview, LogUploadReceipt, VideoRecoveryEnvironment, VideoRecoveryResult } from "./d1";

const browserOtaStatus = ():OtaServiceStatus => ({enabled:false,origin:null,channel:null,trust:"digest_only",trustKeyId:null,detail:"请在桌面客户端使用应用升级。"});
const browserLogStatus = ():DiagnosticServiceStatus => ({enabled:false,origin:null,detail:"请在桌面客户端上传诊断日志。"});
export async function getOtaServiceStatus():Promise<OtaServiceStatus> {
  if(!isTauriRuntime())return browserOtaStatus();
  return invoke("d1_ota_service");
}
export async function previewOtaRelease(operationId:number):Promise<OtaPreview> {
  if(!isTauriRuntime())throw new Error("请在桌面客户端读取升级版本。");
  return invoke("d1_ota_preview",{operationId});
}
export async function submitOtaToDevice(request:DeviceUpgradeRequest,operationId:number,previewId:string):Promise<OtaSubmitResult> {
  if(!isTauriRuntime())throw new Error("请在桌面客户端升级设备。");
  return invoke("d1_ota_submit",{previewId,request:{...request,apAddress:request.apAddress??null},operationId});
}
export async function readDeviceOtaStatus(request:DeviceUpgradeRequest):Promise<DeviceOtaStatus> {
  if(!isTauriRuntime())throw new Error("请在桌面客户端读取设备升级状态。");
  return invoke("d1_ota_status",{request:{...request,apAddress:request.apAddress??null}});
}
export async function checkDeviceOtaRelease(request:DeviceUpgradeRequest,previewId:string,operationId:number):Promise<DeviceOtaStatus> {
  if(!isTauriRuntime())throw new Error("请在桌面客户端检查设备版本。");
  return invoke("d1_ota_check_device",{request:{...request,apAddress:request.apAddress??null},previewId,operationId});
}
export async function readOtaHistory():Promise<OtaLogRecord[]> {
  if(!isTauriRuntime())return [];
  return invoke("d1_ota_history");
}
export async function previewOtaLogs(recordId:string,operationId:number,source?:string):Promise<LogPreview> {
  if(!isTauriRuntime())throw new Error("请在桌面客户端读取升级日志。");
  return invoke("d1_ota_log_preview",{recordId,operationId,source:source??null});
}
export async function getDiagnosticServiceStatus():Promise<DiagnosticServiceStatus> {
  if(!isTauriRuntime())return browserLogStatus();
  return invoke("d1_logs_service");
}
export async function previewDiagnosticLogs(source:string,operationId:number,runId?:string):Promise<LogPreview> {
  if(!isTauriRuntime())throw new Error("请在桌面客户端读取采集会话日志。");
  return invoke("d1_logs_preview",{source,operationId,runId:runId??null});
}
export async function confirmDeviceOtaUpgrade(version:string):Promise<boolean> {
  const message=`即将升级设备至${version}。请先停止录制、自检和压力测试，并保持供电及设备连接。升级过程中请勿关机或断电。是否继续？`;
  return isTauriRuntime()?confirm(tr(message),{title:tr("确认设备升级"),kind:"warning",okLabel:tr("确认"),cancelLabel:tr("取消")}):window.confirm(tr(message));
}
export async function uploadDiagnosticLogs(previewId:string,operationId:number):Promise<LogUploadReceipt> {
  if(!isTauriRuntime())throw new Error("请在桌面客户端上传诊断日志。");
  return invoke("d1_logs_upload",{request:{previewId},operationId});
}
export async function chooseSessionDirectory(title:string):Promise<string|null> {
  if(!isTauriRuntime())return null;
  const selection = await open({directory:true,multiple:false,title:tr(title)});
  return typeof selection === "string" ? selection : null;
}
export async function chooseVideoRecoveryDirectory():Promise<string|null> {
  if(!isTauriRuntime())return null;
  const selection=await open({directory:true,multiple:false,title:tr("选择录制目录")});
  return typeof selection==="string"?selection:null;
}
export async function chooseVideoRecoveryFile():Promise<string|null> {
  if(!isTauriRuntime())return null;
  const selection=await open({directory:false,multiple:false,title:tr("选择视频文件"),filters:[{name:tr("视频文件"),extensions:["mp4","mov","m4v"]}]});
  return typeof selection==="string"?selection:null;
}
export async function getVideoRecoveryEnvironment():Promise<VideoRecoveryEnvironment> {
  if(!isTauriRuntime())return {available:false,portable:false,ffmpegAvailable:false,blackPaddingAvailable:false,message:"请在桌面客户端使用本机视频恢复。"};
  return invoke("video_recovery_environment");
}
export async function runVideoRecovery(input:string,operationId:number,expectedFrames?:number,fallbackFps?:string):Promise<VideoRecoveryResult> {
  if(!isTauriRuntime())throw new Error("请在桌面客户端使用本机视频恢复。");
  return invoke("run_video_recovery",{request:{input,expectedFrames:expectedFrames??null,fallbackFps:fallbackFps??null},operationId});
}
export async function getDeviceAvailability(interfaceId?:string,apAddress?:string,connectionMode?:DeviceConnectionMode): Promise<DeviceAvailability> {
  if (isTauriRuntime()) return invoke("d1_availability", {interfaceId:interfaceId??null,apAddress:apAddress??null,connectionMode:connectionMode??null});
  return {connection:"not_connected",identity:null,observation:null,error:null,attemptedAddress:null,selectedInterfaceId:null,realDeviceEnabled:false,configuration:{...d1Configuration,diagnosticUpload:{enabled:false,endpoint:null,status:"waiting_interface"},deviceOta:{...d1Configuration.deviceOta,scheme:null,enabled:false,status:"waiting_interface"}},
    linkDiscovery:{status:"unsupported",platform:"browser",observedAtMs:Date.now(),candidates:[],error:null}};
}
export async function runDeviceDiagnostics(interfaceId:string,operationId:number,apAddress?:string,connectionMode?:DeviceConnectionMode): Promise<DeviceRun> {
  if (!isTauriRuntime()) throw new Error("请在桌面客户端连接 D1 后检测。");
  return invoke("d1_run_diagnostics",{request:{interfaceId,apAddress:apAddress??null,connectionMode:connectionMode??null},operationId});
}
export async function clearDeviceSession(): Promise<void> { if(isTauriRuntime()) await invoke("d1_clear_session"); }
export async function previewDeviceBundle(request:DeviceBundleRequest): Promise<DeviceBundlePreview> {
  if(!isTauriRuntime()) throw new Error("请在桌面客户端预览并导出诊断包。");
  return invoke("d1_preview_bundle", {request});
}
export async function exportDeviceBundle(request:DeviceBundleRequest,destinationParent:string,previewHash:string,operationId:number):Promise<string> {
  if(!isTauriRuntime()) throw new Error("请在桌面客户端导出诊断包。");
  return invoke("d1_export_bundle",{request,destinationParent,previewHash,operationId});
}
import { createAuditFlusher } from "./audit-flush";
export async function getWifiInventory(refresh=false):Promise<WifiSnapshot> {
  if(!isTauriRuntime())return {supported:false,networks:[],message:"请在桌面客户端查看可用 Wi-Fi。",observedAtMs:Date.now()};
  return invoke("d1_wifi_inventory",{refresh});
}
export async function connectDeviceWifi(request:{interfaceId:string;ssid:string;password:string},operationId:number):Promise<WifiNetwork> {
  if(!isTauriRuntime())throw new Error("请在桌面客户端连接设备热点。");
  return invoke("d1_wifi_connect",{request,operationId});
}
export async function renewUsbDeviceAddress(interfaceId:string,operationId:number):Promise<void> {
  if(!isTauriRuntime())throw new Error("请在桌面客户端连接设备。");
  return invoke("d1_renew_usb_address",{interfaceId,operationId});
}
export async function readDevicePage(request:DevicePageRequest,operationId:number):Promise<DevicePage> {
  if(!isTauriRuntime())throw new Error("请在桌面客户端连接设备。");
  return invoke("d1_read_page",{request:{...request,apAddress:request.apAddress??null},operationId});
}
export async function requestDevicePageApi(request:DevicePageRequest,api:DevicePageApiRequest,operationId:number):Promise<DevicePageApiResponse> {
  if(!isTauriRuntime())throw new Error("请在桌面客户端连接设备。");
  return invoke("d1_device_page_request",{request:{...request,apAddress:request.apAddress??null},api,operationId});
}
import { REJECTION_REASONS } from "./rejection-reasons";
import { findReviewOverlap } from "./machine-annotation";
import type { TaskIndexResult } from "./task-center";
import { createTaskIndexReader, taskIndexDeadline } from "./task-index-read";

export const readTaskIndex = createTaskIndexReader((sourceRoot, relativePath, refreshId) =>
  invoke<TaskIndexResult>("read_task_index", { sourceRoot, relativePath, refreshId }));
export const rebuildTaskIndex = (sourceRoot: string) => invoke<void>("rebuild_task_index", { sourceRoot });
export const refreshTaskIndex = (sourceRoot: string, relativePaths: string[]) =>
  taskIndexDeadline(invoke<string>("refresh_task_index", { sourceRoot, relativePaths }));
import {
  createDemoSkeleton,
  createDemoStates,
  demoEpisodeSummary,
  demoFrameUrl,
  DEMO_EPISODE_ROOT,
  loadDemoFixture,
  type DemoFixture,
} from "./demoFixture";
import type {
  AnnotatedEpisodeSummary,
  AssignedTask,
  AssignedTaskActivity,
  AssignmentPlan,
  AssignmentTransferResult,
  AnnotationAuditRequest,
  AppUpdateInfo,
  AuthStatus,
  BatchAccountInput,
  BatchExportResult,
  CreateTaskRequest,
  EpisodeAnnotation,
  EpisodeData,
  MachineAnnotation,
  EpisodeValidationResult,
  ExportFormat,
  ExportRange,
  ExportResult,
  ImportPreflight,
  ImportResult,
  PartialImport,
  OperationErrorRecord,
  RecordOperationErrorRequest,
  ReportExportResult,
  OperationsAlertStatus,
  QualityReview,
  QualityReviewRequest,
  SaveAnnotationRequest,
  ScanResult,
  VideoSource,
  SupervisionDashboardData,
  SupervisionReportExportResult,
  SupervisionReportFormat,
  SupervisionReportKind,
  SupervisionAccount,
  SupervisionAnnotationCatalog,
  SupervisionTaskCatalog,
  SupervisionTaskDetail,
  SupervisionTaskImportResult,
  TaskProgress,
  TaskDefinition,
  UserIdentity,
  ValidationReport,
  UserCenterStatus,
  WorkspaceMode,
} from "../types";

export const DEMO_ROOT = DEMO_EPISODE_ROOT;
export const APP_VERSION = packageInfo.version;
export const DISPLAY_VERSION = APP_VERSION.replace(/-rc\.cloudqc\.\d+$/, "");
export const CAPTURE_WORKBENCH_URL = "http://10.1.41.17:44587/qc.html?viewer=overview";

/** Open the read-only overview backed by the workbench's live statistics API. */
export async function openCaptureWorkbench(): Promise<void> {
  if (!isTauriRuntime()) {
    window.open(CAPTURE_WORKBENCH_URL, "_blank", "noopener,noreferrer");
    return;
  }
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const existing = await WebviewWindow.getByLabel("capture-workbench");
  if (existing) {
    await existing.show();
    await existing.setFocus();
    return;
  }
  const workbench = new WebviewWindow("capture-workbench", {
    url: CAPTURE_WORKBENCH_URL,
    title: tr("审核总览 · D1 Manager"),
    width: 1600,
    height: 1000,
    minWidth: 1120,
    minHeight: 720,
    resizable: true,
  });
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    void workbench.once("tauri://created", () => { settled = true; resolve(); });
    void workbench.once<string>("tauri://error", (event) => { settled = true; reject(new Error(event.payload)); });
    setTimeout(() => { if (!settled) resolve(); }, 5000);
  });
}
export const IS_DEVELOPMENT_EDITION = APP_VERSION.includes("-dev.");

const SESSION_ACTIVATION_DEMO_SOURCE_ROOT = "demo://session-activation";
const SESSION_ACTIVATION_DEMO_EPISODES = [
  { root: `${SESSION_ACTIVATION_DEMO_SOURCE_ROOT}/session-a`, name: "session-a" },
  { root: `${SESSION_ACTIVATION_DEMO_SOURCE_ROOT}/session-b`, name: "session-b" },
  { root: `${SESSION_ACTIVATION_DEMO_SOURCE_ROOT}/session-c`, name: "session-c" },
] as const;

const demoAccounts = new Map<string, { displayName: string; password: string }>();
const demoAnnotations = new Map<string, EpisodeAnnotation>();
const demoTrajectoryReservations = new Map<string, string>();
const demoTaskDefinitions: TaskDefinition[] = [
  {
    id: "close_oven",
    label: "关闭烤箱",
    codePrefix: "oven",
    defaultDescription: "关闭烤箱门，并确认烤箱门完全闭合。",
    descriptionOptions: ["关闭烤箱门，并确认烤箱门完全闭合。"],
    defaultSegments: [],
  },
];
let demoCurrentUser: UserIdentity | null = null;
let demoWorkspaceMode: WorkspaceMode | null = null;
let demoOperationsData: SupervisionDashboardData | null = null;
let sessionActivationRetryAttempts = 0;
const DEMO_OFFLINE_IDENTITY: UserIdentity = { username: "offline.local", displayName: "离线本机", role: "operator" };

export type AppUpdateSource = "auto" | "lan" | "github";
export interface HistoricalInstaller {key:string;label:string;fileName:string;size:number;sha256:string}
export async function listHistoricalInstallers(version:string):Promise<HistoricalInstaller[]> {
  if(!isTauriRuntime()) throw new Error("请在桌面应用中下载历史版本。");
  return invoke("list_historical_installers",{version});
}
export async function downloadHistoricalInstaller(version:string,platform:string,destination:string,operationId:number):Promise<string> {
  return invoke("download_historical_installer",{version,platform,destination,operationId});
}
export async function pauseHistoricalInstaller(operationId: number, paused: boolean): Promise<boolean> {
  return invoke("pause_historical_installer", { operationId, paused });
}
export async function checkForAppUpdate(source: AppUpdateSource = "auto"): Promise<AppUpdateInfo> {
  if (isTauriRuntime()) return invoke<AppUpdateInfo>("check_for_app_update", { source });
  return {
    currentVersion: APP_VERSION,
    latestVersion: APP_VERSION,
    available: false,
    ready: false,
    notes: null,
    publishedAt: null,
  };
}

export async function downloadAppUpdate(operationId: number): Promise<void> {
  if (isTauriRuntime()) return invoke<void>("download_app_update", { operationId });
}

export async function installAppUpdate(operationId: number): Promise<boolean> {
  if (isTauriRuntime()) return invoke<boolean>("install_app_update", { operationId });
  return false;
}

export async function getAuthStatus(): Promise<AuthStatus> {
  if (isTauriRuntime()) return invoke<AuthStatus>("get_auth_status");
  if (isOperationsCockpitDemoScenario()) {
    demoWorkspaceMode = "managed";
    demoCurrentUser = { username: "demo-admin", displayName: "演示管理员", role: "admin" };
  }
  return {
    workspaceMode: demoWorkspaceMode,
    userCenter: demoWorkspaceMode === "offline" ? { configured: false, endpoint: null, serviceId: null } : { configured: true, endpoint: "demo://user-center", serviceId: "demo-user-center" },
    currentUser: demoWorkspaceMode === "offline" ? DEMO_OFFLINE_IDENTITY : demoCurrentUser,
  };
}

export async function selectWorkspaceMode(mode: WorkspaceMode): Promise<AuthStatus> {
  if (isTauriRuntime()) return invoke<AuthStatus>("select_workspace_mode", { mode });
  demoWorkspaceMode = mode;
  demoCurrentUser = null;
  return getAuthStatus();
}

export async function clearWorkspaceMode(): Promise<AuthStatus> {
  if (isTauriRuntime()) return invoke<AuthStatus>("clear_workspace_mode");
  demoWorkspaceMode = null;
  demoCurrentUser = null;
  return getAuthStatus();
}

export async function configureUserCenter(): Promise<UserCenterStatus> {
  if (isTauriRuntime()) {
    const selection = await open({
      directory: false,
      multiple: false,
      title: tr("导入管理员提供的用户中心配置"),
      filters: [{ name: "Delta User Center", extensions: ["json"] }],
    });
    if (typeof selection !== "string") throw new Error("未选择用户中心配置文件");
    return invoke<UserCenterStatus>("configure_user_center", { configPath: selection });
  }
  return { configured: true, endpoint: "demo://user-center", serviceId: "demo-user-center" };
}

export async function registerLocalAccount(
  username: string,
  displayName: string,
  password: string,
): Promise<UserIdentity> {
  if (isTauriRuntime()) {
    return invoke<UserIdentity>("register_account", {
      request: { username, displayName, password },
    });
  }
  requireDemoManagedMode();
  const normalized = username.trim().toLowerCase();
  if (demoAccounts.has(normalized)) throw new Error("ACCOUNT_EXISTS: 本地账号已存在");
  demoAccounts.set(normalized, { displayName: displayName.trim(), password });
  demoCurrentUser = { username: normalized, displayName: displayName.trim(), role: "operator" };
  return demoCurrentUser;
}

export async function loginLocalAccount(
  username: string,
  password: string,
): Promise<UserIdentity> {
  if (isTauriRuntime()) {
    return invoke<UserIdentity>("login_account", { request: { username, password } });
  }
  requireDemoManagedMode();
  const normalized = username.trim().toLowerCase();
  const account = demoAccounts.get(normalized);
  if (!account || account.password !== password) throw new Error("AUTH_INVALID: 账号或密码错误");
  demoCurrentUser = { username: normalized, displayName: account.displayName, role: "operator" };
  return demoCurrentUser;
}

export async function updateCurrentDisplayName(displayName: string): Promise<UserIdentity> {
  if (isTauriRuntime()) {
    return invoke<UserIdentity>("update_current_display_name", {
      request: { displayName },
    });
  }
  requireDemoManagedMode();
  if (!demoCurrentUser || demoCurrentUser.role !== "operator") {
    throw new Error("OPERATOR_REQUIRED: 只有标注员可以修改自己的显示名称");
  }
  const normalized = displayName.trim();
  if (!normalized || [...normalized].length > 40 || /[\x00-\x1f\x7f]/.test(normalized)) {
    throw new Error("DISPLAY_NAME_INVALID: 显示名称必须为 1 至 40 个可见字符");
  }
  const account = demoAccounts.get(demoCurrentUser.username);
  if (account) account.displayName = normalized;
  demoCurrentUser = { ...demoCurrentUser, displayName: normalized };
  return demoCurrentUser;
}

export async function getSupervisionDashboard(): Promise<SupervisionDashboardData> {
  if (isTauriRuntime()) return invoke<SupervisionDashboardData>("get_supervision_dashboard");
  if (isOperationsCockpitDemoScenario()) return structuredClone(demoOperationsData ??= createDemoOperationsDashboard());
  throw new Error("SUPERVISOR_REQUIRED: 演示模式没有监管账户");
}

export async function sendReviewAudit(username: string, serviceId: string, events: import("./review-audit-types").ReviewAuditEvent[]): Promise<{ eventIds: string[] }> {
  if (isTauriRuntime()) return invoke("record_review_audit", { username, serviceId, events });
  const user = demoActor();
  if (user.username !== username) throw new Error("REVIEW_AUDIT_ACCOUNT_MISMATCH");
  const stored = JSON.parse(localStorage.getItem("dohc.demo.review-events") ?? "[]") as import("./review-audit-types").ReviewEvent[];
  for (const event of events) if (!stored.some((row) => row.eventId === event.eventId && row.username === username)) stored.push({ ...event, username, displayName: user.displayName, receivedAtMs: Date.now(), id: stored.length + 1 });
  localStorage.setItem("dohc.demo.review-events", JSON.stringify(stored));
  return { eventIds: events.map((event) => event.eventId) };
}

export const persistReviewAudit = (username: string, serviceId: string, events: import("./review-audit-types").ReviewAuditEvent[]) =>
  invoke<import("./durable-review-audit-queue").ReviewOutboxStatus>("persist_review_audit", { username, serviceId, events });
export const getReviewAuditQueueStatus = (username: string, serviceId: string) =>
  invoke<import("./durable-review-audit-queue").ReviewOutboxStatus>("get_review_audit_queue_status", { username, serviceId });
export const flushReviewAuditQueue = (username: string, serviceId: string, retryBlocked = false) =>
  invoke<import("./durable-review-audit-queue").ReviewOutboxStatus>("flush_review_audit_queue", { username, serviceId, retryBlocked });

export async function getReviewDashboard(query: Record<string, string> = {}): Promise<import("./review-audit-types").ReviewDashboardData> {
  if (isTauriRuntime()) return invoke("get_review_dashboard", { query });
  const stored = JSON.parse(localStorage.getItem("dohc.demo.review-events") ?? "[]") as import("./review-audit-types").ReviewEvent[];
  const events = stored.filter((row) => (!query.username || row.username === query.username) && (!query.sessionId || row.sessionId === query.sessionId) && (!query.action || row.action === query.action) && (!query.fromMs || row.occurredAtMs >= Number(query.fromMs)) && (!query.toMs || row.occurredAtMs <= Number(query.toMs))).reverse();
  const names = [...new Set(stored.map((row) => row.username))];
  const deleted = JSON.parse(localStorage.getItem("dohc.demo.deleted-review-users") ?? "[]") as string[];
  const users = names.map((username) => {
    const mine = events.filter((event) => event.username === username);
    const finished = mine.filter((event) => event.action === "approved" || event.action === "rejected");
    return { username, displayName: stored.find((row) => row.username === username)!.displayName, accountStatus: deleted.includes(username) ? "deleted" : "active", online: !deleted.includes(username),
      operations: mine.length, approved: mine.filter((row) => row.action === "approved").length, rejected: mine.filter((row) => row.action === "rejected").length,
      seeks: mine.filter((row) => row.action === "seek").length, labelsAdded: mine.filter((row) => row.action === "label_add").length, labelsDeleted: mine.filter((row) => row.action === "label_delete").length,
      averageMs: finished.length ? finished.reduce((sum, row) => sum + row.elapsedMs, 0) / finished.length : null, lastActivityAtMs: mine[0]?.occurredAtMs ?? null };
  });
  const sessions = [...new Set(events.map((row) => row.sessionId))].map((sessionId) => {
    const mine = events.filter((row) => row.sessionId === sessionId);
    const decision = mine.find((row) => ["approved", "rejected", "saved"].includes(row.action));
    return { username: mine[0].username, sessionId, episodeKey: mine[0].episodeKey, episodeName: mine[0].episodeName, loadedAtMs: Math.min(...mine.map((row) => row.occurredAtMs - row.elapsedMs)), lastActivityAtMs: mine[0].occurredAtMs, operations: mine.length, durationMs: decision && decision.action !== "saved" ? decision.elapsedMs : null, status: (decision?.action === "approved" || decision?.action === "rejected" ? decision.action : "pending") as "approved" | "rejected" | "pending" };
  });
  const page = events.filter((row) => !query.before || row.id < Number(query.before));
  return { events: page.slice(0, 100), users, sessions, nextSessionBefore: null, nextBefore: page.length > 100 ? page[99].id : null, total: events.length, generatedAtMs: Date.now() };
}

export async function batchCreateSupervisionAccounts(accounts: BatchAccountInput[]): Promise<SupervisionAccount[]> {
  if (isTauriRuntime()) return invoke<SupervisionAccount[]>("batch_create_supervision_accounts", { accounts });
  throw new Error("SUPERVISOR_REQUIRED: 批量账号只能在桌面监管端创建");
}

export async function setSupervisionAccountStatus(usernames: string[], status: "active" | "paused"): Promise<SupervisionAccount[]> {
  if (isTauriRuntime()) return invoke<SupervisionAccount[]>("set_supervision_account_status", { usernames, status });
  if (isOperationsCockpitDemoScenario()) {
    const dashboard = demoOperationsData ??= createDemoOperationsDashboard();
    const selected = dashboard.accounts.filter((account) => usernames.includes(account.username));
    selected.forEach((account) => { account.accountStatus = status; });
    dashboard.users.filter((user) => usernames.includes(user.username)).forEach((user) => { user.accountStatus = status; });
    return structuredClone(selected);
  }
  throw new Error("SUPERVISOR_REQUIRED: 演示模式没有监管账户");
}

export async function deleteSupervisionAccount(username: string): Promise<void> {
  if (isTauriRuntime()) return invoke("delete_supervision_account", { username });
  if (!isOperationsCockpitDemoScenario()) throw new Error("ADMIN_REQUIRED");
  const deleted = JSON.parse(localStorage.getItem("dohc.demo.deleted-review-users") ?? "[]") as string[];
  localStorage.setItem("dohc.demo.deleted-review-users", JSON.stringify([...new Set([...deleted, username])]));
}

export async function setSupervisionAssignedTasks(
  username: string,
  assignedTaskQuantities: Record<string, number>,
  assignmentPlans?: AssignmentPlan[],
): Promise<SupervisionAccount> {
  if (isTauriRuntime()) {
    return invoke<SupervisionAccount>("set_supervision_assigned_tasks", { username, assignedTaskQuantities, assignmentPlans });
  }
  if (isOperationsCockpitDemoScenario()) {
    const dashboard = demoOperationsData ??= createDemoOperationsDashboard();
    const account = dashboard.accounts.find((item) => item.username === username);
    if (!account) throw new Error("ACCOUNT_NOT_FOUND: 账号不存在");
    const plans = (assignmentPlans ?? Object.entries(assignedTaskQuantities).map(([task, quantity], order) => ({ task, quantity, startIndex: 0, priority: "normal" as const, deadlineAtMs: null, status: "active" as const, order }))).map((plan, order) => ({ ...plan, startIndex: order * plan.quantity, order }));
    account.assignmentPlans = plans;
    account.assignedTaskNames = plans.map((plan) => plan.task);
    account.assignedTaskQuantities = Object.fromEntries(plans.map((plan) => [plan.task, plan.quantity]));
    account.assignedTasks = plans.reduce((sum, plan) => sum + plan.quantity, 0);
    const summary = dashboard.users.find((item) => item.username === username);
    if (summary) Object.assign(summary, { assignmentPlans: plans, assignedTaskNames: account.assignedTaskNames, assignedTaskQuantities: account.assignedTaskQuantities, assignedTasks: account.assignedTasks });
    return structuredClone(account);
  }
  throw new Error("SUPERVISOR_REQUIRED: 演示模式没有监管账户");
}

export async function updateOperationsAlert(alertId: string, status: OperationsAlertStatus, note: string): Promise<void> {
  if (isTauriRuntime()) return invoke("update_operations_alert", { alertId, status, note });
  if (isOperationsCockpitDemoScenario()) {
    const alert = (demoOperationsData ??= createDemoOperationsDashboard()).alerts.find((item) => item.alertId === alertId);
    if (alert) Object.assign(alert, { status, note, updatedAtMs: Date.now(), updatedBy: "demo-admin" });
    return;
  }
  throw new Error("SUPERVISOR_REQUIRED: 演示模式没有监管账户");
}

export async function transferSupervisionAssignment(fromUsername: string, toUsername: string, task: string): Promise<AssignmentTransferResult> {
  if (isTauriRuntime()) return invoke<AssignmentTransferResult>("transfer_supervision_assignment", { fromUsername, toUsername, task });
  throw new Error("SUPERVISOR_REQUIRED: 演示模式没有监管账户");
}

export async function createQualityReview(request: QualityReviewRequest): Promise<QualityReview> {
  if (isTauriRuntime()) return invoke<QualityReview>("create_quality_review", { request });
  if (isOperationsCockpitDemoScenario()) {
    const item: QualityReview = { reviewId: `demo-review-${Date.now()}`, ...request, reviewer: "demo-admin", reviewedAtMs: Date.now(), reworkAssignmentCreated: request.outcome === "rework" };
    (demoOperationsData ??= createDemoOperationsDashboard()).qualityReviews.unshift(item);
    return item;
  }
  throw new Error("SUPERVISOR_REQUIRED: 演示模式没有监管账户");
}

export async function chooseAndScanSupervisionTasks(): Promise<SupervisionTaskCatalog | null> {
  if (!isTauriRuntime()) throw new Error("监管任务目录只能在桌面应用中读取");
  const selection = await open({
    directory: true,
    multiple: false,
    title: tr("选择 NAS 导出的任务根目录（例如 Seed_sample）"),
  });
  if (typeof selection !== "string") return null;
  return invoke<SupervisionTaskCatalog>("scan_supervision_tasks", {
    sourcePath: selection,
    operationId: Date.now(),
  });
}

export async function updateSupervisionTaskDetail(task: string, detail: string): Promise<SupervisionTaskDetail[]> {
  if (isTauriRuntime()) return invoke<SupervisionTaskDetail[]>("update_supervision_task_detail", { task, detail });
  throw new Error("SUPERVISOR_REQUIRED: 演示模式没有监管账户");
}

export async function importSupervisionTaskDetails(): Promise<SupervisionTaskImportResult | null> {
  if (!isTauriRuntime()) throw new Error("监管任务详情只能在桌面应用中导入");
  const selection = await open({
    directory: false,
    multiple: false,
    title: tr("导入任务详情 JSON"),
    filters: [{ name: "JSON", extensions: ["json"] }],
  });
  if (typeof selection !== "string") return null;
  return invoke<SupervisionTaskImportResult>("import_supervision_task_details", { configPath: selection });
}

export async function importSupervisionAnnotations(): Promise<SupervisionAnnotationCatalog | null> {
  if (!isTauriRuntime()) throw new Error("监管标注 JSON 只能在桌面应用中导入");
  const selection = await open({
    directory: false,
    multiple: false,
    title: tr("导入标注汇总 JSON"),
    filters: [{ name: "JSON", extensions: ["json"] }],
  });
  if (typeof selection !== "string") return null;
  return invoke<SupervisionAnnotationCatalog>("import_supervision_annotations", { configPath: selection });
}

export async function logoutLocalAccount(): Promise<void> {
  if (isTauriRuntime()) await invoke("logout_account");
  demoCurrentUser = null;
}

export async function listTaskDefinitions(): Promise<TaskDefinition[]> {
  if (isTauriRuntime()) return invoke<TaskDefinition[]>("list_task_definitions");
  return demoTaskDefinitions.map((task) => ({ ...task }));
}

export async function listAssignedTaskDefinitions(): Promise<TaskDefinition[]> {
  if (isTauriRuntime()) return invoke<TaskDefinition[]>("list_assigned_task_definitions");
  return listTaskDefinitions();
}

export async function getAssignedTasks(): Promise<AssignedTask[]> {
  if (isTauriRuntime()) return invoke<AssignedTask[]>("get_assigned_tasks");
  return [];
}

export async function getAssignedTaskActivity(date: string): Promise<AssignedTaskActivity> {
  if (isTauriRuntime()) return invoke<AssignedTaskActivity>("get_assigned_task_activity", { date });
  return { date, events: [] };
}

export async function getAssignedSourceRoot(): Promise<string | null> {
  if (isTauriRuntime()) return invoke<string | null>("get_assigned_source_root");
  return null;
}

export async function setAssignedSourceRoot(sourcePath: string): Promise<string> {
  if (isTauriRuntime()) return invoke<string>("set_assigned_source_root", { sourcePath });
  return sourcePath;
}

export async function createTaskDefinition(request: CreateTaskRequest): Promise<TaskDefinition> {
  if (isTauriRuntime()) {
    return invoke<TaskDefinition>("create_task_definition", { request });
  }
  demoActor();
  const label = normalizeTaskLabel(request.label);
  const codePrefix = taskCodePrefix(label);
  if (demoTaskDefinitions.some((task) => (
    task.id === codePrefix
    || task.codePrefix === codePrefix
    || task.label.toLowerCase() === label.toLowerCase()
  ))) {
    throw new Error(`TASK_EXISTS: 任务名称或自动编码 ${codePrefix} 已存在`);
  }
  const task: TaskDefinition = {
    id: codePrefix,
    label,
    codePrefix,
    defaultDescription: label,
    descriptionOptions: [label],
    defaultSegments: [],
  };
  demoTaskDefinitions.push(task);
  return { ...task };
}

export async function importTaskTemplateConfig(): Promise<TaskDefinition[]> {
  if (isTauriRuntime()) {
    const selection = await open({
      directory: false,
      multiple: false,
      title: tr("导入任务模板配置"),
      filters: [{ name: "Delta Task Templates", extensions: ["json"] }],
    });
    if (typeof selection !== "string") throw new Error("未选择任务模板配置文件");
    return invoke<TaskDefinition[]>("import_task_template_config", { configPath: selection });
  }
  demoActor();
  const file = await chooseDemoTaskTemplateFile();
  if (file.size > 256 * 1024) {
    throw new Error("TASK_TEMPLATE_CONFIG_INVALID: 任务模板配置文件无效");
  }
  const templates = parseDemoTaskTemplateConfig(await file.text());
  const existingIds = new Set(demoTaskDefinitions.map((task) => task.id));
  const existingPrefixes = new Set(demoTaskDefinitions.map((task) => task.codePrefix));
  for (const task of templates) {
    if (existingIds.has(task.id) || existingPrefixes.has(task.codePrefix)) {
      throw new Error(`TASK_EXISTS: 任务名称或自动编码 ${task.codePrefix} 已存在`);
    }
  }
  demoTaskDefinitions.push(...templates);
  return listTaskDefinitions();
}

export async function deleteTaskDefinition(taskId: string): Promise<void> {
  if (isTauriRuntime()) {
    await invoke("delete_task_definition", { taskId });
    return;
  }
  demoActor();
  const index = demoTaskDefinitions.findIndex((task) => task.id === taskId);
  if (index < 0) throw new Error(`UNKNOWN_TASK: 不支持的任务 ${taskId}`);
  if (demoTaskDefinitions[index].id === "close_oven") {
    throw new Error("TASK_BUILT_IN: 内置任务不能删除");
  }
  if ([...demoAnnotations.values()].some((annotation) => annotation.taskId === taskId)) {
    throw new Error("TASK_IN_USE: 任务已被标注引用，不能删除");
  }
  demoTaskDefinitions.splice(index, 1);
}

export async function suggestTrajectoryCode(taskId: string): Promise<string> {
  if (isTauriRuntime()) return invoke<string>("suggest_trajectory_code", { taskId });
  demoActor();
  const task = (await listTaskDefinitions()).find((item) => item.id === taskId);
  if (!task) throw new Error(`UNKNOWN_TASK: 不支持的任务 ${taskId}`);
  const used = [...demoTrajectoryReservations.values()]
    .filter((code) => code.startsWith(`${task.codePrefix}-`))
    .map((code) => Number(code.slice(task.codePrefix.length + 1)))
    .filter(Number.isFinite);
  const next = Math.max(0, ...used) + 1;
  return `${task.codePrefix}-${String(next).padStart(3, "0")}`;
}

export async function loadEpisodeAnnotation(sourcePath: string): Promise<EpisodeAnnotation | null> {
  if (isTauriRuntime()) {
    return invoke<EpisodeAnnotation | null>("load_episode_annotation", { sourcePath });
  }
  return demoAnnotations.get(sourcePath) ?? null;
}

export async function loadMachineAnnotation(sourcePath: string, sourceName?: string): Promise<MachineAnnotation | null> {
  if (isTauriRuntime()) return invoke<MachineAnnotation | null>("load_machine_annotation", { sourcePath, sourceName });
  demoActor();
  const scenario = new URLSearchParams(window.location.search).get("machineAnnotation");
  if (!scenario || scenario === "missing" || sourceName === "manual" || sourceName === "skeleton.description.json") return {
    sourceName: isSkeletonAnnotationSource(sourceName) ? sourceName : "manual", sourceHash: "demo-manual", episodeId: sourcePath.split("/").at(-1) ?? "demo",
    model: null, completedAt: null, validationStatus: null, frameCount: 196, warnings: [], segments: [],
  };
  if (scenario === "invalid") throw new Error("MACHINE_ANNOTATION_INVALID: 机标 JSON 格式无效");
  return {
    sourceName: sourceName ?? "bailian_annotation.json",
    episodeId: sourcePath.split("/").at(-1) ?? "demo",
    model: "Demo model",
    completedAt: "2026-09-08T10:00:00+08:00",
    validationStatus: "passed",
    frameCount: scenario === "mismatch" ? 200 : 196,
    warnings: [],
    segments: [
      { label: "phase_stand", description: "站立", startFrame: 0, endFrame: 59, attributes: { body_part: "whole_body" } },
      { label: "phase_walk", description: "向前行走", startFrame: 60, endFrame: 119, attributes: { body_part: "whole_body" } },
      { label: "phase_open", description: "右手打开门", startFrame: 120, endFrame: 195, attributes: { body_part: "right_hand", object_name: "门" } },
    ],
  };
}
export async function listMachineAnnotationSources(sourcePath: string): Promise<string[]> {
  if (isTauriRuntime()) return invoke<string[]>("list_machine_annotation_sources", { sourcePath });
  return ["description.json", "bailian_annotation.json", "bailian_annotation.qwen3.8-flash.json"];
}

export interface DescriptionRow { filePath: string; relativePath: string; fileHash: string; sessionHash: string; segmentIndex: number; startFrame: number; endFrame: number; description: string; reviewer: string; reviewedAt: string; qc: string; issues: import("./text-quality").TextIssue[] }
export interface DescriptionScan { rows: DescriptionRow[]; errors: string[]; sessions: number }
export interface DescriptionCorrection { filePath: string; fileHash: string; sessionHash: string; segmentIndex: number; original: string; replacement: string }
export interface CorrectionResult { filePath: string; historyId: string | null; error: string }
export interface CorrectionHistory { id: string; filePath: string; reviewer: string; atMs: number; mode: string; reason: string; status: string; needsReexport: boolean; changes: DescriptionCorrection[] }
export interface TextPolicyResult { policy: import("./text-quality").TextPolicy; revision: string; location: string }
export async function scanDescriptionIssues(sourceRoot: string, operationId: number): Promise<DescriptionScan> {
  if (isTauriRuntime()) return invoke("scan_description_issues", { sourceRoot, operationId });
  // The browser demo has no source filesystem. Keep the admin surface usable
  // without pretending that a scan was performed.
  return { rows: [], errors: ["浏览器演示模式不读取本机目录，请使用桌面版扫描"], sessions: 0 };
}
export async function applyDescriptionCorrections(sourceRoot: string, corrections: DescriptionCorrection[], mode: string, reason: string, operationId: number): Promise<CorrectionResult[]> {
  if (isTauriRuntime()) return invoke("apply_description_corrections", { sourceRoot, corrections, mode, reason, operationId });
  return [{ filePath: sourceRoot, historyId: null, error: "浏览器演示模式不写入源数据，请使用桌面版应用勘误" }];
}
export async function getTextPolicy(sourceRoot?: string): Promise<TextPolicyResult> {
  if (isTauriRuntime()) {
    try {
      return await invoke("get_text_policy", { sourceRoot });
    } catch (error) {
      // Older embedded test hosts and staged clients may not expose the
      // optional policy command yet; retain the bundled rules in that case.
      const { defaultTextPolicy } = await import("./text-quality");
      return { policy: defaultTextPolicy, revision: "bundled", location: "内置术语库" };
    }
  }
  const { defaultTextPolicy } = await import("./text-quality");
  return {policy: JSON.parse(localStorage.getItem("delta.text-policy") ?? JSON.stringify(defaultTextPolicy)), revision: "demo", location: "本机演示术语库"};
}
export async function saveTextPolicy(sourceRoot: string | undefined, policy: import("./text-quality").TextPolicy, revision: string): Promise<TextPolicyResult> {
  if (isTauriRuntime()) return invoke("save_text_policy", {sourceRoot, policy, revision});
  localStorage.setItem("delta.text-policy", JSON.stringify(policy)); return getTextPolicy(sourceRoot);
}
export async function correctionHistory(): Promise<CorrectionHistory[]> {
  if (isTauriRuntime()) return invoke("description_correction_history");
  return JSON.parse(localStorage.getItem("delta.text-correction-history") ?? "[]") as CorrectionHistory[];
}
export async function undoCorrection(id: string, operationId: number): Promise<void> {
  if (isTauriRuntime()) return invoke("undo_description_correction", { id, operationId });
  const history = await correctionHistory();
  localStorage.setItem("delta.text-correction-history", JSON.stringify(history.map((item) => item.id === id ? { ...item, status: "undone" } : item)));
}

const demoMachineReviews = new Map<string, import("../types").MachineReview>();
const demoCommittedReviews = new Map<string, import("../types").MachineReview>();
const demoReviewKey = (path: string, source?: string) => `${demoWorkspaceMode === "offline" ? "offline:" : ""}${demoActor().username}:${path}:${source ?? "bailian_annotation.json"}`;
export async function listMyMachineReviews(sourcePaths: string[]): Promise<import("../types").AccountReview[]> {
  if (isTauriRuntime()) return invoke("list_my_machine_reviews", { sourcePaths });
  const user = demoActor();
  const records = JSON.parse(localStorage.getItem(`dohc.demo.account-reviews:${user.username}`) ?? "{}") as Record<string, import("../types").AccountReview>;
  return sourcePaths.flatMap((root) => records[root] ? [records[root]] : []);
}

export async function loadMachineReview(sourcePath: string, sourceName?: string): Promise<import("../types").MachineReview> {
  if (isTauriRuntime()) return invoke("load_machine_review", { sourcePath, sourceName });
  demoActor();
  const saved = demoMachineReviews.get(demoReviewKey(sourcePath, sourceName));
  if (saved) return structuredClone(saved);
  const annotation = await loadMachineAnnotation(sourcePath, sourceName);
  if (!annotation) throw new Error("未找到机标");
  return { sourceHash: annotation.sourceHash ?? "demo-machine", revision: 0, qcStatus: "pending", published: false, outputHash: null,
    updatedAtMs: 0, reviewer: "", segments: annotation.segments.map((segment, sourceIndex) => ({
      sourceIndex, startFrame: segment.startFrame, endFrame: segment.endFrame,
      description: segment.description, deleted: false, decision: "pending",
    })) };
}

export async function saveMachineReview(sourcePath: string, sourceHash: string, expectedRevision: number, segments: import("../types").ReviewSegment[], sourceName?: string, status: "pending" | "approved" | "rejected" = "pending", rejectionReason?: string, commitEvent?: [string, number], durable?: { base: import("../types").MachineReview; audit: import("./review-audit-types").ReviewAuditEvent }, specialTags?: import("../types").SpecialTag[]): Promise<import("../types").MachineReview> {
  if ((status === "approved" || isSkeletonAnnotationSource(sourceName)) && findReviewOverlap(segments)) {
    throw new Error("MACHINE_REVIEW_OVERLAP: 片段范围重叠，请核对边界后再保存；本次未提交审核结论或覆盖人工结果");
  }
  if (isTauriRuntime()) {
    const request = { sourcePath, sourceHash, expectedRevision, segments, sourceName, status, rejectionReason, specialTags };
    const localEntry = durable && !isSkeletonAnnotationSource(sourceName) ? { request, outputHash: durable.base.outputHash ?? null, qcContentHash: durable.base.qcContentHash ?? null, audit: durable.audit, error: "", onlyPending: false } : null;
    const result = await invoke<import("../types").MachineReview>("save_machine_review", { request, commitEvent, localEntry });
    if (localEntry) window.dispatchEvent(new Event("source-review-pending"));
    return result;
  }
  demoActor();
  const state = await loadMachineReview(sourcePath, sourceName);
  // The latest explicit human snapshot wins, with a new revision of the stored result.
  const draft = !isSkeletonAnnotationSource(sourceName) && status === "pending";
  const keyForReview = demoReviewKey(sourcePath, sourceName);
  const retained = segments.filter((segment) => !segment.deleted);
  const reason = status === "rejected" ? rejectionReason?.trim() ?? "" : "";
  if (status === "rejected" && !REJECTION_REASONS.filter(item => item !== "其他原因").includes(reason)
    && !(reason.startsWith("其他原因：") && reason.slice(5).trim() && [...reason.slice(5).trim()].length <= 1000)) throw new Error("请选择不通过原因；其他原因需填写 1 至 1000 字");
  if (status === "approved" && !retained.length) throw new Error("没有保留片段，不能通过质检");
  const versionId = crypto.randomUUID().replaceAll("-", "");
  const old = new Map(state.segments.map((item) => [item.sourceIndex, item]));
  const counts = [0, 0, 0, 0, 0];
  for (const item of segments) {
    const before = old.get(item.sourceIndex);
    if (!before) { if (!item.deleted) counts[0]++; }
    else if (item.deleted && !before.deleted) counts[1]++;
    else if (!item.deleted) {
      if (before.deleted) counts[2]++;
      if (before.startFrame !== item.startFrame || before.endFrame !== item.endFrame) counts[3]++;
      if (before.description !== item.description) counts[4]++;
    }
  }
  const changes = ["新增片段", "删除片段", "恢复片段", "调整帧数", "修改描述"].flatMap((action, index) => counts[index] ? [`${action} ${counts[index]} 段`] : []);
  if (status === "rejected") changes.push(`审核不通过：${reason}`);
  else if (status === "approved") changes.push("审核通过");
  else if (state.status && state.status !== status) changes.push("改为待审核");
  if (!changes.length) changes.push("保存待审核记录");
  const changeSummary = changes.join("；");
  if (status === "rejected") {
    const committed = demoCommittedReviews.get(keyForReview);
    const original = await loadMachineAnnotation(sourcePath, sourceName);
    segments = committed?.segments ?? original!.segments.map((s, sourceIndex) => ({ sourceIndex, startFrame: s.startFrame, endFrame: s.endFrame, description: s.description, deleted: false, decision: "pending" as const }));
  }
  const next = { ...state, specialTags: specialTags ?? state.specialTags ?? [], workflowVersion: 4, status, qcStatus: isSkeletonAnnotationSource(sourceName) ? state.qcStatus : status, qcRejectionReason: reason, qcStatusError: "", versionId, previousVersionId: state.versionId ?? "", revision: draft ? state.revision : state.revision + 1,
    rejectionReason: reason, changeSummary, revisionLabel: `${versionId} · ${changeSummary}`, appVersion: APP_VERSION,
    segments: segments.map((item) => ({ ...item, decision: item.deleted ? "pending" as const : status })), localDraft: draft, pendingSourceWrite: false, published: !draft, updatedAtMs: Date.now(), reviewer: "demo" };
  const user = demoActor();
  if (isSkeletonAnnotationSource(sourceName)) { demoMachineReviews.set(keyForReview, next); return structuredClone(next); }
  const key = `dohc.demo.account-reviews:${user.username}`;
  const records = JSON.parse(localStorage.getItem(key) ?? "{}") as Record<string, import("../types").AccountReview>;
  if (status !== "pending" || records[sourcePath]) {
    records[sourcePath] = { sourcePath, username: user.username, reviewerName: user.displayName,
      status, rejectionReason: reason, revision: next.revisionLabel, updatedAtMs: next.updatedAtMs };
    localStorage.setItem(key, JSON.stringify(records));
  }
  next.reviewer = user.displayName;
  const saved = { ...next, reviewerUsername: user.username };
  demoMachineReviews.set(keyForReview, saved);
  if (!draft) demoCommittedReviews.set(keyForReview, structuredClone(saved));
  return structuredClone(saved);
}

export const getPendingSourceReviews = (checkStorage = false, sourcePaths?: string[]) => isTauriRuntime()
  ? invoke<import("../types").PendingSourceReviewStatus>("get_pending_source_reviews", { checkStorage, sourcePaths })
  : Promise.resolve({ pending: 0, ready: false, storageError: "", items: [] });
export const publishPendingSourceReviews = () => invoke<import("../types").SourceReviewPublishResult>("publish_pending_source_reviews", { operationId: Date.now() });
export async function rejectPendingMachineReview(sourcePath: string, name: string, reason: string, elapsedMs: number, offline = false): Promise<import("../types").BatchRejectionResult> {
  const event = { eventId: crypto.randomUUID(), sessionId: crypto.randomUUID(), episodeKey: Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sourcePath))), byte => byte.toString(16).padStart(2, "0")).join(""), episodeName: name.slice(0, 256), action: "rejected" as const, occurredAtMs: Date.now(), elapsedMs, details: { reason, target: "批量不通过 · 本机待写回" } };
  let result: import("../types").BatchRejectionResult;
  if (!isTauriRuntime()) {
    const base = await loadMachineReview(sourcePath);
    if (["approved", "rejected"].includes(base.status ?? "")) return { review: null, skipped: { source: "humanResult", file: base.outputName ?? "description.json", status: base.status ?? "rejected", reason: base.rejectionReason ?? "", reviewer: base.reviewer, updatedAtMs: base.updatedAtMs } };
    return { review: await saveMachineReview(sourcePath, base.sourceHash, base.revision, base.segments, undefined, "rejected", reason, [event.eventId, event.occurredAtMs], { base, audit: event }), skipped: null };
  }
  try {
    result = await invoke<import("../types").BatchRejectionResult>("reject_pending_machine_review", { sourcePath, reason, operationId: Date.now(), commitEvent: [event.eventId, event.occurredAtMs] });
  }
  catch (cause) {
    const error = String(cause);
    const skipped = error.match(/BATCH_REVIEW_SKIPPED:(\{.*\})/s);
    if (skipped) return { review: null, skipped: JSON.parse(skipped[1]) as NonNullable<import("../types").BatchRejectionResult["skipped"]> };
    if (offline) throw cause;
    if (!/REVIEW_STORAGE_|SOURCE_UNAVAILABLE|I\/O 错误/.test(String(cause))) throw cause;
    try {
      const review = await deferMachineReview({ sourcePath, sourceHash: "", expectedRevision: 0, segments: [], status: "rejected", rejectionReason: reason }, { outputHash: null } as import("../types").MachineReview, String(cause), event, true);
      return { review, skipped: null };
    } catch (deferError) {
      if (!String(deferError).includes("SOURCE_REVIEW_ALREADY_SUBMITTED:")) throw deferError;
      return invoke<import("../types").BatchRejectionResult>("reject_pending_machine_review", { sourcePath, reason, operationId: Date.now(), commitEvent: [event.eventId, event.occurredAtMs] });
    }
  }
  if (result.review && !offline) {
    try {
      const { recordCommittedReviewEvent, reviewReceiptValue } = await import("./review-audit");
      event.details.target = "批量不通过";
      const audit: import("./review-audit-types").ReviewAuditEvent = { ...event, details: { ...event.details, revision: result.review.revisionLabel ?? String(result.review.revision) } };
      audit.details.value = await reviewReceiptValue(sourcePath, audit, "nas");
      await recordCommittedReviewEvent(audit);
    } catch (cause) {
      throw Error(`REVIEW_AUDIT_BARRIER: 结果已写入 NAS，操作记录尚未确认保存；已停止后续批量处理，请保持应用打开并在同步提示中重试。${String(cause)}`);
    }
  }
  return result;
}
export async function deferMachineReview(request: {
  sourcePath: string; sourceName?: string; sourceHash: string; expectedRevision: number;
  specialTags?: import("../types").SpecialTag[];
  segments: import("../types").ReviewSegment[]; status: "pending" | "approved" | "rejected"; rejectionReason?: string;
}, base: import("../types").MachineReview, error: string, audit: import("./review-audit-types").ReviewAuditEvent, onlyPending = false): Promise<import("../types").MachineReview> {
  if (!isTauriRuntime()) throw Error(error);
  const result = await invoke<import("../types").MachineReview>("defer_machine_review", {
    entry: { request, outputHash: base.outputHash ?? null, qcContentHash: base.qcContentHash ?? null, audit, error, onlyPending },
  });
  window.dispatchEvent(new Event("source-review-pending"));
  return result;
}

const AUDIT_QUEUE_KEY = "dohc-viewer.pending-audits.v1";
type AuditRequestInput = Omit<AnnotationAuditRequest, "eventId"> & { eventId?: string };

export async function recordAnnotationAudit(input: AuditRequestInput): Promise<void> {
  if (!isTauriRuntime()) return;
  const request: AnnotationAuditRequest = { ...input, eventId: input.eventId ?? crypto.randomUUID() };
  try {
    await invoke("record_annotation_audit", { request });
  } catch (error) {
    enqueueAnnotationAudit(request);
    throw error;
  }
}

const flushAuditQueue = createAuditFlusher(
  readAnnotationAuditQueue,
  writeAnnotationAuditQueue,
  (request) => invoke<void>("record_annotation_audit", { request }),
);

export async function flushPendingAnnotationAudits(): Promise<number> {
  return isTauriRuntime() ? flushAuditQueue() : 0;
}

export function pendingAnnotationAuditCount(): number {
  return readAnnotationAuditQueue().length;
}

function enqueueAnnotationAudit(request: AnnotationAuditRequest) {
  const queue = readAnnotationAuditQueue();
  if (!queue.some((item) => item.eventId === request.eventId)) queue.push(request);
  writeAnnotationAuditQueue(queue.slice(-500));
}

function readAnnotationAuditQueue(): AnnotationAuditRequest[] {
  try {
    const value = JSON.parse(localStorage.getItem(AUDIT_QUEUE_KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((item): item is AnnotationAuditRequest => (
      typeof item?.eventId === "string" && typeof item?.action === "string"
      && typeof item?.taskId === "string" && typeof item?.trajectoryCode === "string"
      && Number.isSafeInteger(item?.occurredAtMs)
    )) : [];
  } catch { return []; }
}

function writeAnnotationAuditQueue(queue: AnnotationAuditRequest[]) {
  try {
    if (queue.length) localStorage.setItem(AUDIT_QUEUE_KEY, JSON.stringify(queue));
    else localStorage.removeItem(AUDIT_QUEUE_KEY);
  } catch { /* The current audit call still reports the upload failure. */ }
}

export async function saveEpisodeAnnotation(
  request: SaveAnnotationRequest,
): Promise<EpisodeAnnotation> {
  if (isTauriRuntime()) {
    return invoke<EpisodeAnnotation>("save_episode_annotation", { request });
  }
  const actor = demoActor();
  const existing = demoAnnotations.get(request.sourcePath);
  const task = demoTaskDefinitions.find((item) => item.id === request.taskId);
  if (!task) throw new Error(`UNKNOWN_TASK: 不支持的任务 ${request.taskId}`);
  const reservationKey = `${request.sourcePath}\0${request.taskId}`;
  const trajectoryCode = demoTrajectoryReservations.get(reservationKey)
    ?? (existing?.taskId === request.taskId
      ? existing.trajectoryCode
      : await suggestTrajectoryCode(request.taskId));
  demoTrajectoryReservations.set(reservationKey, trajectoryCode);
  const now = Date.now();
  const annotation: EpisodeAnnotation = {
    formatVersion: 3,
    episodeId: `demo-${request.sourcePath}`,
    episodeRoot: request.sourcePath,
    episodeFingerprint: "f5bc2dda9be850c0d89c88c1021ae8964f59592b7bad1db02159fdef24384727",
    trajectoryCode,
    taskId: request.taskId,
    taskDescription: request.taskDescription.trim(),
    processedBy: actor,
    revision: (existing?.revision ?? 0) + 1,
    createdAtMs: existing?.createdAtMs ?? now,
    updatedAtMs: now,
    editStartedAtMs: request.editStartedAtMs,
    editDurationMs: Math.max(0, now - request.editStartedAtMs),
    clipStartFrame: request.clipStartFrame,
    clipEndFrame: request.clipEndFrame,
    segments: request.segments.map((segment) => ({ ...segment })),
  };
  demoAnnotations.set(request.sourcePath, annotation);
  return annotation;
}

export async function listAnnotatedEpisodes(): Promise<AnnotatedEpisodeSummary[]> {
  if (isTauriRuntime()) {
    return invoke<AnnotatedEpisodeSummary[]>("list_annotated_episodes");
  }
  return [...demoAnnotations.values()]
    .sort((left, right) => right.updatedAtMs - left.updatedAtMs)
    .map((annotation) => ({ annotation: { ...annotation }, sourceAvailable: true }));
}

export function isTauriRuntime(): boolean {
  return "__TAURI_INTERNALS__" in window;
}

export async function chooseDirectory(title: string): Promise<string | null> {
  if (!isTauriRuntime()) return DEMO_ROOT;
  const selection = await open({ directory: true, multiple: false, title: tr(title) });
  return typeof selection === "string" ? selection : null;
}

export async function confirmAction(message: string, title: string): Promise<boolean> {
  if (!isTauriRuntime()) return window.confirm(tr(message));
  return confirm(tr(message), {
    title: tr(title),
    kind: "warning",
    okLabel: tr("确认"),
    cancelLabel: tr("取消"),
  });
}

export async function revealOutput(path: string): Promise<void> {
  if (isTauriRuntime()) await revealItemInDir(path);
}

export async function openOutput(path: string): Promise<void> {
  if (isTauriRuntime()) await invoke("open_export_output", { path });
}

export async function exportSupervisionReport(
  destinationParent: string,
  kind: SupervisionReportKind,
  format: SupervisionReportFormat,
  reportDate: string,
  generatedAtMs: number,
  content: string,
): Promise<SupervisionReportExportResult> {
  if (!isTauriRuntime()) {
    return { outputPath: `${destinationParent}/dohc-${kind}-report-${reportDate}.${format}`, totalBytes: new Blob([content]).size, elapsedMs: 0 };
  }
  return invoke<SupervisionReportExportResult>("export_supervision_report", {
    destinationParent, kind, format, reportDate, generatedAtMs, content,
  });
}

export interface ReviewedCatalog {
  scanId: string; sourceRoot: string; scannedAtMs: number;
  approved: number; rejected: number; pending: number; errors: number;
  originalSeconds: number; approvedOriginalSeconds: number; effectiveSeconds: number;
  unknownOriginal: number; unknownEffective: number;
  rows: { path: string; status: string; reviewer: string; qc: string; originalSeconds: number | null; effectiveSeconds: number | null; timingSource: string; error: string }[];
}
export async function scanReviewedSessions(sourceRoot: string, operationId: number): Promise<ReviewedCatalog> {
  if (isTauriRuntime()) return invoke("scan_reviewed_sessions", { sourceRoot, operationId });
  return { scanId: "demo-review-scan", sourceRoot, scannedAtMs: Date.now(), approved: 1, rejected: 1, pending: 1, errors: 1, originalSeconds: 180, approvedOriginalSeconds: 100, effectiveSeconds: 65, unknownOriginal: 1, unknownEffective: 0,
    rows: [
      { path: "task/session-001", status: "approved", reviewer: "审核员甲", qc: "通过", originalSeconds: 100, effectiveSeconds: 65, timingSource: "Camera 0 帧数 / FPS", error: "" },
      { path: "task/session-002", status: "rejected", reviewer: "审核员乙", qc: "不通过：镜头遮挡", originalSeconds: 80, effectiveSeconds: null, timingSource: "Camera 0 帧数 / FPS", error: "" },
      { path: "task/session-003", status: "pending", reviewer: "", qc: "待审核", originalSeconds: null, effectiveSeconds: null, timingSource: "", error: "缺少原始时间戳或帧率" },
    ] };
}
export async function exportReviewedSessions(scanId: string, destinationParent: string, operationId: number): Promise<{outputPath: string; sessions: number; totalBytes: number}> {
  if (!isTauriRuntime()) throw new Error("浏览器预览不能复制本机数据，请使用桌面 Viewer");
  return invoke("export_reviewed_sessions", { scanId, destinationParent, operationId });
}

export async function scanSource(path: string, operationId: number, catalogHint?: import("./task-center").TaskCatalogHint): Promise<ScanResult> {
  if (isTauriRuntime()) return invoke<ScanResult>("scan_source", { path, operationId, catalogHint });
  if (isSessionActivationDemoScenario()) {
    sessionActivationRetryAttempts = 0;
    return buildSessionActivationDemoScan(await loadDemoFixture());
  }
  const episode = demoEpisodeSummary(path, await loadDemoFixture());
  return {
    sourceRoot: path,
    episodes: [episode],
    totalFiles: episode.totalFiles,
    totalBytes: episode.totalBytes,
    volume: {
      root: path,
      filesystem: "exFAT",
      driveType: "removable",
      totalBytes: 256_000_000_000,
      availableBytes: 174_000_000_000,
    },
  };
}

export async function inspectImportDestination(
  sourcePath: string,
  destinationParent: string,
  operationId: number,
): Promise<ImportPreflight> {
  if (!isTauriRuntime()) {
    return {
      canImport: true,
      sourceBytes: 80_531_730,
      requiredBytes: 81_580_306,
      largestFileBytes: 1_024_000,
      volume: {
        root: destinationParent,
        filesystem: "NTFS",
        driveType: "fixed",
        totalBytes: 1_000_000_000_000,
        availableBytes: 600_000_000_000,
      },
      issues: [],
      partials: [],
    };
  }
  return invoke<ImportPreflight>("inspect_import_destination", {
    sourcePath,
    destinationParent,
    operationId,
  });
}

export async function listPartialImports(destinationParent: string): Promise<PartialImport[]> {
  if (!isTauriRuntime()) return [];
  return invoke<PartialImport[]>("list_partial_imports", { destinationParent });
}

export async function cleanupPartialImport(
  destinationParent: string,
  partialPath: string,
  operationId: number,
): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("cleanup_partial_import", { destinationParent, partialPath, operationId });
}

export async function importEpisode(
  sourcePath: string,
  destinationParent: string,
  operationId: number,
): Promise<ImportResult> {
  if (!isTauriRuntime()) {
    return {
      destination: sourcePath,
      totalFiles: 981,
      totalBytes: 80_531_730,
      datasetBlake3: "f5bc2dda9be850c0d89c88c1021ae8964f59592b7bad1db02159fdef24384727",
      elapsedMs: 4380,
      validationReport: (await validateEpisode(sourcePath, operationId)).report,
    };
  }
  return invoke<ImportResult>("import_episode", { sourcePath, destinationParent, operationId });
}

export async function prepareImportWorkspace(sourcePath: string): Promise<string> {
  if (isTauriRuntime()) {
    return invoke<string>("prepare_import_workspace", { sourcePath });
  }
  return `${sourcePath}/.dohc-viewer-imports`;
}

const DEMO_OPERATION_ERRORS = "dohc-viewer:demo-operation-errors";

export async function recordOperationError(
  request: RecordOperationErrorRequest,
): Promise<OperationErrorRecord> {
  if (isTauriRuntime()) {
    return invoke<OperationErrorRecord>("record_operation_error", { request });
  }
  const now = Date.now();
  const record: OperationErrorRecord = {
    formatVersion: 1,
    id: `demo-${now}-${Math.random().toString(16).slice(2)}`,
    occurredAtMs: now,
    operation: request.operation,
    code: classifyDemoError(request.message),
    message: request.message,
    sourcePath: request.sourcePath,
    processedBy: demoActor(),
  };
  const records = await listOperationErrors();
  window.localStorage.setItem(DEMO_OPERATION_ERRORS, JSON.stringify([record, ...records].slice(0, 200)));
  return record;
}

export async function listOperationErrors(): Promise<OperationErrorRecord[]> {
  if (isTauriRuntime()) {
    return invoke<OperationErrorRecord[]>("list_operation_errors");
  }
  try {
    const parsed = JSON.parse(window.localStorage.getItem(DEMO_OPERATION_ERRORS) ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed as OperationErrorRecord[] : [];
  } catch {
    return [];
  }
}

function classifyDemoError(message: string): string {
  const normalized = message.toLowerCase();
  if (message.includes("DEMO_FIXTURE_UNAVAILABLE")) return "DEMO_FIXTURE_UNAVAILABLE";
  return normalized.includes("operation not allowed")
    || normalized.includes("operation not permitted")
    || normalized.includes("permission denied")
    ? "PERMISSION_DENIED"
    : "OPERATION_FAILED";
}

function requireDemoManagedMode(): void {
  if (demoWorkspaceMode === "managed") return;
  if (demoWorkspaceMode === "offline") {
    throw new Error("MANAGED_MODE_REQUIRED: 当前为离线模式，不能使用账号");
  }
  throw new Error("WORKSPACE_MODE_REQUIRED: 请选择统一管理模式或离线模式");
}

function demoActor(): UserIdentity {
  if (demoWorkspaceMode === "offline") return DEMO_OFFLINE_IDENTITY;
  if (demoWorkspaceMode === "managed" && demoCurrentUser) return demoCurrentUser;
  throw new Error("AUTH_REQUIRED: 请先选择工作模式并登录用户中心账号");
}

function normalizeTaskLabel(value: string): string {
  if (/\p{Cc}/u.test(value)) {
    throw new Error("INVALID_TASK_NAME: 任务名称不能包含控制字符");
  }
  const label = value.trim().split(/\s+/u).filter(Boolean).join(" ");
  const length = Array.from(label).length;
  if (length < 1 || length > 64) {
    throw new Error("INVALID_TASK_NAME: 任务名称需为 1-64 个字符");
  }
  return label;
}

function taskCodePrefix(label: string): string {
  let prefix = "";
  let separatorPending = false;
  for (const character of label) {
    if (/^[\p{L}\p{N}]$/u.test(character)) {
      if (separatorPending && prefix) prefix += "-";
      prefix += character.toLowerCase();
      separatorPending = false;
    } else {
      separatorPending = true;
    }
  }
  prefix = Array.from(prefix).slice(0, 48).join("").replace(/^-+|-+$/gu, "");
  if (!prefix) throw new Error("INVALID_TASK_NAME: 任务名称必须包含文字或数字");
  return prefix;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateDemoDescription(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new Error(`TASK_TEMPLATE_CONFIG_INVALID: ${field} 必须是文本`);
  }
  const description = value.trim();
  const length = Array.from(description).length;
  if (length < 1 || length > 500 || /\p{Cc}/u.test(description.replace(/[\n\r\t]/gu, ""))) {
    throw new Error(`TASK_TEMPLATE_CONFIG_INVALID: ${field} 需为 1-500 个不含控制字符的文本`);
  }
  return description;
}

function appendDemoDescription(options: string[], value: unknown, field: string): void {
  const description = validateDemoDescription(value, field);
  if (!options.includes(description)) options.push(description);
}

function parseDemoTaskTemplateConfig(contents: string): TaskDefinition[] {
  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch {
    throw new Error("TASK_TEMPLATE_CONFIG_INVALID: 任务模板配置不是有效 JSON");
  }
  if (!isRecord(value) || value.formatVersion !== 1 || !Array.isArray(value.tasks)
    || value.tasks.length < 1 || value.tasks.length > 500) {
    throw new Error("TASK_TEMPLATE_CONFIG_INVALID: 任务模板配置格式无效");
  }

  const ids = new Set<string>();
  const prefixes = new Set<string>();
  return value.tasks.map((rawTask, index) => {
    if (!isRecord(rawTask)) {
      throw new Error(`TASK_TEMPLATE_CONFIG_INVALID: tasks[${index}] 必须是对象`);
    }
    if (typeof rawTask.label !== "string") {
      throw new Error(`TASK_TEMPLATE_CONFIG_INVALID: tasks[${index}].label 必须是文本`);
    }
    const label = normalizeTaskLabel(rawTask.label);
    const codePrefix = taskCodePrefix(label);
    if (ids.has(codePrefix) || prefixes.has(codePrefix)) {
      throw new Error(`TASK_EXISTS: 任务名称或自动编码 ${codePrefix} 已存在`);
    }
    ids.add(codePrefix);
    prefixes.add(codePrefix);

    const descriptions: string[] = [];
    if (rawTask.description !== undefined && rawTask.description !== null) {
      appendDemoDescription(descriptions, rawTask.description, `tasks[${index}].description`);
    }
    if (rawTask.descriptions !== undefined) {
      if (!Array.isArray(rawTask.descriptions)) {
        throw new Error(`TASK_TEMPLATE_CONFIG_INVALID: tasks[${index}].descriptions 必须是数组`);
      }
      rawTask.descriptions.forEach((description, descriptionIndex) => {
        appendDemoDescription(descriptions, description, `tasks[${index}].descriptions[${descriptionIndex}]`);
      });
    }
    if (!descriptions.length) {
      throw new Error("TASK_TEMPLATE_DESCRIPTION_REQUIRED: 每个任务模板至少需要一个 description 或 descriptions 条目");
    }

    const rawSegments = rawTask.segments === undefined ? [] : rawTask.segments;
    if (!Array.isArray(rawSegments) || rawSegments.length > 100) {
      throw new Error(`TASK_TEMPLATE_CONFIG_INVALID: tasks[${index}].segments 无效`);
    }
    const defaultSegments = rawSegments.map((segment, segmentIndex) => {
      const title = validateDemoDescription(segment, `tasks[${index}].segments[${segmentIndex}]`);
      if (Array.from(title).length > 100 || title.includes("\n") || title.includes("\r")) {
        throw new Error("TASK_TEMPLATE_SEGMENT_INVALID: 默认片段名称需为 1-100 个单行字符");
      }
      return title;
    });
    return {
      id: codePrefix,
      label,
      codePrefix,
      defaultDescription: descriptions[0],
      descriptionOptions: descriptions,
      defaultSegments,
    };
  });
}

function chooseDemoTaskTemplateFile(): Promise<File> {
  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json,application/json";
    input.style.display = "none";
    document.body.append(input);
    let settled = false;
    const finish = (file: File | null) => {
      if (settled) return;
      settled = true;
      input.remove();
      if (file) resolve(file);
      else reject(new Error("未选择任务模板配置文件"));
    };
    input.addEventListener("change", () => finish(input.files?.item(0) ?? null), { once: true });
    input.addEventListener("cancel", () => finish(null), { once: true });
    input.click();
  });
}

export async function loadEpisode(path: string, operationId: number): Promise<EpisodeData> {
  if (isTauriRuntime()) return invoke<EpisodeData>("load_episode", { path, operationId });
  const fixture = await loadDemoFixture();
  const sessionActivationEpisode = sessionActivationDemoEpisode(path);
  if (sessionActivationEpisode) {
    if (path.endsWith("/session-c")) {
      sessionActivationRetryAttempts += 1;
      await delay(180);
      throw new Error(`DEMO_RETRY_FAILURE_${sessionActivationRetryAttempts}`);
    }
    if (path.endsWith("/session-b")) await delay(180);
    return {
      summary: sessionActivationDemoSummary(sessionActivationEpisode, fixture),
      states: createDemoStates(fixture),
      skeleton: createDemoSkeleton(fixture),
      skeletonError: null,
    };
  }
  return {
    summary: demoEpisodeSummary(path, fixture),
    states: createDemoStates(fixture),
    skeleton: createDemoSkeleton(fixture),
    skeletonError: null,
  };
}

export async function validateEpisode(path: string, operationId: number): Promise<EpisodeValidationResult> {
  if (isTauriRuntime()) return invoke<EpisodeValidationResult>("validate_episode", { path, operationId });
  const fixture = await loadDemoFixture();
  const sessionActivationEpisode = sessionActivationDemoEpisode(path);
  const trajectoryScenario = new URLSearchParams(window.location.search).get("trajectoryWarning");
  const frameQualityIssue = new URLSearchParams(window.location.search).get("frameQualityIssue");
  const report: ValidationReport = {
    formatVersion: 6,
    episodeRoot: path,
    parsedStateCount: 196,
    imageValidationMode: "sampled",
    imageSamplePercentages: [1, 25, 50, 73, 99],
    stateFrameRate: {
      expectedFps: 30,
      measuredFps: 29.5,
      tolerancePercent: 5,
      intervalCount: 195,
      stabilityPercent: 91.8,
      stable: true,
    },
    autoReportPath: "/Delta Viewer/reports/2026-07-13_07-34-12.health.json",
    status: "warning",
    checkedFiles: 26,
    elapsedMs: 214,
    issues: [
      ...(trajectoryScenario === "static" || trajectoryScenario === "unavailable" ? [{
        severity: "warning" as const,
        code: trajectoryScenario === "static" ? "TRAJECTORY_STATIC" : "TRAJECTORY_POSITION_UNAVAILABLE",
        scope: "states",
        message: trajectoryScenario === "static" ? "状态位置没有变化，请检查轨迹数据" : "状态位置不可用，请检查轨迹数据",
        frameId: 0,
      }] : []),
      {
        severity: "warning",
        code: "TIMESTAMP_GAP",
        scope: "states",
        message: "末尾状态帧检测到明显的时间戳间隔异常",
        frameId: 180,
      },
    ],
    streams: ["cam0", "cam1", "cam2", "t265_left", "t265_right"].map((name) => ({
      name,
      checkedFrames: 5,
      decodeFailures: 0,
      status: "ok" as const,
    })),
  };
  if (["DIMENSION_MISMATCH", "DECODE_FAILED", "EMPTY_STREAM"].includes(frameQualityIssue ?? "")) {
    report.status = "error";
    report.issues.push({ severity: "error", code: frameQualityIssue!, scope: "cam1", message: "Camera 1 quality finding", frameId: 30 });
  }
  return {
    report,
    summary: sessionActivationEpisode
      ? sessionActivationDemoSummary(sessionActivationEpisode, fixture)
      : demoEpisodeSummary(path, fixture),
  };
}

export async function exportValidationReport(
  sourcePath: string,
  destinationParent: string,
  operationId: number,
): Promise<ReportExportResult> {
  if (isTauriRuntime()) {
    return invoke<ReportExportResult>("export_validation_report", {
      sourcePath,
      destinationParent,
      operationId,
    });
  }
  return {
    outputPath: `${destinationParent}/2026-07-13_07-34-12.health.json`,
    totalBytes: 4_096,
    elapsedMs: 12,
  };
}

export async function exportEpisode(
  sourcePath: string,
  destinationParent: string,
  format: ExportFormat,
  acknowledgeWarnings: boolean,
  range: ExportRange,
  operationId: number,
): Promise<ExportResult> {
  if (isTauriRuntime()) {
    return invoke<ExportResult>("export_episode", {
      request: {
        sourcePath,
        destinationParent,
        format,
        acknowledgeWarnings,
        range,
      },
      operationId,
    });
  }
  const annotation = demoAnnotations.get(sourcePath);
  const baseName = annotation?.trajectoryCode ?? "2026-07-13_07-34-12";
  const names: Record<ExportFormat, string> = {
    mcap: `${baseName}${demoRangeSuffix(range)}.mcap`,
    hdf5: `${baseName}${demoRangeSuffix(range)}.h5`,
    lerobot_v2: `${baseName}${demoRangeSuffix(range)}_lerobot_v2`,
  };
  const outputPath = `${destinationParent}/${names[format]}`;
  return {
    format,
    outputPath,
    metadataPath: annotation
      ? format === "lerobot_v2"
        ? `${outputPath}/metadata.json`
        : `${destinationParent}/${names[format].replace(/\.[^.]+$/, "")}.metadata.json`
      : null,
    trajectoryCode: annotation?.trajectoryCode ?? null,
    totalFiles: format === "lerobot_v2" ? (annotation ? 13 : 12) : (annotation ? 2 : 1),
    totalBytes: format === "mcap" ? 80_780_000 : format === "hdf5" ? 80_650_000 : 49_300_000,
    elapsedMs: format === "lerobot_v2" ? 18_400 : 3_200,
    range,
    stateCount: range.endFrame - range.startFrame + 1,
  };
}

export async function exportAnnotatedEpisodes(
  episodeIds: string[],
  destinationParent: string,
  format: ExportFormat,
  acknowledgeWarnings: boolean,
  operationId: number,
): Promise<BatchExportResult> {
  if (isTauriRuntime()) {
    return invoke<BatchExportResult>("export_annotated_episodes", {
      request: {
        episodeIds,
        destinationParent,
        format,
        acknowledgeWarnings,
      },
      operationId,
    });
  }

  const started = performance.now();
  const items: BatchExportResult["items"] = [];
  for (const episodeId of episodeIds) {
    const annotation = [...demoAnnotations.values()]
      .find((candidate) => candidate.episodeId === episodeId);
    if (!annotation) {
      items.push({
        episodeId,
        trajectoryCode: episodeId,
        sourcePath: "",
        status: "failed",
        validationStatus: null,
        result: null,
        error: `ANNOTATION_NOT_FOUND: 找不到本地标注 ${episodeId}`,
        errorLogPath: null,
      });
      continue;
    }
    if (!acknowledgeWarnings) {
      items.push({
        episodeId,
        trajectoryCode: annotation.trajectoryCode,
        sourcePath: annotation.episodeRoot,
        status: "failed",
        validationStatus: "warning",
        result: null,
        error: "EXPORT_WARNING_CONFIRMATION_REQUIRED: 请确认数据警告后再导出",
        errorLogPath: null,
      });
      continue;
    }
    const result = await exportEpisode(
      annotation.episodeRoot,
      destinationParent,
      format,
      true,
      { startFrame: 0, endFrame: 195 },
      operationId,
    );
    items.push({
      episodeId,
      trajectoryCode: annotation.trajectoryCode,
      sourcePath: annotation.episodeRoot,
      status: "exported",
      validationStatus: "warning",
      result,
      error: null,
      errorLogPath: null,
    });
  }
  const exported = items.filter((item) => item.result !== null);
  return {
    format,
    destinationParent,
    requestedCount: episodeIds.length,
    exportedCount: exported.length,
    failedCount: items.length - exported.length,
    cancelled: false,
    totalFiles: exported.reduce((total, item) => total + (item.result?.totalFiles ?? 0), 0),
    totalBytes: exported.reduce((total, item) => total + (item.result?.totalBytes ?? 0), 0),
    elapsedMs: Math.round(performance.now() - started),
    items,
  };
}

function demoRangeSuffix(range: ExportRange): string {
  return range.startFrame === 0 && range.endFrame === 195
    ? ""
    : `_frames_${range.startFrame}-${range.endFrame}`;
}

const jpegStreamSources = new Map<string, Promise<string | null>>();

function jpegStreamKey(root: string, stream: string): string {
  return `${root}\0${stream}`;
}

function jpegStreamSource(root: string, stream: string): Promise<string | null> {
  const key = jpegStreamKey(root, stream);
  const cached = jpegStreamSources.get(key);
  if (cached) return cached;
  const source = invoke<string | null>("get_jpeg_stream_source", { root, stream })
    .catch(() => null);
  jpegStreamSources.set(key, source);
  return source;
}

export async function frameUrl(root: string, stream: string, frameId: number): Promise<string> {
  if (!isTauriRuntime()) {
    return demoFrameUrl(stream, frameId);
  }
  const streamSource = await jpegStreamSource(root, stream);
  if (streamSource) return `${streamSource}/${frameId}`;
  const payload = await invoke<{ mimeType: string; data: string }>("read_frame", {
    root,
    stream,
    frameId,
  });
  return `data:${payload.mimeType};base64,${payload.data}`;
}

export async function diagnoseVideoFailure(root: string, stream: string, frameId: number, reason: unknown): Promise<unknown> {
  if (!isTauriRuntime()) return reason;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const diagnosis = await Promise.race([
      invoke<string | null>("diagnose_video_failure", { root, stream, frameId }),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 6000); }),
    ]);
    return diagnosis ? `${diagnosis} 原始读取错误：${reason instanceof Error ? reason.message : String(reason)}` : reason;
  } catch (diagnosisError) {
    return `${reason instanceof Error ? reason.message : String(reason)}；文件检查未完成：${String(diagnosisError)}`;
  } finally {
    clearTimeout(timer);
  }
}

export async function videoSource(root: string, stream: string): Promise<VideoSource | null> {
  if (!isTauriRuntime()) return null;
  try {
    const source = await invoke<VideoSource>("get_video_source", { root, stream });
    return {
      ...source,
      paths: source.paths.map((path) => (
        path.startsWith("http://127.0.0.1:") ? path : convertFileSrc(path)
      )),
    };
  } catch {
    return null;
  }
}

export async function prepareLocalPlayback(root: string, streams: string[], operationId: number): Promise<{files: number; bytes: number}> {
  if (!isTauriRuntime()) throw new Error("请在桌面客户端准备本地播放。");
  return invoke("prepare_local_playback", {root, streams, operationId});
}

export async function getPreviewLocation(): Promise<{ sourceRoot: string; previewRoot: string }> {
  if (!isTauriRuntime()) return { sourceRoot: "", previewRoot: "" };
  return invoke("get_preview_location");
}

export async function setPreviewLocation(location: { sourceRoot: string; previewRoot: string }): Promise<void> {
  if (isTauriRuntime()) await invoke("set_preview_location", { location });
}

export async function cancelTask(operationId: number): Promise<boolean> {
  if (isTauriRuntime()) return invoke<boolean>("cancel_task", { operationId });
  return false;
}

export async function onTaskProgress(
  callback: (progress: TaskProgress) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => undefined;
  return listen<TaskProgress>("task-progress", (event) => callback(event.payload));
}

function isSessionActivationDemoScenario(): boolean {
  return !isTauriRuntime()
    && new URLSearchParams(window.location.search).get("demoScenario") === "session-activation";
}

function isOperationsCockpitDemoScenario(): boolean {
  return !isTauriRuntime()
    && new URLSearchParams(window.location.search).get("demoScenario") === "operations-cockpit";
}

function createDemoOperationsDashboard(): SupervisionDashboardData {
  const now = Date.now();
  const plans: AssignmentPlan[][] = [[
    { task: "BedMaking", quantity: 20, startIndex: 0, priority: "urgent", deadlineAtMs: now + 4 * 60 * 60_000, status: "active", order: 0, completed: 8, remaining: 12, estimatedCompletionAtMs: now + 5_040_000 },
    { task: "Bedsheet", quantity: 12, startIndex: 0, priority: "normal", deadlineAtMs: null, status: "active", order: 1, completed: 2, remaining: 10, estimatedCompletionAtMs: now + 4_600_000 },
  ], [
    { task: "BedMaking", quantity: 18, startIndex: 20, priority: "normal", deadlineAtMs: now + 6 * 60 * 60_000, status: "active", order: 0, completed: 9, remaining: 9, estimatedCompletionAtMs: now + 5_940_000 },
  ]];
  const users: SupervisionDashboardData["users"] = [
    { username: "operator1", displayName: "标注员 1111", role: "operator", assignedTasks: 32, assignedTaskNames: ["BedMaking", "Bedsheet"], assignedTaskQuantities: { BedMaking: 20, Bedsheet: 12 }, assignmentPlans: plans[0], completedToday: 8, totalCompleted: 22, remainingTasks: 10, averageCompletionMs: 420_000, completionRatePerHour: 7.1, estimatedCompletionAtMs: now + 4_200_000, firstActivityAtMs: now - 6 * 60 * 60_000, lastActivityAtMs: now - 8 * 60_000, lastLoginAtMs: now - 7 * 60 * 60_000, operationCount: 96, possibleStagnation: false, accountStatus: "active" },
    { username: "operator2", displayName: "标注员 2222", role: "operator", assignedTasks: 18, assignedTaskNames: ["BedMaking"], assignedTaskQuantities: { BedMaking: 18 }, assignmentPlans: plans[1], completedToday: 3, totalCompleted: 9, remainingTasks: 9, averageCompletionMs: 660_000, completionRatePerHour: 3.2, estimatedCompletionAtMs: now + 5_940_000, firstActivityAtMs: now - 5 * 60 * 60_000, lastActivityAtMs: now - 2 * 60 * 60_000, lastLoginAtMs: now - 6 * 60 * 60_000, operationCount: 41, possibleStagnation: true, accountStatus: "active" },
  ];
  const accounts: SupervisionDashboardData["accounts"] = users.map((user) => ({ username: user.username, displayName: user.displayName, role: user.role, assignedTasks: user.assignedTasks, assignedTaskNames: user.assignedTaskNames, assignedTaskQuantities: user.assignedTaskQuantities, assignmentPlans: user.assignmentPlans, assignmentUpdatedAtMs: now - 24 * 60 * 60_000, lastLoginAtMs: user.lastLoginAtMs, createdAtMs: now - 30 * 24 * 60 * 60_000, accountStatus: user.accountStatus }));
  return {
    users,
    accounts,
    events: [],
    taskDetails: [
      { task: "BedMaking", detail: "整理床铺并标注完整动作片段。", source: "admin", updatedAtMs: now, updatedBy: "demo-admin" },
      { task: "Bedsheet", detail: "整理床单并检查片段覆盖。", source: "admin", updatedAtMs: now, updatedBy: "demo-admin" },
    ],
    overview: { completedToday: 11, totalCompleted: 31, assigned: 50, remaining: 19, activeOperators: 1, possibleStagnation: 1, averageCompletionMs: 491_613 },
    taskSummaries: [
      { task: "BedMaking", assigned: 38, completedToday: 9, totalCompleted: 25, remaining: 13, operatorCount: 2, averageCompletionMs: 510_000 },
      { task: "Bedsheet", assigned: 12, completedToday: 2, totalCompleted: 6, remaining: 6, operatorCount: 1, averageCompletionMs: 460_000 },
    ],
    hourlyTrend: Array.from({ length: 24 }, (_, hour) => ({ hour, completed: hour >= 8 && hour <= 16 ? [1, 2, 1, 0, 3, 1, 2, 1, 0][hour - 8] : 0 })),
    dailyTrend: Array.from({ length: 7 }, (_, index) => ({ date: new Date(now - (6 - index) * 86_400_000).toLocaleDateString("sv-SE"), completed: [18, 21, 17, 24, 20, 27, 11][index] })),
    alerts: [{ alertId: "possible-stagnation:operator2", type: "possible_stagnation", severity: "medium", status: "open", username: "operator2", taskId: "", message: "标注员 2222 长时间没有可见进展，请先确认工作状态", detectedAtMs: now - 2 * 60 * 60_000, updatedAtMs: now - 2 * 60 * 60_000, note: "", updatedBy: null }],
    qualityReviews: [{ reviewId: "demo-quality-1", taskId: "BedMaking", trajectoryCode: "bed-007", outcome: "passed", errorType: "", note: "边界清晰。", reviewer: "demo-admin", reviewedAtMs: now - 60 * 60_000, annotatorUsername: "operator1", annotationRevision: 2, segmentIndex: 0, startFrame: 1, endFrame: 195, parentReviewId: null, reworkAssignmentCreated: false }],
    generatedAtMs: now,
  };
}

function sessionActivationDemoEpisode(root: string) {
  return SESSION_ACTIVATION_DEMO_EPISODES.find((episode) => episode.root === root);
}

function buildSessionActivationDemoScan(fixture: DemoFixture): ScanResult {
  const episodes = SESSION_ACTIVATION_DEMO_EPISODES.map((episode) => (
    sessionActivationDemoSummary(episode, fixture)
  ));
  const totalFiles = episodes.reduce((total, episode) => total + episode.totalFiles, 0);
  const totalBytes = episodes.reduce((total, episode) => total + episode.totalBytes, 0);
  return {
    sourceRoot: SESSION_ACTIVATION_DEMO_SOURCE_ROOT,
    episodes,
    totalFiles,
    totalBytes,
    volume: {
      root: SESSION_ACTIVATION_DEMO_SOURCE_ROOT,
      filesystem: "memory",
      driveType: "ramdisk",
      totalBytes: 1_000_000,
      availableBytes: 800_000,
    },
  };
}

function sessionActivationDemoSummary(
  episode: (typeof SESSION_ACTIVATION_DEMO_EPISODES)[number],
  fixture: DemoFixture,
) {
  return {
    ...demoEpisodeSummary(episode.root, fixture),
    name: episode.name,
  };
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
}

export async function resolveSourcePath(path: string, batchRoot = false): Promise<string> {
  return isTauriRuntime() ? invoke<string>("resolve_source_path", { path, batchRoot }) : batchRoot ? "" : path;
}

// Version reporting is independent of review audit and never contributes active time.
export async function pollClientVersions(clientId: string, acknowledgedIds: string[]): Promise<import("../types").ClientPoll> {
  if (isTauriRuntime()) return invoke("client_management", {request:{kind:"poll",clientId,acknowledgedIds}});
  return {generatedAtMs:Date.now(),reminder:null};
}
export async function getClientVersions(): Promise<import("../types").ClientVersions> {
  if (isTauriRuntime()) return invoke("client_management", {request:{kind:"versions"}});
  if (isOperationsCockpitDemoScenario()) {
    // Demo account metadata follows the same independent path as native account APIs.
    // Audit fixture actors are included without invoking the aggregate dashboard.
    const dashboard = demoOperationsData ??= createDemoOperationsDashboard();
    const accounts = new Map(dashboard.accounts.map(user => [user.username, {
      username: user.username, displayName: user.displayName, role: user.role,
      accountStatus: user.accountStatus, canManage: user.role === "admin",
      clients: [], pendingReminder: null,
    }]));
    const events = JSON.parse(localStorage.getItem("dohc.demo.review-events") ?? "[]") as import("./review-audit-types").ReviewEvent[];
    for (const event of events) if (!accounts.has(event.username)) accounts.set(event.username, {
      username: event.username, displayName: event.displayName, role: "operator",
      accountStatus: "active", canManage: false, clients: [], pendingReminder: null,
    });
    const deleted = JSON.parse(localStorage.getItem("dohc.demo.deleted-review-users") ?? "[]") as string[];
    return {generatedAtMs: Date.now(), users: [...accounts.values()].filter(user => !deleted.includes(user.username))};
  }
  return {generatedAtMs:Date.now(),users:[]};
}
export async function pushUpdateReminders(usernames: string[], all = false): Promise<{queued:{username:string;id:string;reused:boolean}[]}> {
  if (isTauriRuntime()) return invoke("client_management", {request:{kind:"remind",all,usernames}});
  return {queued:usernames.map(username=>({username,id:crypto.randomUUID(),reused:false}))};
}

/** Native-only cloud QC commands; credentials and network stay in Rust. */
export const cloudQcInvoke = <T,>(command: string, args: Record<string, unknown> = {}) => {
  if (!["cloud_qc_call", "cloud_qc_fetch", "cloud_qc_sync", "cloud_qc_configure", "cloud_qc_pending", "cloud_qc_access", "cancel_task"].includes(command)) return Promise.reject(new Error("CLOUD_QC_ACTION_INVALID"));
  return invoke<T>(command, args);
};

export const chooseCloudQcConfig = () => open({ multiple: false, filters: [{ name: tr("云端 QC 接入配置"), extensions: ["json"] }] });


export async function renameBatchFolder(sourcePath: string, name: string, operationId: number): Promise<import("../types").BatchRenameResult> {
  if (!isTauriRuntime()) throw new Error("批次文件夹更名需要桌面端，网页演示不会修改磁盘。");
  return invoke("rename_batch_folder", { sourcePath, name, operationId });
}


/** Local cached aliases only: audit persistence never waits for the NAS. */
export async function reviewIdentityPath(path: string): Promise<string> {
  return isTauriRuntime() ? invoke<string>("review_identity_path", {path}) : path;
}

export async function skeletonModelLibrary(root?: string): Promise<import('../types').SkeletonLibraryInfo> {
  if (!isTauriRuntime()) return {root: '', libraryId: '', revision: '', model: null, relatives: []};
  return invoke('skeleton_model_library', {root: root ?? null});
}
export async function loadSkeletonModel(sourcePath: string, revision: string): Promise<import('../types').SkeletonSeries> {
  if (!isTauriRuntime()) throw new Error('模型库需要桌面端读取本机文件');
  return invoke('load_skeleton_model', {sourcePath, revision, operationId: Date.now()});
}

export async function reopenMachineReview(sourcePath: string, sourceName: string | undefined, expectedEventId: string): Promise<import('../types').MachineReview> {
  if (!isTauriRuntime()) {
    const state=await loadMachineReview(sourcePath,sourceName);
    return saveMachineReview(sourcePath,state.sourceHash,state.revision,state.segments,sourceName,'pending');
  }
  const result=await invoke<import('../types').MachineReview>('reopen_machine_review',{sourcePath,sourceName,expectedEventId});
  window.dispatchEvent(new Event('source-review-pending'));
  return result;
}
