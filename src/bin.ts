#!/usr/bin/env node
/*
 * 包的可执行入口：`daemon-core run <name> -- <command>` / `stop` / `status` / `list`（实现见 standalone.ts）。
 * supervisor 与托管进程都以 `node <本文件> run …` 重新拉起，进程身份核验也以本文件路径为准。
 */
import { fileURLToPath } from "node:url";
import { runStandaloneCli } from "./standalone.ts";

process.exitCode = await runStandaloneCli({ entryFile: fileURLToPath(import.meta.url) });
