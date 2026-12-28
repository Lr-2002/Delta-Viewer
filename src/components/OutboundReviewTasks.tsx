import { localeTag, t, tr, useLanguage } from "../lib/i18n";
import {memo,useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState,type CSSProperties,type VideoHTMLAttributes} from "react";
import {ArrowLeft,AlertTriangle,CheckCircle2,ChevronRight,Expand,Film,Inbox,Layers,ListFilter,LoaderCircle,Minimize,Pause,Play,RefreshCw,Scissors,Video,Volume2,VolumeX,XCircle} from "lucide-react";
import type {UserIdentity} from "../types";
import {cacheOutboundVideos,pauseOutboundCache,outboundCacheStatus,type OutboundCacheStatus,changeOutboundBatch,fetchOutboundVideo,releaseOutboundVideos,outboundMediaFailure,listOutboundBatches,OUTBOUND_INVALID_REASONS,OUTBOUND_ANOMALOUS_REASONS,outboundError,outboundResultUncertain,resumeOutboundTrim,outboundTrimStatus,outboundVideoParts,outboundTimeline,fetchOutboundMetadata,saveOutboundReasonOption,type OutboundBatch, type OutboundBatchNotice,type OutboundRecording,type OutboundProtocol} from "../lib/outbound-review";
import {OutboundVideoLoader} from "../lib/outbound-video-loader";
import {OutboundPlayback} from "../lib/outbound-playback";
import {fetchOutboundFrameStep,isOutboundDamageReason,type OutboundCompany,type OutboundProgress,type OutboundReviewSelection,type OutboundReviewValue,type OutboundUploadDateProgress} from "../lib/outbound-review";
import {useShortcuts} from "../lib/use-shortcuts";
import {matchShortcut,shortcutBlocked} from "../lib/shortcuts";
import {OutboundReasonDialog} from "./OutboundReasonDialog";
import {OutboundClipEditor, updateClipRanges, type ClipRange, type OutboundClipSpan} from "./OutboundClipEditor";
import {OutboundBatchConclusions, OutboundConclusionFilter, batchConclusionCount, batchReasonCount, outboundConclusionReasons, useOutboundBatchDetails, type ConclusionFilter} from "./OutboundTaskConclusions";
import {addOutboundProgress, emptyOutboundProgress, outboundValidRate, OutboundCompanyProgressTable, OutboundUploadDateProgressTable} from "./OutboundUploadDateProgress";
import {groupOutboundTasks, OutboundFolderButton, OutboundTaskDirectory} from "./OutboundTaskDirectory";
import type { OutboundBatchFocus } from "./OutboundBatchNotices";
import "./outbound-review.css";

interface Props {reasonPreferenceOwner?:string;currentUser:UserIdentity;workspaceBusy?:boolean;view?:"tasks"|"workspace";initialBatch?:OutboundReviewSelection;onOpenReview?:(batch:OutboundReviewSelection,isCurrent?:()=>boolean)=>Promise<void>;onReturnToTasks?:()=>void;onReturnToLocalReview?:()=>void;suspended?:boolean;focusRequest?:OutboundBatchFocus;newBatchNotices?:OutboundBatchNotice[];onBatchClaimed?:(id:string)=>void}
type TaskAction="claim"|"release"|"open"|"preview"|"verify";
type TaskFeedback={error:boolean;message:string};
type TimelineState={recordingId:string;source?:OutboundRecording["videos"];durations:Record<number,number>;failed:Record<number,string>;probeFailed:Record<number,string>;firstPlayablePart?:number};
type TicketResult={url:string;duration?:number;requestedAt?:number};
type VideoState={recordingId:string;part:number;urls:Record<number,string>;ready:number[];failed:Record<number,string>;bank?:string};
type PreparedPlayback={part:number;position:number;key:string;bank:string;urls:Record<number,string>};
type UploadDateRange={enabled:boolean;startDate:string;endDate:string};
const defaultUploadDateRange:UploadDateRange={enabled:false,startDate:"",endDate:""};

function readUploadDateRange(key:string):UploadDateRange {
  try{
    const saved=JSON.parse(sessionStorage.getItem(key)??"null");
    const date=/^(?:\d{4}-\d{2}-\d{2})?$/;
    if(typeof saved?.enabled==="boolean"&&typeof saved.startDate==="string"&&typeof saved.endDate==="string"&&
      date.test(saved.startDate)&&date.test(saved.endDate))return saved;
  }catch{/* Use the default when browser storage is unavailable. */}
  return defaultUploadDateRange;
}

function isComplete(batch: OutboundBatch) {
  return batch.total > 0 && batch.reviewed === batch.total;
}

function BatchComplete() {
  return <span className="outbound-batch-complete"><CheckCircle2 size={17} aria-hidden="true" />{t("审核完成")}</span>;
}

function TrimSaveStatus() {
  const [started]=useState(()=>performance.now());
  const [elapsed,setElapsed]=useState(0);
  useEffect(()=>{
    const timer=window.setInterval(()=>setElapsed(Math.floor((performance.now()-started)/1000)),1000);
    return()=>window.clearInterval(timer);
  },[started]);
  return <div className="outbound-trim-saving" role="status">
    <LoaderCircle size={16} className="spin" aria-hidden="true"/>
    <div><strong>{t("正在剪切并更新原始归档…")}</strong>
      <span>{t("交付平台正在处理视频。原文件更新完成后可继续审核。")}</span></div>
    <time aria-label={t("已等待 {0}",[tr(formatTime(elapsed))])}>{tr(formatTime(elapsed))}</time>
  </div>;
}

function QueueProgress({progress}: {progress:OutboundProgress}) {
  const {total,reviewed,valid,invalid,anomalous}=progress;
  const counts=[["valid",t("有效"),valid],["invalid",t("无效"),invalid],["anomalous",t("异常"),anomalous],["pending",t("未审核"),total-reviewed]] as const;
  const rate=outboundValidRate(progress);
  return <div className="outbound-queue-progress">
    <div className="outbound-queue-counts"><strong>{t("审核进度")} {reviewed} / {total}</strong><span>{t("已审有效率")} {rate}</span></div>
    <div className="outbound-queue-bar" role="progressbar" aria-label={t("审核进度")} aria-valuemax={total||1} aria-valuenow={reviewed} aria-valuetext={`${reviewed} / ${total}`}>
      {counts.map(([key,,count])=>count>0&&<span key={key} className={key} style={{flexGrow:count}}/>)}
    </div>
    <div className="outbound-queue-legend">{counts.map(([key,label,count])=><span key={key}><i className={key} aria-hidden="true"/>{label} {count}</span>)}</div>
  </div>;
}

function PendingFilter({enabled,onToggle,disabled}: {enabled:boolean;onToggle:()=>void;disabled?:boolean}) {
  return <button type="button" className="button button-secondary outbound-pending-filter" aria-pressed={enabled} onClick={onToggle} disabled={disabled}><ListFilter size={15} aria-hidden="true"/>{t("未审核")}</button>;
}

function OutboundPreviewStatus({batch,recording,reviewedElsewhere}:{
  batch:OutboundBatch;recording:OutboundRecording;reviewedElsewhere?:boolean
}){
  const decision=recording.decision??recording.previewDecision;
  const result=decision?.value==="valid"?"有效":decision?.value==="invalid"?"无效":
    decision?.value==="anomalous"?"异常":reviewedElsewhere?"已在其他批次审核":"未审核";
  const name=batch.claimDisplayName?.trim()||"";
  return <dl className="outbound-preview-status">
    <div><dt>{t("领取人")}</dt><dd>{batch.claim?`${name}@${batch.claim}`:t("未领取")}</dd></div>
    <div><dt>{t("审核结论")}</dt><dd><strong className={`outbound-recording-status ${decision?.value??""}`}>{t(result)}</strong></dd></div>
    {decision?.reason&&<div><dt>{t("原因")}</dt><dd>{reasonLabel(decision.reason)}</dd></div>}
  </dl>;
}

// Playback publishes its clock frequently. The recording queue only changes
// when selection, authority or a saved decision changes.
const RecordingList=memo(function RecordingList({recordings,selectedId,disabled,onSelect}:{recordings:OutboundRecording[];selectedId:string;disabled:boolean;onSelect:(id:string)=>void}){
  useLanguage();
  return <nav className="outbound-recordings" aria-label={t("录制列表")}>{recordings.map((item,index)=><button type="button" key={item.id} className={item.id===selectedId?"selected":""} aria-label={t("{0} {1}", [item.name || t("录制 {0}", [index+1]), item.decision?.value==="valid" ? t("有效") : item.decision?.value==="invalid" ? t("无效") : item.decision?.value==="anomalous" ? t("异常") : t("待审")])} aria-pressed={item.id===selectedId} disabled={disabled} onClick={()=>onSelect(item.id)}><span className="outbound-recording-number">{tr(String(index+1).padStart(2,"0"))}</span><span className="outbound-recording-label" title={item.name}>{item.name || t("录制 {0}", [index+1])}</span><strong className={item.decision?.value??""}>{item.decision?.value==="valid" ? <><CheckCircle2 size={12}/>{t("有效")}</> : item.decision?.value==="invalid" ? <><XCircle size={12}/>{t("无效")}</> : item.decision?.value==="anomalous" ? <><AlertTriangle size={12}/>{t("异常")}</> : t("待审")}</strong><ChevronRight className="outbound-recording-arrow" size={14}/></button>)}</nav>;
});

// A detached media element can keep its network loader and decoder alive until
// WebView2 collects it. Release them at the actual element lifetime boundary.
function ReviewVideo({segment,onAttach,src,...props}:VideoHTMLAttributes<HTMLVideoElement>&{segment:number;onAttach?:(segment:number,player:HTMLVideoElement|null,previous?:HTMLVideoElement)=>void}){
  const element=useRef<HTMLVideoElement>(null);
  useLayoutEffect(()=>{
    const player=element.current!;
    if(src){player.src=src;player.load();}
    return()=>{
      player.pause();
      player.removeAttribute("src");
      player.load();
    };
  },[segment,src]);
  useLayoutEffect(()=>{
    if(!src||!onAttach)return;
    const player=element.current!;
    onAttach(segment,player);
    return ()=>onAttach(segment,null,player);
  },[segment,src,onAttach]);
  return <video ref={element} {...props}/>;
}

function ReviewSeekBar({position,duration,disabled,onSeek,onScrubStart,onScrubCancel}:{position:number;duration:number;disabled:boolean;onSeek:(position:number,resume?:boolean)=>void;onScrubStart:()=>boolean;onScrubCancel:(resume:boolean)=>void}){
  const dragging=useRef(false);
  const resumeAfterScrub=useRef(false);
  const [draft,setDraft]=useState<number|null>(null);
  const stop=(commit:boolean,value:number)=>{
    if(!dragging.current)return;
    dragging.current=false;setDraft(null);
    if(commit&&!disabled)onSeek(value,resumeAfterScrub.current);
    else onScrubCancel(resumeAfterScrub.current);
  };
  return <input type="range" aria-label={t("视频播放位置")} min={0} max={duration||1} step={0.01}
    value={Math.max(0,Math.min(draft??position,duration||1))} disabled={disabled}
    onPointerDown={event=>{
      dragging.current=true;
      resumeAfterScrub.current=onScrubStart();
      event.currentTarget.setPointerCapture(event.pointerId);
    }}
    onPointerUp={event=>stop(true,Number(event.currentTarget.value))}
    onPointerCancel={event=>stop(false,Number(event.currentTarget.value))}
    onBlur={event=>stop(false,Number(event.currentTarget.value))}
    onChange={event=>{const value=Number(event.target.value);if(dragging.current)setDraft(value);else onSeek(value);}}/>;
}

export function OutboundReviewTasks(props:Props){
  useLanguage();
  const {currentUser,view="tasks"}=props;
  return <OutboundReviewSession key={`${currentUser.username}:${currentUser.role}:${Boolean(currentUser.canManage)}:${view}`} {...props}/>;
}

function OutboundReviewSession({reasonPreferenceOwner,currentUser,workspaceBusy=false,view="tasks",initialBatch,onOpenReview,onReturnToTasks,onReturnToLocalReview,suspended=false,focusRequest,newBatchNotices,onBatchClaimed}:Props){
  useLanguage();
  const shortcutBindings=useShortcuts();
  const frameSteps=useRef(new Map<string,number|null>());
  const framePending=useRef(false);
  const [browsingOnly,setBrowsingOnly]=useState(false);
  const [batches,setBatches]=useState<OutboundBatch[]>(initialBatch?[initialBatch]:[]);
  const [progress,setProgress]=useState<OutboundProgress>();
  const [companies,setCompanies]=useState<OutboundCompany[]>([]);
  const [companyProgress,setCompanyProgress]=useState<Record<string,OutboundProgress>>({});
  const [uploadDateProgress,setUploadDateProgress]=useState<OutboundUploadDateProgress[]>();
  const dateRangePreference=`d1.outbound-upload-date-range:${currentUser.username}`;
  const [dateRange,setDateRange]=useState(()=>readUploadDateRange(dateRangePreference));
  const {enabled:dateRangeEnabled,startDate,endDate}=dateRange;
  const companyPreference=`d1.outbound-company:${currentUser.username}`;
  const [companyId,setCompanyId]=useState(()=>{
    try{return sessionStorage.getItem(companyPreference)??"";}catch{return "";}
  });
  const [pendingOnly,setPendingOnly]=useState(Boolean(initialBatch?.pendingOnly));
  const [conclusionFilter,setConclusionFilter]=useState<ConclusionFilter>("");
  const [reasonFilter,setReasonFilter]=useState("");
  const [expandedFolders,setExpandedFolders]=useState<Record<string,boolean>>({});
  const locatedRequest=useRef(0);
  const focusedBatchElement=useRef<HTMLElement|null>(null);
  const [locatedBatch,setLocatedBatch]=useState("");
  const locateBatch=useCallback((selected:OutboundBatch)=>{
    setCompanyId("");setDateRange(defaultUploadDateRange);setConclusionFilter("");setReasonFilter("");
    setExpandedFolders(previous=>({...previous,
      [JSON.stringify(["company",selected.customerId??null])]:true,
      [JSON.stringify(["date",selected.customerId??null,selected.uploadDate??null])]:true,
      [`batch:${selected.id}`]:true}));
    setLocatedBatch(selected.id);
  },[]);
  useEffect(()=>{
    if(!focusRequest || view!=="tasks" || locatedRequest.current===focusRequest.request)return;
    const selected=batches.find(batch=>batch.id===focusRequest.id);
    if(!selected)return;
    locatedRequest.current=focusRequest.request;
    locateBatch(selected);
  },[batches,focusRequest,locateBatch,view]);
  useEffect(()=>{
    if(locatedBatch){
      focusedBatchElement.current?.scrollIntoView({block:"nearest"});
      focusedBatchElement.current?.querySelector<HTMLButtonElement>(".outbound-folder-toggle")?.focus({preventScroll:true});
    }
  },[locatedBatch]);
  const folderOpen=useCallback((key:string,onlyChild=false)=>
    expandedFolders[key]??(onlyChild||Boolean(conclusionFilter)),[expandedFolders,conclusionFilter]);
  function toggleFolder(key:string,open:boolean){
    setExpandedFolders(previous=>({...previous,[key]:open}));
  }
  function changeDateRange(next:UploadDateRange){
    setDateRange(next);
    setReasonFilter("");
    try{sessionStorage.setItem(dateRangePreference,JSON.stringify(next));}catch{/* The current filter still applies. */}
  }
  const [anomalousReasonOptions,setAnomalousReasonOptions]=useState<string[]>(initialBatch?.anomalousReasonOptions??[]);
  const [reasonOptions,setReasonOptions]=useState<string[]>(initialBatch?.reasonOptions??[]);
  const [batchId,setBatchId]=useState(initialBatch?.id??"");
  const [recordingId,setRecordingId]=useState(initialBatch?.initialRecordingId??initialBatch?.recordings.find(item=>!item.decision&&!initialBatch.reviewedElsewhere?.includes(item.id))?.id??initialBatch?.recordings[0]?.id??"");
  useEffect(()=>{
    if(!initialBatch)return;
    setBatches([initialBatch]);
    setPendingOnly(Boolean(initialBatch.pendingOnly));
    if(initialBatch.initialRecordingId)setRecordingId(initialBatch.initialRecordingId);
    else if(initialBatch.pendingOnly)setRecordingId(initialBatch.recordings.find(item=>!item.decision&&!initialBatch.reviewedElsewhere?.includes(item.id))?.id??"");
  },[initialBatch]);
  const [videoState,setVideoState]=useState<VideoState|null>(null);
  const [loading,setLoading]=useState(true);
  const [busy,setBusy]=useState(false);
  const [pendingOperation,setPendingOperation]=useState<"claim"|"release"|"decide"|"verify"|"reason"|null>(null);
  const busyRef=useRef(false);
  const protocol=useMemo<OutboundProtocol>(()=>({}),[currentUser.username,currentUser.role,currentUser.canManage]);
  const [pendingTasks,setPendingTasks]=useState<Record<string,TaskAction>>({});
  const [taskFeedback,setTaskFeedback]=useState<Record<string,TaskFeedback>>({});
  const pendingTaskIds=useRef(new Set<string>());
  const taskEpoch=useRef(0),openIntent=useRef(0);
  useEffect(()=>{const ids=pendingTaskIds.current;taskEpoch.current++;return()=>{taskEpoch.current++;openIntent.current++;ids.clear();};},[view,currentUser.username]);
  const listGeneration=useRef(0);
  const listActive=useRef(false);
  const [lastUpdated,setLastUpdated]=useState<number|null>(null);
  const [opening,setOpening]=useState(false);
  const [partIndex,setPartIndex]=useState(0);
  const [timelineState,setTimelineState]=useState<TimelineState>({recordingId:"",durations:{},failed:{},probeFailed:{}});
  const pendingStart=useRef<{part:number;position:number;resume:boolean}|null>(null);
  const ended=useRef(()=>{});
  const stalled=useRef<(position:number)=>void>(()=>{});
  const recovery=useRef<{recordingId:string;part:number;position:number}|null>(null);
  const [playing,setPlaying]=useState(false);
  const [transitionIntent,setTransitionIntent]=useState(false);
  const [position,setPosition]=useState(0);
  const [clipIntent,setClipIntent]=useState(false);
  const [clip,setClip]=useState<{recordingId:string;version:number;spans:OutboundClipSpan[];duration:number;ranges:ClipRange[];shortened:boolean}|null>(null);
  const [clipBusy,setClipBusy]=useState(false);
  const [preparedPlayback,setPreparedPlayback]=useState<PreparedPlayback|null>(null);

  const [speed,setSpeed]=useState(1);
  const [highSpeedBrowsing,setHighSpeedBrowsing]=useState(false);
  const [buffering,setBuffering]=useState(false);
  const [playbackStalled,setPlaybackStalled]=useState(false);
  const [cacheStatus,setCacheStatus]=useState<OutboundCacheStatus|null>(null);
  const [cacheActivity,setCacheActivity]=useState(0);
  const [scrubbing,setScrubbing]=useState(false);
  const [muted,setMuted]=useState(true);
  const [primaryFilled,setPrimaryFilled]=useState(true);
  const [fullscreenCamera,setFullscreenCamera]=useState<string|null>(null);
  const [error,setError]=useState("");
  const [reasonDialog,setReasonDialog]=useState<"invalid"|"anomalous"|null>(null);
  const [showExcluded,setShowExcluded]=useState(false);
  const [damageTarget,setDamageTarget]=useState<{batchId:string;recordingId:string;version:number;parts:number[]}|null>(null);
  const [selectedReason,setSelectedReason]=useState("");
  const [notice,setNotice]=useState("");
  const [unconfirmed,setUnconfirmed]=useState<Record<string,"claim"|"release">>({});
  const [workspaceUnconfirmed,setWorkspaceUnconfirmed]=useState(false);
  const pendingWorkspaceCheck=useRef<(() => Promise<void>) | null>(null);
  const players=useRef(new Map<number,HTMLVideoElement>());
  const preparedPlayers=useRef(new Map<number,HTMLVideoElement>());
  const attachPrepared=useCallback((segment:number,element:HTMLVideoElement|null,previous?:HTMLVideoElement)=>{
    if(element)preparedPlayers.current.set(segment,element);
    else if(preparedPlayers.current.get(segment)===previous)preparedPlayers.current.delete(segment);
  },[]);
  const primedPlayers=useRef(new WeakMap<HTMLVideoElement,string>());
  const deferredPlay=useRef(false);
  const reachClipBoundary=useRef(()=>{});
  const retryPositions=useRef(new Map<number,number>());
  const playback=useRef<OutboundPlayback|null>(null);
  const requestGeneration=useRef(0);
  const ticketLoader=useMemo(()=>new OutboundVideoLoader<(typeof partVideos)[number],TicketResult>(result=>{void releaseOutboundVideos([result.url]);}),[]);
  const mediaUrls=useRef(new Set<string>());
  const nextPartTickets=useRef(new Map<number,{url:string;requestedAt:number}>());
  const releaseVideos=useCallback((keep:ReadonlySet<string>=new Set())=>{
    ticketLoader.cancel();
    nextPartTickets.current.clear();
    const retired=[...mediaUrls.current].filter(url=>!keep.has(url));
    void releaseOutboundVideos(retired);
    for(const url of retired)mediaUrls.current.delete(url);
  },[ticketLoader]);
  const batch=batches.find(value=>value.id===batchId)??null;
  const reviewedElsewhere=view==="workspace" ? initialBatch?.reviewedElsewhere : undefined;
  const visibleRecordings=useMemo(()=>pendingOnly ? batch?.recordings.filter(item=>!item.decision&&!reviewedElsewhere?.includes(item.id))??[] : batch?.recordings??[],[batch,pendingOnly,reviewedElsewhere]);
  const recording=visibleRecordings.find(value=>value.id===recordingId)??visibleRecordings[0]??null;
  const readOnly=Boolean(initialBatch?.readOnly);
  const isOwner=!readOnly&&batch?.claim===currentUser.username;
  const canPlay=isOwner||readOnly;
  const grouped=useMemo(()=>outboundVideoParts(recording?.videos??[]),[recording?.videos]);
  const excludedParts=recording?.excludedParts??[];
  const damageParts=[...new Set([...grouped.partNumbers,...excludedParts])].sort((a,b)=>a-b);
  const sourceParts=[...new Set([...damageParts,...(recording?.removedTrimParts??[])])].sort((a,b)=>a-b);
  const partNumber=(index:number)=>sourceParts.indexOf(grouped.partNumbers[index])+1;
  const partVideos=grouped.parts[partIndex]??[];
  const measured=timelineState.recordingId===recording?.id&&timelineState.source===recording?.videos?timelineState.durations:{};
  const sourceFailures=timelineState.recordingId===recording?.id&&timelineState.source===recording?.videos?timelineState.failed:{};
  const probeFailures=timelineState.recordingId===recording?.id&&timelineState.source===recording?.videos?timelineState.probeFailed:{};
  const timeline=useMemo(()=>outboundTimeline(grouped.parts,measured),[grouped,measured]);
  const partOffset=timeline.spans[partIndex]?.offset??0;
  const fullDuration=timeline.complete?timeline.duration:0;
  const partDuration=Math.max(0,...partVideos.map(video=>measured[video.segment]??0));
  const seekDuration=fullDuration||partDuration;
  const pendingPlayhead=pendingStart.current;
  const displayedPosition=pendingPlayhead?.part===partIndex ? pendingPlayhead.position : position;
  const seekPosition=fullDuration?partOffset+displayedPosition:displayedPosition;
  const missingSequence=sourceParts.some((part,index)=>part!==sourceParts[0]+index);
  const missingByPart=useMemo(()=>grouped.parts.map(files=>grouped.cameras.filter(camera=>!files.some(file=>file.camera===camera))),[grouped]);
  const missingSource=missingSequence||missingByPart.some(cameras=>cameras.length>0);
  const activeVideoState=recording&&videoState?.recordingId===recording.id&&videoState.part===partIndex?videoState:null;
  const playbackReady=Boolean(activeVideoState&&partVideos.some(video=>activeVideoState.ready.includes(video.segment))
    &&partVideos.every(video=>activeVideoState.ready.includes(video.segment)||Boolean(activeVideoState.failed[video.segment])));
  const hasVideoFailures=Boolean(Object.keys(sourceFailures).length||videoState&&Object.keys(videoState.failed).length);
  const hasProbeFailures=Object.keys(probeFailures).length>0;
  const earlierPartReady=timelineState.source===recording?.videos&&timelineState.recordingId===recording?.id
    &&(timelineState.firstPlayablePart??Infinity)<partIndex;
  const currentPartFailed=activeVideoState&&partVideos.length>0&&partVideos.every(video=>activeVideoState.failed[video.segment]);
  const canMarkValid=playbackReady||Boolean(earlierPartReady&&currentPartFailed);
  const reviewHint=canMarkValid ? "请根据可播放的画面判断数据有效性" : hasVideoFailures
    ? "请重试读取失败的视频，或选择其他审核操作。" : "视频就绪后可提交有效结论。";
  const canChangeBatch=Boolean(isOwner&&!busy&&!clipBusy&&!workspaceBusy&&!workspaceUnconfirmed&&!suspended);
  const canDecide=Boolean(recording&&canChangeBatch);
  const activeClip=clip?.recordingId===recording?.id&&clip?.version===batch?.version?clip:null;
  const canOpenClip=Boolean(isOwner&&!busy&&!workspaceBusy&&!suspended&&!workspaceUnconfirmed&&grouped.parts.length);
  const clipPosition=fullDuration?seekPosition:partOffset+displayedPosition;
  const cutAt=Math.round(clipPosition*1000);
  const currentKept=activeClip?.ranges.find(range=>range.end>cutAt);
  let keptEnd=currentKept?.end??0;
  for(const range of activeClip?.ranges??[]) {
    if(range.start===keptEnd&&range!==currentKept)keptEnd=range.end;
  }
  const partEnd=timeline.spans[partIndex] ? Math.round((partOffset+timeline.spans[partIndex].duration)*1000) : 0;
  const seam=currentKept ? Math.min(partEnd,keptEnd) : 0;
  const nextRange=activeClip?.ranges.find(range=>range.end>seam);
  const nextTime=nextRange ? Math.max(seam,nextRange.start)/1000 : undefined;
  const nextIndex=nextTime===undefined ? -1 : timeline.spans.findIndex(span=>nextTime<span.offset+span.duration);
  const nextPosition=nextTime===undefined||nextIndex<0 ? 0 : nextTime-timeline.spans[nextIndex].offset;
  const warmKey=timeline.complete&&nextIndex>=0 && seam-cutAt<=Math.max(9000, speed*3000) && seam>=cutAt
    ? `${recording?.id}:${nextIndex}:${Math.round(nextPosition*1000)}` : null;
  useEffect(()=>{
    if(!warmKey||!batch||!recording||!canPlay||suspended||clipBusy)return;
    const files=grouped.parts[nextIndex];
    let current=true;
    const urls:Record<number,string>={};
    const owned=new Set<string>();
    const bank=activeVideoState?.bank==="alternate"?"playing":"alternate";
    const loader=new OutboundVideoLoader<typeof files[number],TicketResult>(result=>{
      if(result.requestedAt!==undefined)void releaseOutboundVideos([result.url]);
    });
    loader.replace(files,async file=>{
      const known=nextIndex===partIndex?activeVideoState?.urls[file.segment]:nextPartTickets.current.get(file.segment)?.url;
      if(known)return {url:known};
      return {url:await fetchOutboundVideo(batch,recording,file.segment,file.camera,readOnly),requestedAt:performance.now()};
    },(file,result)=>{
      urls[file.segment]=result.url;
      if(result.requestedAt!==undefined)owned.add(result.url);
      if(current)setPreparedPlayback({part:nextIndex,position:nextPosition,key:warmKey,bank,urls:{...urls}});
    },()=>{},()=>{});
    return()=>{
      current=false;loader.cancel();
      setPreparedPlayback(previous=>previous?.key===warmKey?null:previous);
      // The promoted group now belongs to the normal playback URL lifecycle.
      void releaseOutboundVideos([...owned].filter(url=>!mediaUrls.current.has(url)));
    };
  },[warmKey,batch?.id,recording?.id,recording?.videos,canPlay,suspended,clipBusy,activeVideoState?.bank]);

  useLayoutEffect(()=>{
    if(!deferredPlay.current||!videoState?.bank)return;
    deferredPlay.current=false;
    playback.current?.setMaster(partVideos.find(video=>video.camera===grouped.primaryCamera)?.segment??null);
    playback.current?.play(true);
  },[videoState?.bank]);

  const nearSeam=playing&&seam>=cutAt&&seam-cutAt<=speed*520;
  useEffect(()=>{
    if(!nearSeam||!preparedPlayback)return;
    const timers=grouped.parts[preparedPlayback.part].map((video,index)=>window.setTimeout(()=>{
      const player=preparedPlayers.current.get(video.segment);
      if(player?.classList.contains("outbound-warm-video"))primePrepared(player,preparedPlayback);
    },index*43));
    return()=>timers.forEach(timer=>window.clearTimeout(timer));
  },[nearSeam,preparedPlayback,grouped]);

  function finishTrim(next:OutboundBatch){
    setClip(null);setClipIntent(false);setClipBusy(false);updateBatch(next);
    setNotice("剪切已保存，原视频和下载归档已更新。");
  }

  async function resumeTrim(){
    if(!batch||!recording?.pendingTrimOperation||!canChangeBatch)return;
    const target={datasetId:batch.id,recordingId:recording.id,operationId:recording.pendingTrimOperation};
    setClipBusy(true);
    setError("");
    try{
      let result=await resumeOutboundTrim(target);
      while(result.status==="working"){
        await new Promise(resolve=>setTimeout(resolve,2500));
        result=await outboundTrimStatus(target);
      }
      if(result.status!=="saved"||!result.batch)throw new Error(result.error??"OUTBOUND_TRIM_INTERRUPTED");
      finishTrim(result.batch);
    }catch(error){setError(outboundError(error));}
    finally{setClipBusy(false);}
  }

  function toggleClip(){
    if(clipBusy)return;
    setScrubbing(false);
    if(clipIntent||activeClip){setClipIntent(false);setClip(null);}
    else if(canOpenClip)setClipIntent(true);
  }
  const cutInAnotherBatch=Boolean(recording?.cutDatasetId&&recording.cutDatasetId!==batch?.id);
  const confirmingDamage=Boolean(damageTarget&&damageTarget.batchId===batch?.id&&
    damageTarget.recordingId===recording?.id&&damageTarget.version===batch.version);
  const wholeRecordingSelected=Boolean(damageTarget&&damageTarget.parts.length===damageParts.length);
  const frameAllowed=useRef(false);
  frameAllowed.current=!suspended&&!workspaceBusy&&!busy&&!clipBusy&&!workspaceUnconfirmed&&!reasonDialog&&!showExcluded&&canPlay;
  const attachPlayer=useCallback((segment:number,element:HTMLVideoElement|null,previous?:HTMLVideoElement)=>{
    if(element)players.current.set(segment,element);
    else if(players.current.get(segment)!==previous)return;
    else players.current.delete(segment);
    playback.current?.attach(segment,element);
  },[]);
  useEffect(()=>{
    const changed=()=>setFullscreenCamera(document.fullscreenElement?.getAttribute("data-outbound-camera")??null);
    document.addEventListener("fullscreenchange",changed);
    return()=>document.removeEventListener("fullscreenchange",changed);
  },[]);
  useEffect(()=>{
    const transport=new OutboundPlayback(state=>{
      setPlaying(state.playing);setBuffering(state.buffering);setPosition(state.position);
    },()=>setError("视频播放失败，请重新打开。"),()=>ended.current(),position=>stalled.current(position));
    playback.current=transport;
    for(const [id,player] of players.current)transport.attach(id,player);
    return()=>{transport.dispose();playback.current=null;};
  },[]);


  async function load(background=false){
    if(listActive.current||busyRef.current||clipBusy||pendingTaskIds.current.size||background&&(document.hidden||workspaceBusy))return;
    if(!background&&pendingWorkspaceCheck.current){await checkWorkspaceSubmission();return;}
    listActive.current=true;
    const generation=++listGeneration.current;
    if(!background)setLoading(true);
    try{
      const value=await listOutboundBatches(view==="workspace"?batchId:undefined,protocol);
      if(generation!==listGeneration.current)return;
      setBatches(value.batches);
      if(view==="tasks"){
        setBrowsingOnly(value.viewOnly===true);
        setProgress(value.progress);
        setCompanies((value.companies??[]).filter(company=>company.name));
        setCompanyProgress(value.companyProgress??{});
        setUploadDateProgress(value.uploadDateProgress);
      }
      setReasonOptions(value.reasonOptions??[]);
      setAnomalousReasonOptions(value.anomalousReasonOptions??[]);
      setUnconfirmed(previous=>Object.fromEntries(Object.entries(previous).filter(([id])=>!value.batches.some(item=>item.id===id))));
      setBatchId(previous=>value.batches.some(item=>item.id===previous)?previous:value.batches[0]?.id??"");
      setLastUpdated(Date.now());setError("");
      setWorkspaceUnconfirmed(false);
    }catch(cause){if(generation===listGeneration.current)setError(outboundError(cause));}
    finally{listActive.current=false;if(generation===listGeneration.current)setLoading(false);}
  }
  const loadLatest=useRef(load);loadLatest.current=load;
  useEffect(()=>{
    let active=true,timer:ReturnType<typeof setTimeout>|undefined;
    async function refresh(){await loadLatest.current(true);if(active)timer=setTimeout(()=>void refresh(),5000);}
    const focus=()=>{if(!document.hidden)void loadLatest.current(true);};
    if(view==="tasks"){
      void loadLatest.current().finally(()=>{if(active)timer=setTimeout(()=>void refresh(),5000);});
      document.addEventListener("visibilitychange",focus);window.addEventListener("focus",focus);
    }else setLoading(false);
    return()=>{active=false;clearTimeout(timer);document.removeEventListener("visibilitychange",focus);window.removeEventListener("focus",focus);requestGeneration.current++;listGeneration.current++;};
  },[view]);
  useEffect(()=>{
    if(!batch){setRecordingId("");setVideoState(null);return;}
    setRecordingId(previous=>batch.recordings.some(item=>item.id===previous)?previous:batch.recordings[0]?.id??"");
    requestGeneration.current++;setVideoState(null);setOpening(false);setPartIndex(0);setReasonDialog(null);
  },[batch?.id]);
  useEffect(()=>{requestGeneration.current++;setVideoState(null);setOpening(false);setPartIndex(0);pendingStart.current=null;recovery.current=null;setTransitionIntent(false);setPlaybackStalled(false);setTimelineState({recordingId,source:recording?.videos,durations:{},failed:{},probeFailed:{}});},[recordingId,recording?.videos]);
  useEffect(()=>{setReasonDialog(null);setDamageTarget(null);setClipIntent(false);setClip(null);setScrubbing(false);setError("");},[recordingId]);

  useEffect(()=>{
    if(view==="workspace"&&recording&&canPlay&&!suspended)void openVideos(0);
    return()=>{requestGeneration.current++;ticketLoader.cancel();playback.current?.pause();releaseVideos();};
  },[view,batch?.id,recording?.id,recording?.videos,canPlay,suspended]);
  useEffect(()=>{if(suspended)playback.current?.pause();},[suspended]);
  const loadingFirstFrames=Boolean(activeVideoState&&partVideos.some(video=>
    activeVideoState.urls[video.segment]&&!activeVideoState.ready.includes(video.segment)&&!activeVideoState.failed[video.segment]));
  useEffect(()=>{
    if(!activeVideoState||opening||suspended)return;
    if(!loadingFirstFrames){ticketLoader.resume();return;}
    const generation=requestGeneration.current;
    const timer=window.setTimeout(()=>{
      if(requestGeneration.current===generation)ticketLoader.resume();
    },12000);
    return()=>window.clearTimeout(timer);
  },[activeVideoState?.recordingId,activeVideoState?.part,opening,loadingFirstFrames,suspended,ticketLoader]);

  useEffect(()=>{
    if(!playbackReady||!recording)return;
    setTimelineState(previous=>previous.recordingId===recording.id&&previous.source===recording.videos
      &&partIndex<(previous.firstPlayablePart??Infinity)?{...previous,firstPlayablePart:partIndex}:previous);
  },[playbackReady,recording?.id,recording?.videos,partIndex]);
  const nativePlayback = Object.values(activeVideoState?.urls??{}).some(url=>url.startsWith("http://127.0.0.1:"));
  function pauseBackgroundCache(){
    if(!nativePlayback)return;
    setCacheActivity(previous=>previous+1);
    void pauseOutboundCache().catch(()=>{});
  }
  useEffect(()=>{
    if(!nativePlayback||!playbackReady||playing||buffering||opening||scrubbing||clipIntent||activeClip||suspended||clipBusy)return;
    const files = [...partVideos,...(grouped.parts[partIndex+1]??[])];
    let timer=window.setTimeout(cacheWhenIdle,8000);
    function cacheWhenIdle(){
      if(document.hidden)return;
      if([...players.current.values()].some(video=>video.seeking||video.readyState<2)){
        timer=window.setTimeout(cacheWhenIdle,1000);
        return;
      }
      const videos=files.flatMap(file=>{
        const url=activeVideoState?.urls[file.segment]??nextPartTickets.current.get(file.segment)?.url;
        return url&&file.sha256 ? [{url,size:file.size,sha256:file.sha256}] : [];
      });
      if(videos.length)void cacheOutboundVideos(videos).catch(()=>{});
    }
    return()=>window.clearTimeout(timer);
  },[nativePlayback,playbackReady,playing,buffering,opening,scrubbing,clipIntent,activeClip,suspended,clipBusy,cacheActivity,partVideos,grouped.parts,partIndex,activeVideoState?.urls]);

  useEffect(()=>{
    if(!nativePlayback)return;
    const stopBackgroundCache=()=>{
      if(playing||document.hidden)void pauseOutboundCache().catch(()=>{});
    };
    stopBackgroundCache();
    document.addEventListener("visibilitychange",stopBackgroundCache);
    return()=>document.removeEventListener("visibilitychange",stopBackgroundCache);
  },[nativePlayback,playing]);

  useEffect(()=>{
    if(!nativePlayback)return;
    let active=true;
    async function check(){
      try{
        const status=await outboundCacheStatus();
        if(active)setCacheStatus(status);
      }catch{
        if(active)setCacheStatus(previous=>({...previous,bytes:previous?.bytes??0,limited:previous?.limited??false,cleanupFailed:true}));
      }
    }
    void check();
    const timer=window.setInterval(()=>void check(),30_000);
    return()=>{active=false;window.clearInterval(timer);};
  },[nativePlayback,recordingId]);

  useEffect(()=>{playback.current?.setMaster(partVideos.find(video=>video.camera===grouped.primaryCamera)?.segment??null);},[partVideos,grouped.primaryCamera]);
  ended.current=()=>{
    if (activeClip&&timeline.complete) {
      const boundary = Math.round((partOffset + partDuration) * 1000);
      const next = activeClip.ranges.find(range => range.end > boundary);
      if (next && partIndex + 1 < grouped.parts.length) seek(Math.max(boundary, next.start) / 1000, true);
    } else if(partIndex+1<grouped.parts.length)void openVideos(partIndex+1,0,true);
  };
  stalled.current=at=>{
    const previous=recovery.current;
    if(!recording||!canPlay||opening||busyRef.current||workspaceBusy||reasonDialog||suspended||document.hidden
      ||previous?.recordingId===recording.id&&previous.part===partIndex&&Math.abs(previous.position-at)<5){
      setPlaybackStalled(true);return;
    }
    recovery.current={recordingId:recording.id,part:partIndex,position:at};
    void openVideos(partIndex,at,true);
  };
  useEffect(()=>{
    const pending=pendingStart.current;
    if(!pending||pending.part!==partIndex||!playbackReady)return;
    pendingStart.current=null;setTransitionIntent(false);
    playback.current?.seek(pending.position);
    if(pending.resume&&!suspended)playback.current?.play();
  },[partIndex,playbackReady,suspended]);
  function rememberDuration(segment:number,value:number){
    if(!recording||!Number.isFinite(value)||value<=0)return;
    setTimelineState(previous=>{
      const base=previous.recordingId===recording.id&&previous.source===recording.videos?previous:{recordingId:recording.id,source:recording.videos,durations:{},failed:{},probeFailed:{}};
      if(base===previous&&base.durations[segment]===value&&!base.probeFailed[segment])return previous;
      const probeFailed={...base.probeFailed};delete probeFailed[segment];
      return {...base,durations:{...base.durations,[segment]:value},probeFailed};
    });
  }


  function updateBatch(next:OutboundBatch,preserveMedia=false){
    setBatches(previous=>previous.map(value=>{
      if(value.id!==next.id)return value;
      const existingVideos=new Map(value.recordings.map(item=>[item.id,item.videos]));
      const recordings=preserveMedia?next.recordings.map(item=>{
        const videos=existingVideos.get(item.id);
        return videos?.length===item.videos.length&&videos.every((file,index)=>{
          const incoming=item.videos[index];
          return file.segment===incoming.segment&&file.label===incoming.label&&file.size===incoming.size&&file.sha256===incoming.sha256&&file.part===incoming.part&&file.duration===incoming.duration;
        })?{...item,videos}:item;
      }):next.recordings;
      return {...next,recordings,reviewedElsewhere:value.reviewedElsewhere,
        uploadDate:next.uploadDate===undefined?value.uploadDate:next.uploadDate};
    }));
  }
  function chooseReason(value:"invalid"|"anomalous"){
    const previous=recording?.decision?.value===value?recording.decision.reason??"":"";
    setSelectedReason(previous);
    setError("");
    setReasonDialog(value);
  }
  async function act(action:"claim"|"release"|"decide",value?:OutboundReviewValue,reason?:string,reasonSource?:"one-time",restoreId?:string,selectedParts?:number[]){
    if(readOnly||!batch||busyRef.current||clipBusy||workspaceUnconfirmed)return;
    const excluding=value==="exclude-damaged";
    const editingParts=value==="set-damaged-segments";
    const restoring=value==="restore-damaged";
    const targetId=restoring?restoreId:recording?.id;
    if(restoring&&(!canChangeBatch||!batch.recoverableExclusions?.some(row=>row.id===targetId)))return;
    if(action==="decide"&&!restoring&&(!canDecide||(value==="valid"&&!canMarkValid)||
      (excluding&&!batch.supportsDamageExclusion)||
      (value==="anomalous"&&!batch.decisionValues?.includes("anomalous"))))return;
    if(reason&&isOutboundDamageReason(reason)){setError(batch.supportsSegmentExclusion?"请使用「视频损坏」。":"请使用「视频损坏，排除本条」。");return;}
    if(action==="decide"&&recording?.decision&&recording.decision.value===value&&(value==="valid"||recording.decision.reason===reason))return;
    function finishDecision(nextBatch:OutboundBatch,verified=false){
      const revising=Boolean(recording?.decision);
      setReasonDialog(null);
      setSelectedReason("");
      if(editingParts){
        setDamageTarget(null);
        setNotice(selectedParts?.length?"已更新排除片段。":"已恢复全部片段。");
        return;
      }
      if(restoring){
        setShowExcluded(false);
        setNotice("已恢复录制。");
        if(targetId&&(!pendingOnly||nextBatch.recordings.some(row=>row.id===targetId&&!row.decision)))setRecordingId(targetId);
        return;
      }
      setNotice(excluding?"已排除损坏录制。":!revising&&isComplete(nextBatch)?"本批次已全部审核完成。":
        verified?"已核对：审核结论已保存。":revising?"审核结论修改已保存。":"审核结论已保存。");
      const next=nextBatch.recordings.find(item=>!item.decision&&(!pendingOnly||!reviewedElsewhere?.includes(item.id)));
      if(next&&(excluding||!revising))setRecordingId(next.id);
    }
    busyRef.current=true;setBusy(true);setPendingOperation(action);setError("");
    setNotice(action==="decide"?"正在保存审核结论…":action==="claim"?"正在领取批次…":"正在释放批次…");
    try{
      const result=await changeOutboundBatch(batch,action,action==="decide"?targetId:undefined,value,reason,protocol,reasonSource,selectedParts);
      updateBatch(result.batch,restoring||editingParts);
      if(action==="claim"){setNotice("已领取批次。");if(onOpenReview)await onOpenReview(result.batch);}
      if(action==="release"){setNotice("已释放批次。");if(view==="workspace")onReturnToTasks?.();}
      if(action==="decide")finishDecision(result.batch);
    }catch(cause){
      if(outboundResultUncertain(cause)){
        setWorkspaceUnconfirmed(true);
        pendingWorkspaceCheck.current=async()=>{
          setNotice("提交结果尚未确认，正在核对当前批次…");
          try{
            const fresh=(await listOutboundBatches(batch.id,protocol)).batches.find(item=>item.id===batch.id);
            if(!fresh)throw new Error("OUTBOUND_BATCH_NOT_FOUND");
            updateBatch(fresh,true);
            pendingWorkspaceCheck.current=null;
            setWorkspaceUnconfirmed(false);
            setError("");setNotice("");
            const saved=fresh.recordings.find(item=>item.id===targetId);
            if(action==="decide"){
              const confirmed=editingParts ? Boolean(saved)&&JSON.stringify(saved?.excludedParts??[])===JSON.stringify(selectedParts) : restoring ? Boolean(saved) : excluding ? Boolean(targetId&&fresh.excludedRecordingIds?.includes(targetId)) :
                saved?.decision?.value===value&&saved?.decision?.actor===currentUser.username&&(value==="valid"||saved.decision.reason===reason);
              if(confirmed)finishDecision(fresh,true);
              else setError(editingParts?"已核对：片段排除尚未保存。":restoring?"已核对：本条尚未恢复。":excluding?"已核对：本条尚未排除。":"已核对：当前结论尚未保存，可重新提交。");
            }
            if(action==="release"&&!fresh.claim){setNotice("已核对：批次已释放。");onReturnToTasks?.();}
          }catch{
            setNotice("");
            setError("提交结果尚未确认，请刷新当前批次核对后再操作。"+outboundError(cause));
          }
        };
        await pendingWorkspaceCheck.current();
      }else{
        setNotice("");
        setError(outboundError(cause,action));
      }
    }
    finally{busyRef.current=false;setBusy(false);setPendingOperation(null);}
  }
  async function checkWorkspaceSubmission(){
    if(!pendingWorkspaceCheck.current||busyRef.current||workspaceBusy||suspended)return;
    busyRef.current=true;setBusy(true);setPendingOperation("verify");setNotice("正在核对审核结果…");
    try{await pendingWorkspaceCheck.current();}
    finally{busyRef.current=false;setBusy(false);setPendingOperation(null);}
  }
  function primePrepared(player: HTMLVideoElement, prepared: PreparedPlayback) {
    const { key, position: target } = prepared;
    if(player.seeking||player.readyState<3||Math.abs(player.currentTime-target)>.02||primedPlayers.current.get(player)===key)return;
    primedPlayers.current.set(player,key);
    // Start decoding close to the handoff and keep the standby clock within
    // one frame of the cut while the visible video finishes.
    const stop=()=>{
      clearTimeout(deadline);
      clearInterval(progress);
      if(player.classList.contains("outbound-warm-video")&&primedPlayers.current.get(player)===key)player.pause();
    };
    player.playbackRate=.0625;
    const deadline=setTimeout(stop,1000);
    const progress=setInterval(()=>{
      if(!player.isConnected||!player.classList.contains("outbound-warm-video")||player.currentTime>=target+.045)stop();
    },16);
    void player.play().catch(stop);
  }
  function promotePrepared(index:number,target:number){
    const prepared=preparedPlayback;
    if(!prepared||prepared.part!==index||Math.abs(prepared.position-target)>.05||!recording)return false;
    const files=grouped.parts[index];
    if(!files.every(file=>{
      const player=preparedPlayers.current.get(file.segment);
      return player&&player.readyState>=3&&!player.seeking&&Math.abs(player.currentTime-Math.min(target,player.duration))<.07;
    }))return false;
    playback.current?.setBoundary();
    playback.current?.pause();
    ++requestGeneration.current;
    pendingStart.current=null;
    const urls=Object.values(prepared.urls);
    urls.forEach(url=>mediaUrls.current.add(url));
    releaseVideos(new Set(urls));
    setPreparedPlayback(null);
    deferredPlay.current=true;
    setPartIndex(index);
    setPosition(target);
    setOpening(false);
    setVideoState({recordingId:recording.id,part:index,urls:prepared.urls,ready:files.map(file=>file.segment),failed:{},bank:prepared.bank});
    return true;
  }
  async function openVideos(nextPart=partIndex,target=0,resume=false){
    if(!batch||!recording||!canPlay||clipBusy||recording.pendingTrimOperation)return;
    pauseBackgroundCache();
    setPlaybackStalled(false);
    const generation=++requestGeneration.current;retryPositions.current.clear();
    const files=grouped.parts[nextPart]??[];
    const prepared:Record<number,string>={};
    for(const video of files){
      const ticket=nextPartTickets.current.get(video.segment);
      // Native routes live for one hour. Leave room for playback to start.
      if(ticket&&performance.now()-ticket.requestedAt<45*60_000)prepared[video.segment]=ticket.url;
    }
    const pending=files.filter(video=>!prepared[video.segment]);
    playback.current?.setBoundary();
    playback.current?.pause();setPosition(target);
    pendingStart.current={part:nextPart,position:target,resume};setTransitionIntent(resume);
    setPartIndex(nextPart);setVideoState({recordingId:recording.id,part:nextPart,urls:prepared,ready:[],failed:{}});setOpening(Boolean(pending.length));
    releaseVideos(new Set(Object.values(prepared)));
    const active=new Set(files.map(file=>file.segment));let remaining=pending.length;
    const upcoming=grouped.parts[nextPart+1]??[];
    const upcomingIds=new Set(upcoming.map(file=>file.segment));
    // Keep later MP4 clock reads behind the visible part's first frames.
    // Clock reads share the same ticket budget and never create decoders.
    const probes=[...upcoming,...grouped.parts.flat().filter(file=>!active.has(file.segment)&&!upcomingIds.has(file.segment)&&(!measured[file.segment]||probeFailures[file.segment]))];
    const settled=(file:typeof files[number])=>{if(active.has(file.segment)&&--remaining===0)setOpening(false);};
    ticketLoader.replace([...pending,...probes],async video=>{
      const requestedAt=performance.now();
      const url=await fetchOutboundVideo(batch,recording,video.segment,video.camera,readOnly);
      if(generation!==requestGeneration.current){void releaseOutboundVideos([url]);throw new Error("OUTBOUND_CANCELLED");}
      mediaUrls.current.add(url);
      if(active.has(video.segment))return {url};
      try{return {url,duration:(await fetchOutboundMetadata(url)).duration,requestedAt};}
      catch(error){mediaUrls.current.delete(url);void releaseOutboundVideos([url]);throw error;}
    },(video,result)=>{
      if(active.has(video.segment)){
        mediaUrls.current.add(result.url);
        setVideoState(previous=>previous?{...previous,urls:{...previous.urls,[video.segment]:result.url}}:previous);
      }else{
        rememberDuration(video.segment,result.duration!);
        if(upcomingIds.has(video.segment)&&result.requestedAt!==undefined){
          nextPartTickets.current.set(video.segment,{url:result.url,requestedAt:result.requestedAt});
        }else{
          mediaUrls.current.delete(result.url);
          void releaseOutboundVideos([result.url]);
        }
      }
      settled(video);
    },(video,cause)=>{
      const message=outboundError(cause);
      if(active.has(video.segment))setVideoState(previous=>previous?{...previous,failed:{...previous.failed,[video.segment]:message}}:previous);
      if(active.has(video.segment)||!measured[video.segment]||probeFailures[video.segment]){
        const field=active.has(video.segment)?"failed":"probeFailed";
        setTimelineState(previous=>({...previous,recordingId:recording.id,source:recording.videos,[field]:{...previous[field],[video.segment]:message}}));
      }
      settled(video);
    },()=>{if(generation===requestGeneration.current)setOpening(false);},pending.length);
  }

  function mediaFailed(segment:number,label:string,player:HTMLVideoElement){
    if(players.current.get(segment)!==player)return;
    // Abort is expected when the user changes recordings or parts.
    if(player.error?.code===1)return;
    const reason=player.error?.code===2?"网络读取中断":player.error?.code===3?"视频解码失败":player.error?.code===4?"视频格式不受支持或服务响应异常":"视频资源加载失败";
    pendingStart.current=null;setTransitionIntent(false);playback.current?.pause();
    playback.current?.attach(segment,null);
    setTimelineState(previous=>({...previous,failed:{...previous.failed,[segment]:reason}}));
    setVideoState(previous=>previous?{...previous,ready:previous.ready.filter(id=>id!==segment),failed:{...previous.failed,[segment]:`${label}：${reason}，可重试失败视频。`}}:previous);
    const generation=requestGeneration.current,source=player.getAttribute("src");
    if(source)void outboundMediaFailure(source).then(async message=>{
      if(message||player.error?.code!==3&&player.error?.code!==4)return message;
      try{await fetchOutboundMetadata(source);return null;}
      catch(cause){return String(cause).includes("OUTBOUND_MEDIA_INDEX_MISSING")
        ? "源视频缺少播放索引，文件未完整封装；重试无法修复，请联系数据提供方检查原录制。" : null;}
    }).then(message=>{
      if(!message||generation!==requestGeneration.current||players.current.get(segment)!==player||player.getAttribute("src")!==source||!player.error)return;
      setVideoState(previous=>previous&&previous.failed[segment]?{...previous,failed:{...previous.failed,[segment]:`${label}：${message}`}}:previous);
    });
  }
  async function retryFailedVideos(){
    setPlaybackStalled(false);
    if(!batch||!recording||!videoState||opening||!canPlay)return;
    const generation=++requestGeneration.current;
    const failed=new Set(Object.keys(videoState.failed).map(Number));
    const target=players.current.get(partVideos.find(video=>video.camera===grouped.primaryCamera)?.segment??-1)?.currentTime??position;
    pendingStart.current=null;setTransitionIntent(false);playback.current?.pause();setOpening(true);
    ticketLoader.cancel();
    nextPartTickets.current.clear();
    const live=new Set(Object.values(videoState.urls));
    const retired=[...mediaUrls.current].filter(url=>!live.has(url));
    for(const url of retired)mediaUrls.current.delete(url);
    void releaseOutboundVideos(retired);
    const files=partVideos.filter(video=>failed.has(video.segment));
    const current=new Set(partVideos.map(video=>video.segment));
    const probes=grouped.parts.flat().filter(video=>!current.has(video.segment)&&(!measured[video.segment]||probeFailures[video.segment]||sourceFailures[video.segment]));
    ticketLoader.replace([...files,...probes],async video=>{
      const url=await fetchOutboundVideo(batch,recording,video.segment,video.camera,readOnly);
      if(generation!==requestGeneration.current){void releaseOutboundVideos([url]);throw new Error("OUTBOUND_CANCELLED");}
      mediaUrls.current.add(url);
      if(current.has(video.segment))return {url};
      try{return {url,duration:(await fetchOutboundMetadata(url)).duration};}
      catch(error){mediaUrls.current.delete(url);void releaseOutboundVideos([url]);throw error;}
    },(video,result)=>{
      if(current.has(video.segment)){
        const old=videoState.urls[video.segment];if(old&&old!==result.url){mediaUrls.current.delete(old);void releaseOutboundVideos([old]);}
        retryPositions.current.set(video.segment,target);
        setVideoState(previous=>previous?{...previous,urls:{...previous.urls,[video.segment]:result.url}}:previous);
        requestAnimationFrame(()=>{if(generation===requestGeneration.current)players.current.get(video.segment)?.load();});
      }else{rememberDuration(video.segment,result.duration!);mediaUrls.current.delete(result.url);void releaseOutboundVideos([result.url]);}
    },(video,cause)=>{
      const message=outboundError(cause);
      if(current.has(video.segment))setVideoState(previous=>previous?{...previous,failed:{...previous.failed,[video.segment]:message}}:previous);
      const field=current.has(video.segment)?"failed":"probeFailed";
      setTimelineState(previous=>({...previous,[field]:{...previous[field],[video.segment]:message}}));
    },()=>{if(generation===requestGeneration.current)setOpening(false);});
  }
  function updateClock(){playback.current?.refresh();}
  function seek(value:number,resume=playing||transitionIntent){
    pauseBackgroundCache();
    if(!timeline.complete){
      if(partDuration>0)seekPart(partIndex,Math.max(0,Math.min(value,partDuration)),resume);
      return;
    }
    const target=Math.max(0,Math.min(value,timeline.duration));
    const index=timeline.spans.findIndex((span,i)=>target<span.offset+span.duration||i===timeline.spans.length-1);
    seekPart(index,target-timeline.spans[index].offset,resume);
  }
  function seekPart(index:number,local:number,resume:boolean){
    if(resume&&activeClip&&promotePrepared(index,local))return;
    if(index===partIndex&&pendingStart.current?.part===index){
      pendingStart.current.position=local;
      pendingStart.current.resume=resume;
      setPosition(local);
      setTransitionIntent(resume);
    }
    else if(index===partIndex){playback.current?.seek(local);if(resume&&!playing)playback.current?.play();}
    else void openVideos(index,local,resume);
  }
  function seekClip(value:number,resume=false){
    if(timeline.complete){seek(value,resume);return;}
    pauseBackgroundCache();
    const known=timeline.spans.flatMap((span,index)=>span.known?[{...span,index}]:[]);
    const target=known.find(span=>value>=span.offset&&value<span.offset+span.duration)??known.at(-1);
    if(target)seekPart(target.index,Math.max(0,Math.min(value-target.offset,target.duration)),resume);
  }
  reachClipBoundary.current=()=>{
    if(nextTime!==undefined){seekClip(nextTime,true);return;}
    pauseForClip();
    seekClip(seam/1000);
  };
  useLayoutEffect(()=>{
    const canTransitionAtPartEnd=preparedPlayback?.part===nextIndex;
    const boundary=timeline.complete&&activeClip&&currentKept&&currentKept.start<=cutAt&&(seam<partEnd||canTransitionAtPartEnd)
      ? (seam/1000-partOffset) : undefined;
    playback.current?.setBoundary(boundary,()=>reachClipBoundary.current());
  },[timeline.complete,activeClip,currentKept,partIndex,partOffset,partEnd,seam,nextIndex,preparedPlayback?.part,Boolean(currentKept&&currentKept.start<=cutAt)]);
  useEffect(()=>{
    if(!timeline.complete||!activeClip?.ranges.length||!playing||pendingStart.current||opening||deferredPlay.current)return;
    const current=Math.round(clipPosition*1000);
    const next=activeClip.ranges.find(range=>range.end>current);
    if(!next){
      pauseForClip();
      seekClip(activeClip.ranges.at(-1)!.end/1000);
    }else if(current<next.start){
      seekClip(next.start/1000,true);
    }
  },[timeline.complete,activeClip,clipPosition,playing,opening,partIndex]);
  function pauseForClip(){
    pauseBackgroundCache();
    if(pendingStart.current)pendingStart.current.resume=false;
    setTransitionIntent(false);
    playback.current?.pause();
  }
  function clipSpans(){
    let shortened=false;
    const spans=grouped.parts.map((files,index)=>{
      const durations=files.map(file=>Math.round((measured[file.segment]??0)*1000));
      const common=durations.length?Math.min(...durations):0;
      shortened ||= common>0&&Math.max(...durations)-common>20;
      return {part:grouped.partNumbers[index],offset:timeline.spans[index].offset,duration:common/1000};
    });
    return {spans,shortened};
  }

  useEffect(()=>{
    if(!clipIntent||clip||!recording||!batch||!canOpenClip)return;
    pauseForClip();
    const {spans,shortened}=clipSpans();
    const ranges=updateClipRanges([],[],spans);
    const duration=ranges.reduce((total,range)=>total+range.end-range.start,0)/1000;
    setClip({recordingId:recording.id,version:batch.version,spans,duration,ranges,shortened});
  },[clipIntent,clip,canOpenClip,batch?.version,recording?.id,grouped,timeline]);

  useEffect(()=>{
    if(!clip||clip.recordingId!==recording?.id||clip.version!==batch?.version)return;
    const {spans,shortened}=clipSpans();
    if(spans.every((span,index)=>span.part===clip.spans[index]?.part&&span.offset===clip.spans[index]?.offset&&span.duration===clip.spans[index]?.duration))return;
    const duration=spans.reduce((total,span)=>total+Math.round(span.duration*1000),0)/1000;
    setClip(previous=>previous&&previous.recordingId===recording.id&&previous.version===batch.version
      ?{...previous,spans,duration,ranges:updateClipRanges(previous.ranges,previous.spans,spans),shortened}:previous);
  },[clip?.recordingId,clip?.version,clip?.spans,timeline,recording?.id,batch?.version]);
  function togglePlayback(){
    if(clipBusy)return;
    pauseBackgroundCache();
    if(playing||transitionIntent){if(pendingStart.current)pendingStart.current.resume=false;setTransitionIntent(false);playback.current?.pause();}
    else if(activeClip&&timeline.complete&&activeClip.ranges.length){
      const current=Math.round(clipPosition*1000);
      const next=activeClip.ranges.find(range=>range.end>current);
      if(!next||current<next.start)seekClip((next??activeClip.ranges[0]).start/1000,true);
      else if(playbackStalled)reconnectVideos();
      else playback.current?.play();
    }
    else if(playbackStalled)reconnectVideos();
    else if(partDuration>0&&position>=partDuration-.05){
      const next=partIndex+1<grouped.parts.length?partIndex+1:0;
      void openVideos(next,0,true);
    }
    else playback.current?.play();
  }
  function reconnectVideos(){recovery.current=null;void openVideos(partIndex,position,true);}
  async function stepFrame(direction:number){
    const primary=partVideos.find(video=>video.camera===grouped.primaryCamera);
    const player=primary&&players.current.get(primary.segment),url=primary&&videoState?.urls[primary.segment];
    if(!player||!url||framePending.current||player.readyState<1||!Number.isFinite(player.duration))return;
    pendingStart.current=null;setTransitionIntent(false);playback.current?.pause();
    const generation=requestGeneration.current,at=player.currentTime;
    framePending.current=true;
    try{
      let step=frameSteps.current.get(url);
      if(step===undefined)step=(await fetchOutboundFrameStep(url)).frameStep;
      if(generation!==requestGeneration.current||!frameAllowed.current||players.current.get(primary.segment)!==player||!player.paused||Math.abs(player.currentTime-at)>.001)return;
      frameSteps.current.clear();frameSteps.current.set(url,step);
      if(!step||!Number.isFinite(step)||step<=0){setNotice("当前视频无法确认恒定帧间隔，暂不支持精确逐帧。其他播放和审核操作仍可使用。");return;}
      setNotice("");playback.current?.seek(Math.max(0,Math.min(player.duration-step/2,at+direction*step)));
    }catch{if(generation===requestGeneration.current)setNotice("暂时无法读取帧间隔，请稍后重试逐帧。其他播放和审核操作仍可使用。");}
    finally{framePending.current=false;}
  }
  useEffect(()=>{frameSteps.current.clear();},[recordingId,recording?.videos]);
  useEffect(()=>{
    const handler=(event:KeyboardEvent)=>{
      if(view!=="workspace"||suspended||workspaceBusy||busyRef.current||clipBusy||workspaceUnconfirmed||reasonDialog||confirmingDamage||showExcluded||!canPlay||!batch||!recording||shortcutBlocked(event))return;
      const action=matchShortcut(event,shortcutBindings,"outbound",["previousRecording","nextRecording","togglePlayback","previousSegment","nextSegment","previousFrame","nextFrame","rangeStart","rangeEnd","slower","faster","mute","outboundClipToggle"]);
      if(!action)return;
      event.preventDefault();
      if(event.repeat&&!["previousFrame","nextFrame"].includes(action))return;
      if(action==="outboundClipToggle"){toggleClip();return;}
      if(action==="previousRecording"||action==="nextRecording"){
        const index=visibleRecordings.findIndex(item=>item.id===recording.id),next=visibleRecordings[index+(action==="nextRecording"?1:-1)];
        if(next)setRecordingId(next.id);
      }else if(action==="previousSegment"||action==="nextSegment"){
        const next=partIndex+(action==="nextSegment"?1:-1);
        if(next>=0&&next<grouped.parts.length)void openVideos(next,0,false);
      }else if(action==="mute")setMuted(value=>!value);
      else if(action==="slower"||action==="faster"){
        const rates=[.25,.5,.75,1,1.25,1.5,1.75,2,2.5,3,4,6,8],rate=rates[Math.max(0,Math.min(rates.length-1,rates.indexOf(speed)+(action==="faster"?1:-1)))];
        setSpeed(rate);playback.current?.setSpeed(rate);
      }else if(action==="togglePlayback"){
        if(playbackReady||transitionIntent)togglePlayback();
      }else if(!opening&&videoState?.recordingId===recording.id&&videoState.part===partIndex){
        if(action==="previousFrame"||action==="nextFrame")void stepFrame(action==="nextFrame"?1:-1);
        else if(action==="rangeStart"||action==="rangeEnd"){
          if(activeClip){
            const edge=action==="rangeStart"?activeClip.ranges[0].start:activeClip.ranges.at(-1)!.end;
            pauseForClip();seekClip(edge/1000);
          }else if(timeline.complete)seek(action==="rangeStart"?0:timeline.duration);
          else {
            const duration=timeline.spans[partIndex]?.duration;
            if(action==="rangeStart"||duration>0){pendingStart.current=null;playback.current?.seek(action==="rangeStart"?0:duration);}
          }
        }
      }
    };
    window.addEventListener("keydown",handler);return()=>window.removeEventListener("keydown",handler);
  });
  function markReady(segment:number){
    const player=players.current.get(segment);if(player&&!player.error&&player.readyState>=3){
      playback.current?.attach(segment,player);
      rememberDuration(segment,player.duration);
      setTimelineState(previous=>{
        if(!previous.failed[segment])return previous;
        const failed={...previous.failed};delete failed[segment];return {...previous,failed};
      });
    }
    updateClock();
    setVideoState(previous=>{
      if(!previous||previous.recordingId!==recording?.id||previous.part!==partIndex)return previous;
      const player=players.current.get(segment);if(!player||player.error||player.readyState<3)return previous;
      if(previous.ready.includes(segment)&&!previous.failed[segment])return previous;
      const failed={...previous.failed};delete failed[segment];
      return {...previous,failed,ready:previous.ready.includes(segment)?previous.ready:[...previous.ready,segment]};
    });
  }
  async function taskAction(item:OutboundBatch,action:TaskAction,targetRecordingId?:string){
    if(pendingTaskIds.current.has(item.id)||workspaceBusy||browsingOnly&&action!=="preview")return;
    const original=action==="verify"?unconfirmed[item.id]:action;
    if(!original)return;
    const epoch=taskEpoch.current;
    const intent=original==="release"?0:++openIntent.current;
    const current=()=>epoch===taskEpoch.current;
    const feedback=(message:string,error=false)=>{if(current())setTaskFeedback(previous=>({...previous,[item.id]:{message,error}}));};
    const canOpen=()=>current()&&intent===openIntent.current;
    const open=async(detail:OutboundBatch)=>{
      if(!canOpen())return;
      const preview=original==="preview";
      if(!preview&&detail.claim!==currentUser.username)throw new Error("OUTBOUND_NOT_OWNER");
      if(targetRecordingId&&!detail.recordings.some(row=>row.id===targetRecordingId))throw new Error(t("该录制已不在批次中，请刷新后重试。"));
      await onOpenReview?.({...detail,reasonOptions,anomalousReasonOptions,reviewedElsewhere:item.reviewedElsewhere,
        pendingOnly:!preview&&conclusionFilter==="pending",initialRecordingId:targetRecordingId,readOnly:preview},canOpen);
    };
    pendingTaskIds.current.add(item.id);++listGeneration.current;setLoading(false);
    setPendingTasks(previous=>({...previous,[item.id]:action}));
    setTaskFeedback(previous=>{const next={...previous};delete next[item.id];return next;});
    try{
      if(action==="verify"){await verifyTaskResult(item,original as "claim"|"release",current,feedback,open);return;}
      if(action==="open"||action==="preview"){
        const detail=item.recordings.length?item:await loadBatch(item);
        await open(detail);return;
      }
      const result=await changeOutboundBatch(item,action,undefined,undefined,undefined,protocol);
      if(!current())return;
      updateBatch(result.batch);feedback(action==="claim"?"已领取，可打开审核。":"已释放批次。");
      if(action==="claim"){if(result.batch.claim)onBatchClaimed?.(item.id);await open(result.batch);}
    }catch(cause){
      if(!current())return;
      if((action==="claim"||action==="release")&&outboundResultUncertain(cause)){
        setUnconfirmed(previous=>({...previous,[item.id]:action}));
        await verifyTaskResult(item,action,current,feedback,open);
      }else if(String(cause).includes("PREVIEW_READ_ONLY")){
        setBrowsingOnly(true);
      }else feedback(outboundError(cause,action==="preview"?"open":action),true);
    }
    finally{if(current()){pendingTaskIds.current.delete(item.id);setPendingTasks(previous=>{const next={...previous};delete next[item.id];return next;});}}
  }
  async function verifyTaskResult(item:OutboundBatch,action:"claim"|"release",current:()=>boolean,feedback:(message:string,error?:boolean)=>void,open:(batch:OutboundBatch)=>Promise<void>){
    feedback("提交结果尚未确认，正在核对当前批次…");setPendingTasks(previous=>({...previous,[item.id]:"verify"}));
    let fresh:OutboundBatch|undefined;
    try{fresh=(await listOutboundBatches(item.id,protocol)).batches.find(value=>value.id===item.id);if(!fresh)throw new Error("OUTBOUND_BATCH_NOT_FOUND");}
    catch(cause){feedback("批次操作结果尚未确认，请点击“核对结果”后再操作。"+outboundError(cause),true);return;}
    if(!current())return;
    updateBatch(fresh);setUnconfirmed(previous=>{const next={...previous};delete next[item.id];return next;});
    if(action==="claim"&&fresh.claim)onBatchClaimed?.(item.id);
    if(action==="claim"&&fresh.claim===currentUser.username){
      feedback("已核对：批次已由你领取。");
      try{await open(fresh);}catch(cause){feedback("批次已领取，打开审核失败。"+outboundError(cause),true);}
    }else if(action==="release"&&!fresh.claim)feedback("已核对：批次已释放。");
    else if(action==="release"&&fresh.claim===currentUser.username)feedback("已核对：批次仍由你领取，可重试释放。",true);
    else feedback(fresh.claim?"已核对：批次当前由其他审核员领取，请刷新查看。":"已核对：批次尚未领取，可以重新领取。",true);
  }
  async function saveReason(reason:string,remove:boolean,category:"invalid"|"anomalous"){
    if(busyRef.current)throw new Error("正在保存，请稍后重试。");
    busyRef.current=true;setBusy(true);setPendingOperation("reason");
    try{
      const result=await saveOutboundReasonOption(reason,category,remove);
      if(category==="anomalous")setAnomalousReasonOptions(result.reasonOptions);else setReasonOptions(result.reasonOptions);
    }finally{busyRef.current=false;setBusy(false);setPendingOperation(null);}
  }

  const recordingList=batch?<RecordingList recordings={visibleRecordings} selectedId={recording?.id??""} disabled={busy||clipBusy||workspaceBusy} onSelect={setRecordingId}/>:null;
  const selectedCompany=companies.some(company=>company.id===companyId)?companyId:"";
  const filteredBatches=useMemo(()=>selectedCompany?batches.filter(item=>item.customerId===selectedCompany):batches,[batches,selectedCompany]);
  const showDateRange=uploadDateProgress!==undefined&&dateRangeEnabled;
  const hasDateBounds=showDateRange&&Boolean(startDate||endDate);
  const invalidDateRange=showDateRange&&Boolean(startDate&&endDate&&startDate>endDate);
  const matchesUploadDate=useCallback((date: string | null | undefined)=>!hasDateBounds||
    Boolean(date&&(!startDate||date>=startDate)&&(!endDate||date<=endDate)),[hasDateBounds,startDate,endDate]);
  const datedBatches=useMemo(()=>hasDateBounds?filteredBatches.filter(item=>matchesUploadDate(item.uploadDate)):filteredBatches,
    [filteredBatches,hasDateBounds,matchesUploadDate]);
  const dailyProgress=useMemo(()=>{
    const days=new Map<string | null, OutboundProgress>();
    for(const row of uploadDateProgress??[]){
      if((selectedCompany&&row.companyId!==selectedCompany)||!matchesUploadDate(row.uploadDate))continue;
      days.set(row.uploadDate,addOutboundProgress(days.get(row.uploadDate)??emptyOutboundProgress,row));
    }
    return [...days].sort(([a],[b])=>(b??"").localeCompare(a??""));
  },[uploadDateProgress,selectedCompany,matchesUploadDate]);
  const companyComparison=useMemo(()=>{
    const countsByCompany=new Map<string | null, OutboundProgress>();
    if(uploadDateProgress){
      for(const row of uploadDateProgress){
        if(matchesUploadDate(row.uploadDate))countsByCompany.set(row.companyId,addOutboundProgress(countsByCompany.get(row.companyId)??emptyOutboundProgress,row));
      }
    }else{
      for(const [id,counts] of Object.entries(companyProgress))countsByCompany.set(id,counts);
    }
    const names=new Map(companies.map(company=>[company.id,company.name]));
    return Array.from(countsByCompany,([id,counts])=>({id,name:id ? names.get(id)??id : "",counts})).filter(row=>row.counts.total>0)
      .sort((a,b)=>b.counts.total-a.counts.total||a.name.localeCompare(b.name,localeTag()));
  },[companies,companyProgress,uploadDateProgress,matchesUploadDate]);
  const dateTotals=useMemo(()=>dailyProgress.reduce((sum,[,counts])=>addOutboundProgress(sum,counts),emptyOutboundProgress),[dailyProgress]);
  const conclusionBatches=useMemo(()=>conclusionFilter?datedBatches.filter(item=>batchConclusionCount(item,conclusionFilter)>0):datedBatches,[datedBatches,conclusionFilter]);
  const reasonCategory=conclusionFilter==="invalid"||conclusionFilter==="anomalous"?conclusionFilter:null;
  const baseFolders=useMemo(()=>groupOutboundTasks(conclusionBatches,companies,
    item=>conclusionFilter?batchConclusionCount(item,conclusionFilter):item.total),[conclusionBatches,companies,conclusionFilter]);
  const openBatches=useMemo(()=>baseFolders.flatMap(company=>{
    if(!folderOpen(company.key,baseFolders.length===1))return [];
    return company.dates.flatMap(folder=>folderOpen(folder.key,company.dates.length===1)
      ?folder.batches.filter(item=>folderOpen(`batch:${item.id}`)):[]);
  }),[baseFolders,folderOpen]);
  const {details,retry,loadBatch}=useOutboundBatchDetails(reasonCategory?conclusionBatches:openBatches,view==="tasks",protocol);
  const reasonStats=useMemo(()=>reasonCategory?outboundConclusionReasons(conclusionBatches,details,reasonCategory):null,[conclusionBatches,details,reasonCategory]);
  const reasonCounts=reasonCategory&&reasonFilter
    ? new Map(conclusionBatches.map(item=>[item.id,batchReasonCount(item,details[item.id],reasonCategory,reasonFilter)]))
    : null;
  const visibleBatches=reasonCounts ? conclusionBatches.filter(item=>reasonCounts.get(item.id)!==0) : conclusionBatches;
  const visibleFolders=reasonCounts ? groupOutboundTasks(visibleBatches,companies,item=>reasonCounts.get(item.id)??null) : baseFolders;
  const visibleProgress=hasDateBounds?dateTotals:selectedCompany?companyProgress[selectedCompany]??emptyOutboundProgress:progress;
  const pendingNotices=(newBatchNotices??[]).filter(row=>!batches.some(batch=>batch.id===row.id&&batch.claim));
  if(view==="tasks")return <section className="outbound-review outbound-queue" aria-label={t("外发审核任务")}>
    <div className="outbound-toolbar"><strong>{t("外发审核")}</strong><span>{lastUpdated ? t("自动同步 · {0}", [tr(new Date(lastUpdated).toLocaleTimeString(localeTag(),{hour12:false}))]) : t("按交付批次领取任务")}</span><button className="button button-secondary" type="button" aria-label={t("刷新外发批次")} disabled={loading||Object.keys(pendingTasks).length>0||workspaceBusy} onClick={()=>void load()}><RefreshCw size={16}/></button></div>
    <div className="outbound-queue-overview">
      {invalidDateRange ? <span className="outbound-progress-status" role="alert">{t("起始日期不能晚于结束日期。")}</span> : visibleProgress ? <QueueProgress progress={visibleProgress}/> : <span className="outbound-progress-status">{lastUpdated||error ? t("总进度暂不可用") : t("正在读取交付批次…")}</span>}
      <div className="outbound-queue-filters">
      {companies.length>0&&<label className="outbound-company-filter">{t("供应商")}<select value={selectedCompany} onChange={event=>{
        const id=event.target.value;setCompanyId(id);setReasonFilter("");openIntent.current++;
        try{sessionStorage.setItem(companyPreference,id);}catch{/* The current filter still applies. */}
      }}><option value="">{t("全部公司")}</option>{companies.map(company=><option key={company.id} value={company.id}>{company.name}</option>)}</select></label>}
      <label className="outbound-company-filter">{t("上传日期")}
        <select value={uploadDateProgress===undefined?"all":dateRangeEnabled?"range":"all"}
          disabled={uploadDateProgress===undefined} onChange={event=>changeDateRange({...dateRange,enabled:event.target.value==="range"})}>
          <option value="all">{t("全部日期")}</option>
          <option value="range">{t("自选日期范围")}</option>
        </select>
      </label>
      <OutboundConclusionFilter value={conclusionFilter} onChange={value=>{setConclusionFilter(value);setReasonFilter("");setExpandedFolders({});}}/>
      {reasonStats && <label className="outbound-company-filter outbound-reason-filter">
        {t("原因")}
        <select value={reasonFilter} onChange={event=>setReasonFilter(event.currentTarget.value)} disabled={!reasonStats.reasons.length&&!reasonFilter}>
          <option value="">{t("全部原因")}</option>
          {reasonFilter&&!reasonStats.reasons.some(item=>item.reason===reasonFilter)&&<option value={reasonFilter}>{tr(reasonFilter)}</option>}
          {reasonStats.reasons.map(({reason,count})=><option key={reason} value={reason}>
            {t("{0} · {1} 条 · {2}",[tr(reason),count,(count/reasonStats.total).toLocaleString(localeTag(),{style:"percent",maximumFractionDigits:1})])}
          </option>)}
        </select>
      </label>}
      </div>
      {uploadDateProgress===undefined&&Boolean(lastUpdated)&&<span className="outbound-upload-date-unavailable" role="status">{t("交付平台暂未提供上传日期")}</span>}
      {showDateRange&&<div className="outbound-upload-date-range">
        <label className="outbound-company-filter">{t("起始日期")}<input type="date" value={startDate} aria-invalid={invalidDateRange} onChange={event=>changeDateRange({...dateRange,startDate:event.target.value})}/></label>
        <label className="outbound-company-filter">{t("结束日期")}<input type="date" value={endDate} aria-invalid={invalidDateRange} onChange={event=>changeDateRange({...dateRange,endDate:event.target.value})}/></label>
      </div>}
      {!invalidDateRange&&<div className="outbound-quality-comparisons">
        {uploadDateProgress!==undefined&&<OutboundUploadDateProgressTable days={dailyProgress}
          onSelect={date=>changeDateRange({startDate:date,endDate:date,enabled:true})}/>}
        {(uploadDateProgress!==undefined||companyComparison.length>0)&&<OutboundCompanyProgressTable companies={companyComparison}/>}
      </div>}
    </div>
    {tr(error&&<div className="outbound-error" role="alert">{tr(error)}</div>)}
    {tr(notice&&<div className="outbound-notice" role="status">{tr(notice)}</div>)}
    {!!pendingNotices.length&&<section className="outbound-new-queue-actions" aria-label={t("新批次待领取")}>
      <div className="outbound-new-queue-heading">
        <Inbox size={16} aria-hidden="true"/>
        <h3>{t("新批次待领取")}</h3>
        <span className="outbound-new-queue-count">{pendingNotices.length}</span>
      </div>
      <ul>{pendingNotices.map(row=>{
        const item=batches.find(batch=>batch.id===row.id);
        const company=item?companies.find(company=>company.id===item.customerId)?.name||row.company:row.company;
        const date=item?.uploadDate??row.uploadDate;
        return <li key={row.source}><button className="outbound-new-queue-row" type="button" disabled={!item}
          onClick={()=>{
            if(!item)return;
            if(locatedBatch===item.id){
              focusedBatchElement.current?.scrollIntoView({block:"nearest"});
              focusedBatchElement.current?.querySelector<HTMLButtonElement>(".outbound-folder-toggle")?.focus({preventScroll:true});
            }else locateBatch(item);
          }}>
          <span className="outbound-new-queue-copy">
            <strong>{item?.name??row.name??t("正在读取交付批次…")}</strong>
            <span>{company||t("公司未知")} · {date||t("上传日期未知")}</span>
          </span>
          <span className="outbound-new-queue-records">{t("{0} 条",[row.total])}</span>
          <span className="outbound-new-queue-jump">{t("定位批次")}<ChevronRight size={15} aria-hidden="true"/></span>
        </button></li>;
      })}</ul>
    </section>}
    {invalidDateRange ? null : loading&&!batches.length ? <div className="outbound-empty">{t("正在读取交付批次…")}</div> : !filteredBatches.length ? <div className="outbound-empty">{error&&!batches.length ? t("批次读取失败，将自动重试，也可点击刷新。") : t("暂无可审核批次")}</div> :
      !visibleBatches.length ? <div className="outbound-empty">{t("没有符合筛选条件的录制")}</div> :
      <OutboundTaskDirectory folders={visibleFolders} isOpen={folderOpen} onToggle={toggleFolder} renderBatch={item=>{
        const pending = pendingTasks[item.id];
        const disabled = Boolean(pending) || workspaceBusy;
        const complete = !unconfirmed[item.id] && isComplete(item);
        const feedback = taskFeedback[item.id];
        const folderKey = `batch:${item.id}`;
        const open = folderOpen(folderKey);
        const preview = browsingOnly||item.claim!==currentUser.username;
        const claimantName = item.claimDisplayName?.trim() || (item.claim === currentUser.username ? currentUser.displayName : "");
        const isNew=!item.claim&&newBatchNotices?.some(row=>row.id===item.id);
        return <article className={`outbound-batch-card${locatedBatch===item.id?" outbound-batch-located":""}`}
          ref={locatedBatch===item.id?focusedBatchElement:undefined} key={item.id} aria-busy={Boolean(pending)}>
          <div className="outbound-directory-row outbound-directory-batch">
            <div className="outbound-task-summary">
              <OutboundFolderButton icon={Layers} label={item.name} open={open} onToggle={()=>toggleFolder(folderKey,!open)}>
                {isNew&&<span className="outbound-new-badge">{t("新批次")}</span>}
                {complete && <BatchComplete />}
              </OutboundFolderButton>
              <div className="outbound-batch-counts">
                <strong>{t("已审")} {item.reviewed}/{item.total}</strong>
                <span>{t("有效")} {item.valid}</span>
                <span>{t("无效")} {item.invalid}</span>
                <span>{t("异常")} {item.anomalous??0}</span>
                {item.rate!==null && <span>{t("合格率")} {Math.round(item.rate*100)}%</span>}
              </div>
            </div>
            <div className="outbound-task-actions">
              <span className="outbound-batch-claim">{item.claim ? t("由 {0} 领取", [`${claimantName || ""}@${item.claim}`]) : t("未领取")}</span>
              {browsingOnly ? (!open&&<button type="button" className="button button-secondary" onClick={()=>toggleFolder(folderKey,true)}>{t("查看批次")}</button>) :
                unconfirmed[item.id] ? <button className="button button-secondary" disabled={disabled} onClick={()=>void taskAction(item,"verify")}>{pending==="verify" && <LoaderCircle size={16} className="spin"/>}{t("核对结果")}</button> :
                item.claim===currentUser.username ? <>
                  <button className="button button-secondary" disabled={disabled} onClick={()=>void taskAction(item,"release")}>{pending==="release" && <LoaderCircle size={16} className="spin"/>}{t("释放批次")}</button>
                  <button className="button button-primary" aria-label={t("打开审核")} disabled={disabled||!onOpenReview||(!item.total&&!item.recoverableExclusionCount)} onClick={()=>void taskAction(item,"open")}>{pending==="open" && <LoaderCircle size={16} className="spin"/>}{t(pending==="open"?"正在打开审核…":"打开审核")}</button>
                </> : !item.claim && <button className="button button-primary" aria-label={t("领取并打开")} disabled={disabled||!onOpenReview||(!item.total&&!item.recoverableExclusionCount)} onClick={()=>void taskAction(item,"claim")}>{pending==="claim" && <LoaderCircle size={16} className="spin"/>}{t(pending==="claim"?"正在领取…":"领取并打开")}</button>}
            </div>
            {feedback && <p className={feedback.error ? "outbound-task-error" : "outbound-task-feedback"} role={feedback.error ? "alert" : "status"}>{tr(feedback.message)}</p>}
          </div>
          {open && <OutboundBatchConclusions batch={item} filter={conclusionFilter} reason={reasonFilter} details={details[item.id]}
            retry={()=>retry(item.id)} readOnly={preview}
            onOpen={(browsingOnly||!unconfirmed[item.id])&&onOpenReview&&!disabled?id=>void taskAction(item,preview?"preview":"open",id):undefined}/>}
        </article>;
      }}/>}
  </section>;
  return <section className="outbound-review is-workspace" aria-label={t("外发审核工作区")}>
    <div className="outbound-toolbar"><strong><Film size={17}/>{t("外发审核")}</strong><div className="outbound-progress"><span>{t("已审") + " "}<b>{batch?.reviewed ?? 0}</b> / {batch?.total ?? 0}</span><progress aria-label={t("批次审核进度")} max={batch?.total||1} value={batch?.reviewed??0}/><span>{t("有效") + " "}{batch?.valid ?? 0}{" " + t("· 无效") + " "}{batch?.invalid ?? 0}{" · " + t("异常") + " "}{batch?.anomalous??0}</span></div><button className="button button-secondary" type="button" aria-label={t("刷新外发批次")} title={t("刷新外发批次")} disabled={loading||busy||clipBusy||workspaceBusy} onClick={()=>void load()}>{loading ? <LoaderCircle size={16} className="spin"/> : <RefreshCw size={16}/>}</button></div>
    {clipBusy&&<TrimSaveStatus/>}
    {tr(error&&<div className="outbound-error outbound-error-summary" role="alert">{tr(error)}</div>)}{tr(notice&&<div className="outbound-notice" role="status">{tr(notice)}</div>)}
    {loading&&!batches.length ? <div className="outbound-empty"><LoaderCircle size={18} className="spin"/>{t("正在读取交付批次…")}</div> : !batches.length ? <div className="outbound-empty">{error ? t("批次读取失败，将自动重试，也可点击刷新。") : t("暂无可审核的星矩公司批次")}</div> : <div className="outbound-layout">
      <aside className="outbound-recording-sidebar"><header><strong>{t("录制列表")}</strong><span>{visibleRecordings.length}{" " + t("条")}</span></header><PendingFilter enabled={pendingOnly} disabled={busy||clipBusy||workspaceBusy} onToggle={()=>setPendingOnly(value=>!value)}/>{recordingList}<button className="button button-secondary" disabled={busy||clipBusy||workspaceBusy} onClick={onReturnToLocalReview}><ArrowLeft size={15}/>{t("返回本地任务审核")}</button></aside>
      {batch&&<div className="outbound-detail">
        <header><div><div className="outbound-task-title"><h3>{batch.name}</h3>{!workspaceUnconfirmed && isComplete(batch) && <BatchComplete />}</div><p>{t("合格率") + " "}{batch.rate===null ? t("待统计") : t("{0}%", [Math.round(batch.rate*100)])} · {batch.reviewed}/{batch.total}{" " + t("条")}</p></div>
          <div className="outbound-batch-actions">
            {isOwner&&Boolean(batch.recoverableExclusions?.length)&&<button className="button button-secondary" type="button"
              disabled={!canChangeBatch} onClick={()=>{setError("");setShowExcluded(true);}}>{t("已排除录制（{0}）",[batch.recoverableExclusions?.length??0])}</button>}
            {readOnly ? <span className="outbound-recording-status">{t("只读预览")}</span> : isOwner ? <button className="button button-secondary" type="button" disabled={busy||clipBusy||workspaceBusy||workspaceUnconfirmed} onClick={()=>void act("release")} title={t("释放后其他审核员可领取")}>{pendingOperation==="release"&&<LoaderCircle size={16} className="spin"/>}{t(pendingOperation==="release"?"正在释放批次…":"释放批次")}</button> : (!batch.claim || !isComplete(batch) || workspaceUnconfirmed) && <button className="button button-primary" type="button" disabled={busy||workspaceBusy||workspaceUnconfirmed||Boolean(batch.claim)} onClick={()=>void act("claim")}>{pendingOperation==="claim" ? <LoaderCircle size={16} className="spin"/> : null}{t(pendingOperation==="claim"?"正在领取批次…":batch.claim ? "审核员处理中" : "领取批次")}</button>}
          </div>
        </header>
        {pendingOnly&&!visibleRecordings.length ? <div className="outbound-empty">{t("当前批次没有未审核数据")}</div> : batch.recordings.length>0 ? <>

          {recording&&<section className="outbound-player" aria-label={t("原始视频审核")}>
            <div className="outbound-player-heading"><div className="outbound-player-identity"><strong>{recording.name}</strong><span>{t("{0}/{1} 路源视频", [partVideos.length, grouped.cameraCount])}{sourceParts.length>1 ? t(" · 第 {0} 段，共 {1} 段", [partNumber(partIndex), sourceParts.length]) : ""}</span></div>
              <div className="outbound-media-actions">
              {isOwner&&recording.pendingTrimOperation&&<button className="button button-secondary" type="button" onClick={()=>void resumeTrim()} disabled={!canChangeBatch}>{t(clipBusy?"正在剪切并更新原始归档…":"继续保存剪切")}</button>}
              {isOwner&&!recording.pendingTrimOperation&&<button className="button button-secondary outbound-cut-button" type="button"
                aria-expanded={clipIntent} disabled={clipBusy||(!clipIntent&&!canOpenClip)} onClick={toggleClip}>
                <Scissors size={16}/>{t("视频剪切")}
              </button>}
              {playbackStalled&&canPlay&&<button className="button button-secondary" type="button" disabled={opening||busy||clipBusy||workspaceBusy||suspended} onClick={reconnectVideos}><RefreshCw size={16}/>{t("重连视频")}</button>}
              {canPlay&&(!videoState||hasVideoFailures)&&<button className="button button-secondary" type="button" disabled={opening||busy||clipBusy||workspaceBusy||suspended||!recording.videos.length} onClick={()=>void (videoState?retryFailedVideos():openVideos(partIndex,position))}>{opening ? <LoaderCircle size={16} className="spin"/> : <Play size={16}/>}{!videoState?t("打开原始视频"):t("重试失败视频")}</button>}
              </div>
            </div>
            {excludedParts.length>0&&<p className="outbound-playback-status" role="status">{t("已排除片段 {0}",[excludedParts.map(part=>sourceParts.indexOf(part)+1).join(t("、"))])}</p>}
            {clipIntent&&!activeClip&&<p role="status">{t(hasProbeFailures||hasVideoFailures
              ? "部分视频时长尚未读到，重试后可剪切整条录制。先前可读的片段仍可继续播放。"
              : "正在读取整条录制时长（{0}/{1} 段）", [timeline.spans.filter(span=>span.known).length,grouped.parts.length])}</p>}
            {playbackStalled&&<p className="outbound-error" role="status">{t("视频缓冲超时，播放已暂停。")}</p>}
            {(missingSource||hasVideoFailures||hasProbeFailures)&&<div className="outbound-issue-panel">
              {missingSource&&<div className="outbound-source-issues" role="alert">
                <strong>{t("交付清单缺少视频")}</strong>
                {missingSequence&&<span>{t("分段序号不连续，缺失区间的时长未知。")}</span>}
                {missingByPart.map((cameras,index)=>cameras.length>0&&<button type="button" key={index} disabled={busy||workspaceBusy||suspended} aria-current={index===partIndex?"true":undefined} onClick={()=>void openVideos(index)}>{t("第 {0} 段缺少：{1}", [partNumber(index),cameras.map(camera=>tr(cameraName(camera))).join(t("、"))])}</button>)}
              </div>}
              {hasVideoFailures&&<div className="outbound-source-issues" role="alert">
                <strong>{t("以下视频读取失败，请重试或查看对应位置：")}</strong>
                {grouped.parts.map((files,index)=>files.some(file=>sourceFailures[file.segment])&&<button type="button" key={index} disabled={busy||workspaceBusy||suspended} aria-current={index===partIndex?"true":undefined} onClick={()=>void openVideos(index)}>{t("查看第 {0} 段",[partNumber(index)])}</button>)}
                {videoState?.recordingId===recording.id&&Object.entries(videoState.failed).map(([segment,message])=><span key={segment} className="outbound-failure-detail">{localizedVideoFailure(message)}</span>)}
              </div>}
              {hasProbeFailures&&<div className="outbound-source-issues" role="status">
                <strong>{t("后台未能确认分段时长")}</strong>
                {canPlay&&!hasVideoFailures&&<button type="button" disabled={opening||busy||clipBusy||workspaceBusy||suspended} onClick={()=>void retryFailedVideos()}><RefreshCw size={13}/>{t("重试读取时长")}</button>}
                {grouped.parts.map((files,index)=>{
                  const issues=files.filter(file=>probeFailures[file.segment]);
                  if(!issues.length)return null;
                  const missingIndex=issues.every(file=>probeFailures[file.segment]===outboundError("OUTBOUND_MEDIA_INDEX_MISSING"));
                  const cameras=issues.map(file=>tr(cameraName(file.camera))).join(t("、"));
                  return <button type="button" key={index} disabled={busy||workspaceBusy||suspended}
                    title={issues.map(file=>t("{0}：{1}",[tr(cameraName(file.camera)),tr(probeFailures[file.segment])])).join("；")}
                    onClick={()=>void openVideos(index)}>{missingIndex ? t("第 {0} 段未读到 MP4 播放索引：{1}",[partNumber(index),cameras]) : t("第 {0} 段时长未确认：{1}",[partNumber(index),cameras])}</button>;
                })}
              </div>}
            </div>}
            <div className={`outbound-video-grid cameras-${grouped.cameraCount}`} style={{"--outbound-camera-columns":`minmax(0,3.2fr) repeat(${Math.ceil((grouped.cameraCount-1)/2)},minmax(0,1fr))`} as CSSProperties}>{grouped.cameras.map((camera,cameraIndex)=>{
              const video=partVideos.find(item=>item.camera===camera);
              const primary=camera===grouped.primaryCamera;
              const state=videoState?.recordingId===recording.id&&videoState.part===partIndex?videoState:null;
              const ready=Boolean(video&&state?.ready.includes(video.segment));
              const nextVideo=preparedPlayback&&grouped.parts[preparedPlayback.part]?.find(item=>item.camera===camera);
              const warmUrl=nextVideo&&preparedPlayback?.urls[nextVideo.segment];
              const failure=video&&(state?.failed[video.segment]||sourceFailures[video.segment]);
              const missingParts=missingByPart.flatMap((cameras,index)=>index!==partIndex&&cameras.includes(camera)?[partNumber(index)]:[]);
              const failedParts=grouped.parts.flatMap((files,index)=>index!==partIndex&&files.some(file=>file.camera===camera&&sourceFailures[file.segment])?[partNumber(index)]:[]);
              const otherIssues=[missingParts.length?t("缺少分段：{0}",[missingParts.join(t("、"))]):"",failedParts.length?t("读取失败分段：{0}",[failedParts.join(t("、"))]):""].filter(Boolean).join(" · ");
              return <article className={`outbound-video-item${!video?" is-missing":""}${failure?" is-failed":""}${primary?` is-primary${primaryFilled?" is-filled":""}`:""}`} data-outbound-camera={camera} key={`${recording.id}:${camera}`}>
              <header><strong><Video size={13}/>{tr(cameraName(camera))}</strong><span>{!video ? t("源文件缺失") : failure ? t("读取失败") : ready ? t("已就绪") : t("加载中")}</span>{primary&&<button type="button" className="outbound-fit" aria-label={primaryFilled ? t("主相机显示完整画面") : t("主相机铺满画面")} title={primaryFilled ? t("当前铺满显示，边缘可能裁切；切换为完整画面") : t("当前显示完整画面；切换为铺满显示")} onClick={()=>setPrimaryFilled(value=>!value)}>{primaryFilled ? t("完整画面") : t("铺满画面")}</button>}<button type="button" className="outbound-expand" title={fullscreenCamera===camera ? t("退出全屏") : t("放大视频")} aria-label={fullscreenCamera===camera ? t("退出{0}全屏", [tr(cameraName(camera))]) : t("放大{0}", [tr(cameraName(camera))])} disabled={!video||!state?.urls[video.segment]} onClick={event=>{const item=event.currentTarget.closest("article");const change=document.fullscreenElement===item?document.exitFullscreen():item?.requestFullscreen();void change?.catch(()=>setError("无法切换全屏，请重试。"));}}>{fullscreenCamera===camera ? <Minimize size={14}/> : <Expand size={14}/>}</button></header>
              <div className="outbound-video-stage">{[
                <ReviewVideo key={state?.bank??"playing"} segment={video?.segment??-cameraIndex-1} onAttach={attachPlayer} src={video?state?.urls[video.segment]:undefined} aria-label={tr(cameraName(camera))} playsInline muted={!primary||muted} preload="auto" onCanPlay={()=>{if(video)markReady(video.segment);}} onLoadedMetadata={event=>{
                  if(!video)return;
                  const player=event.currentTarget;
                  const pending=pendingStart.current;
                  const target=retryPositions.current.get(video.segment)??(pending?.part===partIndex?pending.position:undefined);
                  if(target!==undefined&&target>0)player.currentTime=Math.min(target,player.duration);
                  retryPositions.current.delete(video.segment);
                  rememberDuration(video.segment,player.duration);updateClock();
                }} onError={event=>{if(video&&state?.urls[video.segment])mediaFailed(video.segment,video.label,event.currentTarget);}}/>,
                warmUrl&&nextVideo&&preparedPlayback&&<ReviewVideo key={preparedPlayback.bank} segment={nextVideo.segment} src={warmUrl}
                  onAttach={attachPrepared} className="outbound-warm-video" aria-hidden="true" playsInline muted preload="auto"
                  onLoadedMetadata={event=>{const player=event.currentTarget;player.currentTime=Math.min(preparedPlayback.position,player.duration);}}
                  onCanPlay={primary&&nearSeam ? event=>primePrepared(event.currentTarget,preparedPlayback) : undefined}/>,
              ]}{(!ready||failure)&&<div className="outbound-video-loading">{!video ? <span>{t("此相机没有本段源文件")}</span> : failure ? <span>{localizedVideoFailure(failure)}</span> : <><LoaderCircle size={20} className="spin"/><span>{state?.urls[video.segment] ? t("正在缓冲") : t("正在连接")}</span></>}</div>}{video&&ready&&!failure&&otherIssues&&<div className="outbound-camera-issue" title={otherIssues}>{otherIssues}</div>}</div>
            </article>;})}</div>
            <div className={activeClip ? "outbound-transport outbound-transport-clipping" : "outbound-transport"} aria-label={t("回放控制")}>
              <button className="button outbound-play-button" type="button" aria-label={playing||transitionIntent ? t("暂停") : t("全局播放")}
                disabled={(!playbackReady&&!transitionIntent)||busy||clipBusy||workspaceBusy||suspended} onClick={togglePlayback}>
                {playing||transitionIntent ? <Pause size={18}/> : <Play size={18}/>}
              </button>
              {!activeClip&&<span className="outbound-time">{tr(formatTime(seekPosition))}<span> / {seekDuration ? tr(formatTime(seekDuration)) : t("时长待确认")}{!fullDuration&&partDuration>0&&t(" · 本段")}</span></span>}
              {activeClip&&isOwner
                ? <OutboundClipEditor key={`${batch.id}:${recording.id}:${batch.version}`}
                    datasetId={batch.id} recordingId={recording.id} version={batch.version}
                    sourceRevision={recording.sourceRevision??""}
                    initialDescription={recording.trimDescription} canSave={Boolean(batch.supportsSourceTrim)} timelineReady={timeline.complete}
                    onSaved={finishTrim}
                    position={clipPosition} duration={activeClip.duration} ranges={activeClip.ranges}
                    shortened={activeClip.shortened}
                    onEdit={ranges=>setClip(previous=>previous?{...previous,ranges}:previous)}
                    spans={activeClip.spans} pendingSpans={activeClip.spans.filter(span=>span.duration<=0).length} totalSpans={activeClip.spans.length} pause={pauseForClip}
                    seek={seekClip} onScrubbing={setScrubbing}
                    disabled={busy||workspaceBusy||suspended||workspaceUnconfirmed} onBusy={setClipBusy}/>
                : <ReviewSeekBar key={recording.id} position={seekPosition}
                    duration={seekDuration} disabled={!seekDuration||suspended||busy||clipBusy||workspaceBusy}
                    onScrubStart={()=>{
                      setScrubbing(true);
                      pauseBackgroundCache();
                      const resume=playing||transitionIntent;
                      if(resume)playback.current?.pause();
                      return resume;
                    }}
                    onScrubCancel={resume=>{setScrubbing(false);if(resume&&!suspended)playback.current?.play();}}
                    onSeek={(value,resume)=>{setScrubbing(false);seek(value,resume);}}/>}
              {nativePlayback&&cacheStatus&&<button className="button button-secondary outbound-cache-clear" type="button"
                title={t("清理外发视频缓存")} onClick={()=>void outboundCacheStatus(true).then(setCacheStatus).catch(()=>{
                  setCacheStatus({...cacheStatus,cleanupFailed:true});
                })}>
                {cacheStatus.cleanupFailed ? t("缓存清理失败，点击重试") : cacheStatus.limited ? t("缓存空间不足，点击清理") : t("清理缓存")}
              </button>}
              <span className="outbound-playback-status" role="status">
                {buffering ? <><LoaderCircle size={13} className="spin"/>{t("正在缓冲")}</>
                  : opening ? t("已就绪 {0}/{1}", [videoState?.ready.length ?? 0, partVideos.length])
                  : !timeline.complete&&!hasProbeFailures&&!hasVideoFailures ? t("正在读取总时长")
                  : playbackReady ? t("同步回放") : t("等待视频")}
              </span>
              <button className="icon-button" type="button" title={muted ? t("开启主相机声音") : t("静音")}
                aria-label={muted ? t("开启主相机声音") : t("静音")} onClick={()=>setMuted(value=>!value)}>
                {muted ? <VolumeX size={16}/> : <Volume2 size={16}/>}
              </button>
              <select aria-label={t("播放速度")} value={speed} onChange={event=>{const rate=Number(event.target.value);setSpeed(rate);playback.current?.setSpeed(rate);}}>
                {[.25,.5,.75,1,1.25,1.5,1.75,2,2.5,3,4,6,8].map(rate=><option key={rate} value={rate}>{rate}×</option>)}
              </select>
              <label className="browse-control" title={t("4×及以上生效：保留原画质，抽帧无声浏览；暂停后可逐帧检查。")}>
                <input type="checkbox" checked={highSpeedBrowsing} disabled={busy||workspaceBusy||suspended}
                  onChange={event=>{setHighSpeedBrowsing(event.target.checked);playback.current?.setBrowsing(event.target.checked);}}/>{t("高速浏览")}
              </label>
            </div>
            <div className="outbound-decision">{readOnly ? <OutboundPreviewStatus batch={batch} recording={recording} reviewedElsewhere={reviewedElsewhere?.includes(recording.id)}/> : <><span>{recording.decision ? t("已由 {0} 于 {1} 判为{2}{3}", [recording.decision.actor, tr(new Date(recording.decision.at).toLocaleString(localeTag(),{hour12:false})), recording.decision.value==="valid" ? t("有效") : recording.decision.value==="anomalous" ? t("异常") : t("无效"), recording.decision.reason ? t(" · {0}", [reasonLabel(recording.decision.reason)]) : ""]) +" "+t("可重新选择结论或修改原因，保存后更新统计。") : t(reviewHint)}</span>
              <button className="button button-primary outbound-valid-button" type="button" disabled={!canDecide||!canMarkValid||recording.decision?.value==="valid"} aria-pressed={recording.decision?.value==="valid"} title={recording.decision ? t("将当前结论修改为有效") : undefined} onClick={()=>void act("decide","valid")}>{pendingOperation==="decide" ? <LoaderCircle size={16} className="spin"/> : <CheckCircle2 size={16} />}{t("有效数据")}</button>
              <button className="button button-secondary outbound-anomalous-button" type="button" title={batch.decisionValues?.includes("anomalous") ? t("本条录制同时包含有效与无效内容") : t("交付服务尚不支持异常结论，请联系管理员更新服务")} disabled={!canDecide||!batch.decisionValues?.includes("anomalous")} aria-pressed={recording.decision?.value==="anomalous"} onClick={()=>chooseReason("anomalous")}><AlertTriangle size={16}/>{t("异常数据")}</button>
              <button className="button button-secondary outbound-invalid-button" type="button" disabled={!canDecide} aria-pressed={recording.decision?.value==="invalid"} onClick={()=>chooseReason("invalid")}><XCircle size={16}/>{t("无效数据")}</button>
              {batch.supportsDamageExclusion&&<button className="button button-secondary" type="button" disabled={!canDecide||cutInAnotherBatch}
                title={t(cutInAnotherBatch?"请在最初排除片段的批次中修改选择。":batch.supportsSegmentExclusion?"选择要排除或恢复的片段":"从审核队列和交付平台统计中移除本条录制")}
                onClick={()=>{setError("");setDamageTarget({batchId:batch.id,recordingId:recording.id,version:batch.version,parts:[...excludedParts]});}}><Film size={16}/>{batch.supportsSegmentExclusion?t("视频损坏"):t("视频损坏，排除本条")}</button>}</>}
            </div>
          </section>}
        </> : <div className="outbound-empty">{t("此批次没有可审核录制")}</div>}
      </div>}
    </div>}
    {showExcluded&&isOwner&&batch?.recoverableExclusions?.length ? <dialog className="text-quality-dialog" aria-labelledby="outbound-restore-title"
      ref={node=>{if(node&&!node.open)node.showModal();}}
      onCancel={event=>{event.preventDefault();setShowExcluded(false);}}>
      <h2 id="outbound-restore-title">{t("已排除录制")}</h2>
      {error&&<p role="alert">{tr(error)}</p>}
      {workspaceUnconfirmed&&<button className="button button-secondary" type="button" disabled={busy} onClick={()=>void checkWorkspaceSubmission()}>{t("核对结果")}</button>}
      <ul>{batch.recoverableExclusions.map(item=><li key={item.id}>
        <span>{item.name}</span>{" "}
        <button className="button button-secondary" type="button" disabled={!canChangeBatch}
          onClick={()=>void act("decide","restore-damaged",undefined,undefined,item.id)}>{t("恢复")}</button>
      </li>)}</ul>
      <footer><button className="button button-secondary" type="button" autoFocus onClick={()=>setShowExcluded(false)}>{t("关闭")}</button></footer>
    </dialog> : null}
    {confirmingDamage&&damageTarget&&<dialog className="text-quality-dialog" aria-labelledby="outbound-damage-title"
      ref={node=>{if(node&&!node.open)node.showModal();}}
      onCancel={event=>{event.preventDefault();if(!busy)setDamageTarget(null);}}>
      <h2 id="outbound-damage-title">{batch?.supportsSegmentExclusion?t("选择损坏片段"):t("视频损坏，排除本条")}</h2>
      <p>{recording?.name}</p>
      {batch?.supportsSegmentExclusion&&sourceParts.length>0 ? <>
        <label><input type="checkbox" checked={wholeRecordingSelected}
          disabled={busy||workspaceUnconfirmed} onChange={event=>setDamageTarget({...damageTarget,parts:event.target.checked?damageParts:[]})}/>
          {t("全选，排除整条")}</label>
        <ul className="outbound-damage-parts">{damageParts.map(part=><li key={part}><label>
          <input type="checkbox" checked={damageTarget.parts.includes(part)} disabled={busy||workspaceUnconfirmed}
            onChange={event=>setDamageTarget({...damageTarget,parts:event.target.checked
              ?[...damageTarget.parts,part].sort((a,b)=>a-b):damageTarget.parts.filter(value=>value!==part)})}/>
          {t("第 {0} 段",[sourceParts.indexOf(part)+1])}
        </label></li>)}</ul>
        <p>{wholeRecordingSelected?t("将此录制从审核队列和交付平台统计中移除？")
          :t("保留 {0} 段，回放和统计使用保留片段。",[damageParts.length-damageTarget.parts.length])}</p>
      </> : <p>{t("将此录制从审核队列和交付平台统计中移除？")}</p>}
      {error&&<p role="alert">{tr(error)}</p>}
      {workspaceUnconfirmed&&<button className="button button-secondary" type="button" disabled={busy} onClick={()=>void checkWorkspaceSubmission()}>{t("核对结果")}</button>}
      <footer>
        <button className="button button-secondary" type="button" autoFocus disabled={busy} onClick={()=>setDamageTarget(null)}>{t("取消")}</button>
        <button className="button button-primary" type="button" disabled={!canDecide||
          (batch?.supportsSegmentExclusion&&sourceParts.length>0&&JSON.stringify(damageTarget.parts)===JSON.stringify(excludedParts))}
          onClick={()=>{
            if(!batch?.supportsSegmentExclusion||wholeRecordingSelected){
              setDamageTarget(null);
              void act("decide","exclude-damaged");
            }else void act("decide","set-damaged-segments",undefined,undefined,undefined,damageTarget.parts);
          }}>{t(batch?.supportsSegmentExclusion&&excludedParts.length>0&&damageTarget.parts.length===0?"恢复全部片段":"确认排除")}</button>
      </footer>
    </dialog>}
    {reasonDialog&&<OutboundReasonDialog key={reasonDialog} category={reasonDialog} owner={reasonPreferenceOwner??currentUser.username} options={(reasonDialog==="anomalous"?anomalousReasonOptions:reasonOptions).filter(reason=>!isOutboundDamageReason(reason))} value={selectedReason} submissionError={error} onVerify={workspaceUnconfirmed?checkWorkspaceSubmission:undefined} onChange={reason=>{setSelectedReason(reason);setError("");}} disabled={busy||workspaceBusy||suspended} submitting={pendingOperation==="decide"} savingReason={pendingOperation==="reason"} revising={Boolean(recording?.decision)} canSubmit={canDecide&&(reasonDialog==="invalid"||Boolean(batch?.decisionValues?.includes("anomalous")))&&!(recording?.decision?.value===reasonDialog&&recording.decision.reason===selectedReason)} onSave={(reason,remove)=>saveReason(reason,remove,reasonDialog)} onClose={()=>setReasonDialog(null)} onSubmit={reasonSource=>void act("decide",reasonDialog,selectedReason,reasonSource)}/>}

  </section>;
}

function formatTime(seconds:number){
  const value=Math.max(0,Math.floor(seconds));
  return `${Math.floor(value/60).toString().padStart(2,"0")}:${(value%60).toString().padStart(2,"0")}`;
}
function cameraName(camera:string){
  const names:Record<string,string>={cam0:"主相机",cam1:"相机 1",cam2:"相机 2",t265_left:"定位相机 · 左",t265_right:"定位相机 · 右",stereo_left:"扩展相机 · 左",stereo_right:"扩展相机 · 右",extension_left:"扩展相机 · 左",extension_right:"扩展相机 · 右"};
  return names[camera]??`相机 ${camera}`;
}

function reasonLabel(reason:string) { return ([...OUTBOUND_INVALID_REASONS,...OUTBOUND_ANOMALOUS_REASONS] as readonly string[]).includes(reason) ? t(reason) : reason; }

function localizedVideoFailure(message:string){
  const colon=message.indexOf("：");
  return colon<0?tr(message):t("{0}：{1}",[message.slice(0,colon),tr(message.slice(colon+1))]);
}
