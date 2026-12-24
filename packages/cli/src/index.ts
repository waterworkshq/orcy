#!/usr/bin/env node
import { writeSync } from "node:fs";
import { createProgram, rootVersionRequested } from "./program.js";

const program = createProgram();

if (rootVersionRequested(program, process.argv)) {
  // A piped stdout can still hold the write when exit runs, so write it now.
  writeSync(1, `${program.version()}\n`);
  process.exit(0);
}

program.parse(process.argv);

if (!process.argv.slice(2).length) {
  program.outputHelp();
}
