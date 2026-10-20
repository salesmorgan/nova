# Nova v6 QA Fix Report

## Changes applied

### Queue and promise lifecycle
- Added a cache-generation fence so work started before `ProjectPipeline.clearCache()` cannot publish late results or complete callers created after the reset.
- Made queue clears start a new revision epoch: a cancelled old high revision no longer blocks a lower revision submitted after the reset, and the new request waits safely for the old active slot to exit.
- Made resolver settlement idempotent and ensured external cancellation listeners are unregistered when a caller settles.
- Made caller cancellation settle promptly. A caller cancelling a shared queued revision does not cancel work that other callers still need.
- Changed queue-eviction handling to settle callers for the evicted revision and older superseded revisions while preserving callers covered by a genuinely active job.
- Removed empty `pendingResolvers` entries instead of retaining directory keys indefinitely.
- Added a pending-revision query to the queue so a rejected submission is considered covered only by work that can actually satisfy it.
- Retained active-job cleanup in `finally` blocks and added a regression test that blocks the runner to prove the job is active during cache clearing/eviction.

### Cache bounds and configuration
- Bounded completed pipeline results to 50 entries / 16 MiB of estimated retained data, including HTML, diagnostics, manifest, and component graph/tree estimates.
- Oversized result insertion now removes an older cached value for the same key instead of leaving stale data behind.
- Added validation for invalid queue capacity values and protected queue cleanup from errors in `onError` handlers.
- Prevented async work from repopulating the parse cache after a cache-generation reset.

### Cancellation responsiveness
- Added `WebCompiler.compileToHtmlAsync()`, which periodically yields to Node.js with `setImmediate` and checks cancellation between render chunks.
- The async project pipeline now uses the async renderer. The synchronous compiler API remains available for synchronous CLI/build paths.
- Added output-parity and mid-render cancellation regression tests for the async renderer.

### Test improvements
- Replaced tests that manually fabricated resolver entries with a test using an actually active pipeline job and the real queue clear/eviction path.
- Added bounded timeouts to queue/pipeline settlement tests.
- Added tests for oversized cache replacement, queue configuration validation, and async renderer cancellation.
- Added the missing `ElementNode` type import and annotations needed for strict checking of the test file.

## Verification performed

Passed in this environment:
- TypeScript build for all six packages (`core`, `diagnostics`, `language`, `project-model`, `web-engine`, `cli`).
- Typecheck for all six packages.
- Strict TypeScript check of `tests/baseline.test.ts`.
- Targeted Node regression checks for active-job `clearCache`, no stale cache writes, lower-revision resubmission after reset, queue revision replacement/eviction, prompt cancellation, bounded results cache, real multi-project queue saturation, oversized cache replacement, async/sync HTML output parity, cancellation during async rendering, and end-to-end project compilation.
- Synthetic renderer benchmark: synchronous rendering of 100,000 nodes took about 102 ms in this container and could not process event-loop cancellation until it returned; the async renderer yielded and responded to a cancellation scheduled during rendering. These timings are environment-specific, not performance guarantees.

The complete Vitest suite could not be started in this environment. The uploaded archive contained the Windows Rolldown native binary but not the Linux native binding required by the included Vitest/Vite version; network access was unavailable to restore the platform-specific dependency. This is a test-environment limitation, not a passing full-suite result.

## Re-run checks on Windows

Use a clean dependency install from the lockfile, then run:

```powershell
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
pnpm test
```

The root `package.json` now pins `pnpm@11.7.0` to align Corepack/package-manager behavior with the lockfile environment.

## Scope and remaining limitation

These fixes address the identified lifecycle, cache, cancellation, and testing defects. They do not constitute proof that the entire platform is defect-free. `compileToHtml()` and `runSync()` remain intentionally synchronous APIs; the interactive async pipeline now uses the cooperative async renderer.
