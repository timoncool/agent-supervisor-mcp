# Studio batch admission

This is an optional library for the local coordinator, not a new MCP tool.
Normal CLI and MCP dispatch still use the same worker contracts.

1. Keep one inert plan and one ledger for the repository. Lane files are projections, not independent schedulers. Use `previewWave(plan, integrated, running)` from `src/app/studio-wave.js` for candidate selection. The coordinator must verify each accepted commit is on the current integration branch before supplying the ID → SHA map. The helper checks shape and ancestry in the task graph, not Git history. Never supply a review-only completion as an integrated commit.
2. Set a unique lane per concurrent slot and explicit provider limits. Supply project-relative read_paths and owned_paths. Both directions of read/write overlap and write/write overlap serialize, including directories. Read-only sharing is allowed. Give manual gates to the lead, never to a model.
3. Resolve all templates, pin workspace.base_ref to the integrated SHA, prepare immutable context and run preflight_worker. Put the returned preflight_id into the corresponding brief once it passes. The dispatch service checks the actual result and runtime contract. Do not copy probe IDs between tasks.
4. For the local auto-review wrapper, materialize just the ready independent batch. Use strict_wave=true, active=true, base_commit, provider_limits, and pending tasks with absolute cwd and brief, runner, model, lane, read_paths, owned_paths and an empty depends_on array. Retain all edges in the master plan. validateWave checks the whole snapshot before dispatch; use --no-land, at most three review rounds. Never run two schedulers against the same batch.
5. verifiedChecks requires the matching run, a non-stale passed result, and a successful result for each stated command in order. Inspect actual test counts, the test diff and the complete diff separately. The lead owns integration, one change at a time. On interruption reconcile the database and existing worker IDs before planning a fresh batch.

The optional wrapper and local runner configurations are outside this repository. No machine-specific paths or credentials are required by the library.
