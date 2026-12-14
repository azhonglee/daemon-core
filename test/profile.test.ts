/*
 * defineDaemonProfile 默认配置推导（与平台无关）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_DAEMON_NODE_ARGS, DAEMON_PROFILE_DEFAULTS, defineDaemonProfile, envPrefixFromServiceName } from "../src/index.ts";

function tmpProject(name: string | undefined, entry: string): { root: string; cliFile: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "daemon-core-profile-")));
  if (name !== undefined) fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name }));
  const cliFile = path.join(root, ...entry.split("/"));
  fs.mkdirSync(path.dirname(cliFile), { recursive: true });
  fs.writeFileSync(cliFile, "");
  return { root, cliFile };
}

describe("defineDaemonProfile", () => {
  it("只给 serviceName + cliFile 即推导出完整 profile", () => {
    const { root, cliFile } = tmpProject("my-pkg", "src/cli.ts");
    try {
      const p = defineDaemonProfile({ serviceName: "my-svc", cliFile });
      assert.equal(p.cliFile, cliFile);
      assert.equal(p.serviceName, "my-svc");
      assert.equal(p.logProcessLabel, "my-svc");
      assert.equal(p.defaultLogFileName, "daemon.log");
      assert.deepEqual(p.envKeys, {
        lock: "MY_SVC_DAEMON_LOCK_FILE",
        log: "MY_SVC_DAEMON_LOG_FILE",
        logMaxBytes: "MY_SVC_DAEMON_LOG_MAX_BYTES",
        readyFd: "MY_SVC_DAEMON_READY_FD",
        restartDelay: "MY_SVC_DAEMON_RESTART_DELAY_MS",
      });
      assert.deepEqual(p.defaults, { ...DAEMON_PROFILE_DEFAULTS });
      assert.deepEqual(p.processIdentity, { allowedBinaryNames: [], scriptSuffixes: ["/src/cli.ts"], packageName: "my-pkg" });
      assert.deepEqual(p.nonRetryableExitCodes, [78]);
      assert.deepEqual(p.nodeArgs, DEFAULT_DAEMON_NODE_ARGS, ".ts 入口默认带 strip-types");
      assert.match(p.systemdStopHint(42), /PID 42.*systemctl stop my-svc/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("从深层目录向上找到最近的 package.json；.js 入口 nodeArgs 为空", () => {
    const { root, cliFile } = tmpProject("deep-pkg", "dist/bin/server.js");
    try {
      const p = defineDaemonProfile({ serviceName: "deep", cliFile });
      assert.equal(p.processIdentity.packageName, "deep-pkg");
      assert.deepEqual(p.processIdentity.scriptSuffixes, ["/dist/bin/server.js"]);
      assert.deepEqual(p.nodeArgs, []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("每一项都可覆盖", () => {
    const { root, cliFile } = tmpProject("x", "cli.ts");
    try {
      const p = defineDaemonProfile({
        serviceName: "svc",
        cliFile,
        envPrefix: "CUSTOM",
        logFileName: "svc.log",
        logProcessLabel: "s",
        logServiceField: "svc",
        timeouts: { stopTimeoutMs: 90_000 },
        nonRetryableExitCodes: [78, 64],
        packageName: "other",
        scriptSuffixes: ["/bin/svc"],
        binaryNames: ["svc"],
        checkoutRules: [{ suffix: "/bin/svc", packageName: "legacy" }],
        systemdStopHint: () => "custom",
        nodeArgs: ["--enable-source-maps"],
      });
      assert.equal(p.envKeys.lock, "CUSTOM_DAEMON_LOCK_FILE");
      assert.equal(p.defaultLogFileName, "svc.log");
      assert.equal(p.logServiceField, "svc");
      assert.equal(p.defaults.stopTimeoutMs, 90_000);
      assert.equal(p.defaults.startTimeoutMs, DAEMON_PROFILE_DEFAULTS.startTimeoutMs);
      assert.deepEqual(p.nonRetryableExitCodes, [78, 64]);
      assert.deepEqual(p.processIdentity, {
        allowedBinaryNames: ["svc"],
        scriptSuffixes: ["/bin/svc"],
        packageName: "other",
        checkoutRules: [{ suffix: "/bin/svc", packageName: "legacy" }],
      });
      assert.equal(p.systemdStopHint(1), "custom");
      assert.deepEqual(p.nodeArgs, ["--enable-source-maps"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("显式给出 packageName + scriptSuffixes 时不需要 package.json", () => {
    const { root, cliFile } = tmpProject(undefined, "cli.mjs");
    try {
      assert.throws(() => defineDaemonProfile({ serviceName: "svc", cliFile }), /找不到带 name 的 package.json/);
      const p = defineDaemonProfile({ serviceName: "svc", cliFile, packageName: "svc", scriptSuffixes: ["/cli.mjs"] });
      assert.equal(p.processIdentity.packageName, "svc");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("不合法输入启动前即报错", () => {
    const { root, cliFile } = tmpProject("x", "cli.ts");
    try {
      assert.throws(() => defineDaemonProfile({ serviceName: "", cliFile }), /serviceName 不合法/);
      assert.throws(() => defineDaemonProfile({ serviceName: "a b", cliFile }), /serviceName 不合法/);
      assert.throws(() => defineDaemonProfile({ serviceName: "svc", cliFile: "relative/cli.ts" }), /cliFile 必须是绝对路径/);
      assert.throws(() => defineDaemonProfile({ serviceName: "svc", cliFile, envPrefix: "lower" }), /envPrefix 不合法/);
      assert.throws(() => defineDaemonProfile({ serviceName: "svc", cliFile, timeouts: { stopTimeoutMs: 0 } }), /stopTimeoutMs 必须是正整数/);
      assert.throws(
        () => defineDaemonProfile({ serviceName: "svc", cliFile, timeouts: { stopTimeoutMs: null as unknown as number } }),
        /stopTimeoutMs 必须是正整数/,
      );
      assert.throws(
        () =>
          defineDaemonProfile({
            serviceName: "svc",
            cliFile,
            timeouts: { stopTimoutMs: "30s" } as unknown as Partial<typeof DAEMON_PROFILE_DEFAULTS>,
          }),
        /stopTimoutMs 必须是正整数/,
      );
      assert.throws(() => defineDaemonProfile({ serviceName: "svc", cliFile, scriptSuffixes: [], packageName: "x" }), /scriptSuffixes 不能为空/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("timeouts 中显式 undefined 的项按未设置处理", () => {
    const { root, cliFile } = tmpProject("x", "cli.ts");
    try {
      const optional: number | undefined = undefined;
      const p = defineDaemonProfile({ serviceName: "svc", cliFile, timeouts: { stopTimeoutMs: optional, startTimeoutMs: 1_000 } });
      assert.equal(p.defaults.stopTimeoutMs, DAEMON_PROFILE_DEFAULTS.stopTimeoutMs);
      assert.equal(p.defaults.startTimeoutMs, 1_000);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("envPrefixFromServiceName", () => {
    assert.equal(envPrefixFromServiceName("my-svc.v2"), "MY_SVC_V2");
    assert.equal(envPrefixFromServiceName("api-gw"), "API_GW");
    assert.equal(envPrefixFromServiceName("9lives"), "S_9LIVES");
  });
});
