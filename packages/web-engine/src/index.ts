/**
 * @nova/web-engine - HTML/CSS Compiler & Lightweight Dev Server
 * Renders Nova ElementNode trees to standard web output without third-party frameworks.
 */

import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import { ElementNode } from "@nova/project-model";
import { Tokenizer, Parser } from "@nova/language";

export interface CompileOptions {
  title?: string;
  enableLiveReload?: boolean;
  port?: number;
  allowRawHtml?: boolean;
}

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function sanitizeCssValue(val: string | number): string {
  const str = String(val);
  // Neutralize javascript: or expression() injections in CSS styles
  if (/javascript\s*:/i.test(str) || /expression\s*\(/i.test(str) || /url\s*\(\s*['"]?data:/i.test(str)) {
    return "inherit";
  }
  return escapeHtml(str);
}

export function sanitizeAttributeValue(attrName: string, val: string | number | boolean): string {
  const str = String(val);
  const lowerName = attrName.toLowerCase();

  // Strip inline JS event handlers if passed as attributes
  if (lowerName.startsWith("on")) {
    return "";
  }

  // Sanitize URLs in href, src, action
  if (lowerName === "href" || lowerName === "src" || lowerName === "action") {
    const trimmed = str.trim().toLowerCase();
    if (trimmed.startsWith("javascript:") || trimmed.startsWith("vbscript:") || trimmed.startsWith("data:text/html")) {
      return "#";
    }
  }

  return escapeHtml(str);
}

export class WebCompiler {
  /**
   * Compiles an ElementNode tree into valid semantic HTML5 with strict context escaping.
   */
  public compileToHtml(root: ElementNode, options: CompileOptions = {}): string {
    const title = escapeHtml(options.title || "Nova App");
    const bodyHtml = this.renderNode(root, options.allowRawHtml ?? false);

    const liveReloadScript = options.enableLiveReload
      ? `
    <script>
      // Nova Event-Driven Live Reload (Zero Idle CPU)
      const evtSource = new EventSource('/__nova_live');
      evtSource.onmessage = function(event) {
        if (event.data === 'reload') {
          window.location.reload();
        }
      };

      // Nova Zero-GPU Throttle: Freeze animations & repaints when tab is backgrounded
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
          document.body.classList.add('nova-paused');
        } else {
          document.body.classList.remove('nova-paused');
        }
      });
    </script>`
      : "";

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <style>
    /* Default Nova Engine Canvas CSS */
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; background: #0f172a; color: #f8fafc; padding: 2rem; }
    .app-container { max-width: 800px; margin: 0 auto; background: #1e293b; border-radius: 12px; padding: 2rem; box-shadow: 0 4px 6px -1px rgb(0 0 0 / 0.1); }
    .hero-title { font-size: 2rem; font-weight: bold; margin-bottom: 1rem; color: #38bdf8; }
    .primary-btn { background: #38bdf8; color: #0f172a; border: none; padding: 0.75rem 1.5rem; border-radius: 8px; font-weight: 600; cursor: pointer; transition: background 0.2s; }
    .primary-btn:hover { background: #0284c7; }

    /* Low-GPU Optimization Rules */
    body.nova-paused *, body.nova-paused *::before, body.nova-paused *::after {
      animation-play-state: paused !important;
      transition: none !important;
    }
  </style>
</head>
<body>
  ${bodyHtml}
  ${liveReloadScript}
</body>
</html>`;
  }

  private renderNode(node: ElementNode, allowRawHtml: boolean): string {
    // Tag mapping
    let htmlTag = "div";
    if (node.tag === "text") htmlTag = "p";
    if (node.tag === "button") htmlTag = "button";
    if (node.tag === "image") htmlTag = "img";

    const attrs: string[] = [];
    for (const [k, v] of Object.entries(node.attributes)) {
      if (k === "content" || k === "label") continue; // Rendered into element inner content
      const sanitized = sanitizeAttributeValue(k, v);
      if (sanitized) {
        attrs.push(`${escapeHtml(k)}="${sanitized}"`);
      }
    }

    const inlineStyles = Object.entries(node.styles)
      .map(([k, v]) => `${this.camelToKebab(k)}: ${sanitizeCssValue(v)}`)
      .join("; ");
    if (inlineStyles) {
      attrs.push(`style="${inlineStyles}"`);
    }

    const attrStr = attrs.length > 0 ? " " + attrs.join(" ") : "";
    let content = "";

    if (node.attributes.content !== undefined) {
      const raw = String(node.attributes.content);
      content += allowRawHtml ? raw : escapeHtml(raw);
    }
    if (node.attributes.label !== undefined) {
      const raw = String(node.attributes.label);
      content += allowRawHtml ? raw : escapeHtml(raw);
    }

    for (const child of node.children) {
      if (typeof child === "string") {
        content += allowRawHtml ? child : escapeHtml(child);
      } else {
        content += this.renderNode(child, allowRawHtml);
      }
    }

    return `<${htmlTag}${attrStr}>${content}</${htmlTag}>`;
  }

  private camelToKebab(str: string): string {
    return str.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
  }
}

export class DevServer {
  private server?: http.Server;
  private currentVersion = 1;
  private compiler = new WebCompiler();
  private sseClients: Set<http.ServerResponse> = new Set();
  public readonly host = "127.0.0.1";

  public start(entryFile: string, port = 3000, host = "127.0.0.1"): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        // SSE Event-Stream endpoint for 0-idle-CPU live reload
        if (req.url === "/__nova_live") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
          });
          res.write("data: connected\n\n");
          this.sseClients.add(res);

          req.on("close", () => {
            this.sseClients.delete(res);
          });
          return;
        }

        try {
          if (!fs.existsSync(entryFile)) {
            res.writeHead(404, { "Content-Type": "text/plain" });
            res.end(`Entry file ${entryFile} not found.`);
            return;
          }

          const source = fs.readFileSync(entryFile, "utf-8");
          const tokenizer = new Tokenizer(source);
          const tokens = tokenizer.tokenize();
          const parser = new Parser(tokens, entryFile);
          const result = parser.parse();

          if (!result.root) {
            res.writeHead(500, { "Content-Type": "text/plain" });
            res.end("Failed to parse component root.");
            return;
          }

          const html = this.compiler.compileToHtml(result.root, {
            enableLiveReload: true,
            title: path.basename(entryFile),
          });

          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(html);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end(`Compilation error: ${String(err)}`);
        }
      });

      this.server.listen(port, host, () => {
        resolve(port);
      });

      this.server.on("error", (err) => {
        reject(err);
      });
    });
  }

  public notifyUpdate(): void {
    this.currentVersion++;
    for (const client of this.sseClients) {
      try {
        client.write("data: reload\n\n");
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  public stop(): Promise<void> {
    return new Promise((resolve) => {
      for (const client of this.sseClients) {
        try {
          client.end();
        } catch {}
      }
      this.sseClients.clear();

      if (this.server) {
        this.server.close(() => resolve());
      } else {
        resolve();
      }
    });
  }
}
