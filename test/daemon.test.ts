/*
 * 端到端用例：经最小宿主 test/fixtures/demo-daemon.ts 驱动真实 flock 单实例锁、supervisor 崩溃重启、
 * 不可重试退出码、stop 与进程身份核验。依赖 Linux `flock` 与 `/proc`，其他平台自动跳过（CI 在 Ubuntu 上运行）。
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  acquireDaemonLock,
  isDaemonLockHeld,
  isDaemonPidAlive,
  isExpectedDaemonProcess,
  readDaemonLockInfo,
  startDaemon,
} from "../src/index.ts";
import { DEMO_PROFILE } from "./fixtures/demo-daemon.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = path.join(ROOT, "test", "fixtures", "demo-daemon.ts");
const NODE_ARGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
const SUPPORTED = process.platform === "linux" && fs.existsSync("/proc/self") && spawnSync("sh", ["-c", "command -v flock"]).status === 0;
const skip = SUPPORTED ? false : "需要 Linux flock 与 /proc";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "daemon-core-e2e-"));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runFixture(args: string[], env: NodeJS.ProcessEnv = {}): { status: number | null; json: Record<string, unknown>; stderr: string } {
  const r = spawnSync(process.execPath, [...NODE_ARGS, FIXTURE, ...args], {
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 30_000,
  });
  const last = r.stdout.trim().split("\n").filter(Boolean).at(-1) ?? "{}";
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(last) as Record<string, unknown>;
  } catch {
    // 非 JSON 输出按空处理，由断言报出 stdout
  }
  return { status: r.status, json, stderr: r.stderr };
}

function workers(dataDir: string): number[] {
  const f = path.join(dataDir, "workers.txt");
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map(Number);
}

async function waitFor(pred: () => boolean, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error("等待条件超时");
    await sleep(50);
  }
}

describe("daemon-core 端到端（Linux）", { skip }, () => {
  it("run 后台化 + 单实例去重 + stop 干净退出并释放锁", async () => {
    const dataDir = tmpDir();
    try {
      const first = runFixture(["run", "--data-dir", dataDir]);
      assert.equal(first.json.status, "started", first.stderr);
      assert.equal(first.json.address, "demo://ready");
      const lockFile = path.join(dataDir, "daemon.lock");
      assert.ok(isDaemonLockHeld(DEMO_PROFILE, lockFile, {}));
      const info = readDaemonLockInfo(lockFile);
      assert.equal(info.mode, "supervisor");
      assert.ok(info.pid && isExpectedDaemonProcess(info.pid, DEMO_PROFILE, FIXTURE), "锁内 pid 应通过身份核验");

      const again = runFixture(["run", "--data-dir", dataDir]);
      assert.equal(again.json.status, "already_running");
      assert.equal(again.json.pid, info.pid);

      const fg = runFixture(["run", "-v", "--data-dir", dataDir]);
      assert.equal(fg.json.status, "conflict", "前台 run -v 必须被同一把锁拒绝");

      const [worker] = workers(dataDir);
      const stopped = runFixture(["stop", "--data-dir", dataDir]);
      assert.equal(stopped.json.status, "stopped", stopped.stderr);
      assert.equal(stopped.json.forced, false);
      assert.equal(isDaemonLockHeld(DEMO_PROFILE, lockFile, {}), false);
      assert.equal(isDaemonPidAlive(worker), false, "worker 不得残留");

      assert.equal(runFixture(["stop", "--data-dir", dataDir]).json.status, "not_running");
    } finally {
      runFixture(["stop", "--data-dir", dataDir]);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("就绪后崩溃的 worker 被 supervisor 自动拉起", async () => {
    const dataDir = tmpDir();
    try {
      const first = runFixture(["run", "--data-dir", dataDir], { DEMO_CRASH_ONCE: "1", DEMO_RESTART_DELAY_MS: "100" });
      assert.equal(first.json.status, "started", first.stderr);
      await waitFor(() => workers(dataDir).length >= 2);
      const [crashed, restarted] = workers(dataDir);
      assert.notEqual(crashed, restarted);
      await waitFor(() => !isDaemonPidAlive(crashed));
      assert.ok(isDaemonPidAlive(restarted));
      assert.equal(runFixture(["stop", "--data-dir", dataDir]).json.status, "stopped");
      assert.equal(isDaemonPidAlive(restarted), false);
    } finally {
      runFixture(["stop", "--data-dir", dataDir]);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("不可重试退出码（78）使 supervisor 立即退出，不进入重启循环", async () => {
    const dataDir = tmpDir();
    try {
      const started = Date.now();
      // 在独立子进程中跑 supervisor（worker 经环境变量以 78 退出），避免污染测试进程环境
      const sup = runFixture(["run", "--_supervisor", "--data-dir", dataDir], { DEMO_EXIT_CODE: "78", DEMO_RESTART_DELAY_MS: "100" });
      assert.ok(Date.now() - started < 20_000);
      assert.equal(sup.status, 78, `supervisor 必须以 worker 的不可重试退出码退出：${sup.stderr}`);
      assert.equal(workers(dataDir).length, 1, "只启动过一次 worker");
      const count = workers(dataDir).length;
      await sleep(500);
      assert.equal(workers(dataDir).length, count, "退出后不得再拉起 worker");
    } finally {
      runFixture(["stop", "--data-dir", dataDir]);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("acquireDaemonLock 冲突返回持有者，release 后可再次获取", async () => {
    const dataDir = tmpDir();
    try {
      const a = await acquireDaemonLock(DEMO_PROFILE, { dataDir, mode: "foreground", env: {} });
      assert.equal(a.status, "acquired");
      const b = await acquireDaemonLock(DEMO_PROFILE, { dataDir, mode: "foreground", env: {} });
      assert.equal(b.status, "conflict");
      if (b.status === "conflict") assert.equal(b.holderMode, "foreground");
      if (a.status === "acquired") await a.handle.release();
      const c = await acquireDaemonLock(DEMO_PROFILE, { dataDir, mode: "foreground", env: {} });
      assert.equal(c.status, "acquired");
      if (c.status === "acquired") await c.handle.release();
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("身份核验：真实 fixture 进程放行（正对照），无关进程与同名伪造脚本拒绝", async () => {
    const children: ChildProcess[] = [];
    const fakeDir = tmpDir();
    const spawnRun = (script: string): ChildProcess => {
      const c = spawn(process.execPath, [...NODE_ARGS, script, "run", "-v", "--data-dir", fakeDir], { stdio: "ignore" });
      children.push(c);
      return c;
    };
    /** 等到 /proc/<pid>/cmdline 已切换到目标 argv（exec 完成），避免读到 fork 前父进程 argv 而假阴性 */
    const waitExec = (pid: number, needle: string) => waitFor(() => {
      try {
        return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(needle);
      } catch {
        return false;
      }
    });
    try {
      const real = spawnRun(FIXTURE);
      await waitExec(real.pid!, FIXTURE);
      assert.equal(isExpectedDaemonProcess(real.pid!, DEMO_PROFILE, FIXTURE), true, "正对照：真实 fixture 进程必须通过");

      const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
      children.push(sleeper);
      await waitExec(sleeper.pid!, "sleep");
      assert.equal(isExpectedDaemonProcess(sleeper.pid!, DEMO_PROFILE, FIXTURE), false);

      // argv 里出现 run 与同名后缀，但脚本不是真实 fixture、所在项目包名也不符 → 拒绝
      const fake = path.join(fakeDir, "test", "fixtures", "demo-daemon.ts");
      fs.mkdirSync(path.dirname(fake), { recursive: true });
      fs.writeFileSync(fake, "setInterval(() => {}, 1000);\n");
      const spoof = spawnRun(fake);
      await waitExec(spoof.pid!, fake);
      assert.equal(isExpectedDaemonProcess(spoof.pid!, DEMO_PROFILE, FIXTURE), false, "cliFile 不一致且项目包名不符时拒绝");
    } finally {
      for (const c of children) c.kill("SIGKILL");
      fs.rmSync(fakeDir, { recursive: true, force: true });
    }
  });

  it("profile.nodeArgs 覆盖 worker 的 node 参数（编译后 .js 入口可传 []）", async () => {
    const dataDir = tmpDir();
    const jsEntry = path.join(dataDir, "entry.mjs");
    // 纯 JS 入口：不带 strip-types 也能运行，记录自身 execArgv 后转交 fixture 逻辑
    fs.writeFileSync(
      jsEntry,
      `import fs from "node:fs";
import { notifyDaemonReady, runSupervisor, startDaemon, stopDaemon } from ${JSON.stringify(path.join(ROOT, "dist", "index.js"))};
const profile = { ...${JSON.stringify({ ...DEMO_PROFILE, systemdStopHint: undefined })}, systemdStopHint: () => "", nodeArgs: [] };
const dataDir = ${JSON.stringify(dataDir)};
const cliFile = ${JSON.stringify(jsEntry)};
const argv = process.argv.slice(2);
if (argv[0] === "stop") { console.log(JSON.stringify(await stopDaemon(profile, { dataDir, cliFile }))); process.exit(0); }
if (argv.includes("--_supervisor")) { await runSupervisor(profile, { dataDir, cliFile }); process.exit(); }
if (!argv.includes("--_supervised")) { console.log(JSON.stringify(await startDaemon(profile, { dataDir, cliFile }))); process.exit(0); }
fs.writeFileSync(${JSON.stringify(path.join(dataDir, "execargv.json"))}, JSON.stringify(process.execArgv));
notifyDaemonReady(profile);
process.once("SIGTERM", () => process.exit(0));
setInterval(() => {}, 60_000);
`,
    );
    try {
      const started = spawnSync(process.execPath, [jsEntry, "run"], { encoding: "utf8", timeout: 30_000 });
      assert.equal(JSON.parse(started.stdout.trim()).status, "started", started.stderr);
      await waitFor(() => fs.existsSync(path.join(dataDir, "execargv.json")));
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, "execargv.json"), "utf8")), [], "nodeArgs: [] 时 worker 不带 strip-types 参数");
      const stopped = spawnSync(process.execPath, [jsEntry, "stop"], { encoding: "utf8", timeout: 30_000 });
      assert.equal(JSON.parse(stopped.stdout.trim()).status, "stopped", stopped.stderr);
    } finally {
      spawnSync(process.execPath, [jsEntry, "stop"], { timeout: 30_000 });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("startDaemon 握手失败后等待子进程退出期间保留 stderr，不引发 EPIPE", async () => {
    const dataDir = tmpDir();
    const marker = path.join(dataDir, "stderr-write.txt");
    const failEntry = path.join(dataDir, "fail-entry.mjs");
    fs.writeFileSync(
      failEntry,
      [
        'import fs from "node:fs";',
        "const fd = Number(process.env.DEMO_READY_FD);",
        'fs.writeSync(fd, JSON.stringify({ ok: false, error: "boot failed" }) + "\\n");',
        "fs.closeSync(fd);",
        "setTimeout(() => {",
        "  try {",
        '    fs.writeSync(2, "final diagnostic\\n");',
        `    fs.writeFileSync(${JSON.stringify(marker)}, "ok");`,
        "  } catch (err) {",
        `    fs.writeFileSync(${JSON.stringify(marker)}, String(err.code ?? err.message));`,
        "  }",
        "  process.exit(1);",
        "}, 60);",
      ].join("\n"),
    );
    try {
      await assert.rejects(
        startDaemon({ ...DEMO_PROFILE, nodeArgs: [] }, { dataDir, cliFile: failEntry }),
        /boot failed/,
      );
      assert.equal(fs.readFileSync(marker, "utf8"), "ok");
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
