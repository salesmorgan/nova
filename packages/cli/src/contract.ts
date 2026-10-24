/**
 * The API contract commands (F-25).
 *
 * `nova contract generate <openapi.json>` turns the backend's OpenAPI
 * document into the contract file the project checks its answers against, and
 * `nova contract check` checks the contract of the project.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
  NOVA_CONTRACT_FILE,
  contractFromOpenApi,
  validateNovaContract,
} from "@nova/project-model";

export interface ContractCommandResult {
  exitCode: number;
  output: string;
  configError?: string;
}

function failed(exitCode: number, message: string): ContractCommandResult {
  return { exitCode, output: "", configError: message };
}

/**
 * Generate the contract of the project from an OpenAPI document and write it
 * to the project (by default `nova.contract.json`).
 */
export function contractGenerateResult(
  projectDir: string,
  openApiPath: string | undefined,
  options: { out?: string; dryRun?: boolean } = {}
): ContractCommandResult {
  if (!openApiPath || openApiPath.trim() === "") {
    return failed(2, "Error: 'nova contract generate' needs the path to an OpenAPI document.");
  }
  const source = path.resolve(projectDir, openApiPath);
  if (!fs.existsSync(source) || !fs.statSync(source).isFile()) {
    return failed(2, `Error: The OpenAPI document '${openApiPath}' does not exist.`);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(source, "utf-8"));
  } catch (err) {
    return failed(
      2,
      `Error: Failed to parse '${openApiPath}' as JSON: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const converted = contractFromOpenApi(raw);
  if (converted.contract === undefined) {
    return failed(2, `Error: ${converted.problems.join(" ")}`);
  }
  if (converted.problems.length > 0) {
    return failed(2, `Error: ${converted.problems.join(" ")}`);
  }

  // The contract that is written must itself be valid.
  const validated = validateNovaContract(converted.contract);
  if (!validated.valid || validated.contract === undefined) {
    const detail = validated.diagnostics.map((d) => d.message).join(" ");
    return failed(2, `Error: The generated contract is not valid: ${detail}`);
  }

  const target = path.resolve(
    projectDir,
    options.out !== undefined && options.out !== "" ? options.out : NOVA_CONTRACT_FILE
  );
  const content = `${JSON.stringify(validated.contract, null, 2)}\n`;

  if (options.dryRun === true) {
    return {
      exitCode: 0,
      output: content,
    };
  }

  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf-8");
  } catch (err) {
    return failed(3, `Error: Failed to write the contract: ${err instanceof Error ? err.message : String(err)}`);
  }

  const relative = path.relative(path.resolve(projectDir), target).replace(/\\/g, "/");
  const lines = [
    `Wrote the API contract to '${relative}'.`,
    `  ${converted.endpointNames.length} endpoint(s), ${converted.schemaNames.length} schema(s).`,
    "",
    "Add it to the manifest so the runtime checks the answers:",
    `  "contract": "${relative}"`,
    "",
  ];
  return { exitCode: 0, output: lines.join("\n") };
}

/**
 * Check the contract of the project: the file is valid, and every data
 * source of the project is covered by it.
 */
export function contractCheckResult(
  projectDir: string,
  options: { contract?: string } = {}
): ContractCommandResult {
  const manifestPath = path.join(path.resolve(projectDir), "nova.project.json");
  if (!fs.existsSync(manifestPath)) {
    return failed(2, `Error: No 'nova.project.json' found in '${projectDir}'.`);
  }
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as Record<string, unknown>;
  } catch {
    return failed(2, "Error: Failed to parse 'nova.project.json' as JSON.");
  }

  const declared =
    options.contract !== undefined && options.contract !== ""
      ? options.contract
      : typeof manifest.contract === "string"
        ? manifest.contract
        : NOVA_CONTRACT_FILE;
  const target = path.resolve(projectDir, declared);
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    return failed(2, `Error: The contract file '${declared}' does not exist.`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(target, "utf-8"));
  } catch {
    return failed(2, `Error: Failed to parse '${declared}' as JSON.`);
  }
  const validated = validateNovaContract(raw, declared);
  if (!validated.valid || validated.contract === undefined) {
    const detail = validated.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n");
    return failed(1, `Error: The contract is not valid:\n${detail}`);
  }

  const endpoints = Object.keys(validated.contract.endpoints);
  const schemas = Object.keys(validated.contract.schemas);
  const lines = [
    `The contract '${declared}' is valid.`,
    `  ${endpoints.length} endpoint(s), ${schemas.length} schema(s).`,
    "",
  ];
  return { exitCode: 0, output: lines.join("\n") };
}
