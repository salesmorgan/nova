# Project: Nova Tech Stack Audit, Remediation & Verification

## Architecture
The Nova tech stack is a modular, high-performance web development system comprising 6 workspace packages:
- `@nova/core`: Foundations for task concurrency, cooperative cancellation (`CancellationToken`), bounded LRU caching, and coalescing task queues.
- `@nova/diagnostics`: Unified error codes, diagnostic catalog, and diagnostic formatting utilities.
- `@nova/language`: Nova template language tokenizer, recursive-descent parser, AST representations, and AST serializer (`printNovaComponent`, `printNovaElement`).
- `@nova/project-model`: In-memory representation of Nova project manifests, component symbols, topological dependencies, and transactional document operations with undo/redo.
- `@nova/web-engine`: DevServer, compilation pipeline (`ProjectPipeline`), canvas preview bridge, SSE reload stream, and REST API (`/__nova_api/*`) for Visual Studio.
- `@nova/cli`: Command-line interface providing `nova dev`, `nova build`, and process lifecycle management.

## Feature Inventory
| # | Feature / Defect | Description | Milestone | Source |
|---|------------------|-------------|-----------|--------|
| 1 | F-LANG-1 (DEF-L1) | String Escape Round-Trip Corruption (Backslash duplication) | M1 | Explorer 1 |
| 2 | F-LANG-2 (DEF-L2) | Windows CRLF Escaped Newline tokenization | M1 | Explorer 1 |
| 3 | F-LANG-3 (DEF-L3) | Negative numbers rejection in Tokenizer & Parser | M1 | Explorer 1 |
| 4 | F-LANG-4 (DEF-L4) | Boolean and Number attribute value type mutation | M1 | Explorer 1 |
| 5 | F-LANG-5 (DEF-L5) | Button element children dropped during serialization | M1 | Explorer 1 |
| 6 | F-LANG-6 (DEF-L6) | Diagnostic false positives & error token double-reporting | M1 | Explorer 1 |
| 7 | F-PM-1 (DEF-P1)   | Uncaught error on cyclic subtree in `applyOperation` | M2 | Explorer 1 |
| 8 | F-PM-2 (DEF-P2)   | Uncaught TypeError on missing `node.children` | M2 | Explorer 1 |
| 9 | F-PM-3 (DEF-P3)   | Zombie component symbols on component rename in `ProjectGraph` | M2 | Explorer 1 |
| 10| F-PM-4 (DEF-P4)   | Recursion cycle hazard in `extractComponentDependencies` | M2 | Explorer 1 |
| 11| F-PM-5 (DEF-P5)   | Unbounded `undoStack` depth in `ProjectDocument` | M2 | Explorer 1 / 2 |
| 12| F-WEB-1 (DEF-W1)  | Watcher race condition destroys undo/redo history | M3 | Explorer 2 |
| 13| F-WEB-2 (DEF-W2)  | Missing CORS headers on `/__nova_api/*` GET/POST endpoints | M3 | Explorer 2 |
| 14| F-WEB-3 (DEF-W3)  | REST API `insert-node` node ID omission corrupts index | M3 | Explorer 2 |
| 15| F-WEB-4 (DEF-W4)  | Canvas preview element highlight preservation on reload | M3 | Explorer 2 |
| 16| F-CLI-1 (DEF-C5)  | CLI `devProject.stop()` signal listener leak (`process.once`) | M3 | Explorer 2 / 3 |
| 17| F-CORE-1 (DEF-C1) | `CancellationToken.onCancelled` uncaught error on pre-cancelled tokens | M4 | Explorer 3 |
| 18| F-CORE-2 (DEF-C2) | `BoundedTaskQueue` missing `maxConcurrency <= 0` validation | M4 | Explorer 3 |
| 19| F-CORE-3 (DEF-C3) | `BoundedLRUCache` `NaN` capacity and `maxBytes` validation | M4 | Explorer 3 |
| 20| F-CORE-4 (DEF-C4) | Redundant dead check in `CoalescingTaskQueue.pump()` | M4 | Explorer 3 |
| 21| F-DIAG-1 (DEF-C7) | Formatting and fingerprinting helpers in `@nova/diagnostics` | M4 | Explorer 3 |
| 22| F-BENCH-1 (DEF-B1)| Benchmark Test 6 RSS headroom & memory stabilization (<100MB) | M5 | Explorer 2 / 3 |
| 23| F-REGRESS-1       | Dedicated regression test suites for all identified defects | M5 | AC / Original Request |
| 24| F-VERIFY-1        | Clean workspace typecheck (0 errors) and all tests passing | M5 | AC / Original Request |

## Milestones
| # | Name | Scope | Dependencies | Status |
|---|------|-------|-------------|--------|
| M1| Language Parser & AST Round-Trip Robustness | Fix F-LANG-1 through F-LANG-6 in `@nova/language` | None | COMPLETED |
| M2| Project Model Transaction & Symbol Safety | Fix F-PM-1 through F-PM-5 in `@nova/project-model` | M1 | COMPLETED |
| M3| DevServer & Visual Studio Bidirectional Sync | Fix F-WEB-1 through F-WEB-4 and F-CLI-1 in `@nova/web-engine` & `@nova/cli` | M2 | COMPLETED |
| M4| Core Concurrency, Diagnostics & Queue Robustness | Fix F-CORE-1 through F-CORE-4 and F-DIAG-1 in `@nova/core` & `@nova/diagnostics` | None | COMPLETED |
| M5| Full Verification, Regression Test Suite & Benchmark (<100MB) | Comprehensive regression tests, `pnpm run typecheck`, `pnpm test`, `node benchmarks/run.js` RSS < 100MB | M1, M2, M3, M4 | COMPLETED |

## Interface Contracts
### `@nova/language` ↔ `@nova/project-model`
- `parse(src: string): NovaParsedDocument`: Returns AST where element attributes preserve primitive numbers and booleans or strings accurately.
- `printNovaElement(node: NovaElementNode): string`: Fully idempotent round-trip serializer where strings unescaped during parsing are escaped exactly once during serialization. `button` elements preserve child elements.

### `@nova/web-engine` ↔ `@nova/cli`
- `devProject(projectRoot: string, options: DevServerOptions)`: Returns handle with `.stop()` that removes all process signal listeners and cleans up file watchers without wiping undo history during internal visual operations.
- `DevServer`: `notifyUpdate(uri: string, fromInternalEdit?: boolean)`: Internal edits preserve in-memory `currentDocument`, `undoStack`, and `redoStack`.

### `@nova/core` ↔ All Packages
- `CancellationToken.onCancelled(cb: (reason?: string) => void)`: Always safe against callback throws, whether token is already cancelled or cancelled in the future.
- `BoundedTaskQueue` & `BoundedLRUCache`: Fail-fast with clear errors on invalid non-positive or NaN capacities.

## Code Layout
- `packages/core/src/index.ts`: Core concurrency, queues, tokens, LRU caches.
- `packages/diagnostics/src/index.ts`: Diagnostics catalog and formatting helpers.
- `packages/language/src/index.ts`: Tokenizer, Parser, Serializer (`printNovaElement`, `printNovaComponent`).
- `packages/project-model/src/index.ts`: `ProjectDocument`, `ProjectGraph`, transactions, undo/redo.
- `packages/web-engine/src/index.ts`: `DevServer`, `ProjectPipeline`, Studio API, Canvas preview.
- `packages/cli/src/index.ts`: CLI dev command and process lifecycle.
- `tests/`: Existing `baseline.test.ts` and new dedicated regression test suites.
- `benchmarks/run.js`: Performance and RSS memory benchmarks.
