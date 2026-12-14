/*
 * 独立 CLI（`daemon-core run <name> -- <command>`）：
 *   - 参数解析、status / list 只读命令：所有平台；
 *   - 命令托管（进程组信号、超时强杀、退出清扫）：所有 POSIX 平台，进程内直接调用 runServiceCommand；
 *   - 后台常驻端到端：依赖 Linux flock 与 /proc（其他平台跳过），跑的是宿主实际安装的 dist/bin.js。
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { DAEMON_CLI_EXIT, isDaemonPidAlive, type DaemonRunContext } from "../src/index.ts";
import { parseStandaloneArgs, runServiceCommand, runStandaloneCli } from "../src/standalone.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** 进程内调用只用它推导进程身份，不会被执行 */
const ENTRY = path.join(ROOT, "src", "bin.ts");
const BIN = path.join(ROOT, "dist", "bin.js");
const ABRUPT_FIXTURE = path.join(ROOT, "test", "fixtures", "standalone-abrupt.ts");
const NODE_ARGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
const POSIX = process.platform !== "win32";
const SUPPORTED = process.platform === "linux" && fs.existsSync("/proc/self") && spawnSync("sh", ["-c", "command -v flock"]).status === 0;

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "daemon-core-standalone-"));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(pred: () => boolean, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error("等待条件超时");
    await sleep(50);
  }
}

/** 收到 SIGTERM 后 400ms 才写下 marker 并退出的“慢停”服务：node -e SLOW_STOP <marker> <upFile> */
const SLOW_STOP = [
  'const fs = require("fs");',
  'process.on("SIGTERM", () => setTimeout(() => { fs.writeFileSync(process.argv[1], "done"); process.exit(0); }, 400));',
  'fs.writeFileSync(process.argv[2], "up");',
  "setInterval(() => {}, 1000);",
].join("\n");

/**
 * 留下一个脱离进程组、仍占着输出管道的后代（sleep 300），自己稍后退出：
 * node -e ESCAPEE <pidsFile> <escapeesFile> <exitCode> <delayMs>
 */
const ESCAPEE = [
  'const fs = require("fs");',
  'const cp = require("child_process");',
  'fs.appendFileSync(process.argv[1], process.pid + "\\n");',
  'const child = cp.spawn("sleep", ["300"], { detached: true, stdio: "inherit" });',
  'fs.appendFileSync(process.argv[2], child.pid + "\\n");',
  "child.unref();",
  "setTimeout(() => process.exit(Number(process.argv[3])), Number(process.argv[4]));",
].join("\n");

/** 启动时记 "start <pid>"，收到 SIGTERM 后 400ms 记 "stop <pid>" 再退出：node -e EVENT_SERVER <logFile> */
const EVENT_SERVER = [
  'const fs = require("fs");',
  "const log = process.argv[1];",
  'fs.appendFileSync(log, "start " + process.pid + "\\n");',
  'process.on("SIGTERM", () => setTimeout(() => { fs.appendFileSync(log, "stop " + process.pid + "\\n"); process.exit(0); }, 400));',
  "setInterval(() => {}, 1000);",
].join("\n");
/**
 * 在命令的进程组里留下一个僵尸：fork 出的子进程立即退出且永不被回收，父进程随后 setsid 离开该组并长驻。
 * python3 -c ZOMBIE_MAKER <parentPidFile>
 */
const ZOMBIE_MAKER = [
  "import os, sys, time",
  "pid = os.fork()",
  "if pid == 0:",
  "    os._exit(0)",
  "os.setsid()",
  'open(sys.argv[1], "w").write(str(os.getpid()))',
  "time.sleep(300)",
].join("\n");
const HAS_PYTHON = spawnSync("python3", ["--version"]).status === 0;

function killAll(pids: number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 已退出
    }
  }
}

function writeRecord(dataDir: string, record: Record<string, unknown>): void {
  fs.writeFileSync(path.join(dataDir, "command.json"), JSON.stringify({ command: ["sleep", "300"], stopTimeoutMs: 1_000, startedAt: new Date().toISOString(), ...record }));
}

function readPids(file: string): number[] {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map(Number);
}

/** 进程内调用 runStandaloneCli，收集输出 */
async function invoke(argv: string[], home: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runStandaloneCli({
    entryFile: ENTRY,
    argv,
    env: { DAEMON_CORE_HOME: home },
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("独立 CLI：参数与只读命令（所有平台）", () => {
  it("help / 缺少命令 / 未知命令 / 命令必须写在最前", async () => {
    const help = await invoke(["--help"], "/nonexistent-daemon-core");
    assert.equal(help.code, DAEMON_CLI_EXIT.OK);
    assert.match(help.out, /用法：daemon-core <命令>/);
    assert.match(help.out, /run <name> \[选项\] -- <command>/);
    assert.equal((await invoke(["help"], "/x")).code, DAEMON_CLI_EXIT.OK);
    assert.equal((await invoke(["run", "web", "--help"], "/x")).code, DAEMON_CLI_EXIT.OK);

    const missing = await invoke([], "/x");
    assert.equal(missing.code, DAEMON_CLI_EXIT.USAGE);
    assert.match(missing.err, /缺少命令/);
    const unknown = await invoke(["restart", "web"], "/x");
    assert.equal(unknown.code, DAEMON_CLI_EXIT.USAGE);
    assert.match(unknown.err, /未知命令：restart/);
    const optionFirst = await invoke(["--json", "status", "web"], "/x");
    assert.equal(optionFirst.code, DAEMON_CLI_EXIT.USAGE);
    assert.match(optionFirst.err, /命令必须写在最前/);
  });

  it("run：选项只在 -- 之前解析，-- 之后原样作为要托管的命令", () => {
    const basic = parseStandaloneArgs(["run", "web", "--", "node", "-v", "--json", "--data-dir", "x"]);
    assert.equal(basic.command, "run");
    assert.equal(basic.name, "web");
    assert.deepEqual(basic.exec, ["node", "-v", "--json", "--data-dir", "x"]);
    assert.deepEqual([basic.foreground, basic.json, basic.dataDir], [false, false, undefined]);

    const full = parseStandaloneArgs([
      "run", "-v", "web.v2", "--ready-after", "250", "--data-dir=/srv/web", "--restart-delay=300", "--stop-timeout", "0", "--", "sleep", "1",
    ]);
    assert.deepEqual(
      [full.name, full.foreground, full.readyAfterMs, full.dataDir, full.restartDelayMs, full.stopTimeoutMs],
      ["web.v2", true, 250, "/srv/web", 300, 0],
    );
    assert.deepEqual(full.exec, ["sleep", "1"]);
    assert.equal(parseStandaloneArgs(["run", "web", "--foreground", "--", "x"]).foreground, true);
  });

  it("用法错误：缺服务名 / 缺命令 / 未知或不适用的选项 / 非法取值 / 非法服务名", () => {
    const bad: Array<[string[], RegExp]> = [
      [["run"], /缺少服务名/],
      [["run", "web"], /缺少要托管的命令/],
      [["run", "web", "--"], /缺少要托管的命令/],
      [["run", "web", "sleep", "1"], /写在 -- 之后/],
      [["run", "web", "--bogus", "--", "x"], /不支持选项 --bogus/],
      [["run", "web", "--json", "--", "x"], /不支持选项 --json/],
      [["run", "web", "--ready-after", "abc", "--", "x"], /--ready-after/],
      [["run", "web", "--ready-after", "--", "x"], /--ready-after 缺少取值/],
      [["run", "web", "--data-dir", "-v", "--", "x"], /--data-dir 缺少取值/],
      [["run", "web", "--data-dir=", "--", "x"], /--data-dir 缺少取值/],
      [["run", "web", "--restart-delay", "10", "--", "x"], /--restart-delay/],
      [["run", "web", "--stop-timeout", "99999999999", "--", "x"], /--stop-timeout/],
      [["run", "web", "--foreground=1", "--", "x"], /--foreground 不接受取值/],
      [["run", "../etc", "--", "x"], /服务名不合法/],
      [["run", "-web", "--", "x"], /不支持选项 -web/],
      [["stop"], /缺少服务名/],
      [["stop", "web", "extra"], /多余的参数/],
      [["stop", "web", "--json"], /不支持选项 --json/],
      [["stop", "web", "--", "sleep", "1"], /不接受 -- 之后的命令/],
      [["status", "web", "-v"], /不支持选项 -v/],
      [["list", "web"], /多余的参数/],
      [["list", "--data-dir", "/x"], /不支持选项 --data-dir/],
    ];
    for (const [argv, re] of bad) {
      assert.throws(() => parseStandaloneArgs(argv), re, argv.join(" "));
    }
  });

  it("用法错误经 CLI 返回 2 并附带用法", async () => {
    const r = await invoke(["run", "web"], "/x");
    assert.equal(r.code, DAEMON_CLI_EXIT.USAGE);
    assert.match(r.err, /缺少要托管的命令/);
    assert.match(r.err, /用法：daemon-core <命令>/);
  });

  it("--version 打印 package.json 的版本", async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version: string };
    for (const flag of ["--version", "-V"]) {
      const r = await invoke([flag], "/x");
      assert.equal(r.code, DAEMON_CLI_EXIT.OK);
      assert.equal(r.out, `daemon-core ${pkg.version}`);
    }
  });

  it("dist/bin.js 可直接执行：--help 与只读的 status", () => {
    const home = tmpDir();
    try {
      const env = { ...process.env, DAEMON_CORE_HOME: home };
      const help = spawnSync(process.execPath, [BIN, "--help"], { encoding: "utf8", env });
      assert.equal(help.status, 0, help.stderr);
      assert.match(help.stdout, /用法：daemon-core <命令>/);
      const st = spawnSync(process.execPath, [BIN, "status", "web", "--json"], { encoding: "utf8", env });
      assert.equal(st.status, DAEMON_CLI_EXIT.NOT_RUNNING_OR_CONFLICT, st.stderr);
      assert.equal((JSON.parse(st.stdout) as { running: boolean }).running, false);
      const usage = spawnSync(process.execPath, [BIN, "run", "web"], { encoding: "utf8", env });
      assert.equal(usage.status, DAEMON_CLI_EXIT.USAGE);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("status：未运行返回 3；数据目录默认 $DAEMON_CORE_HOME/<name>，--data-dir 可覆盖", async () => {
    const home = tmpDir();
    try {
      const text = await invoke(["status", "web"], home);
      assert.equal(text.code, DAEMON_CLI_EXIT.NOT_RUNNING_OR_CONFLICT);
      assert.match(text.out, /web 未运行/);

      const json = await invoke(["status", "web", "--json"], home);
      assert.equal(json.code, DAEMON_CLI_EXIT.NOT_RUNNING_OR_CONFLICT);
      const dataDir = path.join(home, "web");
      assert.deepEqual(JSON.parse(json.out), {
        name: "web",
        running: false,
        pid: null,
        mode: null,
        command: null,
        commandPid: null,
        dataDir,
        lockFile: path.join(dataDir, "daemon.lock"),
        logFile: path.join(dataDir, "logs", "daemon.log"),
      });

      const custom = path.join(home, "elsewhere");
      const overridden = JSON.parse((await invoke(["status", "web", "--json", "--data-dir", custom], home)).out) as { dataDir: string; lockFile: string };
      assert.equal(overridden.dataDir, custom);
      assert.equal(overridden.lockFile, path.join(custom, "daemon.lock"));
      assert.equal(fs.existsSync(dataDir), false, "只读命令不得创建数据目录");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("list：home 不存在或没有带锁文件的服务目录时为空", async () => {
    const home = tmpDir();
    try {
      const none = await invoke(["list", "--json"], path.join(home, "missing"));
      assert.equal(none.code, DAEMON_CLI_EXIT.OK);
      assert.deepEqual(JSON.parse(none.out), []);

      fs.mkdirSync(path.join(home, "never-started"));
      fs.writeFileSync(path.join(home, "stray-file"), "");
      const empty = await invoke(["list"], home);
      assert.equal(empty.code, DAEMON_CLI_EXIT.OK);
      assert.match(empty.out, /没有服务/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

interface FakeCtx {
  ctx: DaemonRunContext;
  abort(): void;
  readyCalls(): number;
}

function fakeCtx(dataDir: string, mode: DaemonRunContext["mode"] = "foreground"): FakeCtx {
  const controller = new AbortController();
  let ready = 0;
  return {
    ctx: {
      mode,
      dataDir,
      args: [],
      signal: controller.signal,
      ready() {
        ready++;
      },
      untilStopped() {
        return new Promise((resolve) => controller.signal.addEventListener("abort", () => resolve(), { once: true }));
      },
    },
    abort: () => controller.abort(),
    readyCalls: () => ready,
  };
}

describe("独立 CLI：命令托管（POSIX）", { skip: POSIX ? false : "需要 POSIX 进程组" }, () => {
  it("命令自行退出：返回其退出码；就绪前退出不报告就绪，不留记录", async () => {
    const dir = tmpDir();
    try {
      const f = fakeCtx(dir);
      const code = await runServiceCommand(f.ctx, { command: ["sh", "-c", "exit 7"], readyAfterMs: 5_000, stopTimeoutMs: 1_000 });
      assert.equal(code, 7);
      assert.equal(f.readyCalls(), 0);
      assert.equal(fs.existsSync(path.join(dir, "command.json")), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("被信号杀死的命令按 128+信号值 返回", async () => {
    const dir = tmpDir();
    try {
      const code = await runServiceCommand(fakeCtx(dir).ctx, { command: ["sh", "-c", "kill -KILL $$"], readyAfterMs: 5_000, stopTimeoutMs: 1_000 });
      assert.equal(code, 128 + os.constants.signals.SIGKILL);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("存活满 ready-after 才报告就绪；停止时 SIGTERM 整个进程组并返回 0", async () => {
    const dir = tmpDir();
    const childPidFile = path.join(dir, "child.pid");
    const f = fakeCtx(dir);
    // sh 本身不转发信号：只有对进程组发信号，后台的 sleep 才会一并结束
    const done = runServiceCommand(f.ctx, {
      command: ["sh", "-c", 'sleep 300 & echo $! > "$0"; wait', childPidFile],
      readyAfterMs: 1_000,
      stopTimeoutMs: 10_000,
    });
    try {
      await waitFor(() => readPids(childPidFile).length === 1);
      assert.equal(f.readyCalls(), 0, "尚未存活满 ready-after");
      await waitFor(() => f.readyCalls() === 1);

      const record = JSON.parse(fs.readFileSync(path.join(dir, "command.json"), "utf8")) as { pid: number; command: string[]; stopTimeoutMs: number };
      assert.ok(isDaemonPidAlive(record.pid));
      assert.equal(record.command[0], "sh");
      assert.equal(record.stopTimeoutMs, 10_000);
      const [grandchild] = readPids(childPidFile);
      assert.ok(isDaemonPidAlive(grandchild));

      const started = Date.now();
      f.abort();
      assert.equal(await done, DAEMON_CLI_EXIT.OK);
      assert.ok(Date.now() - started < 5_000, "SIGTERM 即可结束，不应等到 stop-timeout");
      await waitFor(() => !isDaemonPidAlive(grandchild), 5_000);
      assert.equal(isDaemonPidAlive(record.pid), false);
      assert.equal(f.readyCalls(), 1);
      assert.equal(fs.existsSync(path.join(dir, "command.json")), false, "正常结束后移除记录");
    } finally {
      f.abort();
      await done.catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("停止时组长先退出，同组后代仍享有 stop-timeout 的宽限（sh -c 包装后面的服务能优雅关闭）", async () => {
    const dir = tmpDir();
    const marker = path.join(dir, "graceful");
    const up = path.join(dir, "up");
    const f = fakeCtx(dir);
    const done = runServiceCommand(f.ctx, {
      command: ["sh", "-c", '"$0" -e "$1" "$2" "$3" & wait', process.execPath, SLOW_STOP, marker, up],
      readyAfterMs: 60_000,
      stopTimeoutMs: 10_000,
    });
    try {
      await waitFor(() => fs.existsSync(up));
      const started = Date.now();
      f.abort();
      assert.equal(await done, DAEMON_CLI_EXIT.OK);
      const elapsed = Date.now() - started;
      assert.equal(fs.existsSync(marker) && fs.readFileSync(marker, "utf8"), "done", "服务应跑完自己的 SIGTERM 收尾，而不是被立即 SIGKILL");
      assert.ok(elapsed >= 350, `应等到进程组清空（实际 ${elapsed}ms）`);
      assert.ok(elapsed < 5_000, `进程组清空后立即返回，不必等满 stop-timeout（实际 ${elapsed}ms）`);
    } finally {
      f.abort();
      await done.catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("命令退出后清扫它遗留在进程组里的后代", async () => {
    const dir = tmpDir();
    const childPidFile = path.join(dir, "child.pid");
    try {
      const code = await runServiceCommand(fakeCtx(dir).ctx, {
        command: ["sh", "-c", 'sleep 300 & echo $! > "$0"; exit 5', childPidFile],
        readyAfterMs: 5_000,
        stopTimeoutMs: 1_000,
      });
      assert.equal(code, 5);
      const [leftover] = readPids(childPidFile);
      await waitFor(() => !isDaemonPidAlive(leftover), 5_000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("忽略 SIGTERM 的命令在 stop-timeout 后被 SIGKILL", async () => {
    const dir = tmpDir();
    const flag = path.join(dir, "trapped");
    const f = fakeCtx(dir);
    const done = runServiceCommand(f.ctx, {
      command: ["sh", "-c", 'trap "" TERM; echo 1 > "$0"; while :; do sleep 1; done', flag],
      readyAfterMs: 60_000,
      stopTimeoutMs: 300,
    });
    try {
      await waitFor(() => fs.existsSync(flag));
      const started = Date.now();
      f.abort();
      assert.equal(await done, DAEMON_CLI_EXIT.OK);
      const elapsed = Date.now() - started;
      assert.ok(elapsed >= 250, `应先等待 stop-timeout（实际 ${elapsed}ms）`);
      assert.ok(elapsed < 5_000, `超时后应立即强杀（实际 ${elapsed}ms）`);
    } finally {
      f.abort();
      await done.catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("后台托管形态：脱离进程组的后代占着输出管道时，命令退出后托管进程仍及时结束", async () => {
    const dir = tmpDir();
    const pids = path.join(dir, "pids");
    const escapees = path.join(dir, "escapees");
    try {
      const started = Date.now();
      const code = await runServiceCommand(fakeCtx(dir, "supervisor").ctx, {
        command: [process.execPath, "-e", ESCAPEE, pids, escapees, "3", "50"],
        readyAfterMs: 60_000,
        stopTimeoutMs: 1_000,
      });
      assert.equal(code, 3);
      assert.ok(Date.now() - started < 10_000, "不得无限等待被占用的输出管道");
      const [escapee] = readPids(escapees);
      assert.ok(isDaemonPidAlive(escapee), "自行脱离进程组的后代不在管辖范围内");
    } finally {
      killAll(readPids(escapees));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("记录无法核验（没有启动时间 / boot id）时绝不动记录里的进程：拉起命令前与 stop 都保持原样", async () => {
    const dir = tmpDir();
    const victim = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
    try {
      const pid = victim.pid as number;
      for (const unverifiable of [
        { startTime: null, bootId: null },
        { startTime: "1", bootId: null },
        { startTime: null, bootId: "00000000-0000-0000-0000-000000000000" },
        { startTime: "1", bootId: "00000000-0000-0000-0000-000000000000" },
      ]) {
        writeRecord(dir, { pid, ...unverifiable });
        const code = await runServiceCommand(fakeCtx(dir).ctx, { command: ["sh", "-c", "exit 0"], readyAfterMs: 5_000, stopTimeoutMs: 1_000 });
        assert.equal(code, 0);
        assert.ok(isDaemonPidAlive(pid), `拉起前不得动它：${JSON.stringify(unverifiable)}`);

        writeRecord(dir, { pid, ...unverifiable });
        const stopped = await invoke(["stop", "svc", "--data-dir", dir], dir);
        assert.equal(stopped.code, DAEMON_CLI_EXIT.OK, stopped.err);
        assert.match(stopped.out, /svc 未在运行/);
        assert.doesNotMatch(stopped.out, /已清理/);
        assert.ok(isDaemonPidAlive(pid), `stop 不得动它：${JSON.stringify(unverifiable)}`);
      }
    } finally {
      victim.kill("SIGKILL");
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("只删除自己写下的记录：运行期间被别的实例覆盖的记录保持原样", async () => {
    const dir = tmpDir();
    const recordFile = path.join(dir, "command.json");
    const f = fakeCtx(dir);
    const done = runServiceCommand(f.ctx, { command: ["sleep", "300"], readyAfterMs: 60_000, stopTimeoutMs: 1_000 });
    try {
      await waitFor(() => fs.existsSync(recordFile));
      const foreign = { pid: 999_999, startTime: "1", bootId: "other", command: ["other"], stopTimeoutMs: 1, startedAt: "2026-01-01T00:00:00.000Z" };
      fs.writeFileSync(recordFile, JSON.stringify(foreign));
      f.abort();
      assert.equal(await done, DAEMON_CLI_EXIT.OK);
      assert.deepEqual(JSON.parse(fs.readFileSync(recordFile, "utf8")), foreign);
    } finally {
      f.abort();
      await done.catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("命令不存在：抛出可读错误且不报告就绪", async () => {
    const dir = tmpDir();
    try {
      const f = fakeCtx(dir);
      await assert.rejects(
        runServiceCommand(f.ctx, { command: ["definitely-not-a-command-daemon-core"], readyAfterMs: 0, stopTimeoutMs: 1_000 }),
        /无法启动命令 definitely-not-a-command-daemon-core/,
      );
      assert.equal(f.readyCalls(), 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("已收到停止信号时不再启动命令", async () => {
    const dir = tmpDir();
    const marker = path.join(dir, "ran");
    try {
      const f = fakeCtx(dir);
      f.abort();
      const code = await runServiceCommand(f.ctx, { command: ["sh", "-c", 'echo 1 > "$0"', marker], readyAfterMs: 0, stopTimeoutMs: 1_000 });
      assert.equal(code, DAEMON_CLI_EXIT.OK);
      await sleep(200);
      assert.equal(fs.existsSync(marker), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("命令只收到 env 选项给出的环境", async () => {
    const dir = tmpDir();
    const outFile = path.join(dir, "env.txt");
    try {
      const code = await runServiceCommand(fakeCtx(dir).ctx, {
        command: ["sh", "-c", 'echo "${KEPT:-}|${DROPPED:-unset}" > "$0"', outFile],
        readyAfterMs: 5_000,
        stopTimeoutMs: 1_000,
        env: { PATH: process.env.PATH, KEPT: "yes" },
      });
      assert.equal(code, 0);
      assert.equal(fs.readFileSync(outFile, "utf8").trim(), "yes|unset");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("托管进程自身异常退出（process.exit）时命令进程组被一并终止", async () => {
    const dir = tmpDir();
    const pidFile = path.join(dir, "command.pid");
    try {
      const r = spawnSync(process.execPath, [...NODE_ARGS, ABRUPT_FIXTURE, dir, pidFile], { encoding: "utf8", timeout: 30_000 });
      assert.equal(r.status, 9, r.stderr);
      const [commandPid] = readPids(pidFile);
      assert.ok(commandPid > 1);
      await waitFor(() => !isDaemonPidAlive(commandPid), 5_000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

function cli(home: string, args: string[], timeout = 60_000): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", timeout, env: { ...process.env, DAEMON_CORE_HOME: home } });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

interface StatusJson {
  name: string;
  running: boolean;
  pid: number | null;
  mode: string | null;
  command: string[] | null;
  commandPid: number | null;
  dataDir: string;
  lockFile: string;
  logFile: string;
}

function status(home: string, name: string): StatusJson {
  return JSON.parse(cli(home, ["status", name, "--json"]).stdout) as StatusJson;
}

function procStatFields(pid: number): string[] {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  return stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
}

function parentPid(pid: number): number {
  return Number(procStatFields(pid)[1]);
}

/** 与托管进程写进 command.json 的身份一致：/proc starttime + boot id */
function identityOf(pid: number): { pid: number; startTime: string; bootId: string } {
  return { pid, startTime: procStatFields(pid)[19], bootId: fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() };
}

function readLines(file: string): string[] {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}

describe("独立 CLI 端到端（Linux，dist/bin.js）", { skip: SUPPORTED ? false : "需要 Linux flock 与 /proc" }, () => {
  it("run 后台化 → status / list → 重复 run → run -v 冲突 → stop，命令随之结束，输出进日志", async () => {
    const home = tmpDir();
    try {
      const started = cli(home, ["run", "web", "--ready-after", "200", "--", "sh", "-c", "echo hello-from-web; exec sleep 300"]);
      assert.equal(started.status, 0, started.stderr);
      assert.match(started.stdout, /web 已在后台启动（PID \d+）/);
      assert.match(started.stdout, /停止：daemon-core stop web$/m);

      const st = status(home, "web");
      assert.deepEqual([st.name, st.running, st.mode], ["web", true, "supervisor"]);
      assert.equal(st.dataDir, path.join(home, "web"));
      assert.deepEqual(st.command, ["sh", "-c", "echo hello-from-web; exec sleep 300"]);
      assert.ok(st.commandPid && isDaemonPidAlive(st.commandPid));
      assert.notEqual(st.commandPid, st.pid, "pid 是 supervisor，commandPid 是被托管的命令");
      await waitFor(() => fs.readFileSync(st.logFile, "utf8").includes("hello-from-web"));

      const text = cli(home, ["status", "web"]);
      assert.equal(text.status, 0);
      assert.match(text.stdout, /web 运行中（后台，PID \d+）/);
      assert.match(text.stdout, /命令：sh -c .*（PID \d+）/);
      const listed = JSON.parse(cli(home, ["list", "--json"]).stdout) as StatusJson[];
      assert.deepEqual(listed.map((s) => [s.name, s.running]), [["web", true]]);
      assert.match(cli(home, ["list"]).stdout, /web\s+运行中/);

      const again = cli(home, ["run", "web", "--", "sleep", "300"]);
      assert.equal(again.status, 0);
      assert.match(again.stdout, /web 已在运行（后台，PID \d+），无需重复启动/);
      const fg = cli(home, ["run", "web", "-v", "--", "sleep", "300"]);
      assert.equal(fg.status, DAEMON_CLI_EXIT.NOT_RUNNING_OR_CONFLICT);
      assert.match(fg.stderr, /拒绝重复启动/);

      const stopped = cli(home, ["stop", "web"]);
      assert.equal(stopped.status, 0, stopped.stderr);
      assert.match(stopped.stdout, /web 已停止（PID \d+）/);
      assert.doesNotMatch(stopped.stdout, /强制终止/);
      assert.equal(isDaemonPidAlive(st.commandPid), false);
      assert.equal(fs.existsSync(path.join(st.dataDir, "command.json")), false);
      assert.equal(cli(home, ["status", "web"]).status, DAEMON_CLI_EXIT.NOT_RUNNING_OR_CONFLICT);
      assert.match(cli(home, ["stop", "web"]).stdout, /web 未在运行/);
      assert.match(cli(home, ["list"]).stdout, /web\s+未运行/, "停止后的服务仍在列表中");
    } finally {
      cli(home, ["stop", "web"]);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("--data-dir：锁与日志落在指定目录，停止提示带上该目录", () => {
    const home = tmpDir();
    const dataDir = path.join(home, "custom", "svc");
    try {
      const started = cli(home, ["run", "svc", "--data-dir", dataDir, "--ready-after", "100", "--", "sleep", "300"]);
      assert.equal(started.status, 0, started.stderr);
      assert.ok(started.stdout.includes(`停止：daemon-core stop svc --data-dir ${dataDir}`));
      assert.ok(fs.existsSync(path.join(dataDir, "daemon.lock")));
      assert.equal(status(home, "svc").running, false, "默认目录下没有这个服务");
      assert.equal(cli(home, ["status", "svc", "--data-dir", dataDir]).status, 0);
      assert.equal(cli(home, ["stop", "svc", "--data-dir", dataDir]).status, 0);
    } finally {
      cli(home, ["stop", "svc", "--data-dir", dataDir]);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("就绪前退出或命令不存在：run 报告启动失败并给出原因，不留实例", () => {
    const home = tmpDir();
    try {
      const early = cli(home, ["run", "early", "--ready-after", "2000", "--", "sh", "-c", "echo 错误：端口被占用 >&2; exit 3"]);
      assert.equal(early.status, DAEMON_CLI_EXIT.ERROR, early.stdout);
      assert.match(early.stderr, /端口被占用/);
      assert.equal(cli(home, ["status", "early"]).status, DAEMON_CLI_EXIT.NOT_RUNNING_OR_CONFLICT);

      const missing = cli(home, ["run", "missing", "--", "definitely-not-a-command-daemon-core"]);
      assert.equal(missing.status, DAEMON_CLI_EXIT.ERROR, missing.stdout);
      assert.match(missing.stderr, /无法启动命令 definitely-not-a-command-daemon-core/);
      assert.equal(cli(home, ["status", "missing"]).status, DAEMON_CLI_EXIT.NOT_RUNNING_OR_CONFLICT);
    } finally {
      cli(home, ["stop", "early"]);
      cli(home, ["stop", "missing"]);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("就绪后崩溃自动重启；以 78 退出则不再重启", async () => {
    const home = tmpDir();
    const pids = path.join(home, "pids");
    const pids78 = path.join(home, "pids78");
    try {
      const crashy = cli(home, ["run", "crashy", "--ready-after", "100", "--restart-delay", "200", "--", "sh", "-c", 'echo $$ >> "$0"; sleep 1; exit 1', pids]);
      assert.equal(crashy.status, 0, crashy.stderr);
      await waitFor(() => readPids(pids).length >= 2);
      assert.equal(cli(home, ["stop", "crashy"]).status, 0);

      const fatal = cli(home, ["run", "fatal", "--ready-after", "100", "--restart-delay", "200", "--", "sh", "-c", 'echo $$ >> "$0"; sleep 1; exit 78', pids78]);
      assert.equal(fatal.status, 0, fatal.stderr);
      await waitFor(() => cli(home, ["status", "fatal"]).status === DAEMON_CLI_EXIT.NOT_RUNNING_OR_CONFLICT);
      await sleep(600);
      assert.equal(readPids(pids78).length, 1, "78 后 supervisor 停止，不再拉起命令");
    } finally {
      cli(home, ["stop", "crashy"]);
      cli(home, ["stop", "fatal"]);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("stop 结束整棵进程树；忽略 SIGTERM 的命令在 stop-timeout 后被强杀（无需 stop 强制终止 supervisor）", async () => {
    const home = tmpDir();
    const childPidFile = path.join(home, "child.pid");
    try {
      assert.equal(cli(home, ["run", "tree", "--ready-after", "100", "--", "sh", "-c", 'sleep 300 & echo $! > "$0"; wait', childPidFile]).status, 0);
      await waitFor(() => readPids(childPidFile).length === 1);
      const [grandchild] = readPids(childPidFile);
      assert.ok(isDaemonPidAlive(grandchild));
      assert.equal(cli(home, ["stop", "tree"]).status, 0);
      await waitFor(() => !isDaemonPidAlive(grandchild), 5_000);

      assert.equal(cli(home, ["run", "stubborn", "--ready-after", "100", "--stop-timeout", "300", "--", "sh", "-c", 'trap "" TERM; while :; do sleep 1; done']).status, 0);
      const st = status(home, "stubborn");
      assert.ok(st.commandPid && isDaemonPidAlive(st.commandPid));
      const stopped = cli(home, ["stop", "stubborn"]);
      assert.equal(stopped.status, 0, stopped.stderr);
      assert.doesNotMatch(stopped.stdout, /强制终止/);
      assert.equal(isDaemonPidAlive(st.commandPid), false);
    } finally {
      cli(home, ["stop", "tree"]);
      cli(home, ["stop", "stubborn"]);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("stop 给 sh -c 包装后面的服务留足 stop-timeout 的宽限", async () => {
    const home = tmpDir();
    const marker = path.join(home, "graceful");
    const up = path.join(home, "up");
    try {
      const started = cli(home, ["run", "slow", "--ready-after", "100", "--", "sh", "-c", '"$0" -e "$1" "$2" "$3" & wait', process.execPath, SLOW_STOP, marker, up]);
      assert.equal(started.status, 0, started.stderr);
      await waitFor(() => fs.existsSync(up));
      const stopped = cli(home, ["stop", "slow"]);
      assert.equal(stopped.status, 0, stopped.stderr);
      assert.doesNotMatch(stopped.stdout, /强制终止/);
      assert.equal(fs.existsSync(marker) && fs.readFileSync(marker, "utf8"), "done", "服务应跑完自己的 SIGTERM 收尾");
    } finally {
      cli(home, ["stop", "slow"]);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("命令退出后留下占着输出管道的脱组后代：supervisor 仍能察觉并重启命令", async () => {
    const home = tmpDir();
    const pids = path.join(home, "pids");
    const escapees = path.join(home, "escapees");
    try {
      const started = cli(home, ["run", "leaky", "--ready-after", "100", "--restart-delay", "200", "--", process.execPath, "-e", ESCAPEE, pids, escapees, "1", "1000"]);
      assert.equal(started.status, 0, started.stderr);
      await waitFor(() => readPids(pids).length >= 2, 30_000);
      assert.equal(cli(home, ["stop", "leaky"]).status, 0);
      assert.equal(cli(home, ["status", "leaky"]).status, DAEMON_CLI_EXIT.NOT_RUNNING_OR_CONFLICT);
    } finally {
      cli(home, ["stop", "leaky"]);
      killAll(readPids(escapees));
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("托管进程被 kill -9 后命令成为孤儿：stop 按记录补上优雅停止，不需要强杀 supervisor", async () => {
    const home = tmpDir();
    try {
      // 重启间隔拉长：stop 时 supervisor 还没来得及重新拉起托管进程，孤儿只能由 stop 自己清理
      assert.equal(cli(home, ["run", "orphan", "--ready-after", "100", "--restart-delay", "30000", "--", "sleep", "300"]).status, 0);
      const st = status(home, "orphan");
      assert.ok(st.commandPid && st.pid);
      const wrapper = parentPid(st.commandPid);
      assert.equal(parentPid(wrapper), st.pid, "supervisor → 托管进程 → 命令");
      process.kill(wrapper, "SIGKILL");
      await waitFor(() => !isDaemonPidAlive(wrapper));
      assert.ok(isDaemonPidAlive(st.commandPid), "命令在独立会话中，不随托管进程被杀");

      const stopped = cli(home, ["stop", "orphan"]);
      assert.equal(stopped.status, 0, stopped.stderr);
      assert.match(stopped.stdout, /orphan 已停止（PID \d+）/);
      assert.doesNotMatch(stopped.stdout, /强制终止/, "supervisor 能看到托管进程退出，不会卡到超时");
      assert.match(stopped.stdout, /已清理遗留的命令进程组（PID \d+）/);
      await waitFor(() => !isDaemonPidAlive(st.commandPid as number), 5_000);
      assert.equal(cli(home, ["status", "orphan"]).status, DAEMON_CLI_EXIT.NOT_RUNNING_OR_CONFLICT);
    } finally {
      cli(home, ["stop", "orphan"]);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("托管进程被 kill -9 后自动重启：先终止上一个命令实例再拉起新的，绝不双开", async () => {
    const home = tmpDir();
    const pids = path.join(home, "pids");
    try {
      const started = cli(home, ["run", "dup", "--ready-after", "100", "--restart-delay", "200", "--", "sh", "-c", 'echo $$ >> "$0"; exec sleep 300', pids]);
      assert.equal(started.status, 0, started.stderr);
      await waitFor(() => readPids(pids).length === 1);
      const [first] = readPids(pids);
      process.kill(parentPid(first), "SIGKILL");
      await waitFor(() => readPids(pids).length === 2);
      const [, second] = readPids(pids);
      assert.equal(isDaemonPidAlive(first), false, "新实例写下 PID 时上一个实例必须已经结束");
      assert.ok(isDaemonPidAlive(second));
      await waitFor(() => status(home, "dup").commandPid === second);
      assert.equal(cli(home, ["stop", "dup"]).status, 0);
      assert.equal(isDaemonPidAlive(second), false);
    } finally {
      cli(home, ["stop", "dup"]);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("stop 只在 PID、启动时间与 boot id 全部吻合、且仍是进程组组长时才清理记录里的命令", async () => {
    const dir = tmpDir();
    const victim = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
    // 非 detached：与测试进程同组，不是组长——即使 PID / 启动时间 / boot id 全对也不能按进程组去杀
    const member = spawn("sleep", ["300"], { stdio: "ignore" });
    try {
      const id = identityOf(victim.pid as number);
      for (const mismatch of [
        { ...id, startTime: String(Number(id.startTime) + 1) },
        { ...id, bootId: "00000000-0000-0000-0000-000000000000" },
        { ...id, bootId: null },
        identityOf(member.pid as number),
      ]) {
        writeRecord(dir, mismatch);
        const kept = await invoke(["stop", "svc", "--data-dir", dir], dir);
        assert.equal(kept.code, DAEMON_CLI_EXIT.OK, kept.err);
        assert.doesNotMatch(kept.out, /已清理/);
        assert.ok(isDaemonPidAlive(id.pid) && isDaemonPidAlive(member.pid as number), `身份对不上不得动它：${JSON.stringify(mismatch)}`);
      }

      writeRecord(dir, id);
      const swept = await invoke(["stop", "svc", "--data-dir", dir], dir);
      assert.equal(swept.code, DAEMON_CLI_EXIT.OK, swept.err);
      assert.match(swept.out, /svc 未在运行/);
      assert.match(swept.out, new RegExp(`已清理遗留的命令进程组（PID ${id.pid}）`));
      assert.equal(isDaemonPidAlive(id.pid), false);
    } finally {
      victim.kill("SIGKILL");
      member.kill("SIGKILL");
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stop 清理孤儿命令时，组长先退出后同组后代仍享有 stop-timeout 的宽限，超时才强杀", async () => {
    const dir = tmpDir();
    const marker = path.join(dir, "graceful");
    const up = path.join(dir, "up");
    const memberPidFile = path.join(dir, "member.pid");
    const slow = spawn("sh", ["-c", '"$0" -e "$1" "$2" "$3" & wait', process.execPath, SLOW_STOP, marker, up], { detached: true, stdio: "ignore" });
    const stubborn = spawn("sh", ["-c", "sh -c 'trap \"\" TERM; while :; do sleep 1; done' & echo $! > \"$0\"; wait", memberPidFile], {
      detached: true,
      stdio: "ignore",
    });
    try {
      await waitFor(() => fs.existsSync(up) && readPids(memberPidFile).length === 1);

      writeRecord(dir, { ...identityOf(slow.pid as number), stopTimeoutMs: 10_000 });
      const graceful = await invoke(["stop", "svc", "--data-dir", dir], dir);
      assert.equal(graceful.code, DAEMON_CLI_EXIT.OK, graceful.err);
      assert.match(graceful.out, /已清理遗留的命令进程组/);
      assert.equal(fs.existsSync(marker) && fs.readFileSync(marker, "utf8"), "done", "stop 返回时同组的服务应已跑完自己的 SIGTERM 收尾");

      const [member] = readPids(memberPidFile);
      writeRecord(dir, { ...identityOf(stubborn.pid as number), stopTimeoutMs: 300 });
      const started = Date.now();
      const forced = await invoke(["stop", "svc", "--data-dir", dir], dir);
      const elapsed = Date.now() - started;
      assert.equal(forced.code, DAEMON_CLI_EXIT.OK, forced.err);
      assert.ok(elapsed >= 250, `组长退出后仍应等满 stop-timeout（实际 ${elapsed}ms）`);
      assert.equal(isDaemonPidAlive(member), false, "忽略 SIGTERM 的同组后代在超时后被 SIGKILL，stop 返回时已不在");
    } finally {
      killAll([-(slow.pid as number), -(stubborn.pid as number)]);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("托管进程被 kill -9 后自动重启：等上一个实例的同组后代收尾完才拉起新的", async () => {
    const home = tmpDir();
    const log = path.join(home, "events");
    try {
      const started = cli(home, ["run", "handover", "--ready-after", "100", "--restart-delay", "200", "--", "sh", "-c", '"$0" -e "$1" "$2" & wait', process.execPath, EVENT_SERVER, log]);
      assert.equal(started.status, 0, started.stderr);
      await waitFor(() => readLines(log).length === 1);
      const commandPid = status(home, "handover").commandPid as number;
      process.kill(parentPid(commandPid), "SIGKILL");
      await waitFor(() => readLines(log).filter((l) => l.startsWith("start ")).length === 2, 30_000);
      const events = readLines(log);
      const first = events[0].split(" ")[1];
      assert.deepEqual(events.slice(0, 2), [`start ${first}`, `stop ${first}`], "上一个实例的服务先收尾");
      assert.match(events[2], /^start \d+$/, "之后才拉起新的实例");
      assert.equal(cli(home, ["stop", "handover"]).status, 0);
    } finally {
      cli(home, ["stop", "handover"]);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("进程组里只剩僵尸成员时视为已清空：停止不必等满 stop-timeout", { skip: HAS_PYTHON ? false : "需要 python3" }, async () => {
    const dir = tmpDir();
    const holderPidFile = path.join(dir, "holder.pid");
    const f = fakeCtx(dir);
    const done = runServiceCommand(f.ctx, {
      command: ["sh", "-c", 'python3 -c "$0" "$1" & wait', ZOMBIE_MAKER, holderPidFile],
      readyAfterMs: 60_000,
      stopTimeoutMs: 20_000,
    });
    try {
      await waitFor(() => readPids(holderPidFile).length === 1);
      await sleep(200);
      const started = Date.now();
      f.abort();
      assert.equal(await done, DAEMON_CLI_EXIT.OK);
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 10_000, `组里只剩僵尸（容器里 PID 1 不回收孤儿时的常态），不应等满 stop-timeout（实际 ${elapsed}ms）`);
    } finally {
      f.abort();
      await done.catch(() => undefined);
      killAll(readPids(holderPidFile));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("前台 run -v：持锁、拒绝被 stop、SIGTERM 后连同命令一起优雅退出并释放锁", async () => {
    const home = tmpDir();
    const child = spawn(process.execPath, [BIN, "run", "fg", "-v", "--", "sleep", "300"], {
      stdio: "ignore",
      env: { ...process.env, DAEMON_CORE_HOME: home },
    });
    try {
      await waitFor(() => status(home, "fg").commandPid !== null);
      const st = status(home, "fg");
      assert.deepEqual([st.running, st.mode, st.pid], [true, "foreground", child.pid]);
      assert.match(cli(home, ["stop", "fg"]).stderr, /正在前台运行/, "前台实例不允许被 stop 杀掉");
      assert.ok(isDaemonPidAlive(st.commandPid as number), "被拒绝的 stop 不得误杀命令");

      const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
      child.kill("SIGTERM");
      assert.equal(await exited, 0);
      assert.equal(isDaemonPidAlive(st.commandPid as number), false);
      assert.equal(cli(home, ["status", "fg"]).status, DAEMON_CLI_EXIT.NOT_RUNNING_OR_CONFLICT, "退出后锁已释放");
    } finally {
      child.kill("SIGKILL");
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("前台 run -v 透传命令自身的退出码", () => {
    const home = tmpDir();
    try {
      assert.equal(cli(home, ["run", "once", "-v", "--", "sh", "-c", "exit 42"]).status, 42);
      assert.equal(cli(home, ["status", "once"]).status, DAEMON_CLI_EXIT.NOT_RUNNING_OR_CONFLICT);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("--_supervised 只接受持锁 supervisor 拉起的进程，手动调用被拒绝", () => {
    const home = tmpDir();
    const marker = path.join(home, "ran");
    try {
      const r = cli(home, ["run", "-v", "--_supervised", "sneaky", "--", "sh", "-c", 'echo 1 > "$0"', marker]);
      assert.equal(r.status, DAEMON_CLI_EXIT.USAGE, r.stderr);
      assert.match(r.stderr, /--_supervised 是内部参数/);
      assert.equal(fs.existsSync(marker), false, "命令不得启动");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
