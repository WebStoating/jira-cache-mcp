#!/usr/bin/env node
import { run } from "./cli.ts";
import { consoleIo } from "./io.ts";

process.exitCode = run(process.argv.slice(2), consoleIo);
