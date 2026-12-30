import { useEffect, useState } from "react";
import type { QueueOverview } from "../api";
import { currentLang } from "../lib/i18n";
import { hour, hourly } from "../lib/throughput";

const copy = {
  ru: ["Влито", "Готовы к выдаче", "Пишут код", "На проверке", "Ждут ревью", "За 60 мин", "Предыдущие 60 мин", "Неполный час", "Последний замер за час · пропуски — нет данных", "Нет времени вливания", "Данные устарели", "ч"],
  en: ["Merged", "Ready", "Coding", "Testing", "Awaiting review", "Last 60 min", "Previous 60 min", "Partial hour", "Last sample each hour · gaps mean no data", "Missing merge time", "Stale data", "h"],
  zh: ["已合并", "可分配", "编码中", "测试中", "待审查", "过去60分钟", "此前60分钟", "当前小时未结束", "每小时最后一次采样 · 空白表示无数据", "无合并时间", "数据已过期", "小时"]
};
type Samples = Record<string,(number|null)[]>;
function historyFor(key:string):Samples {
  try {
    const o=JSON.parse(localStorage.getItem(key) ?? "{}");
    if(o && typeof o==="object" && Object.values(o).every(a=>Array.isArray(a)&&a.every(v=>v===null||Number.isSafeInteger(v)&&v>=0))) return o;
  } catch { /* private window */ }
  return {};
}

export function Throughput({session,queues,coding,ready,stale}:{session:string;queues:QueueOverview[];coding:number|null;ready:number|null;stale:boolean}){
  const [range,setRange]=useState(24);
  const [metric,setMetric]=useState(0);
  const [hover,setHover]=useState<number|null>(null);
  const key="csv.hourly.1."+session;
  const [history,setHistory]=useState(()=>historyFor(key));
  const lang=currentLang(), labels=copy[lang];
  const rows=queues.flatMap(q=>q.tasks);
  const now=Date.now();
  const {bins,recent,previous,missing}=hourly(rows,now,range);
  const current=bins[bins.length-1]!.time;
  const runs=queues.flatMap(q=>q.activity?.runs??[]);
  const testing=runs.length ? new Set(runs.filter(r=>r.kind==="testing").map(r=>r.worker_id)).size : rows.filter(t=>t.acceptance==="running").length;
  const review=rows.filter(t=>t.status==="done"&&t.decision==="needed").length;
  useEffect(()=>{
    if(stale)return;
    const next:Samples={...historyFor(key),[current]:[null,ready,coding,testing,review]};
    for(const time of Object.keys(next)) if(+time<current-47*hour)delete next[time];
    try{localStorage.setItem(key,JSON.stringify(next));}catch{ /* still show this sample */ }
    setHistory(next);
  },[current,ready,coding,testing,review,key,stale]);
  const values=bins.map(b=>metric===0?b.value:history[b.time]?.[metric]??null);
  const max=Math.max(1,...values.map(v=>v??0));
  const color=["green","blue","blue","orange","orange"][metric];
  const dayTime=(ms:number)=>new Date(ms).toLocaleString(lang,{day:"numeric",month:"short",hour:"2-digit",minute:"2-digit",hour12:false});
  const describe=(i:number)=>dayTime(bins[i]!.time)+" · "+labels[metric]+": "+(values[i]??"—")+(i===range-1?" · "+labels[7]:"");
  const delta=recent-previous;
  return <section className="t-footnote tabular my-3 rounded-xl border border-separator-soft bg-bg-2 px-3 py-2" aria-label={labels[0]}>
    <div className="flex flex-wrap items-center gap-1">
      {[recent,ready,coding,testing,review].map((n,i)=><button key={i} type="button" aria-pressed={i===metric} onClick={()=>{setMetric(i);setHover(null)}}
        className={"cursor-pointer rounded-md px-2 py-1 focus-visible:outline-blue "+(i===metric?"bg-bg-3 text-label":"text-label-2 hover:text-label")}>
        {labels[i]}{i===0?" · "+labels[5]?.toLowerCase():""} <b className="text-label">{stale?"—":n??"—"}</b>
      </button>)}
      <div className="ml-auto flex gap-1">{[12,24,48].map(n=><button type="button" key={n} aria-pressed={range===n} onClick={()=>{setRange(n);setHover(null)}} className={"cursor-pointer rounded px-1.5 py-1 focus-visible:outline-blue "+(range===n?"bg-bg-3 text-label":"text-label-2")}>{n} {labels[11]}</button>)}</div>
    </div>
    <div className="relative mt-2 flex h-20 border-b border-separator-soft" onMouseLeave={()=>setHover(null)}>
      <div className="pointer-events-none absolute inset-x-0 top-1/2 border-t border-dashed border-separator-soft"/>
      {bins.map(({time},i)=>{
        const v=values[i]??null;
        return <button type="button" key={time} aria-label={describe(i)} title={describe(i)} onMouseEnter={()=>setHover(i)} onFocus={()=>setHover(i)} onBlur={()=>setHover(null)} onClick={()=>setHover(i)}
          className="relative flex h-full min-w-0 flex-1 items-end justify-center rounded-t-sm hover:bg-bg-3 focus-visible:outline-blue">
          <span style={{height:v===null?0:v===0?2:Math.max(4,Math.round(60*v/max)),background:v===0?"var(--color-label-3)":"var(--color-"+color+")",opacity:i===range-1?0.52:0.92}} className="relative w-[74%] max-w-12 rounded-t-sm">
            {range<=24 && v!==null && v>0 && <span className="absolute -top-5 left-1/2 -translate-x-1/2 text-[11px] text-label">{v}</span>}
          </span>
        </button>
      })}
    </div>
    <div className="flex text-[11px] text-label-2">{bins.map(({time},i)=><span className="min-w-0 flex-1 text-center" key={time}>{(range-1-i)%(range/6)===0?String(new Date(time).getHours()).padStart(2,"0"):""}</span>)}</div>
    <div className="mt-1 flex flex-wrap gap-x-3 text-label-2" aria-live="polite">
      {stale?<span className="text-orange">{labels[10]}</span>:hover!==null&&bins[hover]?describe(hover):metric===0?<><span>{labels[6]}: {previous} <b className={delta<0?"text-orange":"text-label"}>{delta>0?"↑ +":delta<0?"↓ ":"="}{delta||""}</b></span><span>{labels[7]}: {bins[range-1]!.value}</span>{missing>0&&<span>{labels[9]}: {missing}</span>}</>:labels[8]}
    </div>
  </section>
}
