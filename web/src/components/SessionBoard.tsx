import { useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { useQueues, useSession, type QueueOverview, type QueueRequirement, type QueueTask, type SessionDetail } from "../api";
import { board } from "../i18n/board";
import { boardHeader, countRange, deliveryProgress, queueFlow, sessionFlow, splitWork, waitingReason, type Activity, type Plan, type Results, type WorkRow } from "../lib/queueFlow";
import { clock, plain, relative, sessionLabel } from "../lib/format";
import { currentLang, tr } from "../lib/i18n";
import { StatusBar } from "./StatusMark";
import { WorkerLedger } from "./WorkerLedger";
import { Throughput } from "./Throughput";
import { CardRow, HoverCard } from "./HoverCard";

interface Props {
  pages: SessionDetail[];
  hasMore: boolean;
  loadingMore: boolean;
  loadMore: () => void;
  selectedWorker: string | null;
  onSelectWorker: (id: string) => void;
}

function Stat({ label, value, tone = "" }: { label: string; value: number; tone?: string }) {
  return (
    <span className="t-subhead inline-flex items-baseline gap-1.5">
      <span className={`tabular font-semibold ${tone}`}>{value}</span>
      <span className="whitespace-nowrap text-label-2">{label}</span>
    </span>
  );
}

function PlanSummary({ plan, stages, results, activity }: { plan: Plan; stages: ReturnType<typeof queueFlow>["stages"]; results: Results; activity?: Activity }) {
  const details = (
    <span className="t-footnote flex min-w-0 flex-col gap-1 text-label-2">
      <span className="flex flex-wrap gap-x-3">
        {activity === undefined && <strong className="text-label">{tr(board, "queues.plan")}: {plan.total}</strong>}
        <span>{tr(board, "queues.excluded")}: {plan.excluded}</span>
        {activity === undefined && <>
          <strong className="text-label">{tr(board, "queues.undispatched")}: {plan.undispatched}</strong>
          <span>{tr(board, "queues.ready")}: {plan.ready}</span>
        </>}
        <span>{tr(board, "queues.deferred")}: {plan.deferred}</span>
      </span>
      <span className="flex flex-wrap gap-x-3 border-l border-separator-soft pl-2">
        <span>{tr(board, "queues.dependencies")}: {plan.reasons.dependencies}</span>
        <span>{tr(board, "queues.probe")}: {plan.reasons.probe}</span>
        <span>{tr(board, "queues.brief")}: {plan.reasons.brief}</span>
        {(["retryWait", "onHold", "verification", "other"] as const).map(key => plan.reasons[key] > 0 &&
          <span key={key}>{tr(board, `queues.${key}`)}: {plan.reasons[key]}</span>)}
      </span>
      <span className="flex flex-wrap gap-x-3">
        <span className={plan.running ? "text-orange" : ""}>{tr(board, "queues.inProgress", { n: plan.running })}</span>
        <span>({tr(board, "queues.coding", { n: plan.coding })} · {tr(board, "session.testing")}: {plan.testing} · {tr(board, "session.reviewing")}: {plan.reviewing})</span>
        <span className={plan.landed ? "text-green" : ""}>{tr(board, "queues.landed", { n: plan.landed })}</span>
        {activity === undefined && <span className={plan.failed ? "text-red" : ""}>{tr(board, "queues.failed", { n: plan.failed })}</span>}
        {plan.manual > 0 && <span>{tr(board, "queues.manual")}: {plan.manual}</span>}
        {plan.unassigned > 0 && <span>{tr(board, "queues.unassigned")}: {plan.unassigned}</span>}
        {plan.unknown > 0 && <span>{tr(board, "queues.unknown")}: {plan.unknown}</span>}
      </span>
    </span>
  );
  return (
    <details open={activity === undefined} className="t-footnote tabular text-label-2">
      <summary className="cursor-pointer py-1 focus-visible:outline-blue">
        <span className="inline-flex flex-wrap gap-x-3">
          <strong>{tr(board, "queues.lead")}: {plan.awaiting}</strong>
          {[...stages].map(([stage, n]) => <span key={stage} className={stage === "escalated" || stage === "held" ? "text-red" : "text-label"}>
            {tr(board, `cycle.${stage}`)}: {n}
          </span>)}
          {plan.awaiting > 0 && (["needed", "accepted", "contract"] as const).filter(key => results[key]).map(key => (
            <span key={key} className={results[key] && key !== "accepted" ? "text-orange" : ""}>{tr(board, `queues.${key}`)}: {results[key]}</span>
          ))}
          {activity !== undefined && <span>{tr(board, "queues.plan")}: {plan.total}</span>}
          {!!plan.issuing && <span>{tr(board, "queues.issuing")}: {plan.issuing}</span>}
          {activity !== undefined && plan.failed > 0 && <span className="text-red">{tr(board, "queues.failed", { n: plan.failed })}</span>}
        </span>
      </summary>
      {details}
    </details>
  );
}

function taskLabel(task: QueueTask) {
  if (task.cycle) return tr(board, `cycle.${task.cycle.stage}`);
  switch (task.status) {
    case "deferred": return tr(board, `queues.${waitingReason(task)}`);
    case "pending": return tr(board, "queues.ready");
    case "issuing": return tr(board, "queues.issuing");
    case "done": return task.worker_id ? tr(board, `queues.${task.decision ?? "needed"}`) : tr(board, "queues.unassigned");
    case "landed": return tr(board, "session.landed");
    case "excluded": return tr(board, "queues.excluded");
    case "manual": return tr(board, "queues.manual");
    case "blocked": return tr(board, task.phase === "lead.rework" ? "queues.returned" : "queues.blocked");
    case "failed": return tr(board, "chat.failed");
    case "running": return runningLabel(task.phase);
    default: return tr(board, "queues.unknown");
  }
}

function runningLabel(phase?: string | null) {
  if (phase === "queued" || phase === "probe" || phase === "other") return tr(board, `runs.${phase}`);
  if (phase === "acceptance") return tr(board, "session.testing");
  if (phase === "coding") return tr(board, "queues.writing");
  if (phase === "rework") return tr(board, "queues.rework");
  if (phase?.startsWith("reviewing")) return tr(board, "session.reviewing") + phase.slice("reviewing".length);
  return tr(board, "session.inProgress");
}

function sourceLabel(item: QueueRequirement) {
  switch (item.source_status) {
    case "running": return runningLabel(item.source_phase);
    case "done": return item.source_decision && tr(board, `queues.${item.source_decision}`);
    case "landed": return tr(board, "session.landed");
    case "blocked": return tr(board, "queues.returned");
    case "failed": return tr(board, "chat.failed");
    default: return null;
  }
}

type SelectWorker = Props["onSelectWorker"];

function WorkerLink({ id, onSelect }: { id: string; onSelect: SelectWorker }) {
  return (
    <button type="button" onClick={() => onSelect(id)} className="mono max-w-full py-1 text-left text-blue underline focus-visible:outline-blue">
      {tr(board, "ledger.worker")}: {id}
    </button>
  );
}

function LiveRow({ item, onSelect }: { item: WorkRow; onSelect: SelectWorker }) {
  const { run, task, summary, detailAction, model } = item;
  return (
    <li className="t-footnote [overflow-wrap:anywhere]">
      <details>
        <summary className="cursor-pointer py-2 focus-visible:outline-blue">
          <strong>{summary.name || tr(board, `runs.${summary.relation}`)}</strong>
          <span className="ml-2 text-orange">{tr(board, summary.action)}{task?.build?.stage === "group" && " × " + task.build.size}{task?.build && " · " + relative(task.build.since)}</span>
          {summary.name && <span className="ml-2 text-label-2">{tr(board, `runs.${summary.relation}`)}</span>}
        </summary>
        <div className="flex flex-wrap items-baseline gap-x-3 pb-2 pl-3 text-label-2">
          {item.taskId && <span className="mono">{item.taskId}</span>}
          <span className="mono">{run.session_id}</span>
          <span>{tr(board, "drawer.runN", { n: run.run_count })}</span>
          <span className="mono">{[task?.runner, task?.model || model].filter(Boolean).join(" / ")}</span>
          {!!task?.depends_on?.length && <span>{tr(board, "ledger.dependsOn")}: {task.depends_on.join(", ")}</span>}
          <WorkerLink id={run.worker_id} onSelect={onSelect} />
          {detailAction && <div className="mono min-w-0 basis-full whitespace-pre-wrap">{detailAction}</div>}
        </div>
      </details>
    </li>
  );
}

function Transition({ at }: { at?: string | null }) {
  const time = at && Number.isFinite(Date.parse(at)) ? new Date(at) : null;
  return (
    <div>
      {tr(board, "queues.transition")}: {time
        ? <time dateTime={time.toISOString()}>{time.toLocaleString(currentLang())} · {relative(at)}</time>
        : tr(board, "queues.noTime")}
    </div>
  );
}

function QueueTaskRow({ task, onSelect }: { task: QueueTask; onSelect: SelectWorker }) {
  const { cycle } = task;
  const live = task.status === "running";
  const waiting = task.status === "done" && task.worker_id;
  const manual = task.status === "manual";
  const historical = manual || task.status === "landed" || task.status === "excluded";
  const note = manual && task.manual_head
    ? tr(board, "queues.manualHead", { sha: task.manual_head.slice(0, 8) })
    : historical && task.error ? tr(board, "queues.history", { error: task.error }) : task.error;
  const tone = cycle ? (["held", "escalated", "paused"].includes(cycle.stage) ? "text-red" : "text-blue")
    : task.status === "landed"
    ? "text-green"
    : task.status === "failed"
      ? "text-red"
      : task.status === "blocked" || (waiting && task.decision !== "accepted")
        ? "text-orange"
        : live
          ? "text-orange"
          : "text-label-2";
  const reviewing = live && task.phase?.startsWith("reviewing") && task.review_model;
  const phase = task.phase !== task.status && !(live && (task.phase?.startsWith("reviewing") ||
    task.phase === "coding" || task.phase === "rework" || task.phase === "acceptance")) ? task.phase : null;
  const details = [phase, note, manual && task.manual_head && task.error].filter(Boolean).join("\n");
  return (
    <li className="t-footnote [overflow-wrap:anywhere]">
      <details className="group">
        <summary className="grid min-h-[34px] cursor-pointer list-none grid-cols-2 items-center gap-x-3 py-1 focus-visible:outline-blue @min-[660px]:grid-cols-[1.2fr_1fr_1.5fr]">
          <span className="mono text-label"><span aria-hidden className="mr-1 inline-block text-label-3 group-open:rotate-90">›</span>{task.id}</span>
          <span className={tone}>
            {live && <span className="mr-1 inline-block size-1.5 animate-pulse rounded-full bg-orange" />}
            {taskLabel(task)}
            {task.waived && <span> · {tr(board, "queues.waived")}</span>}
          </span>
          <span className={`t-caption col-span-2 @min-[660px]:col-span-1 ${task.status === "failed" || task.status === "blocked" ? tone : "text-label-2"}`}>
            {task.build?.stage === "group" ? tr(board, "runs.buildGroup") + " × " + task.build.size
              : task.build ? tr(board, task.build.stage === "waiting" ? "runs.buildWaiting" : "runs.buildActive")
              : cycle ? (cycle.stage === "paused" || cycle.stage === "retry" ? tr(board, `resume.${cycle.next}`)
              : cycle.stage === "checkpoint" ? tr(board, "next.checkpoint")
              : cycle.stage === "repair" ? tr(board, "next.returning") : tr(board, `next.${cycle.next}`)) :
              waiting ? tr(board, "queues.age", { time: relative(task.finished_at) }) : task.phase === "lead.rework" ? null :
              task.waiting_on?.length && waitingReason(task) === "dependencies" ? task.waiting_on.join(", ") :
              phase || note || (task.status === "deferred" && (task.waiting_on ?? task.depends_on)?.join(", "))}
          </span>
        </summary>
        <div className="pb-2 pl-3 text-label-2">
          <div className="mono">{task.id}</div>
          {task.worker_id && <WorkerLink id={task.worker_id} onSelect={onSelect} />}
          {!!task.run_count && <div>{tr(board, "drawer.runN", { n: task.run_count })}</div>}
          {(waiting || task.transition_at !== undefined) && <Transition at={task.transition_at} />}
          {cycle && cycle.returns !== null && <div>{tr(board, "cycle.counts", { n: cycle.returns, errors: cycle.errors })}
            {cycle.retry_at && <> · {clock(cycle.retry_at)}</>}
            {cycle.problem && <> · <code>{cycle.problem}</code></>}
          </div>}
          {waiting && !cycle && <div>{tr(board, task.decision === "accepted" ? "queues.integrator" :
            task.decision === "contract" ? "queues.conditions" : "queues.noReason")}</div>}
          {task.requires?.map(item => (
            <div key={item.id}>
              <span className="mono">{item.id}</span> · {tr(board, `queues.${item.purpose}`)}
              {item.source_status && <span> · {tr(board, "ledger.status")}: {sourceLabel(item)}</span>}
              {item.keys && <div className="mono">{item.keys.join(", ")}</div>}
            </div>
          ))}
          {task.acceptance && task.acceptance !== "pending" && <div>{tr(board, `ledger.${task.acceptance}`)}</div>}
          <span className="mono t-caption flex flex-wrap gap-1.5 text-label-2">
            {(task.runner || task.model) && (
              <span className="rounded-sm bg-fill px-1 py-px">{[task.runner, task.model].filter(Boolean).join(" / ")}</span>
            )}
            {reviewing && (
              <span className="rounded-sm bg-blue/12 px-1 py-px text-blue">{tr(board, "queues.review", { model: task.review_model! })}</span>
            )}
          </span>
          {!!task.depends_on?.length && <div>{tr(board, "ledger.dependsOn")}: {task.depends_on.join(", ")}</div>}
          {details && <div className="whitespace-pre-wrap">{details}</div>}
        </div>
      </details>
    </li>
  );
}

function LiveWork({ work, onSelect }: { work: WorkRow[]; onSelect: SelectWorker }) {
  const { active, queued, first, repeat } = splitWork(work);
  const oldest = queued[0]?.task;
  const rows = (items: WorkRow[]) => items.length > 0 && (
    <ul className="divide-y divide-separator-soft px-4">
      {items.map(item => <LiveRow key={item.run.worker_id + ":" + item.run.run_count} item={item} onSelect={onSelect} />)}
    </ul>
  );
  return <>
    {first + repeat > 0 && <div className="t-footnote tabular px-4 pt-2 text-label-2">
      {tr(board, "progress.codingMix", { first, repeat })}
    </div>}
    {rows(active)}
    {!!queued.length && <details className="border-t border-separator-soft">
      <summary className="t-footnote tabular cursor-pointer px-4 py-2 text-orange focus-visible:outline-blue">
        {tr(board, "progress.waiting")}: {queued.length}
        {oldest?.build?.since && <span className="ml-3 text-label-2">{tr(board, "progress.waitSince", {
          id: oldest.id, time: relative(oldest.build.since)
        })}</span>}
      </summary>
      {rows(queued)}
    </details>}
  </>;
}

function DeliverySummary({ tasks }: { tasks: QueueTask[] }) {
  const flow = deliveryProgress(tasks);
  return (
    <div className="tabular border-b border-separator-soft px-4 py-2 text-label-2">
      <div className="t-subhead flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <strong className="text-label">{tr(board, "progress.remaining")}: {countRange(flow.open, flow.unknown)}</strong>
        <strong className="text-green">{tr(board, "queues.landed", { n: flow.landed })}</strong>
        <strong className="text-label">{tr(board, "progress.hour")}: {flow.lastHour}</strong>
        {flow.latest && <span title={clock(flow.latest)}>{tr(board, "progress.latest")}: {relative(flow.latest)}</span>}
        {flow.unknown > 0 && <span className="text-orange">{tr(board, "progress.unknown")}: {flow.unknown}</span>}
      </div>
      <div className="t-footnote mt-1 flex flex-wrap gap-x-3">
        <span>{tr(board, "progress.deps")}: {flow.dependencies}</span>
        <span>{tr(board, "progress.preparing")}: {flow.intake}</span>
        {flow.noncoding > 0 && <span>{tr(board, "progress.nonCoding")}: {flow.noncoding}</span>}
        {flow.waiting > 0 && <strong className="text-orange">{tr(board, "progress.waiting")}: {flow.waiting}</strong>}
        {flow.building > 0 && <span>{tr(board, "runs.buildActive")}: {flow.building}</span>}
        {flow.grouped > 0 && <span>{tr(board, "progress.inGroup")}: {flow.grouped}</span>}
      </div>
    </div>
  );
}

function QueueSection({ queue, onSelect, pages }: { queue: QueueOverview; onSelect: SelectWorker; pages: SessionDetail[] }) {
  const { remaining, work, preview, firstDecision, awaiting, stages, plan, results, activity, atLimit, stopped, noReserve, lastSpare } = queueFlow(queue, pages);
  const [expanded, setExpanded] = useState<boolean>();
  const [query, setQuery] = useState("");
  if (activity) {
    const filter = query.trim().toLowerCase();
    const matches = expanded ? remaining.filter(task =>
      !task.cycle && !(task.status === "done" && task.worker_id) && task.id.toLowerCase().includes(filter)) : [];
    const list = (tasks: QueueTask[]) => (
      <ol className="@container divide-y divide-separator-soft px-4">
        {tasks.map(task => <QueueTaskRow key={task.id} task={task} onSelect={onSelect} />)}
      </ol>
    );
    return (
      <div className="border-t border-separator-soft first:border-t-0">
        <DeliverySummary tasks={queue.tasks} />
        {work.length > 0 && <LiveWork work={work} onSelect={onSelect} />}
        {queue.paused && <div className="t-footnote px-4 py-1 text-orange">{tr(board, "cycle.handoff")}</div>}
        {queue.capacity_error && <div className="t-footnote px-4 py-1 text-red">{tr(board, "cycle.invalidLimit")}</div>}
        {(atLimit || (stopped && !queue.paused)) && <div className="t-footnote px-4 py-1 text-orange">
          {atLimit && tr(board, "queues.limit", { n: awaiting.length, limit: queue.lead_limit! })}
          {stopped && !queue.paused && " " + tr(board, "queues.stopped")}
        </div>}
        {!expanded && preview.length > 0 && <>
          <h3 className="t-headline border-t border-separator-soft px-4 pt-2">{tr(board, plan.ready ? "queues.readyList" : "queues.waitList")}</h3>
          {list(preview)}
        </>}
        <div className="border-t border-separator-soft px-4 pt-1"><PlanSummary plan={plan} stages={stages} results={results} activity={activity} /></div>
        {list(awaiting)}
        <button type="button" aria-expanded={!!expanded} onClick={() => setExpanded(!expanded)}
          className="t-headline w-full border-t border-separator-soft px-4 py-3 text-left text-blue hover:bg-fill/60 focus-visible:outline-blue">
          {tr(board, expanded ? "queues.collapse" : "queues.fullList")} · {queue.name}
        </button>
        {expanded && <>
          <div className="px-4 pb-2"><input type="search" className="t-subhead w-full rounded-md bg-fill px-3 py-2 text-label"
            value={query} onChange={event => setQuery(event.target.value)} placeholder={tr(board, "queues.findTask")} aria-label={tr(board, "queues.findTask")} /></div>
          {matches.length ? list(matches) : <p className="t-footnote px-4 pb-2">{tr(board, "queues.noMatch")}</p>}
        </>}
      </div>
    );
  }
  const open = expanded ?? (queue.active_count > 0 || awaiting.length > 0 || work.length > 0);
  return (
    <div className="border-t border-separator-soft first:border-t-0">
      <button type="button" aria-expanded={open} onClick={() => setExpanded(!open)} className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-left transition-colors duration-150 hover:bg-fill/60 focus-visible:outline-blue">
        <span className="t-headline mono [overflow-wrap:anywhere]">{queue.name}</span>
        <span className="t-caption ml-auto shrink-0 text-label-3">{open ? tr(board, "queues.collapse") : tr(board, "queues.expand")}</span>
      </button>
      {open && work.length > 0 && <LiveWork work={work} onSelect={onSelect} />}
      {queue.autonomous && <DeliverySummary tasks={queue.tasks} />}
      <div className="px-4 pb-1"><PlanSummary plan={plan} stages={stages} results={results} activity={activity} /></div>
      {(awaiting.length > 0 || stopped || noReserve || lastSpare) && (
        <div className="t-footnote flex flex-wrap gap-x-3 gap-y-1 px-4 pb-2 text-label-2 [overflow-wrap:anywhere]">
          {atLimit && <strong className="text-orange">{tr(board, "queues.limit", { n: awaiting.length, limit: queue.lead_limit! })}</strong>}
          {awaiting[0] && <span>{tr(board, "queues.oldest", { id: awaiting[0].id, time: relative(awaiting[0].finished_at) })}</span>}
          {!open && firstDecision && <strong className="text-orange">{tr(board, "queues.needed")}: <span className="mono">{firstDecision.id}</span></strong>}
          {stopped && <span className="text-orange">{tr(board, "queues.stopped")}</span>}
          {noReserve && <span>{tr(board, "queues.empty")}</span>}
          {lastSpare && <span>{tr(board, "queues.lastSpare")}</span>}
        </div>
      )}
      {open && (
        <ol className="@container divide-y divide-separator-soft border-t border-separator-soft px-4">
          {firstDecision && <QueueTaskRow key={firstDecision.id} task={firstDecision} onSelect={onSelect} />}
          {remaining.map(task => <QueueTaskRow key={task.id} task={task} onSelect={onSelect} />)}
        </ol>
      )}
    </div>
  );
}

function QueuesPanel({ queues, onSelect, pages }: { queues: QueueOverview[]; onSelect: SelectWorker; pages: SessionDetail[] }) {
  if (queues.length === 0) return null;
  return (
    <section className="inset mb-4 overflow-hidden">
      <div className="group-header px-4 pt-3 pb-1">{tr(board, "queues.title")}</div>
      {[...queues].sort((a, b) => Number(!!b.activity) - Number(!!a.activity)).map(queue =>
        <QueueSection key={queue.file} queue={queue} pages={pages} onSelect={onSelect} />)}
    </section>
  );
}

export function SessionBoard({ pages, hasMore, loadingMore, loadMore, selectedWorker, onSelectWorker }: Props) {
  const session = pages[0]!;
  const live = session.active_count > 0;
  const c = session.counts;
  const queues = useQueues();
  const flow = queues.data && !queues.isError && sessionFlow(pages, queues.data.queues, queues.isStale);
  const header = flow ? boardHeader(session, flow.activity) : undefined;
  const peer = useSession(header?.peer ?? null);
  const shared = header !== undefined;
  const name = session.title ?? sessionLabel(session.id, session.unsessioned);
  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <header className="@container px-4 pt-7 pb-4 md:px-8">
        {header === null && <strong className="text-orange">{tr(board, queues.isStale ? "queues.stale" : "runs.unavailable")}</strong>}
        {header && (
          <div className="tabular mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-label">
            <strong className="t-title1">
              {tr(board, "runs.writing")}: <span className="whitespace-nowrap">{header.coding}
                {header.limit && " " + tr(board, "runs.of", { n: header.limit })}</span>
            </strong>
            {flow && flow.backlog ? <>
              <strong className="t-headline whitespace-nowrap">{tr(board, "queues.undispatched")}: {flow.backlog.undispatched}</strong>
              <strong className="t-headline whitespace-nowrap">{tr(board, "queues.startable")}: {flow.backlog.ready}</strong>
            </> : flow && flow.partialBacklog ? <>
              <strong className="t-headline whitespace-nowrap">{tr(board, "queues.undispatched")}: {countRange(flow.partialBacklog.undispatched, flow.partialBacklog.unknown)}</strong>
              <strong className="t-headline whitespace-nowrap">{tr(board, "queues.startable")}: {countRange(flow.partialBacklog.ready, flow.partialBacklog.unknown)}</strong>
              <span className="text-orange">{tr(board, "progress.unknown")}: {flow.partialBacklog.unknown}</span>
            </> : <span className="text-orange">{tr(board, "queues.stale")}</span>}
            {header.roles.map(role => (
              <span className="t-headline whitespace-nowrap" key={role.label}>· {tr(board, role.label)}: {role.coding}</span>
            ))}
          </div>
        )}
        {flow && flow.relevant.length > 0 && <Throughput key={session.id} session={session.id}
          queues={flow.relevant} ready={flow.backlog?.ready ?? (flow.activity === undefined ? flow.plan.ready : null)}
          coding={header?.coding ?? null} stale={queues.isStale} />}
        <details key={session.id + String(shared)} open={!shared} className={shared ? "text-label-2" : ""}>
          <summary className={shared ? "t-footnote tabular cursor-pointer [overflow-wrap:anywhere] focus-visible:outline-blue" : "hidden"}>
            {header && <>{tr(board, "session.local")}: {header.running} · {tr(board, "session.cards")}: {header.cards} · </>}
            {name}
          </summary>
        <motion.div key={session.id} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.22 }}>
          <HoverCard side="bottom" render={<h2 className={`${shared ? "t-headline" : "t-title1"} inline-block max-w-full truncate ${session.unsessioned ? "text-label-2" : ""}`}>{name}</h2>}>
            <div className="t-headline">{name}</div>
            <CardRow label={tr(board, "session.id")}><span className="mono">{session.id}</span></CardRow>
            <CardRow label={tr(board, "session.note")}>{session.note ?? (session.title_derived ? tr(board, "session.noNote") : "—")}</CardRow>
            {session.project_roots.length > 0 && (
              <CardRow label={tr(board, "session.roots")}><ul className="mono space-y-0.5">{session.project_roots.map((p) => <li key={p} className="truncate" title={p}>{p}</li>)}</ul></CardRow>
            )}
          </HoverCard>
          <p className="t-subhead mt-1 flex flex-wrap items-center gap-x-3 text-label-2">
            {session.title && !session.unsessioned && <span className="mono">{session.id}</span>}
            <span>{tr(board, "session.first", { time: clock(session.first_created_at) })}</span>
            <span>{tr(board, "session.last", { time: relative(session.last_activity_at) })}</span>
            {flow && <span>{tr(board, "session.historyLanded", { n: flow.landed })}</span>}
            {session.title_derived && session.title && <span className="text-label-3">{tr(board, "session.derived")}</span>}
          </p>
          {session.note && <p className="t-subhead mt-2 max-w-[72ch] text-label">{session.note}</p>}
        </motion.div>

        <h3 className="group-header mt-4 mb-1">{tr(board, "session.workerScope")}</h3>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
          {!header && <Stat label={tr(board, "session.workers")} value={session.worker_count} />}
          {!header && <Stat label={tr(board, "session.running")} value={c.running ?? 0} tone={live ? "text-orange" : "text-label-3"} />}
          <Stat label={tr(board, "session.completed")} value={c.completed ?? 0} tone="text-green" />
          <Stat label={tr(board, "session.failed")} value={c.failed ?? 0} tone={(c.failed ?? 0) > 0 ? "text-red" : "text-label-3"} />
          <Stat label={tr(board, "session.timedOut")} value={c.timed_out ?? 0} tone={(c.timed_out ?? 0) > 0 ? "text-purple" : "text-label-3"} />
          <Stat label={tr(board, "session.lost")} value={c.lost ?? 0} tone={(c.lost ?? 0) > 0 ? "text-indigo" : "text-label-3"} />
          <div className="w-full @min-[760px]:w-40"><StatusBar counts={session.counts} total={session.worker_count} /></div>
        </div>
        {(!shared || (flow && flow.relevant.length > 1)) && <div className="mt-3 border-t border-separator-soft pt-3">
          <h3 className="group-header mb-1">{tr(board, "queues.taskScope")}</h3>
          {queues.isError && <p role="alert" className="t-footnote text-red">{tr(board, "queues.title")} · {tr(board, "loadFailed", { message: queues.error.message })}</p>}
          {queues.isPending && <p role="status" className="t-footnote text-label-2">{tr(board, "queues.title")} · {tr(board, "loading")}</p>}
          {flow && (flow.relevant.length && !queues.isStale
            ? <PlanSummary plan={flow.plan} stages={flow.stages} results={flow.results} />
            : <p className="t-footnote text-label-2">{tr(board, "queues.stale")}</p>)}
        </div>}

        <AnimatePresence mode="wait" initial={false}>
          {live || header?.hasWork ? !shared && (
            <motion.section key="now" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.22 }} className="overflow-hidden">
              <div className="inset mt-5 px-4 py-3">
                <div className="group-header">{tr(board, "session.inProgress")}</div>
                <ul className="mt-1 divide-y divide-separator-soft">
                  {session.now.map((line) => (
                    <li key={line.id} className="flex min-h-[36px] items-center gap-3">
                      <button type="button" onClick={() => onSelectWorker(line.id)} className="t-subhead shrink-0 text-blue">
                        {line.title.length > 32 ? `${line.title.slice(0, 32)}…` : line.title}
                      </button>
                      <span className="t-footnote mono truncate text-label-2">{line.current_action ?? line.phase ?? "…"}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </motion.section>
          ) : session.last_report ? (
            <motion.section key="last" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.22 }} className="overflow-hidden">
              <div className="inset @container mt-5 px-4 py-3">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 @min-[480px]:flex-nowrap">
                  <span className="group-header shrink-0 whitespace-nowrap">{tr(board, "session.lastReport")}</span>
                  <button type="button" onClick={() => onSelectWorker(session.last_report!.id)} className="t-footnote order-last w-full truncate text-left text-blue @min-[480px]:order-none @min-[480px]:w-auto">{session.last_report.title}</button>
                  <span className="t-caption ml-auto shrink-0 whitespace-nowrap text-label-2">{relative(session.last_report.at)}</span>
                </div>
                <p className="t-subhead mt-1 line-clamp-2 text-label">{plain(session.last_report.text, 260)}</p>
              </div>
            </motion.section>
          ) : null}
        </AnimatePresence>
        </details>
      </header>

      <div className="px-4 pb-8 md:px-8">
        {flow && !queues.isStale && <QueuesPanel queues={flow.relevant} pages={peer.data && !peer.isError ? [...pages, ...peer.data.pages] : pages} onSelect={onSelectWorker} />}
        <div className="group-header mb-2">{tr(board, "session.workersList")}</div>
        <WorkerLedger pages={pages} hasMore={hasMore} loadingMore={loadingMore} loadMore={loadMore} selected={selectedWorker} onSelect={onSelectWorker} />
      </div>
    </div>
  );
}
