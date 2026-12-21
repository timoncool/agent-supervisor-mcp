import { useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { useQueues, type QueueOverview, type QueueTask, type SessionDetail } from "../api";
import { board } from "../i18n/board";
import { queueFlow, sessionFlow } from "../lib/queueFlow";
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

const QUEUE_GRID = "grid-cols-[minmax(150px,1.2fr)_minmax(130px,1fr)_minmax(160px,1.2fr)_minmax(140px,1.5fr)]";

// One task line of a wave queue: id, live phase, runner/model, error. The
// phase is what the dispatcher last wrote into the queue JSON, so a task in
// acceptance or review still shows as busy instead of looking idle.
function QueueTaskRow({ task }: { task: QueueTask }) {
  const phase = task.phase ?? task.status ?? "pending";
  const live = task.status === "running";
  const waiting = task.status === "done" && task.worker_id;
  const manual = task.status === "manual";
  const historical = manual || task.status === "landed";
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
  const reviewing = phase.startsWith("reviewing") && task.review_model;
  return (
    <li className={`grid ${QUEUE_GRID} min-h-[30px] items-center gap-x-3 py-1`}>
      <span className="mono t-footnote truncate text-label" title={task.id}>{task.id}</span>
      <span className="t-footnote inline-flex min-w-0 items-center gap-1.5">
        {live && <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-orange" />}
        <span className={`mono truncate ${tone}`}>{waiting ? tr(board, "queues.lead") : phase}</span>
      </span>
      <span className="flex min-w-0 items-center gap-1.5">
        {(task.runner || task.model) && (
          <span className="mono t-caption shrink-0 rounded-sm bg-fill px-1 py-px text-label-2">
            {[task.runner, task.model].filter(Boolean).join(" / ")}
          </span>
        )}
        {reviewing && (
          <span className="mono t-caption shrink-0 rounded-sm bg-blue/12 px-1 py-px text-blue">{tr(board, "queues.review", { model: task.review_model! })}</span>
        )}
      </span>
      <span
        className={`t-caption truncate ${task.error && !historical ? (task.status === "blocked" ? "text-orange" : "text-red") : "text-label-3"}`}
        title={manual ? [note, task.manual_head && task.error].filter(Boolean).join("\n") : task.error ?? undefined}
      >
        {note ?? (waiting ? relative(task.finished_at ?? task.updated_at) : "")}
      </span>
    </li>
  );
}

function QueueSection({ queue }: { queue: QueueOverview }) {
  const { rows, awaiting, coding, atLimit, stopped, noReserve, lastSpare } = queueFlow(queue);
  const [open, setOpen] = useState(queue.active_count > 0 || awaiting.length > 0);
  const c = queue.counts;
  const running = c.running ?? 0;
  const landed = c.landed ?? 0;
  const waiting = c.pending ?? 0;
  const failed = (c.failed ?? 0) + (c.blocked ?? 0);
  return (
    <div className="border-t border-separator-soft first:border-t-0">
      <button type="button" onClick={() => setOpen(!open)} className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-left transition-colors duration-150 hover:bg-fill/60">
        <span className="t-headline mono">{queue.name}</span>
        <span className="t-footnote flex flex-wrap items-center gap-x-2 text-label-2">
          {running > 0 && <span className="text-orange">{tr(board, "queues.inProgress", { n: running })}</span>}
          {running + waiting > 0 && <span>{tr(board, "queues.coding", { n: coding })}</span>}
          {awaiting.length > 0 && <span className="text-orange">{awaiting.length} {tr(board, "queues.lead")}</span>}
          {landed > 0 && <span className="text-green">{tr(board, "queues.landed", { n: landed })}</span>}
          {waiting > 0 && <span>{tr(board, "queues.waiting", { n: waiting })}</span>}
          {failed > 0 && <span className="text-red">{tr(board, "queues.failed", { n: failed })}</span>}
        </span>
        <span className="t-caption ml-auto shrink-0 text-label-3">{open ? tr(board, "queues.collapse") : tr(board, "queues.expand")}</span>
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
        <ol className="divide-y divide-separator-soft border-t border-separator-soft px-4">
          {rows.map((task) => <QueueTaskRow key={task.id} task={task} />)}
        </ol>
      )}
    </div>
  );
}

// Queues the wave dispatcher is driving right now (or the freshest finished
// one): every task's live phase, runner and model in one aligned grid.
function QueuesPanel({ queues }: { queues: QueueOverview[] }) {
  if (queues.length === 0) return null;
  const active = queues.filter((queue) => queue.active_count > 0 || queue.counts.done > 0);
  const shown = active.length > 0 ? active : [queues[0]];
  return (
    <section className="inset mb-4 overflow-hidden">
      <div className="group-header px-4 pt-3 pb-1">{tr(board, "queues.title")}</div>
      {shown.map((queue) => <QueueSection key={queue.file} queue={queue} />)}
    </section>
  );
}

export function SessionBoard({ pages, hasMore, loadingMore, loadMore, selectedWorker, onSelectWorker }: Props) {
  const session = pages[0]!;
  const live = session.active_count > 0;
  const c = session.counts;
  // Wave-queue phases make the header counts live: a worker sitting in
  // acceptance or review is neither running nor done, and the queue's own
  // pending/landed rows never pass through this session's worker list.
  const queues = useQueues().data?.queues ?? [];
  const { relevant, testing, reviewing, pending, landed, awaiting } = sessionFlow(pages, queues);
  const name = session.title ?? sessionLabel(session.id, session.unsessioned);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="@container shrink-0 px-4 pt-7 pb-4 md:px-8">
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
            {session.title_derived && session.title && <span className="text-label-3">{tr(board, "session.derived")}</span>}
          </p>
          {session.note && <p className="t-subhead mt-2 max-w-[72ch] text-label">{session.note}</p>}
        </motion.div>

        <div className="mt-4 grid grid-cols-2 items-center gap-x-4 gap-y-1 @min-[360px]:grid-cols-3 @min-[760px]:flex @min-[760px]:flex-wrap @min-[760px]:gap-x-5 @min-[760px]:gap-y-2">
          <Stat label={tr(board, "session.workers")} value={session.worker_count} />
          <Stat label={tr(board, "session.running")} value={c.running ?? 0} tone={live ? "text-orange" : "text-label-3"} />
          <Stat label={tr(board, "session.completed")} value={c.completed ?? 0} tone="text-green" />
          <Stat label={tr(board, "session.failed")} value={c.failed ?? 0} tone={(c.failed ?? 0) > 0 ? "text-red" : "text-label-3"} />
          <Stat label={tr(board, "session.timedOut")} value={c.timed_out ?? 0} tone={(c.timed_out ?? 0) > 0 ? "text-purple" : "text-label-3"} />
          <Stat label={tr(board, "session.lost")} value={c.lost ?? 0} tone={(c.lost ?? 0) > 0 ? "text-indigo" : "text-label-3"} />
          <Stat label={tr(board, "session.testing")} value={testing} tone={testing > 0 ? "text-orange" : "text-label-3"} />
          <Stat label={tr(board, "session.reviewing")} value={reviewing} tone={reviewing > 0 ? "text-blue" : "text-label-3"} />
          <Stat label={tr(board, "queues.lead")} value={awaiting} tone={awaiting ? "text-orange" : "text-label-3"} />
          <Stat label={tr(board, "session.landed")} value={landed} tone={landed > 0 ? "text-green" : "text-label-3"} />
          <Stat label={tr(board, "session.pending")} value={pending} tone={pending > 0 ? "text-label" : "text-label-3"} />
          <div className="col-span-2 w-full @min-[360px]:col-span-3 @min-[760px]:w-40"><StatusBar counts={session.counts} total={session.worker_count} /></div>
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

      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-8 md:px-8">
        <QueuesPanel queues={relevant} />
        <div className="group-header mb-2">{tr(board, "session.workersList")}</div>
        <WorkerLedger pages={pages} hasMore={hasMore} loadingMore={loadingMore} loadMore={loadMore} selected={selectedWorker} onSelect={onSelectWorker} />
      </div>
    </div>
  );
}
