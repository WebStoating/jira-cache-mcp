#!/usr/bin/env node
import { run } from "./cli.ts";
import { loadEnv } from "./env.ts";
import { consoleIo } from "./io.ts";

loadEnv();
process.exitCode = run(process.argv.slice(2), consoleIo);
