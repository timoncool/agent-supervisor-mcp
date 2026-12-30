import { useInfiniteQuery, useQuery } from "@tanstack/react-query";

export type Status = "queued" | "running" | "completed" | "failed" | "cancelled" | "lost" | "timed_out";
export type Phase = "starting" | "thinking" | "command" | "editing" | "reporting" | null;

export interface NowLine {
  id: string;
  title: string;
  phase: Phase;
  current_action: string | null;
}

export interface SessionSummary {
  id: string;
  unsessioned: boolean;
  title: string | null;
  note: string | null;
  title_derived: boolean;
  worker_count: number;
  active_count: number;
  counts: Partial<Record<Status, number>>;
  project_roots: string[];
  first_created_at: string | null;
  last_activity_at: string | null;
  now: NowLine[];
  last_report: { id: string; title: string; text: string; at: string | null } | null;
}

export interface Overview {
  generated_at: string;
  store: string;
  total_workers: number;
  active_workers: number;
  total_sessions: number;
  offset: number;
  limit: number;
  has_more: boolean;
  sessions: SessionSummary[];
}

export interface WorkerRow {
  id: string;
  title: string;
  status: Status;
  phase: Phase;
  session_id: string | null;
  thread_id: string | null;
  goal: string | null;
  goal_status: string | null;
  model: string | null;
  runner: string | null;
  sandbox: string;
  project_root: string;
  worktree_path: string | null;
  branch: string | null;
  base_commit: string | null;
  owned_paths: string[];
  depends_on: string[];
  followup_of: string | null;
  resumed_from: string | null;
  run_count: number;
  current_action: string | null;
  last_message: string | null;
  changed_file_count: number;
  // The supervisor's own run of the dispatch-time acceptance commands.
  acceptance: "passed" | "failed" | "running" | "interrupted" | "cancelled" | null;
  landed_at: string | null;
  command_count: number;
  error: string | null;
  exit_code: number | null;
  pid: number | null;
  created_at: string | null;
  started_at: string | null;
  updated_at: string | null;
  completed_at: string | null;
  duration_ms: number | null;
}

export interface SessionDetail extends SessionSummary {
  check_times?: Record<string, string>;
  worker_ids?: string[];
  landed_ids?: string[];
  testing_ids?: string[];
  offset: number;
  limit: number;
  has_more: boolean;
  workers: WorkerRow[];
}

export interface CommandEntry {
  command: string | null;
  exit_code: number | null;
  status: string;
  completed_at: string;
}

export interface Usage {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
  turns: number;
}

export interface WorkerDetail extends WorkerRow {
  prompt: string | null;
  changed_files: string[];
  commands: CommandEntry[];
  reports: string[];
  native_goal: Record<string, unknown> | null;
  usage: Usage;
  notices: string | null;
  run_log: string | null;
  event_kinds: { kind: string; count: number }[];
}

export interface RawEvent {
  type: string;
  item?: { type?: string; command?: string; text?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export interface VersionCheck {
  checked_at: string;
  source: "registry" | "cache" | "stale-cache" | "offline" | "disabled";
  error: string | null;
  installed: { version: string; integrity: string | null; commit: string | null; source: string; path: string };
  latest: { version: string; integrity: string | null; shasum: string | null; published_at: string | null } | null;
  update_available: boolean;
  integrity_matches: boolean | null;
  install_command: string;
  notice: string | null;
}

export interface QueueRequirement {
  id: string;
  purpose: "typecheck" | "integration";
  keys?: string[];
  source_status?: "done" | "landed" | "failed" | "blocked" | "running";
  source_decision?: QueueTask["decision"];
  source_phase?: "coding" | "rework" | "queued" | "acceptance" | "probe" | "other";
}

export type CycleAction = "review" | "repair" | "prepare" | "publish" | "diagnose";
export type CycleStage = CycleAction | `${CycleAction}Queued` | "checkpoint" | "pickup" | "observing" | "held" | "escalated" | "retry" | "paused";

export interface QueueTask {
  waiting_on?: string[];
  non_coding?: boolean;
  build?: { stage: "waiting" | "active" | "group"; size?: number; kind: "acceptance" | "integration"; since: string };
  cycle?: {
    stage: CycleStage;
    next: CycleAction | "pickup" | "observing" | "held" | "escalated";
    returns: number | null;
    errors: number;
    problem: string | null;
    retry_at: string | null;
  };
  decision?: "needed" | "accepted" | "contract";
  transition_at?: string | null;
  requires?: QueueRequirement[];
  waived?: boolean;
  projection?: boolean;
  run_count?: number | null;
  acceptance?: WorkerRow["acceptance"] | "pending";
  landed_head?: string | null;
  manual_head?: string | null;
  resumed?: boolean;
  finished_at?: string | null;
  id: string;
  status: string;
  phase: string | null;
  runner: string | null;
  model: string | null;
  review_model: string | null;
  worker_id: string | null;
  depends_on: string[];
  error: string | null;
  updated_at: string | null;
}

export interface QueueRun {
  worker_id: string;
  run_count: number;
  session_id: string;
  kind: "coding" | "queued" | "testing" | "probe" | "other";
  relation: "planned" | "outside" | "unlinked";
  task_id: string | null;
}

export interface QueueActivity {
  primary: string;
  service: string;
  provider_limit?: number;
  runs: QueueRun[] | null;
}

export interface QueueOverview {
  autonomous?: boolean;
  paused?: boolean;
  capacity_error?: boolean;
  activity?: QueueActivity;
  lead_limit?: number | null;
  dispatcher?: boolean | null;
  name: string;
  file: string;
  updated_at: string;
  active_count: number;
  counts: Record<string, number>;
  tasks: QueueTask[];
}

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, path: string) {
    super(`${status} ${path}`);
    this.name = "ApiError";
    this.status = status;
  }
}

export function retryUnlessClientError(failureCount: number, error: Error): boolean {
  if (error instanceof ApiError && error.status >= 400 && error.status < 500) return false;
  return failureCount < 1;
}

async function get<T>(path: string): Promise<T> {
  const response = await fetch(path, { headers: { accept: "application/json" } });
  if (!response.ok) throw new ApiError(response.status, path);
  return (await response.json()) as T;
}

const LIVE_MS = 2500;
const IDLE_MS = 8000;

export function useVersion() {
  return useQuery({
    queryKey: ["version"],
    queryFn: () => get<VersionCheck>("/api/version"),
    staleTime: 10 * 60 * 1000,
    refetchInterval: 60 * 60 * 1000
  });
}

const SESSION_PAGE = 20;
const WORKER_PAGE = 40;

// Lists load a page at a time; the rail and the ledger ask for the next page
// when their last row scrolls into view. Polling refetches every loaded
// page, so a running batch keeps updating without resetting the scroll.
export function useOverview() {
  return useInfiniteQuery({
    queryKey: ["overview"],
    queryFn: ({ pageParam }) => get<Overview>(`/api/overview?limit=${SESSION_PAGE}&offset=${pageParam}`),
    initialPageParam: 0,
    getNextPageParam: (last) => (last.has_more ? last.offset + last.limit : undefined),
    refetchInterval: (query) => ((query.state.data?.pages[0]?.active_workers ?? 0) > 0 ? LIVE_MS : IDLE_MS)
  });
}

export function useSession(id: string | null) {
  return useInfiniteQuery({
    queryKey: ["session", id],
    queryFn: ({ pageParam }) => get<SessionDetail>(`/api/sessions/${encodeURIComponent(id!)}?limit=${WORKER_PAGE}&offset=${pageParam}`),
    initialPageParam: 0,
    getNextPageParam: (last) => (last.has_more ? last.offset + last.limit : undefined),
    enabled: id !== null,
    refetchInterval: (query) => ((query.state.data?.pages[0]?.active_count ?? 0) > 0 ? LIVE_MS : IDLE_MS)
  });
}

export function useWorker(id: string | null) {
  return useQuery({
    queryKey: ["worker", id],
    queryFn: () => get<WorkerDetail>(`/api/workers/${encodeURIComponent(id!)}`),
    enabled: id !== null,
    retry: retryUnlessClientError,
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === "running" || status === "queued" ? LIVE_MS : false;
    }
  });
}

// A receipt can change even when neither the dispatcher nor the session page does.
export function useQueues() {
  return useQuery({
    queryKey: ["queues"],
    staleTime: 2 * IDLE_MS,
    queryFn: () => get<{ queues: QueueOverview[] }>("/api/queues"),
    refetchInterval: (query) => (query.state.data?.queues.some(q => q.active_count > 0 || q.activity?.runs?.length) ? LIVE_MS : IDLE_MS)
  });
}

export function useEvents(id: string | null, enabled: boolean) {
  return useQuery({
    queryKey: ["events", id],
    queryFn: () => get<{ task_id: string; events: RawEvent[] }>(`/api/workers/${encodeURIComponent(id!)}/events?limit=400`),
    enabled: id !== null && enabled,
    refetchInterval: 4000
  });
}
