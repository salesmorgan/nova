# Nova Test Infrastructure & 4-Tier Verification Architecture

## 1. Overview & Test Infrastructure Principles
The Nova test suite provides comprehensive regression, boundary, and end-to-end verification across the six workspace packages:
- `@nova/core`: Concurrency primitives, cooperative cancellation, bounded LRU caching, and coalescing task queues.
- `@nova/diagnostics`: Centralized diagnostic codes, error formatting, and deduplication fingerprints.
- `@nova/language`: Declarative component tokenizer, recursive-descent parser, AST representations, and canonical serializers.
- `@nova/project-model`: In-memory AST document manipulation, transactional operations, undo/redo history, and project dependency graphs.
- `@nova/web-engine`: DevServer, Visual Studio REST API, SSE live reload stream, compilation pipeline, and canvas preview bridge.
- `@nova/cli`: Command-line tools (`nova dev`, `nova build`, `nova check`) and process lifecycle management.

### Execution Framework & Isolation
- **Test Runner**: Vitest v5.0.4 with Node.js runtime and native TypeScript path aliasing (`vitest.config.ts`).
- **Test Isolation**: Every test is completely self-contained. Ephemeral directories (`tmp-*`) are used for file-system and DevServer tests, with automatic cleanup in `finally` blocks. Ephemeral HTTP ports are dynamically assigned or bound to random high-numbered ports to prevent port collisions.
- **Strict Typing**: The entire test suite compiles under strict TypeScript (`tsc --noEmit`) with 0 errors via `pnpm run typecheck`.

---

## 2. 4-Tier Test Methodology

The Nova test strategy is structured into four complementary verification tiers:

```
┌─────────────────────────────────────────────────────────────────┐
│ Tier 4: Real-World Workloads & Stress Testing                   │
│ (Rapid typing keystrokes, multi-component graphs, undo chains)  │
├─────────────────────────────────────────────────────────────────┤
│ Tier 3: Pairwise Combinatorial & Cross-Feature Integration      │
│ (Parse -> Modify -> Serialize idempotency, Studio + DevServer)  │
├─────────────────────────────────────────────────────────────────┤
│ Tier 2: Boundary Value Analysis (BVA) & Corner Cases            │
│ (CRLF escapes, negative numbers, empty nodes, cyclic subtrees)  │
├─────────────────────────────────────────────────────────────────┤
│ Tier 1: Category-Partition Core Functional Coverage             │
│ (Language syntax, Document transactions, Core queues, DevServer)│
└─────────────────────────────────────────────────────────────────┘
```

### 2.1 Tier 1: Category-Partition Functional Coverage
Equivalence partitioning divides inputs into valid and invalid partitions for each subsystem:

| Domain | Partition Category | Valid Partitions | Invalid / Error Partitions |
|---|---|---|---|
| **Language Tokenizer** | Character Classes | ASCII identifiers, alphanumeric literals, whitespace, single-line comments | Unterminated string, illegal symbols, unknown escape sequences |
| **Language Parser** | AST Hierarchy | Component declarations, render blocks, element trees, attribute lists, style mappings | Missing closing braces, malformed attribute delimiters, duplicate attributes, raw style attribute |
| **Language Serializer** | Output Formatting | Leaf elements (`text`, `image`), container elements (`view`), nested components | Non-string attribute coercion, button child element dropping |
| **Project Model** | Operations | `set-property`, `set-style`, `insert-node`, `remove-node`, `move-node` | Non-existent target ID, duplicate element ID, cyclic subtree insertion |
| **Project Model** | History | Sequential undo, sequential redo, redo invalidation on new mutation | Undo on empty stack, redo on empty stack |
| **Project Graph** | Dependencies | Linear dependencies, tree DAGs, leaf components, manifests | Cyclic imports, missing entry files, missing symbols |
| **DevServer & Studio**| HTTP API | `GET /__nova_studio`, `GET /__nova_api/status`, `GET /__nova_api/project`, `POST /__nova_api/operation`, `POST /__nova_api/undo`, `POST /__nova_api/redo` | Unknown API routes, malformed JSON body, invalid operation payload |
| **Task Queue** | Scheduling | Coalesced execution of latest revisions, FIFO task execution | Obsolete revision suppression, duplicate revision rejection |
| **LRU Cache** | Cache Eviction | Cache hit, cache miss, LRU ordering refresh on access | Capacity bound overflow, byte budget overflow |
| **Cancellation** | Cooperative Abort | Pre-execution abort, mid-execution check (`throwIfCancelled`), callback notification | Throwing callback isolation, double cancellation |

### 2.2 Tier 2: Boundary Value Analysis (BVA) & Corner Cases
Tests boundaries at extreme limits, zero-values, and edge invariants:

| Test ID | Subsystem | Boundary Condition | Expected Behavior |
|---|---|---|---|
| `BVA-LANG-01` | Language Tokenizer | String literals with Windows CRLF (`\r\n`) line continuations | Correctly parses escaped line breaks without premature termination |
| `BVA-LANG-02` | Language Tokenizer | Negative numbers (`-10`, `-0.5`, `-100px`) in attributes/styles | Recognizes `-` prefix as part of numeric literals rather than illegal tokens |
| `BVA-LANG-03` | Language Serializer | Empty elements with 0 attributes, 0 styles, and 0 children (`view {}`) | Emits canonical minimal declaration without trailing commas or broken braces |
| `BVA-LANG-04` | Language Serializer | Empty string attributes (`content: ""`) and special characters (`"Hello \"World\""`) | Correctly preserves empty strings and escapes quotes and backslashes |
| `BVA-PM-01` | Project Document | Cyclic subtree insertion (node referencing itself as child) | Safely detects cycle in `collectSubtreeIds`, rejecting operation without corrupting tree |
| `BVA-PM-02` | Project Document | Element node with undefined/missing `children` array | Defensively normalizes missing children array, avoiding `TypeError` |
| `BVA-PM-03` | Project Document | Single-child root, multi-level deeply nested hierarchy (depth > 20) | Handles deep tree indexing, traversal, and removal without stack overflow |
| `BVA-CORE-01` | Cancellation | Pre-cancelled token registering `onCancelled(cb)` | Executes callback immediately; callback exceptions do not crash runner |
| `BVA-CORE-02` | Task Queue | `BoundedTaskQueue` with `maxConcurrency: 1` vs multi-concurrency | Strictly serializes tasks when concurrency is 1; respects limits |
| `BVA-CORE-03` | LRU Cache | `BoundedLRUCache` with `capacity: 1` and byte-overflow insertions | Immediately evicts oldest entry upon second insertion; honors `maxBytes` |
| `BVA-CORE-04` | LRU Cache | Non-positive and zero capacity initialization (`capacity <= 0`) | Throws descriptive error `Capacity must be greater than 0` |

### 2.3 Tier 3: Pairwise Combinatorial & Cross-Feature Interactions
Tests multi-component interactions across module boundaries:

| Interaction ID | Subsystems Involved | Scenario Description | Verification Invariant |
|---|---|---|---|
| `PAIR-RT-01` | Language + Project Model | Parse AST -> Load Document -> Apply Mutations -> Serialize -> Parse AST | AST 2 strictly matches AST 1; serialization is fully idempotent |
| `PAIR-API-01` | DevServer + Visual Studio API | POST operation via REST API -> verify document version increment -> verify undo endpoint | Undo rolls back operation and decrements revision or restores previous value |
| `PAIR-SYNC-01`| DevServer + Project Pipeline | Visual mutation via API with internal notification flag (`notifyUpdate(true)`) | Internal edits preserve in-memory document, active undo stack, and reload preview |
| `PAIR-QUEUE-01`| Core Queue + Cancellation | Enqueue burst of revisions -> cancel midway token -> drain queue | Completed jobs reflect latest non-cancelled revisions; cancelled jobs abort safely |
| `PAIR-CACHE-01`| WebCompiler + LRU Cache | Repeated compile of identical and modified AST structures | Cache hits return identical HTML; modified nodes invalidate and recompile cleanly |

### 2.4 Tier 4: Real-World Workloads & Stress Testing
Simulates actual developer workflows, studio interaction patterns, and performance limits:

| Workload ID | Scenario Description | Stress Parameters | Acceptance Criteria |
|---|---|---|---|
| `LOAD-KEYSTROKE-01` | Rapid typing keystroke burst | 50 sequential revisions submitted to `CoalescingTaskQueue` in rapid succession | Only latest revision executes; intermediate obsolete tasks coalesced; 0 stranded promises |
| `LOAD-GRAPH-01` | Multi-component project dependency graph | 6 components with hierarchical imports (`App -> Header, Body, Footer; Body -> Card, Button`) | `getTopologicalOrder` resolves correct bottom-up compilation sequence; 0 circular traps |
| `LOAD-UNDO-01` | Extended undo/redo transaction chain | 15 sequential document mutations (inserts, style updates, property changes, moves) | Complete 15-step undo returns document to exact initial state; 15-step redo restores final state |
| `LOAD-DEV-01` | Visual Studio DevServer API concurrency | Multiple concurrent GET/POST requests against `/__nova_api/*` endpoints | Server handles all requests with HTTP 200/204; 0 unhandled promise rejections |

---

## 3. Project Feature Traceability Matrix

Every feature and defect identified in `PROJECT.md` is mapped to its primary verification tier and test location:

| Feature / Defect ID | Description | Milestone | Primary Verification Tier | Dedicated Test Location |
|---|---|---|---|---|
| **F-LANG-1 (DEF-L1)** | String Escape Round-Trip (Backslash duplication) | M1 | Tier 2 (BVA) & Tier 3 (Pairwise) | `tests/regression.test.ts` § Tier 2 & Tier 3 |
| **F-LANG-2 (DEF-L2)** | Windows CRLF Escaped Newline tokenization | M1 | Tier 2 (BVA) | `tests/regression.test.ts` § Tier 2 |
| **F-LANG-3 (DEF-L3)** | Negative numbers in Tokenizer & Parser | M1 | Tier 2 (BVA) | `tests/regression.test.ts` § Tier 2 |
| **F-LANG-4 (DEF-L4)** | Boolean and Number attribute value type mutation | M1 | Tier 1 (Functional) & Tier 3 (Pairwise) | `tests/regression.test.ts` § Tier 1 & Tier 3 |
| **F-LANG-5 (DEF-L5)** | Button element children dropped during serialization | M1 | Tier 1 (Functional) | `tests/regression.test.ts` § Tier 1 |
| **F-LANG-6 (DEF-L6)** | Diagnostic false positives & duplicate error reporting | M1 | Tier 1 (Functional) | `tests/regression.test.ts` § Tier 1 |
| **F-PM-1 (DEF-P1)** | Uncaught error on cyclic subtree in `applyOperation` | M2 | Tier 2 (BVA) | `tests/regression.test.ts` § Tier 2 |
| **F-PM-2 (DEF-P2)** | Uncaught TypeError on missing `node.children` | M2 | Tier 2 (BVA) | `tests/regression.test.ts` § Tier 2 |
| **F-PM-3 (DEF-P3)** | Zombie component symbols on rename in `ProjectGraph` | M2 | Tier 1 (Functional) & Tier 4 (Workload) | `tests/regression.test.ts` § Tier 1 & Tier 4 |
| **F-PM-4 (DEF-P4)** | Recursion cycle hazard in `extractComponentDependencies` | M2 | Tier 2 (BVA) | `tests/regression.test.ts` § Tier 2 |
| **F-PM-5 (DEF-P5)** | Unbounded `undoStack` depth in `ProjectDocument` | M2 | Tier 4 (Workload) | `tests/regression.test.ts` § Tier 4 |
| **F-WEB-1 (DEF-W1)** | Watcher race condition destroys undo/redo history | M3 | Tier 3 (Pairwise) | `tests/regression.test.ts` § Tier 3 |
| **F-WEB-2 (DEF-W2)** | Missing CORS headers on `/__nova_api/*` endpoints | M3 | Tier 1 (Functional) | `tests/regression.test.ts` § Tier 1 |
| **F-WEB-3 (DEF-W3)** | REST API `insert-node` node ID omission | M3 | Tier 2 (BVA) | `tests/regression.test.ts` § Tier 2 |
| **F-WEB-4 (DEF-W4)** | Canvas preview element highlight preservation on reload | M3 | Tier 1 (Functional) | `tests/regression.test.ts` § Tier 1 |
| **F-CLI-1 (DEF-C5)** | CLI `devProject.stop()` signal listener leak | M3 | Tier 1 (Functional) | `tests/regression.test.ts` § Tier 1 |
| **F-CORE-1 (DEF-C1)**| `CancellationToken.onCancelled` on pre-cancelled tokens | M4 | Tier 2 (BVA) | `tests/regression.test.ts` § Tier 2 |
| **F-CORE-2 (DEF-C2)**| `BoundedTaskQueue` non-positive concurrency validation | M4 | Tier 2 (BVA) | `tests/regression.test.ts` § Tier 2 |
| **F-CORE-3 (DEF-C3)**| `BoundedLRUCache` `NaN` capacity & byte validation | M4 | Tier 2 (BVA) | `tests/regression.test.ts` § Tier 2 |
| **F-CORE-4 (DEF-C4)**| `CoalescingTaskQueue.pump()` dead check cleanup | M4 | Tier 1 (Functional) | `tests/regression.test.ts` § Tier 1 |
| **F-DIAG-1 (DEF-C7)**| Diagnostic formatting & fingerprinting utilities | M4 | Tier 1 (Functional) | `tests/regression.test.ts` § Tier 1 |
| **F-BENCH-1 (DEF-B1)**| Benchmark Test 6 RSS headroom & stabilization (<100MB) | M5 | Tier 4 (Workload) | `benchmarks/run.js` |
| **F-REGRESS-1** | Dedicated regression test suite | M5 | All Tiers (1-4) | `tests/regression.test.ts` |
| **F-VERIFY-1** | Clean typecheck (0 errors) and all tests passing | M5 | Test Harness | Vitest & TSC |

---

## 4. Test Execution & Reporting

### Command Matrix
- **Run Full Test Suite**:
  ```powershell
  pnpm test
  ```
- **Run Dedicated Regression Suite Only**:
  ```powershell
  pnpm vitest run tests/regression.test.ts
  ```
- **Run Typecheck Verification**:
  ```powershell
  pnpm run typecheck
  ```
- **Run Memory & Performance Benchmarks**:
  ```powershell
  node benchmarks/run.js
  ```

### Acceptance Gates
1. `pnpm run typecheck` exits with 0 errors across all 6 packages.
2. `pnpm test` passes 100% of test cases in both `tests/baseline.test.ts` and `tests/regression.test.ts`.
3. Zero hanging promises or unhandled promise rejections on task queue drains and server stops.
4. Ephemeral file-system directories and HTTP servers are cleaned up completely after each test.
