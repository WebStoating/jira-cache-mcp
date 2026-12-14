#!/usr/bin/env node
import { run } from "@stricli/core";
import { app } from "./app.ts";
import { buildContext } from "./context.ts";
import { loadEnv } from "./common/env.ts";

loadEnv();
await run(app, process.argv.slice(2), buildContext(process));
