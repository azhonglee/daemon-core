/*
 * 测试用宿主：只用开箱即用的 defineDaemonProfile + runDaemonCli（导入编译后的 dist/，即宿主实际安装的产物）。
 * 服务参数：
 *   --data-dir <dir>          数据目录（经 dataDir 回调从透传参数读取）
 *   --exit-after-ready <n>    就绪后立即以 n 退出（验证 78 不重启）
 *   --crash-once              首次就绪后 200ms 崩溃（marker 文件保证只崩一次）
 *   --throw-before-ready      就绪前抛错（验证后台 run 报告启动失败）
 * 服务本身不持有任何常驻句柄：存活完全依赖 runDaemonCli 的保活（覆盖 run -v / systemd 下立即退出的回归）。
 * worker 每次启动把 { pid, mode, args } 追加到 <dataDir>/runs.jsonl。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineDaemonProfile, runDaemonCli } from "../../dist/index.js";

export const CLI_PROFILE = defineDaemonProfile({
  serviceName: "cli-demo",
  cliFile: fileURLToPath(import.meta.url),
  timeouts: { restartDelayMs: 200, stopTimeoutMs: 10_000 },
});

function argValue(args: readonly string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === CLI_PROFILE.cliFile) {
  process.exitCode = await runDaemonCli(CLI_PROFILE, {
    dataDir: (args) => argValue(args, "--data-dir") ?? "",
    async run(ctx) {
      fs.appendFileSync(path.join(ctx.dataDir, "runs.jsonl"), `${JSON.stringify({ pid: process.pid, mode: ctx.mode, args: ctx.args })}\n`);
      if (ctx.args.includes("--throw-before-ready")) throw new Error("boom before ready");
      ctx.ready({ address: "cli-demo://ready" });
      const exitAfterReady = argValue(ctx.args, "--exit-after-ready");
      if (exitAfterReady) return Number(exitAfterReady);
      const marker = path.join(ctx.dataDir, "crashed-once");
      if (ctx.args.includes("--crash-once") && !fs.existsSync(marker)) {
        fs.writeFileSync(marker, "1");
        setTimeout(() => process.exit(1), 200);
      }
      await ctx.untilStopped();
      fs.appendFileSync(path.join(ctx.dataDir, "stopped.txt"), `${process.pid}\n`);
    },
  });
}
