# Nova Platform: Performance & Low-Memory-First Architecture Policy

> **Status:** Active Architectural Policy  
> **Target Baseline:** Minimum 4 GB RAM, Dual-core CPU, Integrated graphics (Windows 10/11)  
> **Primary Rule:** Simplicity and low resource consumption are architectural constraints from day one, not retrofits.

---

## 1. Hardware Targets & Budgets

Nova is designed to run responsively on low-end hardware without requiring cloud infrastructure for local editing, diagnostics, and preview.

| Tier | Specifications | Operational Expectation |
| :--- | :--- | :--- |
| **Minimum Target** | 4 GB RAM, 2 CPU cores, Integrated GPU | Code editor, diagnostics, single live preview, CSS animations, incremental rebuilds. |
| **Comfortable Target** | 8 GB RAM, 4 CPU cores, Entry-level GPU | Larger projects, complex previews, local image processing. |
| **Advanced Workloads** | 16+ GB RAM, Multi-core CPU, Dedicated GPU | Demanding video timelines, optional local AI inference models. |

---

## 2. Process Tree & Memory Budgets

These budgets apply across the **entire application process tree** (main shell + language workers + preview process):

| Metric | Target Limit | Measurement Condition |
| :--- | :--- | :--- |
| **Idle CPU** | < 1.0% | After startup settles and no user interaction is occurring |
| **Idle GPU** | Near 0% | No active animations or transitions running |
| **Editor Idle RAM** | 250 – 350 MB | Workspace open, source editor active, background indexing settled |
| **Editor + Small Live Preview** | 400 – 600 MB | 1 active preview running with hot-reload listening |
| **Frame Rate** | 60 FPS | During normal UI interaction, property tweaking, and scrolling |
| **Keystroke-to-Diagnostic Latency** | < 50 ms (p95) | Fast-path syntax and token check |

---

## 2.1 Budget Scopes & The Split-Budget Model

The numbers above describe the **full desktop process tree**. Automated checks
operate on a *smaller, stricter* scope, so several different limits exist at
once. They are **not interchangeable** — always state which scope a number
belongs to.

> **Single source of truth:** the automated limits are defined once in
> `@nova/core` as `PERFORMANCE_LIMITS` (`devServerRssBudgetMb`,
> `harnessRssCeilingMb`, `studioMeterWarnMb`), with helpers
> `isDevServerRssUnderBudget()` / `isHarnessRssUnderCeiling()`. The benchmark
> gate, the DevServer status endpoint, and the Studio memory meter all read from
> it, so the code and this table cannot drift. If a limit changes, change it
> **in `@nova/core` first**, then update the table below.

| Scope | Measured by | Budget | Kind |
| :--- | :--- | :--- | :--- |
| **Core runtime** — headless editor/compiler process (`DevServer`) | `benchmarks/run.js` Test 6 → `benchmarks/dev_server_probe.js` **child process**, post-GC | **< 100 MB RSS** (currently ~66 MB) | Product budget · **CI gate** |
| **Full desktop IDE process tree** — shell + workers + preview webview | OS task manager / manual | §2 targets (idle 250–350 MB; with live preview 400–600 MB) | Product target |
| **Benchmark harness driver** — the test script's own process (fixtures/ASTs/metrics only) | `benchmarks/run.js` final snapshot (no final GC) | < 250 MB RSS (Linux CI: `linuxRssMarginMb` covers the interpreter floor — measured CI variance 163.8-266.5 MB on an identical harness) | Test-driver smoke cap (not a product budget) |
| **On-demand workloads** — media/AI/encoder workers | per-worker instrumentation | see §2.2 | Lazy, bounded, evictable |
| **Pipeline worker** — the project pipeline's own process (`pipeline.worker.js`, GAP-RT-01 Phase C) | reported by `benchmarks/dev_server_probe.js` as `pipelineWorkerRssMB` | currently ~59 MB (it holds the parse/fragment caches) | Reported **separately** from the core figure, so the 100 MB gate is never understated |

**Why the core budget (100 MB) is lower than the desktop targets:**
it measures the **headless Node process only** — no webview, no GPU process, no
worker pool. It is deliberately stricter so the core editor stays viable on the
4 GB minimum-target machine even before the shell exists. The desktop numbers in
§2 include a webview plus workers, hence the larger range.

**Measurement isolation (important):** the core sample is taken from a **dedicated
child process** (`benchmarks/dev_server_probe.js`) that contains *only* the
editor/compiler server — it does **not** include the benchmark driver's fixtures,
ASTs or metrics. This is an **accurate** measure of the headless DevServer
footprint (the harness driver figure in §2 scope 3 is a different process and is
**not** a product budget). An earlier in-process measurement over-counted by
~25 MB because it shared memory with the driver.

**Current headroom (measured):** the isolated core sample sits at **~66 MB of the
100 MB budget**, i.e. roughly **34 MB of headroom** (driver baseline ~42 MB,
harness end-of-run ~81 MB). Per Rule 1, new capabilities must still move
off-process rather than raise the core number (see §2.2).

**Enforcement:** `node --expose-gc --max-old-space-size=128 benchmarks/run.js`
exits non-zero if the isolated DevServer core exceeds 100 MB **or** the harness
driver exceeds 250 MB. If the probe child cannot report a measurement, the core
gate **fails** (it never passes on a missing sample).

**Platform note (Linux CI):** the gate allows a **+40 MB Linux margin**
(`PERFORMANCE_LIMITS.linuxRssMarginMb`, applied only when
`process.platform === "linux"`). An idle Node 24 process floors at ~118 MB RSS
on Linux/glibc (larger V8 arenas + mmap'd runtime pages) versus ~98 MB on
Windows — the *product budget* gates what the editor/compiler allocate on top
of that interpreter floor, not the floor itself. The 100 MB production figure
(and the Studio meter's warn/danger thresholds) remain the Windows-calibrated
budget and are unchanged on every other platform.

**Language-kernel slice (measured Oct 2026, Windows, real napi addon):**
`node bench/perf-budget.mjs --language-only` runs the language slice: the
TypeScript engine vs the Rust kernel (`@nova/language-kernel-rs`, addon mode)
on a 20-card project source (2.5 KB) and a 749-node nested source (40 KB):

| Corpus | TS tokenize p50 | Rust JSON wire p50 | Rust zero-copy wire p50 | Speedup (best wire) |
| :--- | --- | --- | --- | --- |
| 20-card project source (2.5 KB) | 0.016 ms | 0.201 ms | 0.082 ms | 0.2x |
| nested 749-node source (40 KB) | 0.324 ms | 3.56 ms | 1.476 ms | 0.22x |

**Interpretation (measured, not assumed):** the zero-copy wire
(`tokenizeBuf`: flat `Int32Array` fields + a values arena, no per-token
JSON objects in Rust, no `JSON.parse` in JS) removed ~2.5x of pure wire
cost over the first JSON-string protocol - and isolated from the
token-object decode loop, the addon call itself is 0.41 ms on 40 KB (about
1.6x TS). The remaining measured gap is the JS-side `Token` object decode
(~70 ns/token: the loader builds 15k objects from the flat arrays for the
TS parser; JSON.parse cost ~1.9 ms on the same corpus). At editor sizes
(< 50 KB) the TS tokenizer stays the fastest shipped path; the wire work's
value is that the kernel's true lexing cost is now visible and the further
step is defined: a buffer-consuming TS Parser (zero Token allocation at
the boundary) would land the whole lexical+parse path near ~1.9 ms-on-40KB
vs TS 1.49 ms - the flattening remains **not** justified by speed, so the
`NOVA_LANGUAGE_KERNEL=1` flag stays opt-in and the default stays TS. The
kernel's purpose remains the break-away (engine sovereignty), with the
CLI fallback for CI.

---

## 2.2 On-Demand Workload Budgets (implements Rule 1)

Per Rule 1 (*load on demand only*), media pipelines, encoders and AI workers are
**never part of the core budget**. They are spawned lazily, bounded, and evicted
when idle, so an idle editor always returns to the core footprint.

| Workload | Concurrency (min target / comfortable) | Resident budget | Lifecycle |
| :--- | :--- | :--- | :--- |
| Image worker (resize/crop/compress/convert) | 1 / 2 | ≤ 256 MB | Spawn on first use; evict after idle timeout |
| Video worker (FFmpeg transcode/trim) | 1 / 1 | ≤ 512 MB | One job at a time; never initialised at boot |
| AI inference worker | 1 / 1 | Model-dependent; documented per model | Opt-in; unload after idle timeout |
| Asset index / catalog | Shares the core process until it would exceed it | Counts toward the 100 MB core budget initially | Move to a worker once it pushes core over budget |

**Hard rule:** if a capability cannot fit within the core budget, it **moves
off-process or is loaded on demand** — the 100 MB core budget is never raised to
accommodate a feature. The core CI gate must still pass **while workers are
idle**, which is the normal state.

---

## 3. The Six Architectural Rules

1. **Load On-Demand Only:** Never initialize media pipelines, video encoders (FFmpeg), AI workers, or plugin registries during platform boot.
2. **Single Application Shell:** Leverage the native operating system webview (e.g. Tauri / WebView2 on Windows) rather than launching redundant Chromium browser instances.
3. **Fine-Grained Invalidation:** When a user tweaks a single style, attribute, or property, only update that node in the DOM/preview. Never trigger full project rebuilds for atomic edits.
4. **Zero Duplicate State:** Eliminate duplicate copies of ASTs, raw text, and virtual DOMs. Caches must be strictly bounded with LRU policies.
5. **Sleep When Idle:** Avoid polling intervals. Use OS file watchers (`ReadDirectoryChangesW`), cancel stale computation tokens immediately when new typing occurs, and shut off animation loops when windows are unfocused.
6. **Graceful Degradation:** When available system memory is low, automatically drop non-essential caches, throttle background tasks to single concurrency, and suspend inactive preview tabs before ever compromising source file safety.

---

## 4. Resource Allocation for Background Tasks

- **Concurrency Limits:** Maximum 1 parallel worker on dual-core/4 GB systems.
- **Cancellation Tokens:** All background parsing, semantic checking, and asset transformation tasks must accept a `CancellationToken` and exit cooperatively upon keystroke invalidation.
- **Cache Eviction:** Fixed memory budgets for in-memory AST and diagnostic stores.
