import { useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { useQueues, type QueueOverview, type QueueTask, type SessionDetail } from "../api";
import { board } from "../i18n/board";
import { queueFlow, sessionFlow, waitingReason, type Plan } from "../lib/queueFlow";
import { clock, plain, relative, sessionLabel } from "../lib/format";
import { tr } from "../lib/i18n";
import { StatusBar } from "./StatusMark";
import { WorkerLedger } from "./WorkerLedger";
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

function PlanSummary({ plan }: { plan: Plan }) {
  return (
    <span className="t-footnote flex min-w-0 flex-col gap-1 text-label-2">
      <span className="flex flex-wrap gap-x-3">
        <strong className="text-label">{tr(board, "queues.plan")}: {plan.total}</strong>
        <span>{tr(board, "queues.excluded")}: {plan.excluded}</span>
        <strong className="text-label">{tr(board, "queues.undispatched")}: {plan.undispatched}</strong>
        <span>{tr(board, "queues.ready")}: {plan.ready}</span>
        <span>{tr(board, "queues.deferred")}: {plan.deferred}</span>
      </span>
      <span className="flex flex-wrap gap-x-3 border-l border-separator-soft pl-2">
        <span>{tr(board, "queues.dependencies")}: {plan.reasons.dependencies}</span>
        <span>{tr(board, "queues.probe")}: {plan.reasons.probe}</span>
        <span>{tr(board, "queues.brief")}: {plan.reasons.brief}</span>
        <span>{tr(board, "queues.other")}: {plan.reasons.other}</span>
      </span>
      <span className="flex flex-wrap gap-x-3">
        <span className={plan.running ? "text-orange" : ""}>{tr(board, "queues.inProgress", { n: plan.running })}</span>
        <span>({tr(board, "queues.coding", { n: plan.coding })} · {tr(board, "session.testing")}: {plan.testing} · {tr(board, "session.reviewing")}: {plan.reviewing})</span>
        <span className={plan.awaiting ? "text-orange" : ""}>{tr(board, "queues.lead")}: {plan.awaiting}</span>
        <span className={plan.landed ? "text-green" : ""}>{tr(board, "queues.landed", { n: plan.landed })}</span>
        <span className={plan.failed ? "text-red" : ""}>{tr(board, "queues.failed", { n: plan.failed })}</span>
        {plan.manual > 0 && <span>{tr(board, "queues.manual")}: {plan.manual}</span>}
        {plan.unassigned > 0 && <span>{tr(board, "queues.unassigned")}: {plan.unassigned}</span>}
        {plan.unknown > 0 && <span>{tr(board, "queues.unknown")}: {plan.unknown}</span>}
      </span>
    </span>
  );
}

function taskLabel(task: QueueTask) {
  switch (task.status) {
    case "deferred": return tr(board, `queues.${waitingReason(task)}`);
    case "pending": return tr(board, "queues.ready");
    case "done": return tr(board, task.worker_id ? "queues.lead" : "queues.unassigned");
    case "landed": return tr(board, "session.landed");
    case "excluded": return tr(board, "queues.excluded");
    case "manual": return tr(board, "queues.manual");
    case "blocked": return tr(board, "queues.blocked");
    case "failed": return tr(board, "chat.failed");
    case "running":
      if (task.phase === "acceptance") return tr(board, "session.testing");
      if (task.phase === "coding") return tr(board, "queues.writing");
      if (task.phase === "rework") return tr(board, "queues.rework");
      if (task.phase?.startsWith("reviewing")) return tr(board, "session.reviewing") + task.phase.slice("reviewing".length);
      return tr(board, "session.inProgress");
    default: return tr(board, "queues.unknown");
  }
}

function QueueTaskRow({ task }: { task: QueueTask }) {
  const live = task.status === "running";
  const waiting = task.status === "done" && task.worker_id;
  const manual = task.status === "manual";
  const historical = manual || task.status === "landed" || task.status === "excluded";
  const note = manual && task.manual_head
    ? tr(board, "queues.manualHead", { sha: task.manual_head.slice(0, 8) })
    : historical && task.error ? tr(board, "queues.history", { error: task.error }) : task.error;
  const tone = task.status === "landed"
    ? "text-green"
    : task.status === "failed"
      ? "text-red"
      : task.status === "blocked" || waiting
        ? "text-orange"
        : live
          ? "text-orange"
          : "text-label-3";
  const reviewing = live && task.phase?.startsWith("reviewing") && task.review_model;
  const phase = task.phase !== task.status && !(live && (task.phase?.startsWith("reviewing") ||
    task.phase === "coding" || task.phase === "rework" || task.phase === "acceptance")) ? task.phase : null;
  const details = [phase, note, manual && task.manual_head && task.error].filter(Boolean).join("\n");
  return (
    <li className="t-footnote [overflow-wrap:anywhere]">
      <details className="group">
        <summary className="grid min-h-[30px] cursor-pointer list-none grid-cols-2 items-center gap-x-3 py-1 @min-[660px]:grid-cols-[1.2fr_1fr_1.2fr_1.5fr]">
          <span className="mono text-label"><span aria-hidden className="mr-1 inline-block text-label-3 group-open:rotate-90">›</span>{task.id}</span>
          <span className={tone}>
            {live && <span className="mr-1 inline-block size-1.5 animate-pulse rounded-full bg-orange" />}
            {taskLabel(task)}
          </span>
          <span className="mono t-caption flex flex-wrap gap-1.5 text-label-2">
            {(task.runner || task.model) && (
              <span className="rounded-sm bg-fill px-1 py-px">{[task.runner, task.model].filter(Boolean).join(" / ")}</span>
            )}
            {reviewing && (
              <span className="rounded-sm bg-blue/12 px-1 py-px text-blue">{tr(board, "queues.review", { model: task.review_model! })}</span>
            )}
          </span>
          <span className={`t-caption truncate ${task.status === "failed" || task.status === "blocked" ? tone : "text-label-3"}`}>
            {phase || note || (waiting ? relative(task.finished_at ?? task.updated_at) : "")}
          </span>
        </summary>
        <div className="pb-2 pl-3 text-label-2">
          <div className="mono">{task.id}</div>
          {task.worker_id && <div>{tr(board, "ledger.worker")}: {task.worker_id}</div>}
          {!!task.depends_on?.length && <div>{tr(board, "ledger.dependsOn")}: {task.depends_on.join(", ")}</div>}
          {details && <div className="whitespace-pre-wrap">{details}</div>}
        </div>
      </details>
    </li>
  );
}

function QueueSection({ queue }: { queue: QueueOverview }) {
  const { rows, awaiting, plan, atLimit, stopped, noReserve, lastSpare } = queueFlow(queue);
  const [open, setOpen] = useState(queue.active_count > 0 || awaiting.length > 0);
  return (
    <div className="border-t border-separator-soft first:border-t-0">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-left transition-colors duration-150 hover:bg-fill/60">
        <span className="t-headline mono [overflow-wrap:anywhere]">{queue.name}</span>
        <span className="t-caption ml-auto shrink-0 text-label-3">{open ? tr(board, "queues.collapse") : tr(board, "queues.expand")}</span>
        <span className="w-full"><PlanSummary plan={plan} /></span>
      </button>
      {(awaiting.length > 0 || stopped || noReserve || lastSpare) && (
        <div className="t-footnote flex flex-wrap gap-x-3 gap-y-1 px-4 pb-2 text-label-2">
          {atLimit && <strong className="text-orange">{tr(board, "queues.limit", { n: awaiting.length, limit: queue.lead_limit! })}</strong>}
          {awaiting[0] && <span>{tr(board, "queues.oldest", { id: awaiting[0].id, time: relative(awaiting[0].finished_at ?? awaiting[0].updated_at) })}</span>}
          {stopped && <span className="text-orange">{tr(board, "queues.stopped")}</span>}
          {noReserve && <span>{tr(board, "queues.empty")}</span>}
          {lastSpare && <span>{tr(board, "queues.lastSpare")}</span>}
        </div>
      )}
      {open && (
        <ol className="@container divide-y divide-separator-soft border-t border-separator-soft px-4">
          {rows.map((task) => <QueueTaskRow key={task.id} task={task} />)}
        </ol>
      )}
    </div>
  );
}

function QueuesPanel({ queues }: { queues: QueueOverview[] }) {
  if (queues.length === 0) return null;
  return (
    <section className="inset mb-4 overflow-hidden">
      <div className="group-header px-4 pt-3 pb-1">{tr(board, "queues.title")}</div>
      {queues.map((queue) => <QueueSection key={queue.file} queue={queue} />)}
    </section>
  );
}

export function SessionBoard({ pages, hasMore, loadingMore, loadMore, selectedWorker, onSelectWorker }: Props) {
  const session = pages[0]!;
  const live = session.active_count > 0;
  const c = session.counts;
  const queues = useQueues();
  const flow = queues.data && sessionFlow(pages, queues.data.queues);
  const name = session.title ?? sessionLabel(session.id, session.unsessioned);
  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <header className="@container px-4 pt-7 pb-4 md:px-8">
        <motion.div key={session.id} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.22 }}>
          <HoverCard side="bottom" render={<h2 className={`t-title1 inline-block max-w-full truncate ${session.unsessioned ? "text-label-2" : ""}`}>{name}</h2>}>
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
          <Stat label={tr(board, "session.workers")} value={session.worker_count} />
          <Stat label={tr(board, "session.running")} value={c.running ?? 0} tone={live ? "text-orange" : "text-label-3"} />
          <Stat label={tr(board, "session.completed")} value={c.completed ?? 0} tone="text-green" />
          <Stat label={tr(board, "session.failed")} value={c.failed ?? 0} tone={(c.failed ?? 0) > 0 ? "text-red" : "text-label-3"} />
          <Stat label={tr(board, "session.timedOut")} value={c.timed_out ?? 0} tone={(c.timed_out ?? 0) > 0 ? "text-purple" : "text-label-3"} />
          <Stat label={tr(board, "session.lost")} value={c.lost ?? 0} tone={(c.lost ?? 0) > 0 ? "text-indigo" : "text-label-3"} />
          <div className="w-full @min-[760px]:w-40"><StatusBar counts={session.counts} total={session.worker_count} /></div>
        </div>
        <div className="mt-3 border-t border-separator-soft pt-3">
          <h3 className="group-header mb-1">{tr(board, "queues.taskScope")}</h3>
          {queues.isError && <p role="alert" className="t-footnote text-red">{tr(board, "queues.title")} · {tr(board, "loadFailed", { message: queues.error.message })}</p>}
          {queues.isPending && <p role="status" className="t-footnote text-label-2">{tr(board, "queues.title")} · {tr(board, "loading")}</p>}
          {flow && <PlanSummary plan={flow.plan} />}
        </div>

        <AnimatePresence mode="wait" initial={false}>
          {live ? (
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
      </header>

      <div className="px-4 pb-8 md:px-8">
        {flow && <QueuesPanel queues={flow.relevant} />}
        <div className="group-header mb-2">{tr(board, "session.workersList")}</div>
        <WorkerLedger pages={pages} hasMore={hasMore} loadingMore={loadingMore} loadMore={loadMore} selected={selectedWorker} onSelect={onSelectWorker} />
      </div>
    </div>
  );
}
