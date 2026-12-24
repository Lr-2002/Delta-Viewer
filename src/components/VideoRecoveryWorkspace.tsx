import { useEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, FileVideo2, FolderOpen, LoaderCircle, Play, RefreshCw, X } from "lucide-react";
import { cancelTask, chooseVideoRecoveryDirectory, chooseVideoRecoveryFile, getVideoRecoveryEnvironment, isTauriRuntime, onTaskProgress, revealOutput, runVideoRecovery } from "../lib/backend";
import type { VideoRecoveryEnvironment, VideoRecoveryResult } from "../lib/d1";
import type { TaskProgress } from "../types";
import { t, tr, useLanguage } from "../lib/i18n";

type Operation = { id: number; finish: () => void };
interface Props { busy: boolean; beginOperation: () => Operation | null }
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export function VideoRecoveryWorkspace({ busy, beginOperation }: Props) {
  useLanguage();
  const [environment, setEnvironment] = useState<VideoRecoveryEnvironment | null>(null);
  const [selectedInput, setSelectedInput] = useState("");
  const [expectedFrames, setExpectedFrames] = useState("");
  const [fallbackFps, setFallbackFps] = useState("");
  const [running, setRunning] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [progress, setProgress] = useState<TaskProgress | null>(null);
  const [result, setResult] = useState<VideoRecoveryResult | null>(null);
  const [error, setError] = useState("");
  const operation = useRef<Operation | null>(null);
  const activeOperationId = useRef<number | null>(null);

  useEffect(() => {
    let active = true;
    void getVideoRecoveryEnvironment()
      .then(value => { if (active) setEnvironment(value); })
      .catch(cause => { if (active) setError(errorText(cause)); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void onTaskProgress(value => {
      if (value.task === "video-recovery" && value.operationId === activeOperationId.current) setProgress(value);
    }).then(stop => { unlisten = stop; }).catch(cause => setError(errorText(cause)));
    return () => unlisten?.();
  }, []);

  async function choose(select: () => Promise<string | null>) {
    setError("");
    try {
      const value = await select();
      if (value) {
        setSelectedInput(value);
        setExpectedFrames("");
        setFallbackFps("");
        setResult(null);
        setProgress(null);
      }
    } catch (cause) {
      setError(errorText(cause));
    }
  }

  async function start() {
    if (!selectedInput || !environment?.available || busy || running) return;
    const frameCount = expectedFrames.trim() ? Number(expectedFrames) : undefined;
    if (frameCount !== undefined && (!Number.isInteger(frameCount) || frameCount < 1 || frameCount > 2_000_000)) {
      setError("原始帧数必须是 1 到 2,000,000 之间的整数，并且只能用于单个视频文件。");
      return;
    }
    if (frameCount !== undefined && !/\.(?:mp4|mov|m4v)$/i.test(selectedInput)) {
      setError("原始帧数只适用于单个视频文件。");
      return;
    }
    const rate = fallbackFps.trim();
    if (rate && (!Number.isFinite(Number(rate)) || Number(rate) < 1 || Number(rate) > 240)) {
      setError("备用帧率必须在 1 到 240 之间。");
      return;
    }
    const owner = beginOperation();
    if (!owner) {
      setError("请先完成当前任务。");
      return;
    }
    operation.current = owner;
    activeOperationId.current = owner.id;
    setRunning(true);
    setCancelling(false);
    setError("");
    setResult(null);
    setProgress(null);
    try {
      setResult(await runVideoRecovery(selectedInput, owner.id, frameCount, rate || undefined));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      activeOperationId.current = null;
      operation.current = null;
      owner.finish();
      setRunning(false);
      setCancelling(false);
    }
  }

  async function cancel() {
    if (!operation.current || cancelling) return;
    setCancelling(true);
    try {
      const cancelled = await cancelTask(operation.current.id);
      if (!cancelled) setError("任务已完成，请查看最终结果。");
    } catch (cause) {
      setError(errorText(cause));
      setCancelling(false);
    }
  }

  const progressPercent = progress && progress.total > 0
    ? Math.min(100, Math.round(progress.current / progress.total * 100))
    : 0;
  const desktopAvailable = isTauriRuntime();

  return <main className="manager-workspace manager-video-recovery">
    <header className="manager-page-heading">
      <div><h1>{t("视频恢复")}</h1><p>{t("在本机修复部分录制中断后无法打开的视频。")}</p></div>
    </header>

    <section className="manager-recovery-card">
      <div className="manager-recovery-intro">
        <span className="manager-recovery-icon"><FileVideo2 size={25}/></span>
        <div><h2>{t("选择视频或录制目录")}</h2><p>{t("支持 MP4、MOV 和 M4V。选择目录会递归检查其中的视频。")}</p></div>
      </div>
      <div className="manager-recovery-chooser">
        <button className="button button-secondary" type="button" disabled={busy||running||!desktopAvailable} onClick={()=>void choose(chooseVideoRecoveryFile)}><FileVideo2 size={17}/>{t("选择视频文件")}</button>
        <button className="button button-secondary" type="button" disabled={busy||running||!desktopAvailable} onClick={()=>void choose(chooseVideoRecoveryDirectory)}><FolderOpen size={17}/>{t("选择录制目录")}</button>
      </div>
      {selectedInput&&<div className="manager-recovery-path"><span>{t("处理范围")}</span><code title={selectedInput}>{selectedInput}</code></div>}
      <details className="manager-recovery-advanced"><summary>{t("高级选项（通常无需填写）")}</summary><div className="manager-recovery-advanced-fields">
        <label>{t("同段可信原始帧数")}<input type="number" min="1" max="2000000" step="1" value={expectedFrames} disabled={busy||running||!selectedInput||!/\.(?:mp4|mov|m4v)$/i.test(selectedInput)} onChange={event=>setExpectedFrames(event.target.value)} placeholder={t("仅在你已确认时填写")}/><small>{t("仅填写该视频确切的原始帧数；程序可从 manifest 自动获取时不需手填。")}</small></label>
        <label>{t("备用帧率（帧/秒）")}<input type="number" min="1" max="240" step="0.01" value={fallbackFps} disabled={busy||running||!selectedInput} onChange={event=>setFallbackFps(event.target.value)} placeholder={t("仅在报告提示无法确定时填写")}/><small>{t("不要估算；请使用该段录像的设备配置或可靠记录。")}</small></label>
      </div></details>
      <div className="manager-recovery-actions">
        <button className="button button-primary" type="button" disabled={busy||running||!selectedInput||!environment?.available} onClick={()=>void start()}>{running?<LoaderCircle size={17} className="spin"/>:<Play size={17}/ >}{t("开始恢复")}</button>
        {running&&<button className="button button-secondary" type="button" disabled={cancelling} onClick={()=>void cancel()}>{cancelling?<LoaderCircle size={16} className="spin"/>:<X size={16}/ >}{cancelling?t("正在取消"):t("取消")}</button>}
        <button className="text-button" type="button" disabled={busy||running} onClick={()=>{setEnvironment(null);setError("");void getVideoRecoveryEnvironment().then(setEnvironment).catch(cause=>setError(errorText(cause)));}}><RefreshCw size={15}/>{t("检查恢复组件")}</button>
      </div>
    </section>

    {environment&&<section className={`manager-recovery-status${environment.available?" is-ready":" is-unavailable"}`} role="status">
      {environment.available?<CheckCircle2 size={18}/>:<AlertCircle size={18}/ >}
      <div><strong>{environment.available?t("恢复组件已就绪"):t("恢复组件暂不可用")}</strong><p>{tr(environment.message)}</p>{environment.available&&!environment.blackPaddingAvailable&&<p>{t("当前 FFmpeg 不支持精确补黑帧；可恢复的真实画面仍会照常输出。")}</p>}</div>
    </section>}
    {!desktopAvailable&&<p className="manager-recovery-browser-note">{t("视频恢复在 Manager 桌面端运行。")}</p>}

    {running&&<section className="manager-recovery-progress" aria-live="polite">
      <div><strong>{t("正在检查并恢复视频")}</strong><span>{progress?`${progress.current}/${progress.total}`:t("正在启动")}</span></div>
      <progress max={100} value={progressPercent}/>
      <p>{progress?tr(progress.phase):t("原始视频保持不变，恢复结果写入单独文件夹。")}</p>
      {progress&&<code>{progress.currentPath}</code>}
    </section>}

    {error&&<section className="manager-recovery-error" role="alert"><AlertCircle size={18}/><p>{tr(error)}</p></section>}
    {result&&<section className="manager-recovery-result" role="status"><CheckCircle2 size={19}/><div><strong>{t("恢复检查已完成")}</strong><p>{tr(result.summary)}</p><p>{t("CSV 报告：")}<code>{result.reportPath}</code></p><button className="button button-secondary" type="button" onClick={()=>void revealOutput(result.outputDirectory).catch(cause=>setError(errorText(cause)))}><FolderOpen size={16}/>{t("打开恢复结果")}</button></div></section>}

    <section className="manager-recovery-notes">
      <h2>{t("使用前请了解")}</h2>
      <ul>
        <li>{t("恢复内容保存在输入目录下的“视频恢复结果”文件夹，原视频不会被覆盖，也不会上传到设备或网络。")}</li>
        <li>{t("当前主要恢复缺少 MP4 索引、连续单切片 H.264 的视频；已有索引但解码错误、分片或其他编码结构会在 CSV 报告中说明。")}</li>
        <li>{t("原始时间戳无法从损坏索引恢复。只有找到同段可信帧数依据时才补齐黑帧，黑帧不是实际采集画面。")}</li>
        <li>{t("若目录中有 manifest 或 states.jsonl，程序会按文件对应关系读取帧数依据；不会用其他相机或其他录制的帧数猜测。")}</li>
      </ul>
    </section>
  </main>;
}
