/*
 * 与平台无关的纯函数用例（macOS / Linux 均运行）：cgroup 判定、systemd 祖先链、托管前台模式、路径与锁文件解析。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  detectManagedForegroundMode,
  isDirectSystemdParent,
  isNonServiceScopeCgroup,
  readDaemonLockInfo,
  resolveDaemonPaths,
  type SystemdProbeIo,
} from "../src/index.ts";
import { DEMO_PROFILE } from "./fixtures/demo-daemon.ts";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "daemon-core-pure-"));
}

/** 构造一棵假的进程树：pid -> { comm, ppid, cgroup } */
function fakeProcTree(tree: Record<number, { comm: string; ppid: number; cgroup?: string; argv0?: string }>, selfCgroup?: string): SystemdProbeIo {
  return {
    hasProcSelf: () => true,
    readComm: (pid) => tree[pid]?.comm,
    readCmdline: (pid) => (tree[pid] ? [tree[pid].argv0 ?? tree[pid].comm] : undefined),
    readPpid: (pid) => tree[pid]?.ppid,
    hasSystemdBootMarker: () => true,
    readSelfCgroup: () => selfCgroup,
    readCgroup: (pid) => tree[pid]?.cgroup,
  };
}

describe("isNonServiceScopeCgroup", () => {
  it("识别 cgroup v2 / 混合模式下的 .scope 与 .service", () => {
    assert.equal(isNonServiceScopeCgroup("0::/user.slice/user-1000.slice/session-3.scope\n"), true);
    assert.equal(isNonServiceScopeCgroup("0::/system.slice/my-svc.service\n"), false);
    assert.equal(
      isNonServiceScopeCgroup("1:name=systemd:/user.slice/user-1000.slice/session-3.scope\n0::/system.slice/x.service\n"),
      true,
      "混合模式优先 name=systemd 层级",
    );
    assert.equal(isNonServiceScopeCgroup(undefined), false);
    assert.equal(isNonServiceScopeCgroup(""), false);
  });
});

describe("isDirectSystemdParent", () => {
  const svc = "0::/system.slice/demo.service\n";
  it("父进程即 systemd 时放行", () => {
    assert.equal(isDirectSystemdParent(1, fakeProcTree({ 1: { comm: "systemd", ppid: 0 } }, svc)), true);
  });
  it("经同 cgroup 的 shell 包装层放行，跨 cgroup 包装层拒绝", () => {
    const tree = { 1: { comm: "systemd", ppid: 0 }, 50: { comm: "bash", ppid: 1, cgroup: svc } };
    assert.equal(isDirectSystemdParent(50, fakeProcTree(tree, svc)), true);
    const other = { 1: { comm: "systemd", ppid: 0 }, 50: { comm: "bash", ppid: 1, cgroup: "0::/system.slice/term.service\n" } };
    assert.equal(isDirectSystemdParent(50, fakeProcTree(other, svc)), false);
  });
  it("非白名单祖先（如 node / code-server）与容器内非 systemd 的 PID 1 拒绝", () => {
    const tree = { 1: { comm: "systemd", ppid: 0 }, 60: { comm: "node", ppid: 1, cgroup: svc } };
    assert.equal(isDirectSystemdParent(60, fakeProcTree(tree, svc)), false);
    assert.equal(isDirectSystemdParent(1, fakeProcTree({ 1: { comm: "tini", ppid: 0 } }, svc)), false);
  });
  it("无 /proc 或非法 pid 一律拒绝", () => {
    assert.equal(isDirectSystemdParent(1, { ...fakeProcTree({ 1: { comm: "systemd", ppid: 0 } }), hasProcSelf: () => false }), false);
    assert.equal(isDirectSystemdParent(0, fakeProcTree({})), false);
    assert.equal(isDirectSystemdParent(Number.NaN, fakeProcTree({})), false);
  });
});

describe("detectManagedForegroundMode", () => {
  it("TTY 永不判为托管；NOTIFY_SOCKET 判为 systemd", () => {
    assert.equal(detectManagedForegroundMode({ NOTIFY_SOCKET: "/run/x" }, { isTty: true }), undefined);
    assert.equal(detectManagedForegroundMode({ NOTIFY_SOCKET: "/run/x" }, { isTty: false }), "systemd");
  });
  it("INVOCATION_ID 仅在非 .scope 且父进程为 systemd 时判为 systemd", () => {
    const env = { INVOCATION_ID: "abc" };
    assert.equal(detectManagedForegroundMode(env, { isTty: false, parentIsSystemd: true, probeIo: { readSelfCgroup: () => "0::/system.slice/d.service\n" } }), "systemd");
    assert.equal(detectManagedForegroundMode(env, { isTty: false, parentIsSystemd: false, probeIo: { readSelfCgroup: () => "0::/system.slice/d.service\n" } }), undefined);
    assert.equal(
      detectManagedForegroundMode(env, { isTty: false, parentIsSystemd: true, probeIo: { readSelfCgroup: () => "0::/user.slice/session-2.scope\n" } }),
      undefined,
      "终端 nohup 继承的 INVOCATION_ID 不得误判",
    );
    assert.equal(detectManagedForegroundMode({}, { isTty: false, parentIsSystemd: true }), undefined);
  });
});

describe("resolveDaemonPaths / readDaemonLockInfo", () => {
  it("默认路径位于 dataDir，可被 profile 的环境变量覆盖", () => {
    assert.deepEqual(resolveDaemonPaths(DEMO_PROFILE, "/data", {}), { lockFile: "/data/daemon.lock", logFile: "/data/logs/demo.log" });
    assert.deepEqual(resolveDaemonPaths(DEMO_PROFILE, "/data", { DEMO_LOCK: "/run/x.lock", DEMO_LOG: "/var/log/x.log" }), {
      lockFile: "/run/x.lock",
      logFile: "/var/log/x.log",
    });
  });
  it("锁文件解析：pid 与 mode，容器模式允许 pid=1，非法内容与缺失文件返回空", () => {
    const dir = tmpDir();
    try {
      const f = path.join(dir, "daemon.lock");
      fs.writeFileSync(f, "1234\nmode=supervisor\n");
      assert.deepEqual(readDaemonLockInfo(f), { pid: 1234, mode: "supervisor" });
      fs.writeFileSync(f, "1\nmode=container\n");
      assert.deepEqual(readDaemonLockInfo(f), { pid: 1, mode: "container" });
      fs.writeFileSync(f, "1\nmode=foreground\n");
      assert.deepEqual(readDaemonLockInfo(f), { pid: undefined, mode: "foreground" });
      fs.writeFileSync(f, "abc\nmode=bogus\n");
      assert.deepEqual(readDaemonLockInfo(f), { pid: undefined, mode: undefined });
      assert.deepEqual(readDaemonLockInfo(path.join(dir, "missing")), {});
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
