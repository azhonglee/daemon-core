import {
  spawn,
  spawnSync,
  type ChildProcess,
  type SpawnOptions,
  type SpawnSyncReturns,
} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";

/**
 * daemon-core：零外部依赖的通用后台常驻与单实例锁内核。
 *
 * 架构边界：
 *   - 仅依赖 Node 内置模块（node:*），零本地导入（profile.ts / cli.ts 在其之上提供默认配置与命令行）；以编译后的 `dist/` 随 git tag 发布，宿主按版本显式升级；
 *   - 一切宿主差异（服务名、环境变量名、超时、进程身份规则、子进程启动器、worker node 参数）经 `DaemonProfile` 注入。
 *
 * 核心机制：
 *   - 独占锁由轻量 lock-holder 子进程通过 stdin 管道生命周期持有（屏蔽 INT/TERM/HUP 避免停机中途丢锁，
 *     仅随宿主 release() 或崩溃/SIGKILL 管道 EOF 释放），不向 worker 或孙进程泄漏锁 fd；
 *   - 后台 run（supervisor）、前台 run -v、systemd 与容器 PID 1 共用同一把 <data_dir>/daemon.lock；
 *   - supervisor 与 worker 经 stdin 管道 + ppid 兜底绑定生死，supervisor 异常退出时 worker 自动优雅退出；
 *   - 就绪握手使用 fd 3 匿名管道（零磁盘临时文件，仅收到真实 ready 才进入崩溃自动重启）；
 *   - supervisor 内置按大小轮转日志（默认 20 MiB + 1 份备份）与 SIGHUP 热重开，不篡改用户 umask。
 */

const LOCK_CONFLICT_EXIT = 75;
const LOCK_IO_EXIT = 74;
const MIN_LOG_MAX_BYTES = 1024;
const MAX_FIRST_ERROR_TAIL = 4096;

export type DaemonMode = "supervisor" | "foreground" | "systemd" | "container";

export interface DaemonPaths {
  lockFile: string;
  logFile: string;
}

export interface DaemonLockInfo {
  pid?: number;
  mode?: DaemonMode;
}

export interface DaemonLockHandle {
  readonly lockFile: string;
  readonly pid: number;
  readonly mode: DaemonMode;
  release(): Promise<void>;
}

export type AcquireDaemonLockResult =
  | { status: "acquired"; handle: DaemonLockHandle }
  | { status: "conflict"; holderPid?: number; holderMode?: DaemonMode; lockFile: string };

export interface DaemonProcessRunner {
  spawnHost(cmd: string, args: string[], opts: Omit<SpawnOptions, "env"> & { env: NodeJS.ProcessEnv }): ChildProcess;
  spawnLock(cmd: string, args: string[], opts: Omit<SpawnOptions, "env"> & { env: NodeJS.ProcessEnv }): ChildProcess;
  probeSync(cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv }): SpawnSyncReturns<string>;
}

export interface DaemonProfile {
  /** 日志与报错中的服务名称（如 "my-svc" / "api-gateway"） */
  serviceName: string;
  /** 崩溃重启告警日志中的进程短名（如 "my-svc" / "worker"） */
  logProcessLabel: string;
  /** 可选 JSON 日志 service 字段（如 "api-gateway"，不需要时可省略） */
  logServiceField?: string;
  /** 默认日志文件名（如 "daemon.log" / "service.log"） */
  defaultLogFileName: string;
  envKeys: {
    lock: string;
    log: string;
    logMaxBytes: string;
    readyFd: string;
    restartDelay: string;
  };
  defaults: {
    restartDelayMs: number;
    startTimeoutMs: number;
    stopTimeoutMs: number;
    logMaxBytes: number;
  };
  processIdentity: {
    allowedBinaryNames: string[];
    /** 带 `/` 前缀的路径边界后缀（如 `/src/cli.ts`、`/bin/my-svc`），同时精确允许对应的无前导 `/` 相对路径。 */
    scriptSuffixes: string[];
    /** 同项目跨 worktree / checkout / 滚动发布目录的 package.json name 校验（如 `"my-svc"`）。 */
    packageName: string;
    /**
     * 可选的 `(suffix, packageName)` 精确配对规则：用于区分同名入口（例如 `/src/cli.ts` 仅允许匹配
     * 指定包名的项目根，绝不误匹配其他仓库的 `/src/cli.ts`），同时兼容升级前旧路径。
     */
    checkoutRules?: Array<{ suffix: string; packageName: string }>;
  };
  systemdStopHint: (pid: number) => string;
  /** 不可重试退出码列表（如 EX_CONFIG = 78）：worker 以此退出码退出时 supervisor 立即停止并不再自动重启 */
  nonRetryableExitCodes?: number[];
  /** 可选自定义子进程启动器（未提供时使用默认最小环境启动器） */
  runner?: DaemonProcessRunner;
  /**
   * 启动 supervisor / worker 时置于 `cliFile` 之前的 node 参数，默认 {@link DEFAULT_DAEMON_NODE_ARGS}
   * （宿主以 `--experimental-strip-types` 直接运行 `.ts` 入口）；宿主入口为编译后的 `.js` 时可传 `[]`。
   */
  nodeArgs?: readonly string[];
}

/** 默认 worker / supervisor node 参数：直接运行 TypeScript 入口。 */
export const DEFAULT_DAEMON_NODE_ARGS: readonly string[] = Object.freeze([
  "--experimental-strip-types",
  "--disable-warning=ExperimentalWarning",
]);

export interface StartDaemonOptions {
  dataDir: string;
  cliFile: string;
  forwardArgs?: string[];
  startTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export type StartDaemonResult =
  | { status: "already_running"; pid?: number; mode?: DaemonMode; logFile: string; lockFile: string }
  | { status: "started"; pid: number; childPid?: number; address?: string; timedOutReady?: boolean; logFile: string; lockFile: string };

export interface RunSupervisorOptions {
  dataDir: string;
  cliFile: string;
  workerArgs?: string[];
  restartDelayMs?: number;
  logMaxBytes?: number;
  nonRetryableExitCodes?: number[];
}

export interface StopDaemonOptions {
  dataDir: string;
  cliFile?: string;
  gracefulTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** 强杀前准备钩子：返回可选的强杀后异步清理函数，通过闭包保持编译期强类型。 */
  prepareForceKill?: (ctx: {
    pid: number;
    childWorkers: number[];
    dataDir: string;
  }) => (() => Promise<void>) | void;
}

export type StopDaemonResult =
  | { status: "not_running"; lockFile: string }
  | { status: "stopped"; pid: number; forced: boolean; lockFile: string };

interface HandshakePayload {
  ok: boolean;
  code?: "already_running";
  pid?: number;
  childPid?: number;
  holderPid?: number;
  holderMode?: DaemonMode;
  address?: string;
  error?: string;
}

const LOCK_HOLDER_SCRIPT = [
  "set -u",
  "trap '' INT TERM HUP",
  'command -v flock >/dev/null 2>&1 || { echo "缺少 flock 命令，无法启用单实例锁" >&2; exit 127; }',
  `exec 9>>"$1" || { echo "无法打开锁文件 $1" >&2; exit ${LOCK_IO_EXIT}; }`,
  "flock -n 9",
  "rc=$?",
  `if [ "$rc" -eq 1 ]; then exit ${LOCK_CONFLICT_EXIT}; fi`,
  'if [ "$rc" -ne 0 ]; then echo "获取进程锁失败（flock 退出码 $rc）" >&2; exit "$rc"; fi',
  'printf "%s\\nmode=%s\\n" "$2" "$3" >"$1"',
  'printf "LOCKED\\n"',
  "IFS= read -r _ || true",
].join("\n");

function minimalPathEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return env.PATH !== undefined ? { PATH: env.PATH } : {};
}

const DEFAULT_RUNNER: DaemonProcessRunner = {
  spawnHost(cmd, args, opts) {
    return spawn(cmd, args, opts);
  },
  spawnLock(cmd, args, opts) {
    return spawn(cmd, args, { ...opts, env: minimalPathEnv(opts.env) });
  },
  probeSync(cmd, args, opts) {
    return spawnSync(cmd, args, {
      env: minimalPathEnv(opts.env),
      stdio: ["ignore", "ignore", "pipe"],
      encoding: "utf8",
    });
  },
};

function getRunner(profile: DaemonProfile): DaemonProcessRunner {
  return profile.runner ?? DEFAULT_RUNNER;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isInsideDir(target: string, baseDir: string): boolean {
  const rel = path.relative(path.resolve(baseDir), path.resolve(target));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function canonicalPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** 仅对 dataDir 自身及其内部子目录收紧为 0700，绝不修改外部自定义父目录的既有权限。 */
function ensureDir(dir: string, privateRoot: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (isInsideDir(dir, privateRoot)) {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // 非属主目录忽略
    }
  }
}

function ensurePrivateFile(file: string, privateRoot: string): void {
  ensureDir(path.dirname(file), privateRoot);
  const fd = fs.openSync(file, "a", 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
  } catch {
    // ignore
  } finally {
    fs.closeSync(fd);
  }
}

function readProcPpid(pid: number): number | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeIdx = stat.lastIndexOf(")");
    if (closeIdx < 0) return undefined;
    const ppid = Number(stat.slice(closeIdx + 2).trim().split(/\s+/)[1]);
    return Number.isSafeInteger(ppid) && ppid >= 1 ? ppid : undefined;
  } catch {
    return undefined;
  }
}

export interface SystemdProbeIo {
  hasProcSelf?: () => boolean;
  readComm?: (pid: number) => string | undefined;
  readCmdline?: (pid: number) => string[] | undefined;
  readPpid?: (pid: number) => number | undefined;
  hasSystemdBootMarker?: () => boolean;
  readSelfCgroup?: () => string | undefined;
  readCgroup?: (pid: number) => string | undefined;
}

const SYSTEMD_WRAPPER_COMMS = new Set([
  "sh",
  "dash",
  "bash",
  "zsh",
  "fish",
  "ksh",
  "ash",
  "env",
  "flock",
  "timeout",
  "nice",
  "ionice",
  "chrt",
  "stdbuf",
  "sudo",
  "su",
  "runuser",
]);
const MAX_SYSTEMD_ANCESTOR_DEPTH = 8;

function readProcCmdline(pid: number): string[] | undefined {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
    const argv = raw.split("\0").filter(Boolean);
    return argv.length ? argv : undefined;
  } catch {
    return undefined;
  }
}

function readProcCgroup(pid: number): string | undefined {
  try {
    return fs.readFileSync(`/proc/${pid}/cgroup`, "utf8");
  } catch {
    return undefined;
  }
}

const DEFAULT_SYSTEMD_PROBE_IO: Required<SystemdProbeIo> = {
  hasProcSelf: () => fs.existsSync("/proc/self"),
  readComm: (pid) => {
    try {
      return fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim();
    } catch {
      return undefined;
    }
  },
  readCmdline: readProcCmdline,
  readPpid: readProcPpid,
  hasSystemdBootMarker: () => fs.existsSync("/run/systemd/system"),
  readSelfCgroup: () => {
    try {
      return fs.readFileSync("/proc/self/cgroup", "utf8");
    } catch {
      return undefined;
    }
  },
  readCgroup: readProcCgroup,
};

function extractSystemdCgroupPath(cgroupText: string | undefined): string | undefined {
  if (!cgroupText) return undefined;
  let systemdV1Path: string | undefined;
  let unifiedV2Path: string | undefined;
  for (const rawLine of cgroupText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(":");
    if (parts.length < 3) continue;
    const controllers = parts[1];
    const cgroupPath = parts.slice(2).join(":");
    if (controllers === "name=systemd") systemdV1Path = cgroupPath;
    else if (controllers === "") unifiedV2Path = cgroupPath;
  }
  return systemdV1Path ?? unifiedV2Path;
}

/**
 * 判断 cgroup 内容是否明确处于非 service 的 `.scope`（如 session-*.scope、vte-spawn-*.scope、app-*.scope）。
 * systemd service 单元运行在 `*.service` 下，不会直接落在 `*.scope` 内，可用于拦截桌面终端 / SSH 孤儿 reparent 误判。
 * 混合模式下优先采用 systemd 权威层级 `name=systemd`，纯 cgroup v2 下采用统一层级 `0::`。
 */
export function isNonServiceScopeCgroup(cgroupText: string | undefined): boolean {
  const unitPath = extractSystemdCgroupPath(cgroupText);
  if (!unitPath) return false;
  const leaf = unitPath.split("/").filter(Boolean).at(-1) ?? "";
  return leaf.endsWith(".scope");
}

function isSystemdPid(pid: number, io: Required<SystemdProbeIo>): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  if (!io.hasProcSelf()) return false;
  const comm = io.readComm(pid);
  if (comm !== undefined) return comm === "systemd";
  // 仅当 pid === 1 且因 hidepid=2 / ProtectProc=invisible 读不到 /proc/1/comm 时，按 sd_booted(3) 回退检查 /run/systemd/system
  if (pid === 1) return io.hasSystemdBootMarker();
  return false;
}

function isSystemdWrapperProcess(pid: number, io: Required<SystemdProbeIo>): boolean {
  const comm = io.readComm(pid);
  if (comm && SYSTEMD_WRAPPER_COMMS.has(comm)) return true;
  // 兼容带 shebang 的包装脚本（如 ExecStart=/usr/local/bin/start-svc.sh，comm 为脚本名而 argv[0] 为 /bin/bash）
  const argv = io.readCmdline(pid);
  if (argv?.length && SYSTEMD_WRAPPER_COMMS.has(path.basename(argv[0]))) return true;
  return false;
}

/**
 * 核验目标祖先链是否由 systemd 直接或经常见 ExecStart 包装层托管启动：
 * - 支持直接 ExecStart（父进程为 systemd），也兼容多层 shell / 包装器（zsh/bash/sh/flock/timeout/env/sudo/shebang 脚本等）；
 * - 中间包装祖先仅放行已知包装器白名单且（当 cgroup 可读时）必须与自身位于同一 cgroup，防止 code-server / terminal service 误判；
 * - 容器中 PID 1 为 tini/sh/node 时通过 /proc/1/comm !== "systemd" 精确排除，绝不无条件信任 ppid === 1。
 */
export function isDirectSystemdParent(ppid: number, ioOverrides?: SystemdProbeIo): boolean {
  const io: Required<SystemdProbeIo> = { ...DEFAULT_SYSTEMD_PROBE_IO, ...ioOverrides };
  if (!Number.isSafeInteger(ppid) || ppid < 1) return false;
  if (!io.hasProcSelf()) return false;

  const selfCgroupPath = extractSystemdCgroupPath(io.readSelfCgroup());
  const visited = new Set<number>();
  let cur: number | undefined = ppid;

  for (let depth = 0; depth < MAX_SYSTEMD_ANCESTOR_DEPTH && cur !== undefined && cur >= 1; depth++) {
    if (visited.has(cur)) return false;
    visited.add(cur);

    if (isSystemdPid(cur, io)) return true;
    if (cur === 1) return false;
    if (!isSystemdWrapperProcess(cur, io)) return false;

    if (selfCgroupPath) {
      const ancestorCgroupPath = extractSystemdCgroupPath(io.readCgroup(cur));
      if (ancestorCgroupPath && ancestorCgroupPath !== selfCgroupPath) return false;
    }

    cur = io.readPpid(cur);
  }
  return false;
}

/**
 * 检测当前是否已处于 systemd 托管或容器 PID 1 前台环境（避免旧单元/容器运行 `run` 进入重启循环）。
 * - 容器 PID 1 始终走前台（`"container"`）；
 * - 交互式 TTY 一律不判为 systemd；
 * - 非 TTY 下，`NOTIFY_SOCKET` 直接判为 `"systemd"`；
 * - `INVOCATION_ID` 仅在非 `.scope` cgroup 且父进程确为 systemd 时判为 `"systemd"`，
 *   避免桌面终端/SSH 中执行 `nohup bin/my-svc run &` 或孤儿 reparent 被误判为 systemd。
 */
export function detectManagedForegroundMode(
  env: NodeJS.ProcessEnv = process.env,
  opts?: { isTty?: boolean; parentIsSystemd?: boolean; probeIo?: SystemdProbeIo },
): "systemd" | "container" | undefined {
  if (process.pid === 1) return "container";
  const isTty = opts?.isTty ?? !!(process.stdin.isTTY || process.stdout.isTTY);
  if (isTty) return undefined;
  if (env.NOTIFY_SOCKET?.trim()) return "systemd";
  if (env.INVOCATION_ID?.trim()) {
    const io: Required<SystemdProbeIo> = { ...DEFAULT_SYSTEMD_PROBE_IO, ...opts?.probeIo };
    if (isNonServiceScopeCgroup(io.readSelfCgroup())) return undefined;
    const parentIsSystemd = opts?.parentIsSystemd ?? isDirectSystemdParent(process.ppid, io);
    if (parentIsSystemd) return "systemd";
  }
  return undefined;
}

export function resolveDaemonPaths(
  profile: DaemonProfile,
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): DaemonPaths {
  const lockFile = env[profile.envKeys.lock]?.trim() || path.join(dataDir, "daemon.lock");
  const logFile = env[profile.envKeys.log]?.trim() || path.join(dataDir, "logs", profile.defaultLogFileName);
  return { lockFile, logFile };
}

export function readDaemonLockInfo(lockFile: string): DaemonLockInfo {
  try {
    const lines = fs.readFileSync(lockFile, "utf8").split(/\r?\n/);
    const first = lines[0]?.trim() ?? "";
    const second = lines[1]?.trim() ?? "";
    const m = second.match(/^mode=(supervisor|foreground|systemd|container)$/);
    const mode = m ? (m[1] as DaemonMode) : undefined;
    const minPid = mode === "container" ? 1 : 2;
    const pid = /^\d+$/.test(first) && Number(first) >= minPid ? Number(first) : undefined;
    return { pid, mode };
  } catch {
    return {};
  }
}

export function readDaemonLockPid(lockFile: string): number | undefined {
  return readDaemonLockInfo(lockFile).pid;
}

function isZombieOrDead(pid: number): boolean {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeIdx = stat.lastIndexOf(")");
    if (closeIdx < 0) return false;
    const state = stat.slice(closeIdx + 2).trim().split(/\s+/)[0];
    return state === "Z" || state === "X" || state === "x";
  } catch {
    return false;
  }
}

export function isDaemonPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return !isZombieOrDead(pid);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function getDaemonProcessGroupId(pid: number): number | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeIdx = stat.lastIndexOf(")");
    if (closeIdx < 0) return undefined;
    const fields = stat.slice(closeIdx + 2).trim().split(/\s+/);
    const pgrp = Number(fields[2]);
    return Number.isSafeInteger(pgrp) && pgrp > 1 ? pgrp : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 共享锁探测（flock -s -n）：
 *   - 锁文件不存在返回 false；存在但不可读返回错误（fail-closed）；
 *   - 缺失 flock 返回 127 并抛错，绝不伪装为已运行。
 */
export function isDaemonLockHeld(
  profile: DaemonProfile,
  lockFile: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    fs.lstatSync(lockFile);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new Error(`无法访问锁文件 ${lockFile}：${(e as Error).message}`);
  }
  const probeScript = [
    "set -u",
    'command -v flock >/dev/null 2>&1 || { echo "缺少 flock 命令" >&2; exit 127; }',
    '[ -e "$1" ] || exit 0',
    `exec 9<"$1" || { echo "无法读取锁文件 $1" >&2; exit ${LOCK_IO_EXIT}; }`,
    "flock -s -n 9",
    "rc=$?",
    '[ "$rc" -eq 0 ] && exit 0',
    `[ "$rc" -eq 1 ] && exit ${LOCK_CONFLICT_EXIT}`,
    'exit "$rc"',
  ].join("\n");
  const res = getRunner(profile).probeSync("/bin/sh", ["-c", probeScript, "_", lockFile], { env });
  if (res.error) throw new Error(`检测进程锁失败：${res.error.message}`);
  if (res.status === LOCK_CONFLICT_EXIT) return true;
  if (res.status === 0) return false;
  const detail = (res.stderr ?? "").trim();
  throw new Error(
    `检测进程锁失败（退出码 ${res.status ?? "null"}，请确认系统已安装 flock 且锁文件可读）${detail ? `：${detail}` : ""}`,
  );
}

function normalizeBoundarySuffix(suffix: string): string {
  return suffix.startsWith("/") ? suffix : `/${suffix}`;
}

function matchesScriptSuffix(scriptPath: string, suffixes: string[]): boolean {
  const norm = scriptPath.replace(/\\/g, "/");
  return suffixes.some((suffix) => {
    const boundary = normalizeBoundarySuffix(suffix);
    return norm.endsWith(boundary) || norm === boundary.slice(1);
  });
}

function matchesSamePackageCheckout(resolvedScriptPath: string, profile: DaemonProfile): boolean {
  const norm = resolvedScriptPath.replace(/\\/g, "/");
  const rules = profile.processIdentity.checkoutRules?.length
    ? profile.processIdentity.checkoutRules
    : profile.processIdentity.scriptSuffixes.map((suffix) => ({ suffix, packageName: profile.processIdentity.packageName }));
  for (const rule of rules) {
    const boundary = normalizeBoundarySuffix(rule.suffix);
    if (!norm.endsWith(boundary)) continue;
    const repoRoot = norm.slice(0, -boundary.length) || "/";
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as { name?: unknown };
      if (parsed.name === rule.packageName) return true;
    } catch {
      // 无 package.json 或解析失败视为不匹配
    }
  }
  return false;
}

function resolveProcScriptArg(pid: number, scriptArg: string): string | undefined {
  if (path.isAbsolute(scriptArg)) return canonicalPath(scriptArg);
  try {
    return canonicalPath(path.resolve(fs.readlinkSync(`/proc/${pid}/cwd`), scriptArg));
  } catch {
    return undefined;
  }
}

function describeProcessCommand(pid: number): string | undefined {
  const argv = readProcCmdline(pid);
  if (!argv?.length) return undefined;
  const joined = argv.join(" ").replace(/[\r\n\t]+/g, " ").trim();
  if (!joined) return undefined;
  return joined.length > 240 ? `${joined.slice(0, 240)}...` : joined;
}

/**
 * 精确校验目标 PID 的 argv，非 procfs 或读取失败均 fail-closed 返回 false。
 * - 强制要求存在 `"run"` 子命令，且只核验紧邻 `"run"` 之前的脚本/可执行入口 `argv[runIdx - 1]`
 *   （避免 `"run"` 后的普通尾参、`--import <cliFile> decoy.js run` 及 `sh -c`/`sh -ec` 伪造）；
 * - 若调用方传入了 cliFile：
 *   1. 目标进程相对路径必须基于目标进程自身的 `/proc/<pid>/cwd` 解析（读不到 cwd 时 fail-closed，绝不使用调用方的 process.cwd()）；
 *   2. 优先要求规范路径严格等于 `canonicalPath(cliFile)`；
 *   3. 兼容同项目的跨 worktree / checkout / 滚动发布目录：当规范路径命中带 `/` 边界后缀且对应项目根 `package.json` 的 `name` 与 profile 一致时放行，同时仍拒绝无关仓库脚本；
 * - 未传 cliFile 时才回退到精确可执行名或带路径边界的脚本后缀匹配（杜绝 `/usr/sbin/my-svc` 等前缀粘连误匹配）。
 */
export function isExpectedDaemonProcess(pid: number, profile: DaemonProfile, cliFile?: string): boolean {
  if (!fs.existsSync("/proc/self")) return false;
  const argv = readProcCmdline(pid);
  if (!argv?.length) return false;
  const exe = path.basename(argv[0]);
  const allowedExes = new Set([
    "node",
    "nodejs",
    path.basename(process.execPath),
    "sh",
    "bash",
    "dash",
    ...profile.processIdentity.allowedBinaryNames,
  ]);
  if (!allowedExes.has(exe)) return false;

  const runIdx = argv.indexOf("run");
  if (runIdx <= 0) return false;
  const scriptArg = argv[runIdx - 1];
  if (runIdx > 1 && scriptArg.startsWith("-")) return false;
  if (
    runIdx >= 2 &&
    (exe === "sh" || exe === "bash" || exe === "dash") &&
    argv.slice(1, runIdx).some((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a))
  ) {
    return false;
  }

  if (cliFile) {
    const target = canonicalPath(cliFile);
    const resolvedScript = resolveProcScriptArg(pid, scriptArg);
    if (!resolvedScript) return false;
    if (resolvedScript === target) return true;
    return matchesSamePackageCheckout(resolvedScript, profile);
  }

  if (
    runIdx === 1 &&
    !scriptArg.includes("/") &&
    !scriptArg.includes("\\") &&
    profile.processIdentity.allowedBinaryNames.includes(scriptArg)
  ) {
    return true;
  }
  // 无 cliFile 回退前同样按 /proc/<pid>/cwd 与 canonicalPath 规范化，防止 symlink 伪装后缀绕过
  const resolvedScript = resolveProcScriptArg(pid, scriptArg);
  if (!resolvedScript) return false;
  if (matchesScriptSuffix(resolvedScript, profile.processIdentity.scriptSuffixes)) return true;
  if (profile.processIdentity.checkoutRules?.length) {
    return matchesSamePackageCheckout(resolvedScript, profile);
  }
  return false;
}

function findExpectedChildPids(parentPid: number, profile: DaemonProfile, cliFile?: string): number[] {
  const pids: number[] = [];
  if (!fs.existsSync("/proc/self")) return pids;
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid <= 1 || pid === parentPid) continue;
    try {
      const ppid = readProcPpid(pid);
      if (ppid === parentPid && isExpectedDaemonProcess(pid, profile, cliFile)) pids.push(pid);
    } catch {
      // ignore
    }
  }
  return pids;
}

function tryAcquireLockOnce(
  profile: DaemonProfile,
  lockFile: string,
  ownerPid: number,
  mode: DaemonMode,
  env: NodeJS.ProcessEnv,
): Promise<{ status: "acquired"; handle: DaemonLockHandle } | { status: "conflict" }> {
  return new Promise((resolve, reject) => {
    const holder = getRunner(profile).spawnLock(
      "/bin/sh",
      ["-c", LOCK_HOLDER_SCRIPT, "_", lockFile, String(ownerPid), mode],
      {
        env,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    holder.stdin?.on("error", () => undefined);

    let settled = false;
    let outBuf = "";
    let errBuf = "";

    const cleanupFailure = () => {
      holder.stdout?.destroy();
      holder.stderr?.destroy();
      try {
        holder.stdin?.end();
      } catch {
        // ignore
      }
    };

    holder.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      outBuf += chunk.toString("utf8");
      if (!outBuf.includes("LOCKED\n")) return;
      settled = true;
      holder.stdout?.destroy();
      holder.stderr?.destroy();
      holder.unref();
      let releasePromise: Promise<void> | undefined;
      const release = (): Promise<void> =>
        (releasePromise ??= (async () => {
          if (holder.exitCode !== null || holder.signalCode !== null) return;
          // 等待锁守护进程退出期间临时 ref 句柄，避免无其他活跃句柄时顶层 await 被事件循环提前以退出码 13 中止
          holder.ref();
          await new Promise<void>((done) => {
            let finished = false;
            const finish = () => {
              if (finished) return;
              finished = true;
              clearTimeout(t);
              holder.off("exit", finish);
              holder.unref();
              done();
            };
            const t = setTimeout(() => {
              try {
                holder.kill("SIGKILL");
              } catch {
                // ignore
              }
              finish();
            }, 2_000);
            holder.once("exit", finish);
            try {
              holder.stdin?.end();
            } catch {
              try {
                holder.kill("SIGKILL");
              } catch {
                // ignore
              }
              finish();
            }
          });
        })());
      resolve({ status: "acquired", handle: { lockFile, pid: ownerPid, mode, release } });
    });

    holder.stderr?.on("data", (chunk: Buffer) => {
      if (errBuf.length < 2048) errBuf += chunk.toString("utf8");
    });

    holder.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanupFailure();
      reject(new Error(`启动锁守护进程失败：${err.message}`));
    });

    holder.once("exit", (code) => {
      if (settled) return;
      settled = true;
      cleanupFailure();
      if (code === LOCK_CONFLICT_EXIT) {
        resolve({ status: "conflict" });
        return;
      }
      const detail = errBuf.trim();
      reject(new Error(`获取进程锁失败（退出码 ${code ?? "null"}）${detail ? `：${detail}` : ""}`));
    });
  });
}

/** 原子获取单实例独占锁（遇瞬时探测冲突退避重试，复核锁状态后才返回 conflict）。 */
export async function acquireDaemonLock(
  profile: DaemonProfile,
  opts: {
    dataDir: string;
    ownerPid?: number;
    mode: DaemonMode;
    env?: NodeJS.ProcessEnv;
  },
): Promise<AcquireDaemonLockResult> {
  const env = opts.env ?? process.env;
  const { lockFile } = resolveDaemonPaths(profile, opts.dataDir, env);
  ensureDir(opts.dataDir, opts.dataDir);
  ensurePrivateFile(lockFile, opts.dataDir);

  const ownerPid = opts.ownerPid ?? process.pid;
  const backoff = [50, 100, 150];
  for (let i = 0; i <= backoff.length; i++) {
    const attempt = await tryAcquireLockOnce(profile, lockFile, ownerPid, opts.mode, env);
    if (attempt.status === "acquired") return attempt;
    if (i < backoff.length) await sleep(backoff[i]);
  }

  if (!isDaemonLockHeld(profile, lockFile, env)) {
    const finalTry = await tryAcquireLockOnce(profile, lockFile, ownerPid, opts.mode, env);
    if (finalTry.status === "acquired") return finalTry;
    throw new Error(`无法获取进程锁 ${lockFile}（持续发生并发竞争），请稍后重试`);
  }

  const info = readDaemonLockInfo(lockFile);
  const holderPid =
    info.mode === "container" && info.pid === 1 ? 1 : info.pid && isDaemonPidAlive(info.pid) ? info.pid : undefined;
  return {
    status: "conflict",
    holderPid,
    holderMode: info.mode,
    lockFile,
  };
}

function writeHandshakeFd(fd: number, payload: HandshakePayload): void {
  try {
    fs.writeSync(fd, JSON.stringify(payload) + "\n", undefined, "utf8");
  } catch {
    // 对端可能已关闭，忽略 EPIPE
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
  }
}

function readHandshakeLine(stream: Readable): { promise: Promise<HandshakePayload | undefined>; cancel(): void } {
  let done = false;
  let buf = "";
  let resolveFn!: (v: HandshakePayload | undefined) => void;
  const promise = new Promise<HandshakePayload | undefined>((resolve) => {
    resolveFn = resolve;
  });

  const finish = (v: HandshakePayload | undefined) => {
    if (done) return;
    done = true;
    stream.off("data", onData);
    stream.off("end", onEnd);
    stream.off("close", onEnd);
    stream.off("error", onEnd);
    resolveFn(v);
  };

  const onData = (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    const nl = buf.indexOf("\n");
    if (nl < 0) return;
    const line = buf.slice(0, nl).trim();
    try {
      finish(JSON.parse(line) as HandshakePayload);
    } catch {
      finish(undefined);
    }
  };
  const onEnd = () => {
    const trimmed = buf.trim();
    if (trimmed) {
      try {
        return finish(JSON.parse(trimmed) as HandshakePayload);
      } catch {
        // fallthrough
      }
    }
    finish(undefined);
  };

  stream.on("data", onData);
  stream.once("end", onEnd);
  stream.once("close", onEnd);
  stream.once("error", onEnd);

  return {
    promise,
    cancel() {
      finish(undefined);
      stream.destroy();
    },
  };
}

function extractReadableError(snippet: string): string {
  const lines = snippet
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith("错误：")) return lines[i].slice("错误：".length).trim();
  }
  return lines.slice(-3).join(" | ");
}

/** 内置按大小轮转日志写入器（支持 SIGHUP 热重开配合标准 logrotate，I/O 异常降级不击溃 supervisor）。 */
class RotatingLogWriter {
  readonly file: string;
  readonly privateRoot: string;
  readonly maxBytes: number;
  private fd: number | undefined;
  private bytesWritten = 0;

  constructor(file: string, privateRoot: string, maxBytes: number) {
    this.file = file;
    this.privateRoot = privateRoot;
    this.maxBytes = Math.max(MIN_LOG_MAX_BYTES, maxBytes);
    this.open();
  }

  private open(): void {
    ensureDir(path.dirname(this.file), this.privateRoot);
    const fd = fs.openSync(this.file, "a", 0o600);
    this.fd = fd;
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      // ignore
    }
    try {
      this.bytesWritten = fs.fstatSync(fd).size;
    } catch {
      this.bytesWritten = 0;
    }
  }

  private rotate(): void {
    this.close();
    try {
      fs.renameSync(this.file, `${this.file}.1`);
    } catch {
      // ignore
    }
    this.open();
  }

  reopen(): void {
    this.close();
    try {
      this.open();
    } catch {
      // 外部轮转瞬间或磁盘临时异常不击溃 supervisor，下次 write 再尝试重新打开
    }
  }

  write(chunk: Buffer | string): void {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    if (!buf.length) return;
    try {
      if (this.fd === undefined) this.open();
      if (this.bytesWritten > 0 && this.bytesWritten + buf.length > this.maxBytes) {
        this.rotate();
      }
      if (this.fd !== undefined) {
        let offset = 0;
        while (offset < buf.length) {
          const n = fs.writeSync(this.fd, buf, offset, buf.length - offset);
          if (n <= 0) break;
          offset += n;
        }
        this.bytesWritten += offset;
      }
    } catch {
      this.close();
    }
  }

  close(): void {
    if (this.fd !== undefined) {
      try {
        fs.closeSync(this.fd);
      } catch {
        // ignore
      }
      this.fd = undefined;
    }
  }
}

/** 供托管工作进程（`run -v --_supervised`）在初始化就绪后通过 fd 3 通知 supervisor。 */
export function notifyDaemonReady(profile: DaemonProfile, payload: { address?: string } = {}): void {
  const key = profile.envKeys.readyFd;
  const rawFd = process.env[key]?.trim();
  delete process.env[key];
  if (!rawFd || !/^\d+$/.test(rawFd)) return;
  const fd = Number(rawFd);
  if (fd < 3) return;
  writeHandshakeFd(fd, {
    ok: true,
    pid: process.pid,
    ...(payload.address ? { address: payload.address } : {}),
  });
}

/** 监听父 supervisor 死亡（stdin pipe EOF + ppid 兜底），防止 supervisor 异常退出遗留孤儿 worker。 */
export function watchParentDeath(onParentExit: () => void): () => void {
  const initialPpid = process.ppid;
  let triggered = false;
  let ppidTimer: NodeJS.Timeout | undefined;

  const cleanup = () => {
    if (ppidTimer) {
      clearInterval(ppidTimer);
      ppidTimer = undefined;
    }
    process.stdin.off("end", fire);
    process.stdin.off("close", fire);
    process.stdin.pause();
  };

  const fire = () => {
    if (triggered) return;
    triggered = true;
    cleanup();
    onParentExit();
  };

  ppidTimer = setInterval(() => {
    if (process.ppid !== initialPpid) fire();
  }, 2_000);
  ppidTimer.unref();

  process.stdin.once("end", fire);
  process.stdin.once("close", fire);
  if (process.stdin.readableEnded || process.stdin.destroyed) {
    fire();
  } else {
    process.stdin.resume();
  }

  return cleanup;
}

/** 启动后台常驻守护进程（零临时文件，经 fd 3 匿名管道握手，保留用户 umask）。 */
export async function startDaemon(profile: DaemonProfile, opts: StartDaemonOptions): Promise<StartDaemonResult> {
  const baseEnv = opts.env ?? process.env;
  const { lockFile, logFile } = resolveDaemonPaths(profile, opts.dataDir, baseEnv);

  ensureDir(opts.dataDir, opts.dataDir);

  const childEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    [profile.envKeys.readyFd]: "3",
  };

  const child = getRunner(profile).spawnHost(
    process.execPath,
    [
      ...(profile.nodeArgs ?? DEFAULT_DAEMON_NODE_ARGS),
      opts.cliFile,
      "run",
      "--_supervisor",
      ...(opts.forwardArgs ?? []),
    ],
    {
      detached: true,
      stdio: ["ignore", "ignore", "pipe", "pipe"],
      env: childEnv,
    },
  );

  let stderrBuf = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderrBuf.length < MAX_FIRST_ERROR_TAIL) stderrBuf += chunk.toString("utf8");
  });

  const handshakeStream = child.stdio[3] as Readable | null;
  if (!handshakeStream) {
    child.kill("SIGKILL");
    throw new Error("内部错误：未能建立后台握手管道");
  }
  const handshake = readHandshakeLine(handshakeStream);

  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>((resolve) => {
    child.once("error", (error) => resolve({ code: null, signal: null, error }));
    child.once("close", (code, signal) => resolve({ code, signal }));
  });

  const timeoutMs = opts.startTimeoutMs ?? profile.defaults.startTimeoutMs;
  let timer: NodeJS.Timeout | undefined;
  let interrupted = false;
  const onSigInt = () => {
    interrupted = true;
    handshake.cancel();
  };
  process.once("SIGINT", onSigInt);

  const timeoutPromise = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
    timer.unref?.();
  });

  try {
    const race = await Promise.race([
      handshake.promise.then((p) => ({ kind: "handshake" as const, payload: p })),
      exitPromise.then((e) => ({ kind: "exit" as const, exit: e })),
      timeoutPromise.then(() => ({ kind: "timeout" as const })),
    ]);

    if (interrupted) {
      child.unref();
      throw new Error("已中断等待后台启动（进程仍在后台初始化，可用 status / stop 查看或停止）");
    }

    if (race.kind === "timeout") {
      handshake.cancel();
      child.stderr?.destroy();
      child.unref();
      return {
        status: "started",
        pid: child.pid ?? 0,
        timedOutReady: true,
        logFile,
        lockFile,
      };
    }

    const payload =
      race.kind === "handshake" ? race.payload : await Promise.race([handshake.promise, sleep(100).then(() => undefined)]);

    if (payload) {
      if (payload.ok) {
        handshake.cancel();
        child.stderr?.destroy();
        child.unref();
        return {
          status: "started",
          pid: payload.pid ?? child.pid ?? 0,
          childPid: payload.childPid,
          ...(payload.address ? { address: payload.address } : {}),
          logFile,
          lockFile,
        };
      }
      if (payload.code === "already_running") {
        handshake.cancel();
        child.stderr?.destroy();
        await Promise.race([exitPromise, sleep(500)]);
        return {
          status: "already_running",
          pid: payload.holderPid,
          mode: payload.holderMode,
          logFile,
          lockFile,
        };
      }
      handshake.cancel();
      await Promise.race([exitPromise, sleep(2_000)]);
      throw new Error(payload.error || `${profile.serviceName} 后台启动失败`);
    }

    const ex =
      race.kind === "exit" ? race.exit : await Promise.race([exitPromise, sleep(1_000).then(() => ({ code: null, signal: null }))]);
    if ("error" in ex && ex.error) throw new Error(`启动后台进程失败：${ex.error.message}`);
    const detail = extractReadableError(stderrBuf);
    throw new Error(
      `${profile.serviceName} 后台启动失败（退出码 ${ex.code ?? "null"}${ex.signal ? `，信号 ${ex.signal}` : ""}）${detail ? `：${detail}` : `，请查看日志：${logFile}`}`,
    );
  } finally {
    if (timer) clearTimeout(timer);
    process.off("SIGINT", onSigInt);
    handshake.cancel();
    child.stderr?.destroy();
  }
}

/** 内部后台守护循环（持有 flock 锁、按大小轮转日志、仅首轮真实就绪后才启用崩溃自动重启）。 */
export async function runSupervisor(profile: DaemonProfile, opts: RunSupervisorOptions): Promise<void> {
  // 父 CLI 握手后关闭 stderr 读端：忽略断管 EPIPE，防止 supervisor 因意外 stderr 写入崩溃
  process.stderr.on("error", () => undefined);
  process.stdout.on("error", () => undefined);

  const readyKey = profile.envKeys.readyFd;
  const readyFdRaw = process.env[readyKey]?.trim();
  delete process.env[readyKey];
  let parentReadyFd: number | undefined =
    readyFdRaw && /^\d+$/.test(readyFdRaw) && Number(readyFdRaw) >= 3 ? Number(readyFdRaw) : undefined;

  const reportParent = (payload: HandshakePayload) => {
    if (parentReadyFd === undefined) return;
    const fd = parentReadyFd;
    parentReadyFd = undefined;
    writeHandshakeFd(fd, payload);
  };

  let lockHandle: DaemonLockHandle | undefined;
  let logger: RotatingLogWriter | undefined;
  let stopping = false;
  let everReady = parentReadyFd === undefined;
  let currentChild: ChildProcess | undefined;
  let sleepCancel: (() => void) | undefined;

  const appendSupervisorLog = (level: "info" | "warn" | "error", msg: string) => {
    const record: Record<string, unknown> = { t: new Date().toISOString(), level };
    if (profile.logServiceField) record.service = profile.logServiceField;
    record.msg = msg;
    logger?.write(JSON.stringify(record) + "\n");
  };

  const onStop = () => {
    if (stopping) return;
    stopping = true;
    sleepCancel?.();
    if (currentChild && currentChild.exitCode === null && currentChild.signalCode === null) {
      try {
        currentChild.kill("SIGTERM");
      } catch {
        // ignore
      }
      try {
        currentChild.stdin?.end();
      } catch {
        // ignore
      }
    }
  };
  const onHup = () => {
    logger?.reopen();
  };

  process.on("SIGTERM", onStop);
  process.on("SIGINT", onStop);
  process.on("SIGHUP", onHup);

  try {
    const acquired = await acquireDaemonLock(profile, {
      dataDir: opts.dataDir,
      ownerPid: process.pid,
      mode: "supervisor",
    });
    if (acquired.status === "conflict") {
      reportParent({
        ok: false,
        code: "already_running",
        holderPid: acquired.holderPid,
        holderMode: acquired.holderMode,
      });
      return;
    }
    lockHandle = acquired.handle;

    const { logFile } = resolveDaemonPaths(profile, opts.dataDir);
    const envMaxBytes = Number(process.env[profile.envKeys.logMaxBytes] ?? "");
    const logMaxBytes =
      opts.logMaxBytes ??
      (Number.isFinite(envMaxBytes) && envMaxBytes >= MIN_LOG_MAX_BYTES ? envMaxBytes : profile.defaults.logMaxBytes);
    logger = new RotatingLogWriter(logFile, opts.dataDir, logMaxBytes);

    const envDelay = Number(process.env[profile.envKeys.restartDelay] ?? "");
    const restartDelayMs =
      opts.restartDelayMs ??
      (Number.isFinite(envDelay) && envDelay >= 50 ? envDelay : profile.defaults.restartDelayMs);

    const nonRetryable = new Set<number>([
      ...(profile.nonRetryableExitCodes ?? []),
      ...(opts.nonRetryableExitCodes ?? []),
    ]);

    while (!stopping) {
      const childEnv: NodeJS.ProcessEnv = { ...process.env };
      delete childEnv[profile.envKeys.lock];
      delete childEnv[profile.envKeys.log];
      delete childEnv[profile.envKeys.logMaxBytes];
      delete childEnv[profile.envKeys.restartDelay];
      const needHandshake = !everReady;
      if (needHandshake) childEnv[readyKey] = "3";
      else delete childEnv[readyKey];

      const child = getRunner(profile).spawnHost(
        process.execPath,
        [
          ...(profile.nodeArgs ?? DEFAULT_DAEMON_NODE_ARGS),
          opts.cliFile,
          "run",
          "-v",
          "--_supervised",
          ...(opts.workerArgs ?? []),
        ],
        {
          stdio: needHandshake ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
          env: childEnv,
        },
      );
      child.stdin?.on("error", () => undefined);
      currentChild = child;

      let firstOutputTail = "";
      const captureOutput = (chunk: Buffer) => {
        logger?.write(chunk);
        if (!everReady) {
          firstOutputTail += chunk.toString("utf8");
          if (firstOutputTail.length > MAX_FIRST_ERROR_TAIL) {
            firstOutputTail = firstOutputTail.slice(-MAX_FIRST_ERROR_TAIL);
          }
        }
      };
      child.stdout?.on("data", captureOutput);
      child.stderr?.on("data", captureOutput);

      let workerHandshake: ReturnType<typeof readHandshakeLine> | undefined;
      if (needHandshake && child.stdio[3]) {
        workerHandshake = readHandshakeLine(child.stdio[3] as Readable);
        void workerHandshake.promise.then((data) => {
          if (!data?.ok) return;
          everReady = true;
          reportParent({
            ok: true,
            pid: process.pid,
            childPid: child.pid,
            ...(data.address ? { address: data.address } : {}),
          });
        });
      }

      const exitResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once("error", (err) => {
          appendSupervisorLog("error", `拉起 ${profile.logProcessLabel} 失败：${err.message}`);
          resolve({ code: 1, signal: null });
        });
        child.once("close", (code, signal) => resolve({ code, signal }));
      });

      workerHandshake?.cancel();
      currentChild = undefined;

      if (stopping) {
        if (!everReady) reportParent({ ok: false, error: "启动过程中收到停止信号" });
        break;
      }

      if (!everReady) {
        const reason =
          extractReadableError(firstOutputTail) || `${profile.serviceName} 启动失败（退出码 ${exitResult.code ?? "null"}）`;
        reportParent({ ok: false, error: reason });
        process.exitCode = exitResult.code !== null && nonRetryable.has(exitResult.code) ? exitResult.code : 1;
        break;
      }

      if (exitResult.code !== null && nonRetryable.has(exitResult.code)) {
        appendSupervisorLog("error", `${profile.logProcessLabel} 以不可重试退出码 ${exitResult.code} 退出，停止自动重启`);
        process.exitCode = exitResult.code;
        break;
      }

      const rcLabel = exitResult.code !== null ? String(exitResult.code) : `信号 ${exitResult.signal ?? "unknown"}`;
      const secLabel = Math.max(1, Math.round(restartDelayMs / 1000));
      appendSupervisorLog("warn", `${profile.logProcessLabel} 退出（${rcLabel}），${secLabel} 秒后重启`);

      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          sleepCancel = undefined;
          resolve();
        }, restartDelayMs);
        sleepCancel = () => {
          clearTimeout(timer);
          sleepCancel = undefined;
          resolve();
        };
      });
    }
  } catch (e) {
    reportParent({ ok: false, error: e instanceof Error ? e.message : String(e) });
    process.exitCode = 1;
  } finally {
    process.off("SIGTERM", onStop);
    process.off("SIGINT", onStop);
    process.off("SIGHUP", onHup);
    logger?.close();
    await lockHandle?.release();
  }
}

/** 优雅停止后台常驻进程（拒绝误停 systemd/容器/前台实例，精确校验 argv，支持强杀前后扩展钩子）。 */
export async function stopDaemon(profile: DaemonProfile, opts: StopDaemonOptions): Promise<StopDaemonResult> {
  const baseEnv = opts.env ?? process.env;
  const { lockFile } = resolveDaemonPaths(profile, opts.dataDir, baseEnv);

  if (!isDaemonLockHeld(profile, lockFile, baseEnv)) {
    return { status: "not_running", lockFile };
  }

  const info = readDaemonLockInfo(lockFile);
  if (info.mode === "container") {
    throw new Error(`当前 ${profile.serviceName} 作为容器主进程运行${info.pid ? `（PID ${info.pid}）` : ""}，请通过容器命令停止`);
  }

  const pid = info.pid;
  if (!pid || pid <= 1 || !isDaemonPidAlive(pid)) {
    throw new Error(`检测到进程锁 ${lockFile} 仍被占用，但未读取到有效存活 PID，请手动检查进程`);
  }

  if (info.mode === "systemd") {
    throw new Error(profile.systemdStopHint(pid));
  }
  if (info.mode === "foreground") {
    throw new Error(`当前 ${profile.serviceName} 正在前台运行（PID ${pid}），请在对应终端按 Ctrl+C 停止`);
  }

  if (!isExpectedDaemonProcess(pid, profile, opts.cliFile)) {
    const actual = describeProcessCommand(pid);
    throw new Error(
      `拒绝终止 PID ${pid}：目标进程命令行与 ${profile.serviceName} 不匹配${actual ? `（实际命令：${actual}）` : ""}，请手动核查（锁文件：${lockFile}）`,
    );
  }

  const pgid = getDaemonProcessGroupId(pid);
  const isGroupLeader = pgid === pid;

  try {
    process.kill(pid, "SIGTERM");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") {
      throw new Error(`向进程 ${pid} 发送 SIGTERM 失败：${(e as Error).message}`);
    }
  }

  const gracefulTimeoutMs = opts.gracefulTimeoutMs ?? profile.defaults.stopTimeoutMs;
  const deadline = Date.now() + gracefulTimeoutMs;
  while (Date.now() < deadline) {
    const alive = isDaemonPidAlive(pid);
    const held = isDaemonLockHeld(profile, lockFile, baseEnv);
    if (!held && !alive) {
      return { status: "stopped", pid, forced: false, lockFile };
    }
    if (!alive && held) {
      const holderPid = readDaemonLockPid(lockFile);
      if (holderPid && holderPid !== pid && isDaemonPidAlive(holderPid)) {
        throw new Error(`原进程 ${pid} 已退出，但锁 ${lockFile} 已被新进程（PID ${holderPid}）接管，请重新确认后再停止`);
      }
    }
    await sleep(100);
  }

  if (!isDaemonPidAlive(pid)) {
    if (!isDaemonLockHeld(profile, lockFile, baseEnv)) {
      return { status: "stopped", pid, forced: false, lockFile };
    }
    const holderPid = readDaemonLockPid(lockFile);
    throw new Error(
      `原进程 ${pid} 已退出，但锁 ${lockFile} 仍被占用${holderPid && holderPid !== pid ? `（当前持有者 PID ${holderPid}）` : ""}，请手动排查`,
    );
  }

  if (!isExpectedDaemonProcess(pid, profile, opts.cliFile)) {
    const actual = describeProcessCommand(pid);
    throw new Error(
      `拒绝强制终止 PID ${pid}：复核目标进程身份失败，可能已发生 PID 复用${actual ? `（实际命令：${actual}）` : ""}（锁文件：${lockFile}）`,
    );
  }

  const childWorkers = findExpectedChildPids(pid, profile, opts.cliFile);
  const afterForceKill = opts.prepareForceKill?.({ pid, childWorkers, dataDir: opts.dataDir });

  const killTarget = (targetPid: number, group: boolean) => {
    try {
      process.kill(group ? -targetPid : targetPid, "SIGKILL");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") {
        throw new Error(`强制终止进程 ${targetPid} 失败：${(e as Error).message}`);
      }
    }
  };

  if (isGroupLeader && getDaemonProcessGroupId(pid) === pid) {
    killTarget(pid, true);
  } else {
    killTarget(pid, false);
    for (const childPid of childWorkers) killTarget(childPid, false);
  }

  if (afterForceKill) {
    await afterForceKill();
  }

  const forceDeadline = Date.now() + 3_000;
  while (Date.now() < forceDeadline) {
    if (!isDaemonLockHeld(profile, lockFile, baseEnv) && !isDaemonPidAlive(pid)) {
      return { status: "stopped", pid, forced: true, lockFile };
    }
    await sleep(100);
  }

  throw new Error(
    `进程 ${pid} 在超时与强制终止后仍未彻底结束（锁状态=${isDaemonLockHeld(profile, lockFile, baseEnv) ? "占用" : "已释放"}，进程存活=${isDaemonPidAlive(pid)}，锁文件：${lockFile}）`,
  );
}
