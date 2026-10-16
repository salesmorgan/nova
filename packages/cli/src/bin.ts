#!/usr/bin/env node

/**
 * Nova CLI Entry Point
 */

import { initProject, checkProject, buildProject, devProject } from "./index.js";

const args = process.argv.slice(2);
const command = args[0];

function printHelp() {
  console.log(`
Nova CLI - Lightweight Developer Toolchain

Usage:
  nova <command> [arguments]

Commands:
  init <name>       Initialize a new Nova project in a directory
  check             Check current directory project syntax and diagnostics
  build             Compile .nova component into production HTML/CSS
  dev               Start lightweight local preview server
  version           Print Nova version
  help              Show this help message
`);
}

switch (command) {
  case "init": {
    const projectName = args[1] || "my-nova-app";
    const ok = initProject(process.cwd(), projectName);
    if (!ok) process.exit(1);
    break;
  }
  case "check": {
    const ok = checkProject(process.cwd());
    if (!ok) process.exit(1);
    break;
  }
  case "build": {
    const ok = buildProject(process.cwd());
    if (!ok) process.exit(1);
    break;
  }
  case "dev": {
    const port = args[1] ? parseInt(args[1], 10) : 3000;
    void devProject(process.cwd(), port);
    break;
  }
  case "version":
  case "-v":
  case "--version": {
    console.log("nova v0.1.0");
    break;
  }
  case "help":
  case "--help":
  case "-h":
  default: {
    printHelp();
    break;
  }
}
