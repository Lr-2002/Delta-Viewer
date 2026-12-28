import { localeTag, t, tr, useLanguage } from "../lib/i18n";
import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight, Folder, FolderOpen, RefreshCw, Database, UserCheck, UserMinus, ListFilter, X } from "lucide-react";
import { chooseDirectory, confirmAction, readTaskIndex, rebuildTaskIndex, refreshTaskIndex } from "../lib/backend";
import { cacheTaskCatalog, getCachedTaskCatalog, getTaskCenterRoot, mergeIndexedNode, setTaskCenterRoot, lookupClaims, mutateClaim, type BatchClaim, type TaskCatalog, type TaskCatalogHint, type TaskNode, type TaskIndexStatus, isTaskBatch, taskBatches, findTaskNode } from "../lib/task-center";
import type { UserIdentity } from "../types";
import { emptyTaskFilters, matchesTaskBatch } from "../lib/task-center-filter";
import "./task-center.css";
import type { CloudOperationHandle } from "../lib/cloud-qc";
import { CloudQcTasks } from "./CloudQcTasks";
import { OutboundNewBadge, type OutboundBatchFocus } from "./OutboundBatchNotices";
import { OutboundReviewTasks } from "./OutboundReviewTasks";
import type { OutboundBatch, OutboundBatchNotice } from "../lib/outbound-review";

interface Props {
  currentUser: UserIdentity;
  sourceRoot?: string | null;
  onSourceChange?: (root: string) => void;
  onOpen?: (root: string, episodeRoot?: string, batchRoot?: string, catalogHint?: TaskCatalogHint) => Promise<void>;
  onClose?: () => void;
  cloudCurrentUser?: UserIdentity;
  onOpenCloudReview?: (root: string) => Promise<void>;
  onOpenOutboundReview?: (batch: OutboundBatch, isCurrent?: () => boolean) => Promise<void>;
  initialView?: "local" | "cloud" | "outbound";
  workspaceBusy?: boolean;
  newOutboundBatches?: OutboundBatchNotice[];
  outboundFocus?: OutboundBatchFocus;
  onOutboundClaimed?: (id: string) => void;
  beginCloudOperation?: () => CloudOperationHandle | null;
}

export function TaskCenter({ currentUser, sourceRoot, onSourceChange, onOpen, onClose, cloudCurrentUser, onOpenCloudReview, onOpenOutboundReview, initialView="local", workspaceBusy, beginCloudOperation, newOutboundBatches, outboundFocus, onOutboundClaimed }: Props) {
  useLanguage();
  const [root, setRoot] = useState(sourceRoot ?? "");
  const [catalog, setCatalog] = useState<TaskCatalog | null>(null);
  const [claims, setClaims] = useState<Record<string, BatchClaim>>({});
  const [filters, setFilters] = useState(emptyTaskFilters);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set([""]));
  const [pendingOnlyBatch, setPendingOnlyBatch] = useState<string | null>(null);
  const [pendingResults, setPendingResults] = useState<{ path: string; nodes: TaskNode[]; loading: boolean; error: string }>({ path: "", nodes: [], loading: false, error: "" });
  const [loading, setLoading] = useState(false);
  const [refreshNotice, setRefreshNotice] = useState("");
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [checkedAtMs, setCheckedAtMs] = useState(0);
  const [refreshError, setRefreshError] = useState("");
  const refreshErrorRef = useRef(refreshError); refreshErrorRef.current = refreshError;
  const qcRequest = useRef<{ id: string; root: string; atMs: number } | null>(null);
  const confirmedRequest = useRef<string | undefined>(undefined);
  const [error, setError] = useState("");
  const [claimError, setClaimError] = useState("");
  const [claimActionError, setClaimActionError] = useState("");
  const [openError, setOpenError] = useState("");
  const [claimsReady, setClaimsReady] = useState(false);
  const [pending, setPending] = useState("");
  const [opening, setOpening] = useState(false);
  const [revision, setRevision] = useState(0);
  const [claimRevision, setClaimRevision] = useState(0);
  const [server, setServer] = useState<TaskIndexStatus | null>(null);
  const [requesting, setRequesting] = useState(false);
  const [requestNotice, setRequestNotice] = useState("");
  const [loadingNodes, setLoadingNodes] = useState<Set<string>>(new Set());
  const [transferKey, setTransferKey] = useState("");
  const [transferUser, setTransferUser] = useState("");
  const alive = useRef(true);
  const actionActive = useRef(false);
  const panelRef = useRef<HTMLElement>(null);
  const rootRef = useRef(root); rootRef.current = root;
  const expandedRef = useRef(expanded); expandedRef.current = expanded;
  const catalogRef = useRef(catalog); catalogRef.current = catalog;
  const serverRef = useRef(server); serverRef.current = server;
  const manualRequested = useRef(false);
  const refreshActive = useRef(false);
  const ownerRef = useRef(currentUser.username); ownerRef.current = currentUser.username;
  const admin = currentUser.role === "admin";
  const [taskView, setTaskView] = useState<"local" | "cloud" | "outbound">(initialView);
  const cloudOpen = taskView === "cloud";
  useEffect(()=>{if(outboundFocus)setTaskView("outbound");},[outboundFocus]);
  useEffect(() => {
    if (pendingOnlyBatch === null || !catalog) return;
    const batch = findTaskNode(catalog.tree, pendingOnlyBatch);
    if (batch && !batch.incomplete && !batch.scanning && batch.total > 0 && batch.reviewed === batch.total) {
      // A live index refresh can complete a batch while its pending filter is open.
      // Restore the full tree before removing the filter's only exit button.
      setPendingOnlyBatch(null);
    }
  }, [catalog, pendingOnlyBatch]);
  useEffect(() => {
    if (pendingOnlyBatch === null) return;
    const selectedBatch = pendingOnlyBatch;
    let active = true;
    let timer: number;
    async function query() {
      setPendingResults({ path: selectedBatch, nodes: [], loading: true, error: "" });
      const queue = [selectedBatch];
      const nodes: TaskNode[] = [];
      try {
        // Read only directory index shards in this batch, with bounded NAS concurrency.
        while (queue.length && active) {
          const results = await Promise.all(queue.splice(0, 4).map((path) => readTaskIndex(root, path, confirmedRequest.current)));
          if (!active) return;
          for (const result of results) {
            const node = result.catalog?.tree;
            if (!node || node.incomplete || node.scanning) throw new Error("批次索引不完整，请刷新后重试");
            for (const child of node.children) {
              if (child.session) {
                if (child.status === "pending") nodes.push(child);
              } else if (child.incomplete || child.scanning || child.total > child.reviewed + child.errors) queue.push(child.relativePath);
            }
          }
        }
        if (active) setPendingResults({ path: selectedBatch, nodes, loading: false, error: "" });
      } catch (reason) {
        if (active) setPendingResults({ path: selectedBatch, nodes: [], loading: false, error: String(reason) });
      } finally { if (active) timer = window.setTimeout(query, 15000); }
    }
    void query();
    return () => { active = false; window.clearTimeout(timer); };
  }, [root, pendingOnlyBatch, revision]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (!onClose) return;
    const previous = document.activeElement as HTMLElement | null;
    panelRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const controls = Array.from(panelRef.current?.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), select:not(:disabled)") ?? []);
      const first = controls[0], last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener("keydown", keydown);
    return () => { document.removeEventListener("keydown", keydown); previous?.focus(); };
  }, [Boolean(onClose)]);
  useEffect(() => {
    if (root) return;
    let active = true;
    void getTaskCenterRoot().then((value) => { if (active && value) setRoot(value); }).catch((reason) => { if (active) setError(String(reason)); });
    return () => { active = false; };
  }, [root]);
  useEffect(() => {
    const cached = getCachedTaskCatalog(currentUser.username, root);
    setCatalog(cached?.catalog ?? null); setServer(null); setLoadingNodes(new Set()); setRequestNotice("");
    setRefreshNotice(""); setCheckedAtMs(0); setManualRefreshing(false); manualRequested.current = false;
    setRefreshError(""); qcRequest.current = null; confirmedRequest.current = undefined; refreshActive.current = false; setFilters(emptyTaskFilters());
    setClaims({}); setClaimsReady(false); setExpanded(new Set([""])); setPendingOnlyBatch(null); setError(""); setClaimError(""); setClaimActionError(""); setOpenError("");
  }, [root, currentUser.username]);
  useEffect(() => {
    if (!root) return;
    let active = true;
    let timer: number;
    async function refresh() {
      if (!active) return;
      if (document.hidden) { timer = window.setTimeout(refresh, 60000); return; }
      const manual = manualRequested.current;
      manualRequested.current = false;
      const previousGeneration = serverRef.current?.generation;
      setLoading(true);
      try {
        const readReceipt = qcRequest.current?.id ?? confirmedRequest.current;
        const next = await readTaskIndex(root, "", readReceipt);
        if (!active) return;
        setServer(next.server);
        const requested = qcRequest.current;
        const finished = requested?.root === root && next.server.refreshReceiptId === requested.id ? next.server.refreshResults?.find((item) => item.id === requested.id) : undefined;
        if (finished) {
          confirmedRequest.current = requested!.id;
          qcRequest.current = null;
          setManualRefreshing(false);
          setRefreshError(finished.error);
          setRefreshNotice(finished.error ? "批次核对失败，保留可用结果，请重试。" : "批次 QC 核对完成，已读取服务器统计。尚未计入的并发审核会继续增量更新。");
          // Re-query a pending-only view only after the server confirms completion.
          setRevision((value) => value + 1);
        } else if (requested && Date.now() - requested.atMs > 30000) {
          setRefreshNotice("服务器批次核对尚未确认完成，可稍后刷新重试；若持续等待，请联系管理员。");
        }
        if (next.server.running) setRequestNotice("");
        if (next.catalog) {
          cacheTaskCatalog(currentUser.username, root, next.catalog);
          let current = catalogRef.current ? { ...next.catalog, tree: mergeIndexedNode(catalogRef.current.tree, next.catalog.tree) } : next.catalog;
          const groups = current.tree.children.filter(node => node.claimable === false && !node.session && node.childrenLoaded === false).map(node => node.relativePath);
          while (groups.length) {
            const details = await Promise.all(groups.splice(0, 4).map(path => readTaskIndex(root, path, readReceipt)));
            if (!active) return;
            for (const detail of details) if (detail.catalog) {
              current = { ...current, tree: mergeIndexedNode(current.tree, detail.catalog.tree) };
              groups.push(...detail.catalog.tree.children.filter(node => node.claimable === false && !node.session && node.childrenLoaded === false).map(node => node.relativePath));
            }
          }
          setCatalog(current);
          cacheTaskCatalog(currentUser.username, root, current);
          // Fetch only expanded index shards here; QC rechecks run on the server.
          for (const path of [...expandedRef.current].filter(Boolean).sort((a, b) => a.length - b.length)) {
            const contains = (node: TaskNode): boolean => node.relativePath === path || node.children.some(contains);
            if (!contains(current.tree)) continue;
            const detail = await readTaskIndex(root, path, readReceipt);
            if (!active) return;
            if (detail.catalog) {
              current = { ...current, tree: mergeIndexedNode(current.tree, detail.catalog.tree) };
              setCatalog((previous) => previous ? { ...previous, tree: mergeIndexedNode(previous.tree, detail.catalog!.tree) } : previous);
            }
          }
        }
        if (!active) return;
        setError(""); setCheckedAtMs(Date.now());
        if (manual && !finished && !qcRequest.current && !refreshErrorRef.current) {
          setRefreshNotice(!next.catalog ? "已刷新，等待服务器首次统计完成。"
            : next.server.error ? "已读取上次统计，服务器统计失败，请联系管理员。"
            : Date.now() - next.server.heartbeatAtMs > 90000 ? "已读取上次统计，服务器状态未更新，可能为共享缓存或服务无响应；请重试。"
            : next.server.running ? "已刷新当前可用结果，服务器仍在统计，完成后自动更新。"
            : previousGeneration && previousGeneration === next.server.generation ? "刷新完成，服务器统计暂无变化。"
            : "刷新完成，已读取服务器最新统计。");
        }
      } catch (reason) {
        if (active) {
          setError(String(reason));
          if (manual) setRefreshNotice("刷新未完成，已保留可用结果；请重试或根据上方原因联系管理员。");
        }
      }
      finally { if (active) { setLoading(false); if (manual) setManualRefreshing(false); timer = window.setTimeout(refresh, qcRequest.current ? 3000 : 15000); } }
    }
    void refresh();
    return () => {
      active = false; window.clearTimeout(timer);
    };
  }, [root, revision, currentUser.username]);
  const claimKeys = JSON.stringify(catalog ? [...new Set(taskBatches(catalog.tree).map(node => node.batchKey))].sort() : []);
  useEffect(() => {
    const keys: string[] = JSON.parse(claimKeys);
    if (!keys.length) return;
    let active = true, running = false;
    async function refreshClaims() {
      if (running) return;
      running = true;
      try {
        const values = await lookupClaims(keys);
        if (!active) return;
        setClaims(Object.fromEntries(values.map((claim) => [claim.batchKey, claim]))); setClaimError(""); setClaimsReady(true);
      } catch (reason) { if (active) { setClaimError(String(reason)); setClaimsReady(false); } }
      finally { running = false; }
    }
    void refreshClaims();
    const timer = window.setInterval(() => { if (!document.hidden) void refreshClaims(); }, 15000);
    return () => { active = false; window.clearInterval(timer); };
  }, [claimKeys, claimRevision, root, currentUser.username]);
  async function refreshProgress() {
    if (!root || refreshActive.current || manualRefreshing || loading || pending) return;
    refreshActive.current = true;
    const selectedRoot = root;
    const selectedOwner = currentUser.username;
    const current = () => alive.current && rootRef.current === selectedRoot && ownerRef.current === selectedOwner;
    qcRequest.current = null;
    setManualRefreshing(true); setRefreshNotice("正在刷新服务器统计…"); setRefreshError("");
    try {
      const opened = [...expandedRef.current].filter((path) => {
        const node = path && catalogRef.current ? findTaskNode(catalogRef.current.tree, path) : null;
        return node && isTaskBatch(node, path.split("/").length);
      });
      const owned = (catalogRef.current ? taskBatches(catalogRef.current.tree) : []).filter((node) => claims[node.batchKey]?.username === currentUser.username).map((node) => node.relativePath) ?? [];
      const candidates = opened.length ? opened : owned;
      const paths = candidates.filter((path) => !candidates.some((parent) => parent !== path && path.startsWith(`${parent}/`)));
      if (!paths.length && root.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1)?.toLowerCase() !== "delta-d1") paths.push("");
      if (paths.length) {
        const id = await refreshTaskIndex(root, paths);
        if (!current()) return;
        qcRequest.current = { id, root, atMs: Date.now() };
        setRefreshNotice("已请求服务器核对当前批次 QC，完成后自动更新；可继续审核。");
      }
    } catch (reason) {
      if (!current()) return;
      setRefreshError(String(reason));
      setRefreshNotice("请求批次核对失败，仍尝试读取可用索引；请根据原因重试。");
    } finally {
      if (current()) {
        refreshActive.current = false;
        manualRequested.current = true;
        setRevision((value) => value + 1); setClaimRevision((value) => value + 1);
      }
    }
  }
  async function rebuild() {
    if (!admin || requesting) return;
    setRequesting(true);
    try {
      if (!await confirmAction("立即启动服务器完整统计？现有统计结果仍可使用。", "服务器统计")) return;
      await rebuildTaskIndex(root);
      setRequestNotice("已请求服务器统计"); setRevision((value) => value + 1);
    } catch (reason) { if (alive.current) setError(String(reason)); }
    finally { if (alive.current) setRequesting(false); }
  }
  async function chooseRoot() {
    try {
      const chosen = await chooseDirectory("选择任务数据根目录");
      if (!chosen || !alive.current) return;
      const saved = await setTaskCenterRoot(chosen);
      if (!alive.current) return;
      setRoot(saved); onSourceChange?.(saved);
    } catch (reason) { if (alive.current) setError(String(reason)); }
  }
  async function changeClaim(action: "claim" | "release" | "transfer", node: TaskNode) {
    if (actionActive.current || !claimsReady) return;
    actionActive.current = true;
    const currentRoot = root;
    setPending(node.batchKey); setClaimActionError(""); setOpenError("");
    try {
      if (action === "release" && !await confirmAction(`释放 ${node.name} 的领取归属？已有审核结果和进度将保留，其他审核员可以重新领取。`, "释放批次")) return;
      const result = await mutateClaim(action, node.batchKey, action === "transfer" ? transferUser.trim() : undefined);
      if (!alive.current || rootRef.current !== currentRoot) return;
      setClaims((previous) => { const next = { ...previous }; if (result.claim) next[node.batchKey] = result.claim; else delete next[node.batchKey]; return next; });
      setTransferKey(""); setTransferUser("");
      if (action === "claim" && result.claim?.username === currentUser.username) await enterNode(node, currentRoot);
    } catch (reason) {
      if (alive.current && rootRef.current === currentRoot) setClaimActionError(String(reason));
    } finally { actionActive.current = false; if (alive.current) { setPending(""); setClaimRevision((value) => value + 1); } }
  }
  async function enterNode(node: TaskNode, selectedRoot: string) {
    if (!onOpen || !alive.current || rootRef.current !== selectedRoot) return;
    setOpening(true); setOpenError("");
    try {
      const base = catalog?.sourceRoot ?? root;
      const nodePath = node.relativePath ? `${base}/${node.relativePath}` : base;
      const batch = node.relativePath.split("/")[0];
      const slash = node.relativePath.lastIndexOf("/");
      const parent = slash >= 0 && catalog ? findTaskNode(catalog.tree, node.relativePath.slice(0, slash)) : undefined;
      const hint = node.session && parent?.childrenLoaded !== false && parent?.children.length && parent.children.every(child => child.session)
        ? { selected: node.relativePath.slice(slash + 1), siblings: parent.children.map(child => child.relativePath.slice(slash + 1)) }
        : undefined;
      await onOpen(nodePath, node.session ? nodePath : undefined, node.session ? node.batchRoot ?? (batch ? `${base}/${batch}` : undefined) : undefined, hint);
      if (alive.current && rootRef.current === selectedRoot) onClose?.();
    } catch (reason) {
      if (alive.current && rootRef.current === selectedRoot) setOpenError(`数据加载失败：${String(reason)}`);
    } finally { if (alive.current) setOpening(false); }
  }
  async function openNode(node: TaskNode) {
    if (!onOpen || actionActive.current || error) return;
    actionActive.current = true;
    setPending(node.batchKey);
    try { await enterNode(node, root); }
    finally { actionActive.current = false; if (alive.current) setPending(""); }
  }
  async function loadChildren(node: TaskNode) {
    const path = node.relativePath;
    if (node.childrenLoaded !== false || loadingNodes.has(path)) return;
    const selectedRoot = root;
    setLoadingNodes((previous) => new Set(previous).add(path));
    try {
      const next = await readTaskIndex(root, path, confirmedRequest.current);
      if (alive.current && rootRef.current === selectedRoot && next.catalog) {
        setCatalog((previous) => previous ? { ...previous, tree: mergeIndexedNode(previous.tree, next.catalog!.tree) } : previous);
      }
    } catch (reason) { if (alive.current && rootRef.current === selectedRoot) setError(String(reason)); }
    finally { if (alive.current && rootRef.current === selectedRoot) setLoadingNodes((previous) => { const next = new Set(previous); next.delete(path); return next; }); }
  }
  async function toggle(node: TaskNode) {
    const path = node.relativePath;
    const opening = !expanded.has(path);
    setExpanded((previous) => { const next = new Set(previous); if (next.has(path)) next.delete(path); else next.add(path); return next; });
    if (opening) await loadChildren(node);
  }
  async function togglePendingOnly(node: TaskNode) {
    if (pendingOnlyBatch === node.relativePath) {
      setPendingOnlyBatch(null);
      await loadChildren(node);
      return;
    }
    setPendingOnlyBatch(node.relativePath);
    setExpanded((previous) => new Set(previous).add(node.relativePath));
  }
  function row(node: TaskNode, depth: number): React.ReactNode {
    const isRoot = depth === 0;
    const isBatch = isTaskBatch(node, depth) && (!node.session || isRoot);
    const open = expanded.has(node.relativePath);
    const claim = claims[node.batchKey];
    const percent = node.total && !node.incomplete && !node.scanning ? Math.floor(node.reviewed * 100 / node.total) : null;
    const filteringThisBatch = percent !== 100 && pendingOnlyBatch !== null && pendingOnlyBatch === node.relativePath;
    const filterLoading = filteringThisBatch && (pendingResults.path !== pendingOnlyBatch || pendingResults.loading);
    const sourceChildren = filteringThisBatch ? filterLoading ? [] : pendingResults.nodes : node.children;
    const matches = (child: TaskNode, childDepth: number): boolean => isTaskBatch(child, childDepth)
      ? matchesTaskBatch(child, claims[child.batchKey], filters) : child.children.some(c => matches(c, childDepth + 1));
    const children = !filteringThisBatch && !isBatch ? sourceChildren.filter((child) => matches(child, depth + 1)) : sourceChildren;
    return <div key={node.relativePath} className="task-tree-node">
      <div className={`task-tree-row${isRoot ? " task-tree-root" : ""}${node.session ? " task-tree-session" : ""}`} style={{ "--tree-depth": depth } as React.CSSProperties}>
        <button className="task-node-name" type="button" aria-label={isRoot ? root : node.name} title={isRoot ? root : node.relativePath} aria-expanded={node.session ? undefined : open}
          disabled={node.session && (!onOpen || Boolean(pending) || Boolean(error))}
          onClick={() => node.session ? void openNode(node) : void toggle(node)}>
          {node.session ? <span className="task-chevron-spacer" /> : open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          {open && !node.session ? <FolderOpen size={17} /> : <Folder size={17} />}
          <span>{isRoot ? root : node.name}{isBatch && !isRoot && <small className="task-node-path">{node.relativePath}</small>}</span>
        </button>
        {node.session ? <span className={`task-qc task-qc-${node.status}`} title={tr(node.error)}>{node.status === "approved" ? t("已审核 · 通过") : node.status === "rejected" ? t("已审核 · 不通过") : node.status === "error" ? t("QC 异常") : t("未审核")}</span> : <>{isBatch && <span className="task-owner">{t("领取人：")}{claim ? t("{0} (@{1})", [claim.displayName, claim.username]) : claimsReady ? t("暂无") : "--"}</span>}
            <span className={`task-progress${percent === 100 ? " complete" : ""}`} title={tr(node.error) || t("已审核 {0}/{1}；通过 {2}；不通过 {3}；异常 {4}", [node.reviewed, node.total, node.approved, node.rejected, node.errors])}>
              <b>{percent === null ? "--" : t("{0}%", [percent])}</b><small>{node.scanning ? loading ? t("统计中") : t("未完成") : t("{0}/{1}", [node.reviewed, node.total])}{node.errors ? t(" · {0} 异常", [node.errors]) : ""}</small>
            </span></>}
        {isBatch && <div className="task-claim-actions">
          {!node.session && percent !== 100 && <button type="button" className="button button-secondary task-pending-filter" aria-pressed={filteringThisBatch} disabled={Boolean(pending)} onClick={() => void togglePendingOnly(node)}>
            <ListFilter size={14} />{filteringThisBatch ? t("显示全部") : t("仅未审核")}
          </button>}
          {claim && (admin || claim.username === currentUser.username) && <button type="button" className="button button-secondary" title={t("释放批次")} disabled={Boolean(pending) || !claimsReady} onClick={() => void changeClaim("release", node)}><UserMinus size={14} />{t("释放")}</button>}
          {admin ? claim ? <button type="button" className="button button-secondary" disabled={Boolean(pending) || !claimsReady} onClick={() => { setTransferKey(node.batchKey); setTransferUser(""); }}>{t("转交")}</button> : <span>{t("未领取")}</span> : <button type="button" className="button button-secondary" disabled={Boolean(claim && claim.username !== currentUser.username) || Boolean(pending) || Boolean(error) || !claimsReady || !onOpen || !node.total || node.incomplete || node.scanning} onClick={() => claim?.username === currentUser.username ? void openNode(node) : void changeClaim("claim", node)}>
              {claim?.username === currentUser.username ? <FolderOpen size={14} /> : claim ? <Check size={14} /> : <UserCheck size={14} />}{pending === node.batchKey ? opening ? t("正在加载") : t("提交中") : claim?.username === currentUser.username ? t("进入审核") : claim ? t("已被领取") : t("领取")}
            </button>}
        </div>}
      </div>
      {transferKey === node.batchKey && isBatch && <form className="task-transfer" onSubmit={(event) => { event.preventDefault(); void changeClaim("transfer", node); }}>
        <label>{t("审核账号")}<input value={transferUser} onChange={(event) => setTransferUser(event.target.value)} autoFocus /></label>
        <button type="submit" className="button button-primary" disabled={!transferUser.trim() || Boolean(pending)}>{t("确认转交")}</button>
        <button type="button" className="button" onClick={() => setTransferKey("")}>{t("取消")}</button>
      </form>}
      {open && !node.session && children.map((child) => row(filteringThisBatch ? { ...child, name: child.relativePath.slice(node.relativePath.length + 1) } : child, depth + 1))}
      {open && filteringThisBatch && (filterLoading ? <p className="task-empty" role="status">{t("正在查询未审核数据…")}</p> : pendingResults.error ? <p className="task-center-error" role="alert">{tr(pendingResults.error)}</p> : <p className="task-empty" role="status">{children.length ? t("未审核 {0} 条", [children.length]) : t("当前批次没有未审核数据")}</p>)}
      {open && loadingNodes.has(node.relativePath) && <p className="task-empty">{t("正在读取目录明细…")}</p>}
      {isRoot && open && !children.length && node.children.length > 0 && <p className="task-empty">{filters.owner.trim() && !claimsReady ? t("正在读取领取状态，请稍候…") : t("没有符合查询条件的批次，请调整条件或清空查询。")}</p>}
    </div>;
  }
  return <section ref={panelRef} className={`task-center${taskView !== "local" ? " task-center-cloud" : ""}`} role={onClose ? "dialog" : undefined} aria-modal={onClose ? true : undefined} aria-label={t("任务中心")} onClick={(event) => event.stopPropagation()} onKeyDown={(event) => { if (event.key === "Escape" && !pending) onClose?.(); }}>
    <header><h2>{t("任务中心")}</h2><div>{taskView === "local" && <>{admin && <button className="button button-secondary" disabled={requesting || server?.running} onClick={() => void rebuild()}><Database size={16} />{t("立即统计")}</button>}<button type="button" className="button button-secondary task-refresh-button" aria-label={t("刷新任务进度")} title={t("刷新服务器统计及领取状态；展开或本人领取的批次会在服务器重新核对 QC，不扫描媒体")} disabled={!root || loading || manualRefreshing || Boolean(pending)} onClick={() => void refreshProgress()}><RefreshCw size={17} className={loading || manualRefreshing ? "spin" : ""} /><span>{loading || manualRefreshing ? t("刷新中") : t("刷新进度")}</span></button></>}{onClose && <button className="icon-button" aria-label={t("关闭任务中心")} title={t("关闭任务中心")} onClick={onClose}><X size={18} /></button>}</div></header>
    <div className="task-center-tabs" role="group" aria-label={t("任务来源")}><button type="button" className="button button-secondary" aria-pressed={taskView === "local"} onClick={() => setTaskView("local")}>{t("本地任务")}</button><button type="button" className="button button-secondary" aria-pressed={cloudOpen} onClick={() => setTaskView("cloud")}>{t("云端 QC")}</button><button type="button" className="button button-secondary" aria-pressed={taskView === "outbound"} onClick={() => setTaskView("outbound")}>{t("外发审核")}<OutboundNewBadge count={newOutboundBatches?.length??0}/></button></div>
    {cloudOpen ? <CloudQcTasks workspaceBusy={workspaceBusy} beginOperation={beginCloudOperation} currentUser={cloudCurrentUser ?? currentUser} onOpen={onOpenCloudReview ?? (onOpen ? root => onOpen(root) : undefined)} /> : taskView === "outbound" ? <OutboundReviewTasks focusRequest={outboundFocus} newBatchNotices={newOutboundBatches} onBatchClaimed={onOutboundClaimed} workspaceBusy={workspaceBusy} currentUser={cloudCurrentUser ?? currentUser} onOpenReview={onOpenOutboundReview} /> : <>
    <div className="task-root-setting"><span title={root}>{t("默认根目录：")}{root || t("未找到已挂载的数据目录")}</span><button type="button" className="button button-secondary" disabled={Boolean(pending)} onClick={() => void chooseRoot()}><FolderOpen size={16} />{t("更改目录")}</button></div>
    {tr((error || refreshError || claimError || claimActionError || openError) && <p role="alert" className="task-center-error">{tr(error) || tr(refreshError) || tr(claimError) || tr(claimActionError) || tr(openError)}</p>)}
    <div className="task-scan-status" role="status">
      <span>{t("服务器最近统计完成：")}{server?.completedAtMs ? tr(new Date(server.completedAtMs).toLocaleString(localeTag(), { timeZone: "Asia/Shanghai", hour12: false })) : t("尚无完整统计")}{t("（北京时间）")}</span>
      <span>{t("每日 23:00 自动统计")}</span>
      {server?.updatedAtMs && server.updatedAtMs !== server.completedAtMs ? <span>{t("进度更新：")}{tr(new Date(server.updatedAtMs).toLocaleTimeString(localeTag(), { timeZone: "Asia/Shanghai", hour12: false }))}</span> : null}
      {checkedAtMs > 0 && <span>{t("最近读取：")}{tr(new Date(checkedAtMs).toLocaleTimeString(localeTag(), { timeZone: "Asia/Shanghai", hour12: false }))}{t("（北京时间）")}</span>}
      {server && Date.now() - server.heartbeatAtMs > 90000 ? <span className="task-center-error">{t("服务器状态未更新（共享缓存或服务无响应），显示上次结果")}</span> : server?.running ? <span>{t("服务器完整校准中 · 已统计") + " "}{server.sessions}{" " + t("条 ·") + " "}{server.liveQcDuringScan ? t("审核进度独立更新") : t("显示上次结果")}</span> : null}
      {tr(server?.error && <span role="alert" className="task-center-error">{tr(server.error)}{t("；保留上次成功结果")}</span>)}
      {tr(requestNotice && <span>{tr(requestNotice)}</span>)}
      {tr(refreshNotice && <span className="task-refresh-notice">{tr(refreshNotice)}</span>)}
      {tr(refreshNotice && !manualRefreshing && <span>{t("展开批次后刷新可重新核对该批次 QC；完整目录校准仍由服务器后台执行。")}</span>)}
    </div>
    <form className="task-filters" aria-label={t("查询批次")} onSubmit={(event) => event.preventDefault()}>
      <label>{t("领取人")}<input type="search" placeholder={t("姓名 / 账号 / 未领取")} value={filters.owner} onChange={(event) => setFilters((previous) => ({ ...previous, owner: event.target.value }))} /></label>
      <label>{t("批次名称")}<input type="search" placeholder={t("输入名称关键词")} value={filters.name} onChange={(event) => setFilters((previous) => ({ ...previous, name: event.target.value }))} /></label>
      <label className="task-date-filter">{t("采集日期起")}<input type="date" value={filters.dateFrom} max={filters.dateTo || undefined} onChange={(event) => setFilters((previous) => ({ ...previous, dateFrom: event.target.value }))} /></label>
      <label className="task-date-filter">{t("采集日期止")}<input type="date" value={filters.dateTo} min={filters.dateFrom || undefined} onChange={(event) => setFilters((previous) => ({ ...previous, dateTo: event.target.value }))} /></label>
      <button type="button" className="button button-secondary" disabled={!Object.values(filters).some(Boolean)} onClick={() => setFilters(emptyTaskFilters())}>{t("清空查询")}</button>
      <span className="task-filter-summary" role="status">{filters.dateFrom && filters.dateTo && filters.dateFrom > filters.dateTo ? t("起始日期不能晚于结束日期。") : catalog ? t("显示 {0} / {1} 个批次", [taskBatches(catalog.tree).filter((node) => matchesTaskBatch(node, claims[node.batchKey], filters)).length, taskBatches(catalog.tree).length]) : t("等待读取批次")}{" " + t("· 日期按批次文件夹名称；组合条件即时生效")}{filters.owner.trim() && !claimsReady ? t("；领取状态尚未读取成功，查询结果待确认") : ""}</span>
    </form>
    <div className="task-tree" aria-busy={loading}>{catalog ? tr(row(catalog.tree, 0)) : <p className="task-empty">{loading ? t("正在读取服务器统计…") : error ? t("统计读取失败") : t("等待服务器首次统计完成")}</p>}</div>
    </>}
  </section>;
}
