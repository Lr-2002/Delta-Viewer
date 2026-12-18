import { t, tr, useLanguage } from "../lib/i18n";
import {useState} from "react";
import { Download, LoaderCircle, Pause, Play, RotateCcw, X } from "lucide-react";
import { cancelTask, listHistoricalInstallers, pauseHistoricalInstaller, revealOutput, type HistoricalInstaller } from "../lib/backend";
import { formatBytes } from "../lib/format";
import type { TaskProgress } from "../types";

export type HistoricalDownload = (
  version: string,
  platform: string,
  onStart: (operationId: number) => void,
) => Promise<string | null>;

export function ReleaseDownload({ version, current, busy, progress, onDownload }: {
  version: string;
  current: boolean;
  busy: boolean;
  progress: TaskProgress | null;
  onDownload: HistoricalDownload;
}) {
  useLanguage();
  const [open,setOpen]=useState(false),[loading,setLoading]=useState(false);
  const [entries,setEntries]=useState<HistoricalInstaller[]>([]),[error,setError]=useState("");
  const [downloading, setDownloading] = useState<HistoricalInstaller | null>(null);
  const [operationId, setOperationId] = useState<number | null>(null);
  const [output, setOutput] = useState("");
  const [changingTransfer, setChangingTransfer] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const downloadProgress = progress?.task === "update-history" && progress.operationId === operationId ? progress : null;
  const bytesDone = downloadProgress?.bytesDone ?? 0;
  const totalBytes = downloadProgress?.totalBytes ?? 0;
  const percent = totalBytes > 0 ? Math.floor(bytesDone / totalBytes * 100) : 0;
  const verifying = downloadProgress?.phase === "校验安装包";
  const saving = downloadProgress?.phase === "保存安装包到磁盘";
  const paused = downloadProgress?.phase === "下载已暂停";
  const canPause = !verifying && !saving && totalBytes > 0 && (paused || bytesDone < totalBytes);
  const progressLabel = verifying ? t("安装包校验进度") : t("安装包下载进度");
  const stage = cancelling ? t("正在取消下载…") : verifying ? t("正在校验安装包…")
    : saving ? t("正在写入安装包…") : paused ? t("下载已暂停")
    : totalBytes > 0 ? t("正在下载 {0} 安装包…", [downloading?.label]) : t("正在准备下载安装包…");
  async function inspect(){
    setOpen(true);setLoading(true);setError("");setCancelled(false);
    try{setEntries(await listHistoricalInstallers(version));}catch(cause){setError(String(cause).replace(/^Error:\s*/,""));}
    finally{setLoading(false);}
  }
  async function download(entry: HistoricalInstaller) {
    setDownloading(entry);
    setError("");
    setOutput("");
    setCancelled(false);
    try {
      setOutput(await onDownload(version, entry.key, setOperationId) ?? "");
    } catch (cause) {
      const message = String(cause).replace(/^Error:\s*/, "");
      if (message === "任务已取消") setCancelled(true);
      else setError(message);
    } finally {
      setOperationId(null);
      setDownloading(null);
      setCancelling(false);
    }
  }

  async function changeTransfer() {
    if (operationId === null) return;
    setChangingTransfer(true);
    setError("");
    try {
      await pauseHistoricalInstaller(operationId, !paused);
    } catch (cause) {
      setError(String(cause).replace(/^Error:\s*/, ""));
    } finally {
      setChangingTransfer(false);
    }
  }

  async function cancelDownload() {
    if (operationId === null) return;
    setCancelling(true);
    setError("");
    try {
      if (!await cancelTask(operationId)) setCancelling(false);
    } catch (cause) {
      setError(String(cause).replace(/^Error:\s*/, ""));
      setCancelling(false);
    }
  }
  return <div className="release-download">
    <button className="button button-secondary" type="button" disabled={busy||loading||Boolean(downloading)} onClick={()=>open?setOpen(false):void inspect()} aria-expanded={open}>
      {loading ? <LoaderCircle size={14} className="spin"/> : current ? <Download size={14}/> : <RotateCcw size={14}/>}{current ? t("下载安装包") : t("下载 / 回退")}
    </button>
    {open&&<div className="release-download-panel">
      <p>{t("公司内网下载 · 无需访问 GitHub")}</p>
      {loading ? <p role="status">{t("正在查找 v")}{tr(version)}{" " + t("安装包…")}</p> : entries.map(entry=><button key={entry.key} className="button button-secondary" type="button" disabled={busy||Boolean(downloading)} onClick={()=>void download(entry)}><Download size={14}/>{tr(entry.label)}<small>{Math.ceil(entry.size/1024/1024)} MB</small></button>)}
      {!current&&<p>{t("回退方式：保存当前工作并退出软件，再运行旧版安装包。旧版可能不支持新功能或新格式；回退不会转换已有数据。")}</p>}
      <p className="muted">{t("下载完成后运行安装包即可；不会自动退出或安装。")}</p>
      {tr(error&&<p role="alert">{tr(error)}<button className="button button-secondary" type="button" disabled={busy||Boolean(downloading)} onClick={()=>void inspect()}>{t("重试")}</button></p>)}
      {downloading && <div className="release-download-progress">
        <p role="status">{stage}</p>
        {totalBytes > 0 && <>
          <progress aria-label={progressLabel} value={bytesDone} max={totalBytes} />
          <div className="release-download-progress-size"><span>{formatBytes(bytesDone)} / {formatBytes(totalBytes)}</span><strong>{percent}%</strong></div>
        </>}
        {operationId !== null && downloadProgress && <div className="release-download-actions">
          {canPause && <button className="button button-secondary" type="button" disabled={changingTransfer || cancelling} onClick={() => void changeTransfer()}>
            {paused ? <Play size={14} aria-hidden="true" /> : <Pause size={14} aria-hidden="true" />}
            {paused ? t("继续下载") : t("暂停下载")}
          </button>}
          <button className="button button-secondary" type="button" disabled={cancelling} onClick={() => void cancelDownload()}>
            <X size={14} aria-hidden="true" />{t("取消下载")}
          </button>
        </div>}
      </div>}
      {cancelled && <p role="status">{t("下载已取消")}</p>}
      {tr(output&&<div role="status"><p>{t("已保存并校验：")}{tr(output)}</p><button className="button button-secondary" onClick={()=>void revealOutput(output).catch(cause=>setError(String(cause)))}>{t("打开所在位置")}</button></div>)}
    </div>}
  </div>;
}
