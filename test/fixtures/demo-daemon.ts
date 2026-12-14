/*
 * 测试用最小宿主：直接使用底层内核 API 驱动 daemon-core（run 后台化 / run -v 前台持锁 / supervisor / stop）。
 * 刻意导入编译后的 dist/index.js：端到端用例跑的就是宿主实际安装的发布产物。
 * 用法：node --experimental-strip-types demo-daemon.ts <run|stop> [-v] --data-dir <dir>
 * 环境变量：
 *   DEMO_CRASH_ONCE=1      第一次就绪后 200ms 以退出码 1 崩溃（marker 文件保证只崩一次），用于验证自动重启；
 *   DEMO_EXIT_CODE=<n>     就绪后立即以该退出码退出（验证 nonRetryableExitCodes）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireDaemonLock,
  detectManagedForegroundMode,
  notifyDaemonReady,
  runSupervisor,
  startDaemon,
  stopDaemon,
  watchParentDeath,
  type DaemonProfile,
} from "../../dist/index.js";

const cliFile = fileURLToPath(import.meta.url);

export const DEMO_PROFILE: DaemonProfile = {
  serviceName: "demo-daemon",
  logProcessLabel: "demo",
  defaultLogFileName: "demo.log",
  envKeys: {
    lock: "DEMO_LOCK",
    log: "DEMO_LOG",
    logMaxBytes: "DEMO_LOG_MAX_BYTES",
    readyFd: "DEMO_READY_FD",
    restartDelay: "DEMO_RESTART_DELAY_MS",
  },
  defaults: {
    restartDelayMs: 200,
    startTimeoutMs: 15_000,
    stopTimeoutMs: 10_000,
    logMaxBytes: 1024 * 1024,
  },
  processIdentity: {
    allowedBinaryNames: [],
    scriptSuffixes: ["/test/fixtures/demo-daemon.ts"],
    packageName: "daemon-core",
  },
  systemdStopHint: (pid) => `demo-daemon 由 systemd 托管（PID ${pid}）`,
  nonRetryableExitCodes: [78],
};

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const dirIdx = argv.indexOf("--data-dir");
  const dataDir = dirIdx >= 0 ? argv[dirIdx + 1] : "";
  if (!dataDir) throw new Error("缺少 --data-dir");
  const forward = ["--data-dir", dataDir];

  if (cmd === "stop") {
    console.log(JSON.stringify(await stopDaemon(DEMO_PROFILE, { dataDir, cliFile })));
    return;
  }
  if (cmd !== "run") throw new Error(`未知命令：${cmd}`);

  if (argv.includes("--_supervisor")) {
    await runSupervisor(DEMO_PROFILE, { dataDir, cliFile, workerArgs: forward });
    return;
  }

  const supervised = argv.includes("--_supervised");
  const managed = detectManagedForegroundMode();
  if (!argv.includes("-v") && !supervised && !managed) {
    console.log(JSON.stringify(await startDaemon(DEMO_PROFILE, { dataDir, cliFile, forwardArgs: forward })));
    return;
  }

  let release: (() => Promise<void>) | undefined;
  if (!supervised) {
    const acquired = await acquireDaemonLock(DEMO_PROFILE, { dataDir, mode: managed ?? "foreground" });
    if (acquired.status === "conflict") {
      console.log(JSON.stringify({ status: "conflict", holderPid: acquired.holderPid }));
      process.exitCode = 3;
      return;
    }
    release = () => acquired.handle.release();
  }

  fs.appendFileSync(path.join(dataDir, "workers.txt"), `${process.pid}\n`);
  notifyDaemonReady(DEMO_PROFILE, { address: "demo://ready" });

  const exitCode = process.env.DEMO_EXIT_CODE?.trim();
  if (exitCode) process.exit(Number(exitCode));
  const marker = path.join(dataDir, "crashed-once");
  if (process.env.DEMO_CRASH_ONCE === "1" && !fs.existsSync(marker)) {
    fs.writeFileSync(marker, "1");
    setTimeout(() => process.exit(1), 200);
  }

  await new Promise<void>((resolve) => {
    let unwatch: (() => void) | undefined;
    const done = () => {
      unwatch?.();
      resolve();
    };
    process.once("SIGTERM", done);
    process.once("SIGINT", done);
    if (supervised) unwatch = watchParentDeath(done);
    // 保活：没有其他 ref'd 句柄时 Promise 不会让进程常驻
    setInterval(() => undefined, 60_000);
  });
  await release?.();
  process.exit(0);
}

// 仅作为入口执行时运行（被测试文件导入 DEMO_PROFILE 时不触发）
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(cliFile)) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
