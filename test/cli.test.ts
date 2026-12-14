/*
 * runDaemonCli：参数解析与 status 在所有平台运行；run / stop 端到端依赖 Linux flock 与 /proc（其他平台跳过）。
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { DAEMON_CLI_EXIT, isDaemonPidAlive, runDaemonCli, runDaemonService } from "../src/index.ts";
import { CLI_PROFILE } from "./fixtures/cli-daemon.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = path.join(ROOT, "test", "fixtures", "cli-daemon.ts");
const NODE_ARGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
const SUPPORTED = process.platform === "linux" && fs.existsSync("/proc/self") && spawnSync("sh", ["-c", "command -v flock"]).status === 0;

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "daemon-core-cli-"));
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

/** 进程内调用 runDaemonCli，收集输出 */
async function invoke(argv: string[], dataDir = "/nonexistent-daemon-core") {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runDaemonCli(CLI_PROFILE, {
    argv,
    dataDir,
    run: () => undefined,
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function cli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [...NODE_ARGS, FIXTURE, ...args], { encoding: "utf8", timeout: 30_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function runs(dataDir: string): Array<{ pid: number; mode: string; args: string[] }> {
  const f = path.join(dataDir, "runs.jsonl");
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { pid: number; mode: string; args: string[] });
}

describe("runDaemonCli：参数与 status（所有平台）", () => {
  it("help / 缺少命令 / 未知命令", async () => {
    const help = await invoke(["--help"]);
    assert.equal(help.code, DAEMON_CLI_EXIT.OK);
    assert.match(help.out, /用法：cli-demo <命令>/);
    assert.equal((await invoke(["help"])).code, DAEMON_CLI_EXIT.OK);

    const missing = await invoke([]);
    assert.equal(missing.code, DAEMON_CLI_EXIT.USAGE);
    assert.match(missing.err, /缺少命令/);
    const unknown = await invoke(["restart"]);
    assert.equal(unknown.code, DAEMON_CLI_EXIT.USAGE);
    assert.match(unknown.err, /未知命令：restart/);
  });

  it("命令必须写在最前：选项在前时报用法错误，而不是把选项值当命令", async () => {
    const r = await invoke(["--config", "x.yaml", "run"]);
    assert.equal(r.code, DAEMON_CLI_EXIT.USAGE);
    assert.match(r.err, /命令必须写在最前.*--config/);
    assert.equal((await invoke(["-v", "run"])).code, DAEMON_CLI_EXIT.USAGE);
  });

  it("status：未运行返回 3，--json 输出锁与日志路径", async () => {
    const dir = tmpDir();
    try {
      const text = await invoke(["status"], dir);
      assert.equal(text.code, DAEMON_CLI_EXIT.NOT_RUNNING_OR_CONFLICT);
      assert.match(text.out, /cli-demo 未运行/);
      const json = await invoke(["status", "--json"], dir);
      assert.deepEqual(JSON.parse(json.out), {
        running: false,
        pid: null,
        mode: null,
        lockFile: path.join(dir, "daemon.lock"),
        logFile: path.join(dir, "logs", "daemon.log"),
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("dataDir 回调拿到透传参数；回调失败或为空时返回 1", async () => {
    let seen: readonly string[] = [];
    const code = await runDaemonCli(CLI_PROFILE, {
      argv: ["status", "--config", "x.yaml", "--json"],
      dataDir: (args) => {
        seen = args;
        return "";
      },
      run: () => undefined,
      stdout: () => undefined,
      stderr: () => undefined,
    });
    assert.equal(code, DAEMON_CLI_EXIT.ERROR);
    assert.deepEqual(seen, ["--config", "x.yaml"], "--json 被 CLI 自身消费，其余透传");
  });

  it("没有 cliFile 的手写 profile 必须显式传 cliFile", async () => {
    const { cliFile: _omit, ...bare } = CLI_PROFILE;
    const err: string[] = [];
    const code = await runDaemonCli(bare, { argv: ["status"], dataDir: "/x", run: () => undefined, stderr: (l) => err.push(l) });
    assert.equal(code, DAEMON_CLI_EXIT.ERROR);
    assert.match(err.join("\n"), /缺少 cliFile/);
  });

  it("runDaemonService：声称 supervised 但父进程不是持锁 supervisor 时拒绝运行服务", async () => {
    const dir = tmpDir();
    try {
      let ran = false;
      const rejected = await runDaemonService(CLI_PROFILE, {
        dataDir: dir,
        supervised: true,
        run: () => {
          ran = true;
        },
      });
      assert.deepEqual(rejected, { status: "not_supervised" });
      assert.equal(ran, false, "服务不得启动");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("runDaemonCli 端到端（Linux）", { skip: SUPPORTED ? false : "需要 Linux flock 与 /proc" }, () => {
  it("run 后台化 → status → 重复 run → run -v 冲突 → stop → status，透传参数到达服务", async () => {
    const dataDir = tmpDir();
    try {
      const started = cli(["run", "--data-dir", dataDir, "--", "-v", "hello"]);
      assert.equal(started.status, 0, started.stderr);
      assert.match(started.stdout, /cli-demo 已在后台启动（PID \d+）/);
      assert.match(started.stdout, /地址：cli-demo:\/\/ready/);
      const [first] = runs(dataDir);
      assert.equal(first.mode, "supervisor");
      assert.deepEqual(first.args, ["--data-dir", dataDir, "-v", "hello"], "`--` 之后的 -v 原样透传，不被当作前台开关");

      const st = cli(["status", "--json", "--data-dir", dataDir]);
      assert.equal(st.status, 0);
      const info = JSON.parse(st.stdout) as { running: boolean; mode: string; pid: number };
      assert.equal(info.running, true);
      assert.equal(info.mode, "supervisor");

      const again = cli(["run", "--data-dir", dataDir]);
      assert.equal(again.status, 0);
      assert.match(again.stdout, /已在后台运行（PID \d+），无需重复启动/);
      const fg = cli(["run", "-v", "--data-dir", dataDir]);
      assert.equal(fg.status, DAEMON_CLI_EXIT.NOT_RUNNING_OR_CONFLICT);
      assert.match(fg.stderr, /拒绝重复启动/);

      const stopped = cli(["stop", "--data-dir", dataDir]);
      assert.equal(stopped.status, 0, stopped.stderr);
      assert.match(stopped.stdout, /cli-demo 已停止（PID \d+）/);
      assert.equal(isDaemonPidAlive(first.pid), false);
      assert.ok(fs.readFileSync(path.join(dataDir, "stopped.txt"), "utf8").includes(String(first.pid)), "worker 经 ctx.untilStopped 优雅退出");
      assert.equal(cli(["status", "--data-dir", dataDir]).status, DAEMON_CLI_EXIT.NOT_RUNNING_OR_CONFLICT);
      assert.match(cli(["stop", "--data-dir", dataDir]).stdout, /未在运行/);
    } finally {
      cli(["stop", "--data-dir", dataDir]);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("就绪后崩溃自动重启；就绪后返回 78 则不再重启", async () => {
    const dataDir = tmpDir();
    const dataDir78 = tmpDir();
    try {
      assert.equal(cli(["run", "--data-dir", dataDir, "--crash-once"]).status, 0);
      await waitFor(() => runs(dataDir).length >= 2);
      cli(["stop", "--data-dir", dataDir]);

      assert.equal(cli(["run", "--data-dir", dataDir78, "--exit-after-ready", "78"]).status, 0);
      await waitFor(() => cli(["status", "--data-dir", dataDir78]).status === DAEMON_CLI_EXIT.NOT_RUNNING_OR_CONFLICT);
      await sleep(500);
      assert.equal(runs(dataDir78).length, 1, "78 后 supervisor 停止，不再拉起 worker");
    } finally {
      cli(["stop", "--data-dir", dataDir]);
      cli(["stop", "--data-dir", dataDir78]);
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(dataDir78, { recursive: true, force: true });
    }
  });

  it("前台 run -v：持锁、SIGTERM 优雅退出并释放锁", async () => {
    const dataDir = tmpDir();
    const child = spawn(process.execPath, [...NODE_ARGS, FIXTURE, "run", "-v", "--data-dir", dataDir], { stdio: "ignore" });
    try {
      await waitFor(() => runs(dataDir).length === 1);
      assert.equal(runs(dataDir)[0].mode, "foreground");
      const st = JSON.parse(cli(["status", "--json", "--data-dir", dataDir]).stdout) as { running: boolean; mode: string };
      assert.deepEqual([st.running, st.mode], [true, "foreground"]);
      assert.match(cli(["stop", "--data-dir", dataDir]).stderr, /正在前台运行/, "前台实例不允许被 stop 杀掉");

      const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
      child.kill("SIGTERM");
      assert.equal(await exited, 0);
      assert.equal(cli(["status", "--data-dir", dataDir]).status, DAEMON_CLI_EXIT.NOT_RUNNING_OR_CONFLICT, "退出后锁已释放");
    } finally {
      child.kill("SIGKILL");
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("--_supervised 只接受持锁 supervisor 拉起的进程，手动调用被拒绝", () => {
    const dataDir = tmpDir();
    try {
      const r = cli(["run", "-v", "--_supervised", "--data-dir", dataDir]);
      assert.equal(r.status, DAEMON_CLI_EXIT.USAGE, r.stderr);
      assert.match(r.stderr, /--_supervised 是内部参数/);
      assert.equal(runs(dataDir).length, 0, "服务不得启动");
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("就绪前抛错：后台 run 报告启动失败且不留实例", () => {
    const dataDir = tmpDir();
    try {
      const r = cli(["run", "--data-dir", dataDir, "--throw-before-ready"]);
      assert.notEqual(r.status, 0, r.stdout);
      assert.equal(cli(["status", "--data-dir", dataDir]).status, DAEMON_CLI_EXIT.NOT_RUNNING_OR_CONFLICT);
    } finally {
      cli(["stop", "--data-dir", dataDir]);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("supervisor 被 kill -9 后 worker 随之优雅退出，不留孤儿", async () => {
    const dataDir = tmpDir();
    try {
      assert.equal(cli(["run", "--data-dir", dataDir]).status, 0);
      const st = JSON.parse(cli(["status", "--json", "--data-dir", dataDir]).stdout) as { pid: number };
      const [worker] = runs(dataDir);
      process.kill(st.pid, "SIGKILL");
      await waitFor(() => !isDaemonPidAlive(worker.pid));
      assert.ok(fs.readFileSync(path.join(dataDir, "stopped.txt"), "utf8").includes(String(worker.pid)), "worker 经 untilStopped 正常收尾");
      await waitFor(() => cli(["status", "--data-dir", dataDir]).status === DAEMON_CLI_EXIT.NOT_RUNNING_OR_CONFLICT);
    } finally {
      cli(["stop", "--data-dir", dataDir]);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
