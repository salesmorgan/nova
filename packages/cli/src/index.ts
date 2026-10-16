/**
 * @nova/cli Core Logic
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { Tokenizer, Parser } from "@nova/language";
import { NovaProjectManifest } from "@nova/project-model";
import { WebCompiler } from "@nova/web-engine";

export function initProject(projectDir: string, projectName: string): void {
  const targetPath = path.resolve(projectDir, projectName);

  if (fs.existsSync(targetPath)) {
    console.error(`Error: Directory '${projectName}' already exists.`);
    process.exit(1);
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

  fs.writeFileSync(
    path.join(targetPath, "nova.project.json"),
    JSON.stringify(manifest, null, 2),
    "utf-8"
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

  fs.writeFileSync(path.join(targetPath, "src", "index.nova"), sampleComponent, "utf-8");

  console.log(`\n  Nova project '${projectName}' initialized successfully!`);
  console.log(`  Structure created:`);
  console.log(`    ${projectName}/`);
  console.log(`      nova.project.json`);
  console.log(`      src/index.nova\n`);
}

export function checkProject(projectDir: string): void {
  const manifestPath = path.join(projectDir, "nova.project.json");
  if (!fs.existsSync(manifestPath)) {
    console.error(`Error: No 'nova.project.json' found in ${projectDir}`);
    process.exit(1);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as NovaProjectManifest;
  const entryFile = path.resolve(projectDir, manifest.entry);

  if (!fs.existsSync(entryFile)) {
    console.error(`Diagnostic Error: Entry file '${manifest.entry}' not found.`);
    process.exit(1);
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

  if (result.diagnostics.length === 0) {
    console.log(` Diagnostics: 0 errors, 0 warnings. Project is clean!\n`);
  } else {
    console.log(` Diagnostics: ${result.diagnostics.length} findings:`);
    for (const d of result.diagnostics) {
      console.log(`   [${d.severity.toUpperCase()}] ${d.code}: ${d.message}`);
    }
    console.log("");
  }
}

export function buildProject(projectDir: string, outDir = "dist"): void {
  const manifestPath = path.join(projectDir, "nova.project.json");
  if (!fs.existsSync(manifestPath)) {
    console.error(`Error: No 'nova.project.json' found in ${projectDir}`);
    process.exit(1);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as NovaProjectManifest;
  const entryFile = path.resolve(projectDir, manifest.entry);

  if (!fs.existsSync(entryFile)) {
    console.error(`Error: Entry file '${manifest.entry}' not found.`);
    process.exit(1);
  }

  const source = fs.readFileSync(entryFile, "utf-8");
  const tokenizer = new Tokenizer(source);
  const parser = new Parser(tokenizer.tokenize(), entryFile);
  const result = parser.parse();

  if (!result.root) {
    console.error("Build failed: No root element parsed.");
    process.exit(1);
  }

  const compiler = new WebCompiler();
  const html = compiler.compileToHtml(result.root, { title: manifest.name });

  const targetOut = path.resolve(projectDir, outDir);
  fs.mkdirSync(targetOut, { recursive: true });
  fs.writeFileSync(path.join(targetOut, "index.html"), html, "utf-8");

  console.log(`\n  Build complete! Output emitted to '${outDir}/index.html'\n`);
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
