# Throughput in the autonomous queue

The goal is more **verified changes on the target branch per hour** and less queueing, not just a busy worker display. One queue owner pulls the next compatible task as soon as a writing slot is released. Use the registered target, the same policy and the existing owner. Do not run a second scheduler to clear a backlog.

## Diagnose a stalled queue

1. Match the session, owner generation and current worker ID **and attempt** to the store. Check the active version, not just the Git worktree. A staged change does not update a running process. Check explicit stops first; do not erase a lease, policy or a failed test.
2. Measure remaining plan, lands in a fixed time window, time since last land, first attempts versus retries, dependency-ready work, held inputs, oldest wait by stage and active versus waiting builds. A retry is not a new task. Tests, reviews and queued requests are not coders. A single unsettled receipt is not evidence that the entire queue is offline.
3. Read the reason for a rejection. A broken checkout, cache, verifier or reviewer process is not a code defect. Preserve the candidate and retry only the failed stage. A substantive finding goes back to its author with evidence. Repeated failures enter diagnosis, not indefinite blind retries. Respect protected files and declared dependencies.
4. On a new target commit, keep the original contract. For a required author repair, only use the verified same-branch descendant with disjoint changes and the pinned input snapshot; otherwise use the conservative path. Never transfer a passing result across different trees. Validate the exact integrated candidate and reconcile the Git commit before crediting a land.
5. Change writing parallelism with `node _as/queue-capacity.mjs _as/queues/NAME.json N`. Lowering the limit drains excess jobs, not their work. This does not change a provider limit or create new independent work. Profile build resource contention separately.

## Cargo on Windows

A shared target is a cache, **not** a pool of independent compilers. Merely giving Cargo two different intermediate directories did not remove the shared artifact lock in our paired builds. Stable source paths keep incremental work useful. Keep the ordinary target and its reserve; add preparation lanes only on a host with measured spare CPU, RAM and disk. Do not disable Cargo locks or clean a shared target under running processes.

Host policy example, in `_as/queues/NAME.json.cargo-cache` (not in a task brief):

```json
{"target":"d:\\build\\jobs","reserveBytes":8589934592,"buildLanes":[1,2]}
```

- Replace the example by the canonical target of this queue. Provision normal, private host folders `%LOCALAPPDATA%/AgentSupervisor/cargo-cache/NAME/lane-N/prepare` and `.../lane-N/intermediate` for every requested lane. No junctions for those folders. The integers are identifiers, not an automatic function of the number of coders. The reserve is a low-water mark, not a storage estimate. Budget for all caches plus temporary linker output.
- Only the supported locked, offline package library tests with explicit target and recognized argument shapes qualify. Do not rewrite acceptance commands to force eligibility. An explicit build/incremental override, unsupported contract or unusable lane policy keeps the ordinary path.
- In each lane the extra compile-only invocation uses its own artifact and intermediate directories. The real command then uses the **declared** target, original flags, filters and the same intermediate directory. Compile-only is never acceptance. Check `cargo_lane`, `cargo_prepare_ms`, `cargo_prepare_exit_code`, actual exit codes and nonzero expected tests. Cancellation or timeout is not a pass.
- Compatible, independently owned changes can share a temporary build. Keep the common base, inputs, package, arguments, receipts and individual test coverage. An incompatible change goes alone. A failed group must be isolated, not counted as a failure of every author. The acceptance optimization does not replace final integration checks.
- Ready integration checks must make progress while compatible cohorts and old waiting requests compete. Do not move a started, claimed or receipted ticket. To retire the optimization, remove the optional `buildLanes` from the **host policy** while retaining the target and reserve. Let active checks drain; changes to code only affect processes that have loaded it. Do not duplicate a run to make a chart change.

## Measure before extending

Compare identical pinned inputs, flags, test names, counts and exit statuses on an isolated checkout. Keep cold and warm runs separate. Record wall time, queue wait, prepare time, exact test time, contention and final landed throughput. On a Windows reference workload with four independent edits and sixteen tests, individual checks took 154.6 s versus 51.2 and 49.3 s grouped. This tests the **build stage**, not end-to-end throughput. A separate two-job lock probe measured 5.25 s shared, 4.95 s separating intermediates only, 2.67 s separating both directories. Different repositories should rerun the comparison before selecting lane count.

References: [Cargo build cache](https://doc.rust-lang.org/cargo/reference/build-cache.html), [Cargo configuration](https://doc.rust-lang.org/cargo/reference/config.html#buildbuild-dir), [Cargo test](https://doc.rust-lang.org/cargo/commands/cargo-test.html), [merge queue groups](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue), [isolating failed batches](https://docs.mergify.com/merge-queue/batches/failures/).
