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
