/*
 * 测试用：托管一条长驻命令，等它写出自己的 PID 后以 process.exit(9) 异常退出，
 * 验证托管进程退出时命令进程组被一并终止（绝不留下脱管的命令）。
 *   node --experimental-strip-types standalone-abrupt.ts <dataDir> <pidFile>
 */
import fs from "node:fs";
import { runServiceCommand } from "../../src/standalone.ts";

const [dataDir, pidFile] = process.argv.slice(2);
const controller = new AbortController();

void runServiceCommand(
  {
    mode: "foreground",
    dataDir,
    args: [],
    signal: controller.signal,
    ready() {},
    untilStopped: () => new Promise(() => undefined),
  },
  { command: ["sh", "-c", 'echo $$ > "$0"; exec sleep 300', pidFile], readyAfterMs: 60_000, stopTimeoutMs: 60_000 },
);

const timer = setInterval(() => {
  if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim()) {
    clearInterval(timer);
    process.exit(9);
  }
}, 20);
