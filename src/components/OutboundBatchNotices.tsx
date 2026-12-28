import { ArrowRight, Bell, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { fetchOutboundBatchNotices, type OutboundBatchNotice } from "../lib/outbound-review";
import { t } from "../lib/i18n";
import "./outbound-batch-notices.css";

const intervalMs = 30_000;
const maxKnown = 4096;
export type OutboundBatchFocus = {id: string; request: number};
type Diary = {known: string[]; unread: string[]};
type State = {owner: string; rows: OutboundBatchNotice[]; announcement: OutboundBatchNotice[]};

function readDiary(key: string): Diary | null {
  try {
    const data = JSON.parse(localStorage.getItem(key) ?? "null");
    if (!data || !Array.isArray(data.known) || !Array.isArray(data.unread)) return null;
    const keys = (rows: unknown[]) => rows.filter((id): id is string => typeof id === "string").slice(-maxKnown);
    return {known: keys(data.known), unread: keys(data.unread)};
  } catch { return null; }
}

export function useOutboundBatchNotices(owner: string | null, quiet: boolean) {
  const [state, setState] = useState<State | null>(null);
  const diary = useRef<{owner: string; key: string; value: Diary | null} | null>(null);
  const quietRef = useRef(quiet); quietRef.current = quiet;
  useEffect(() => {
    if (!owner) return;
    const key = "d1.outbound-batch-notices:" + owner;
    const tracker = {owner, key, value: readDiary(key)};
    diary.current = tracker;
    let stopped = false, inFlight = false, timer = 0, toastTimer = 0;
    async function poll() {
      if (stopped || inFlight) return;
      inFlight = true;
      window.clearTimeout(timer);
      try {
        if (document.hidden) return;
        const current = await fetchOutboundBatchNotices();
        if (stopped) return;
        const prior = tracker.value;
        const known = new Set(prior?.known ?? []);
        const unread = new Set(prior?.unread ?? []);
        const additions = prior ? current.filter(row => row.available && !known.has(row.source)) : [];
        for (const row of additions) unread.add(row.source);
        const rows = current.filter(row => row.available && unread.has(row.source));
        tracker.value = {known:[...new Set([...known,...current.map(row => row.source)])].slice(-maxKnown), unread:rows.map(row=>row.source)};
        save(tracker.key,tracker.value);
        const announce = additions.length && !quietRef.current && !document.hidden && document.hasFocus();
        setState(previous => ({owner:tracker.owner,rows,announcement:announce ? additions :
          previous?.owner===tracker.owner ? previous.announcement.filter(row=>rows.some(item=>item.source===row.source)) : []}));
        if (announce) {
          window.clearTimeout(toastTimer);
          toastTimer = window.setTimeout(() => setState(previous => previous?.owner === tracker.owner ? {...previous,announcement:[]} : previous), 8500);
        }
      } catch { /* An unavailable or older server must not clear new markers or block the workspace. */ }
      finally {
        inFlight = false;
        if (!stopped) timer = window.setTimeout(() => void poll(), intervalMs);
      }
    }
    const focus = () => { if (!document.hidden) void poll(); };
    void poll();
    window.addEventListener("focus", focus);
    document.addEventListener("visibilitychange", focus);
    return () => {
      stopped = true; window.clearTimeout(timer); window.clearTimeout(toastTimer);
      window.removeEventListener("focus", focus);
      document.removeEventListener("visibilitychange", focus);
      if(diary.current===tracker)diary.current=null;
    };
  },[owner]);
  useEffect(() => {
    if(quiet)setState(previous=>previous?.announcement.length ? {...previous,announcement:[]} : previous);
  },[quiet]);
  const active = state?.owner === owner ? state : null;
  const rows = active?.rows ?? [];
  return {
    rows,
    announcement:quiet ? [] : active?.announcement ?? [],
    claimed(id: string) {
      const tracker = diary.current;
      if (!tracker || tracker.owner !== owner || !tracker.value) return;
      const set = new Set(rows.filter(row=>id===row.id).map(row=>row.source));
      if (!set.size) return;
      tracker.value={...tracker.value,unread:tracker.value.unread.filter(id=>!set.has(id))};
      save(tracker.key,tracker.value);
      setState(previous=>previous?.owner===tracker.owner ?
        {...previous,rows:previous.rows.filter(row=>!set.has(row.source)),announcement:previous.announcement.filter(row=>!set.has(row.source))}:previous);
    },
    dismiss: () => setState(previous=>previous?.owner===owner ? {...previous,announcement:[]} : previous),
  };
}

function save(key: string, value: Diary) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* This session still remembers batches. */ }
}

export function OutboundNewBadge({count}: {count: number}) {
  return count ? <span className="outbound-new-badge">{t("新 {0} 批", [count])}</span> : null;
}

export function OutboundNewArrival({rows,onOpen,onClose}: {rows:OutboundBatchNotice[];onOpen:(id:string)=>void;onClose:()=>void}) {
  if (!rows.length) return null;
  const company = rows.every(row=>row.company===rows[0].company) ? rows[0].company : "";
  const count = rows.reduce((sum,row)=>sum+row.total,0);
  const headline = company ? t("{0}新增 {1} 批，{2} 条可领取", [company,rows.length,count])
    : t("外发审核新增 {0} 批，{1} 条可领取", [rows.length,count]);
  const first = rows[0];
  return <aside className="outbound-new-arrival">
    <span className="outbound-new-arrival-icon" aria-hidden="true"><Bell size={17}/></span>
    <div className="outbound-new-arrival-copy" role="status">
      <strong>{headline}</strong>
      {first.name&&<><span className="outbound-new-arrival-name">{first.name}</span>
        <span className="outbound-new-arrival-meta">{first.company||t("公司未知")} · {first.uploadDate||t("上传日期未知")}</span></>}
    </div>
    <button type="button" className="outbound-new-arrival-dismiss icon-button" onClick={onClose} aria-label={t("关闭新批次提醒")}><X size={16}/></button>
    <button type="button" className="outbound-new-arrival-link" onClick={()=>onOpen(first.id)}>{t("查看新批次")}<ArrowRight size={14} aria-hidden="true"/></button>
  </aside>;
}
