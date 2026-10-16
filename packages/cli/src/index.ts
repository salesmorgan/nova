/**
 * @nova/cli Core Logic
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { Tokenizer, Parser } from "@nova/language";
import { NovaProjectManifest } from "@nova/project-model";
import { WebCompiler } from "@nova/web-engine";

function assertPathInside(baseDir: string, targetPath: string, label: string): string {
  const resolved = path.resolve(baseDir, targetPath);
  const rel = path.relative(baseDir, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Security violation: ${label} '${targetPath}' escapes root directory '${baseDir}'`);
  }
  return resolved;
}

function atomicWriteFileSync(filePath: string, content: string): void {
  const tmpPath = `${filePath}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmpPath, content, "utf-8");
  fs.renameSync(tmpPath, filePath);
}

export function initProject(projectDir: string, projectName: string): boolean {
  try {
    const targetPath = assertPathInside(projectDir, projectName, "Project name");

    if (fs.existsSync(targetPath)) {
      console.error(`Error: Directory '${projectName}' already exists.`);
      return false;
    }

    fs.mkdirSync(path.join(targetPath, "src"), { recursive: true });

    const manifest: NovaProjectManifest = {
      name: projectName,
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nova",
      settings: {
        mediaOptimization: true,
        theme: "system",
      },
    };

    atomicWriteFileSync(
      path.join(targetPath, "nova.project.json"),
      JSON.stringify(manifest, null, 2)
    );

    const sampleComponent = `// Nova Component
component App {
  render {
    view(class: "app-container") {
      text(content: "Hello from Nova Platform!")
      button(label: "Click Me", onClick: "handleClick()")
    }
  }
}
`;

    atomicWriteFileSync(path.join(targetPath, "src", "index.nova"), sampleComponent);

    console.log(`\n  Nova project '${projectName}' initialized successfully!`);
    console.log(`  Structure created:`);
    console.log(`    ${projectName}/`);
    console.log(`      nova.project.json`);
    console.log(`      src/index.nova\n`);
    return true;
  } catch (err) {
    console.error(`Initialization failure: ${String(err)}`);
    return false;
  }
}

export function checkProject(projectDir: string): boolean {
  try {
    const manifestPath = path.join(projectDir, "nova.project.json");
    if (!fs.existsSync(manifestPath)) {
      console.error(`Error: No 'nova.project.json' found in ${projectDir}`);
      return false;
    }

    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as NovaProjectManifest;
    const entryFile = assertPathInside(projectDir, manifest.entry, "Manifest entry");

    if (!fs.existsSync(entryFile)) {
      console.error(`Diagnostic Error: Entry file '${manifest.entry}' not found.`);
      return false;
    }

    const source = fs.readFileSync(entryFile, "utf-8");
    const tokenizer = new Tokenizer(source);
    const tokens = tokenizer.tokenize();
    const parser = new Parser(tokens, entryFile);
    const result = parser.parse();

    console.log(`\n Checking project '${manifest.name}'...`);
    console.log(` Entry: ${manifest.entry}`);
    console.log(` Tokens parsed: ${tokens.length}`);
    console.log(` Root element tag: <${result.root?.tag || "none"}>`);

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    if (errors.length === 0) {
      console.log(` Diagnostics: 0 errors, ${result.diagnostics.length} findings. Project is clean!\n`);
      return true;
    } else {
      console.log(` Diagnostics: ${result.diagnostics.length} findings (${errors.length} blocking errors):`);
      for (const d of result.diagnostics) {
        console.log(`   [${d.severity.toUpperCase()}] ${d.code}: ${d.message}`);
      }
      console.log("");
      return false;
    }
  } catch (err) {
    console.error(`Check failed: ${String(err)}`);
    return false;
  }
}

export function buildProject(projectDir: string, outDir = "dist"): boolean {
  try {
    const manifestPath = path.join(projectDir, "nova.project.json");
    if (!fs.existsSync(manifestPath)) {
      console.error(`Error: No 'nova.project.json' found in ${projectDir}`);
      return false;
    }

    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as NovaProjectManifest;
    const entryFile = assertPathInside(projectDir, manifest.entry, "Manifest entry");

    if (!fs.existsSync(entryFile)) {
      console.error(`Error: Entry file '${manifest.entry}' not found.`);
      return false;
    }

    const source = fs.readFileSync(entryFile, "utf-8");
    const tokenizer = new Tokenizer(source);
    const parser = new Parser(tokenizer.tokenize(), entryFile);
    const result = parser.parse();

    const hasErrors = result.diagnostics.some((d) => d.severity === "error");
    if (hasErrors || !result.root) {
      console.error(`Build aborted: Project has blocking syntax/diagnostic errors.`);
      return false;
    }

    const compiler = new WebCompiler();
    const html = compiler.compileToHtml(result.root, { title: manifest.name });

    const targetOut = assertPathInside(projectDir, outDir, "Output directory");
    fs.mkdirSync(targetOut, { recursive: true });
    atomicWriteFileSync(path.join(targetOut, "index.html"), html);

    console.log(`\n  Build complete! Output emitted to '${outDir}/index.html'\n`);
    return true;
  } catch (err) {
    console.error(`Build failed: ${String(err)}`);
    return false;
  }
}

export async function devProject(projectDir: string, port = 3000): Promise<void> {
  const manifestPath = path.join(projectDir, "nova.project.json");
  if (!fs.existsSync(manifestPath)) {
    console.error(`Error: No 'nova.project.json' found in ${projectDir}`);
    process.exit(1);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as NovaProjectManifest;
  const entryFile = path.resolve(projectDir, manifest.entry);

  const { DevServer } = await import("@nova/web-engine");
  const server = new DevServer();
  await server.start(entryFile, port);

  console.log(`\n  Nova dev server running at: http://localhost:${port}`);
  console.log(`  Live preview watching: ${manifest.entry}\n`);
}
