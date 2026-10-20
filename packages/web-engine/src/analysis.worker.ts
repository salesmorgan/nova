import { parentPort } from "node:worker_threads";
import { analyzeDocument, AnalyzeDocumentOptions } from "./analyze.js";

/**
 * Analysis worker entry (GAP-RT-01 Phase B). Speaks the `WorkerPool` message
 * protocol: `{ __novaType: "job", __novaJobId, request }` in, replies
 * `{ __novaType: "result", __novaJobId, ok, result?/error? }` out.
 */
function reply(envelope: Record<string, unknown>, message: Record<string, unknown>): void {
  const port = parentPort;
  if (!port) return;
  port.postMessage({ ...envelope, ...message });
}

function handleJob(message: Record<string, unknown>): void {
  const jobId = message.__novaJobId;
  try {
    const request = message.request;
    if (
      typeof request !== "object" ||
      request === null ||
      typeof (request as AnalyzeDocumentOptions).uri !== "string" ||
      typeof (request as AnalyzeDocumentOptions).text !== "string"
    ) {
      reply(message, { __novaType: "result", ok: false, error: "Malformed analysis request." });
      return;
    }
    const result = analyzeDocument(request as AnalyzeDocumentOptions);
    reply(message, { __novaType: "result", ok: true, result });
  } catch (error) {
    reply(message, {
      __novaType: "result",
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
  }
}

const port = parentPort;
if (port) {
  port.on("message", (message: unknown) => {
    if (typeof message !== "object" || message === null) return;
    if ((message as Record<string, unknown>).__novaType !== "job") return;
    handleJob(message as Record<string, unknown>);
  });
}
