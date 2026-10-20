# Original User Request

## Initial Request — 2026-10-17T09:42:34Z

Perform a comprehensive codebase audit, defect triage, root-cause repair, and regression test verification across all packages in the Nova tech stack repository.

Working directory: c:/Users/sudha/Downloads/my own techstack
Integrity mode: development

## Requirements

### R1. Comprehensive Static & Runtime Defect Audit and Remediation
Inspect all 6 packages (`@nova/core`, `@nova/diagnostics`, `@nova/project-model`, `@nova/language`, `@nova/web-engine`, `@nova/cli`) for edge-case bugs, type safety flaws, uncaught errors, concurrency hazards, and missing error handling. Fix confirmed defects with targeted, minimal code modifications.

### R2. Language Parser & AST Round-Trip Robustness
Verify that the Tokenizer, Parser, and AST Serializer (`printNovaComponent`, `printNovaElement`) handle all valid Nova template syntax, escaped strings, multi-line attributes, comments, custom component expansion, and primitive element tags without syntax failures or diagnostic false positives.

### R3. Visual Studio & DevServer Bi-Directional Synchronization
Ensure the lightweight Visual Studio interface (`/__nova_studio`), canvas preview bridge, and REST API (`/__nova_api/`) correctly synchronize document operations (`set-property`, `set-style`, `insert-node`, `remove-node`), undo/redo history, and handle external file edits gracefully without state corruption.

### R4. Task Queue Concurrency, Cancellation, and Eviction Safety
Verify that `CoalescingTaskQueue` and `ProjectPipeline` handle rapid compilation keystrokes, cancellation tokens, job eviction, and cache invalidation without stranding promises, dropping active-job callers, or leaking memory.

## Acceptance Criteria

### Automated Verification
- [ ] `pnpm run typecheck` passes cleanly across all workspace packages with 0 errors.
- [ ] `pnpm test` passes all tests with 0 failures.
- [ ] `node benchmarks/run.js` passes all benchmark suites, maintaining process RSS strictly below the 100 MB budget.
- [ ] Every identified and fixed defect includes a dedicated regression test reproducing the failure prior to fix.
- [ ] Zero unhandled promise rejections, hanging queue tasks, or race conditions during rapid editing and server shutdown.
