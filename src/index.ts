#!/usr/bin/env node
import { run } from "@stricli/core";
import { app } from "./app.ts";
import { loadEnv } from "./env.ts";

loadEnv();
await run(app, process.argv.slice(2), { process });
