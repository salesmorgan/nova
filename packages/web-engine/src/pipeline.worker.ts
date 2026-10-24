/**
 * Pipeline worker entry (GAP-RT-01 Phase C).
 *
 * Runs the Nova project pipeline (parse -> component graph -> render) in a
 * **separate process** so that a large project never blocks the DevServer's
 * event loop (Studio API, SSE, other requests stay responsive), and so the
 * worker's own memory (parse/fragment caches) is accounted for outside the
 * 100 MB DevServer core budget.
 *
 * Protocol — newline-delimited JSON on stdin/stdout:
 *   request : `{ id, projectDir, options }`
 *   response: `{ id, ok: true, result }` | `{ id, ok: false, error }`
 *
 * The worker requires the *same* compiled `@nova/web-engine` module the server
 * uses, so there is exactly one implementation of the pipeline.
 */

import * as readline from "node:readline";
import { ProjectPipeline } from "./index.js";
import type { Diagnostic } from "@nova/diagnostics";
import type { ElementNode } from "@nova/project-model";
import type { PipelineOptions } from "./index.js";

/** JSON-serializable projection of a `PipelineResult` (the graph is a class). */
export interface PipelineProjection {
  success: boolean;
  html?: string;
  manifest?: unknown;
  diagnostics: Diagnostic[];
  scannedFiles: string[];
  totalTokens: number;
  entryRoot?: ElementNode;
  componentNames: string[];
  components: Record<string, ElementNode>;
  entryState?: Record<string, string | number | boolean>;
  /** The route fragments of a split build (F-07). */
  routeFragments?: Record<string, string>;
}

export interface PipelineWorkerRequest {
  id: number;
  projectDir: string;
  options: PipelineOptions;
}

export interface PipelineWorkerResponse {
  id: number;
  ok: boolean;
  result?: PipelineProjection;
  error?: string;
  /** The worker's own RSS in bytes (its caches live here, not in the server). */
  rss?: number;
}

async function handle(request: PipelineWorkerRequest): Promise<PipelineProjection> {
  const result = await ProjectPipeline.runAsync(request.projectDir, request.options);
  const componentNames: string[] = [];
  const components: Record<string, ElementNode> = {};
  const graph = result.graph;
  if (graph) {
    for (const name of graph.getComponentNames()) {
      const symbol = graph.getComponent(name);
      if (!symbol) continue;
      componentNames.push(name);
      components[name] = symbol.root;
    }
  }
  return {
    success: result.success,
    html: result.html,
    manifest: result.manifest ?? undefined,
    diagnostics: result.diagnostics,
    scannedFiles: result.scannedFiles,
    totalTokens: result.totalTokens,
    entryRoot: result.entryRoot,
    componentNames,
    components,
    entryState: result.entryState,
    routeFragments: result.routeFragments ?? undefined,
  };
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let request: PipelineWorkerRequest;
  try {
    request = JSON.parse(trimmed) as PipelineWorkerRequest;
  } catch {
    return;
  }
  handle(request)
    .then((result) => {
      const response: PipelineWorkerResponse = {
        id: request.id,
        ok: true,
        result,
        rss: process.memoryUsage().rss,
      };
      process.stdout.write(JSON.stringify(response) + "\n");
    })
    .catch((error: unknown) => {
      const response: PipelineWorkerResponse = {
        id: request.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        rss: process.memoryUsage().rss,
      };
      process.stdout.write(JSON.stringify(response) + "\n");
    });
});
