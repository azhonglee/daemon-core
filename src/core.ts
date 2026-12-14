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

/*
 * daemon-core：零外部依赖的通用后台常驻与单实例锁内核。
 *
 * 架构边界：
 *   - 仅依赖 Node 内置模块（`node:*`），零本地导入（`profile.ts` / `cli.ts` 在本模块公开 API 之上组装）；
 *   - 以编译后的 `dist/` 随 git tag 发布，宿主按版本显式升级；
 *   - 一切宿主差异（服务名、环境变量名、超时、进程身份规则、子进程启动器、worker node 参数）经 DaemonProfile 注入。
 *
 * 核心机制：
 *   - 独占锁由轻量 lock-holder 子进程通过 stdin 管道生命周期持有（屏蔽 INT/TERM/HUP 避免停机中途丢锁，
 *     仅随宿主 `release()` 或崩溃/SIGKILL 管道 EOF 释放），不向 worker 或孙进程泄漏锁 fd；
 *   - 后台 `run`（supervisor）、前台 `run -v`、systemd 与容器 PID 1 共用同一把 `<data_dir>/daemon.lock`；
 *   - supervisor 与 worker 经 stdin 管道 + ppid 兜底绑定生死，supervisor 异常退出时 worker 自动优雅退出；
 *   - 就绪握手使用 fd 3 匿名管道（零磁盘临时文件，仅收到真实 ready 才进入崩溃自动重启）；
 *   - supervisor 内置按大小轮转日志（默认 20 MiB + 1 份备份）与 SIGHUP 热重开，不篡改用户 umask。
 */

// ─── 公开类型与默认常量 ───────────────────────────────────────────────────────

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
  /** 日志与报错中的服务名称（如 `"my-svc"` / `"api-gateway"`） */
  serviceName: string;
  /** 崩溃重启告警日志中的进程短名（如 `"my-svc"` / `"worker"`） */
  logProcessLabel: string;
  /** 可选 JSON 日志 service 字段（如 `"api-gateway"`，不需要时可省略） */
  logServiceField?: string;
  /** 默认日志文件名（如 `"daemon.log"` / `"service.log"`） */
  defaultLogFileName: string;
  /** 控制锁、日志、握手与重启参数的环境变量名 */
  envKeys: {
    lock: string;
    log: string;
    logMaxBytes: string;
    readyFd: string;
    restartDelay: string;
  };
  /** 默认超时与日志轮转阈值 */
  defaults: {
    restartDelayMs: number;
    startTimeoutMs: number;
    stopTimeoutMs: number;
    logMaxBytes: number;
  };
  /** `stop` 停机前用于核验目标进程身份的规则 */
  processIdentity: {
    allowedBinaryNames: string[];
    /** 带 `/` 前缀的路径边界后缀（如 `/src/cli.ts`、`/bin/my-svc`），同时精确允许对应的无前导 `/` 相对路径。 */
    scriptSuffixes: string[];
    /** 同项目跨 worktree / checkout / 滚动发布目录的 `package.json` `name` 校验（如 `"my-svc"`）。 */
    packageName: string;
    /**
     * 可选的 `(suffix, packageName)` 精确配对规则：用于区分同名入口（例如 `/src/cli.ts` 仅允许匹配
     * 指定包名的项目根，绝不误匹配其他仓库的 `/src/cli.ts`），同时兼容升级前旧路径。
     */
    checkoutRules?: Array<{ suffix: string; packageName: string }>;
  };
  systemdStopHint: (pid: number) => string;
  /** 不可重试退出码列表（如 `EX_CONFIG = 78`）：worker 以此退出码退出时 supervisor 立即停止并不再自动重启 */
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

/** {@link isDirectSystemdParent} 与 {@link detectManagedForegroundMode} 的 `/proc` 读取依赖注入接口（便于离线单测）。 */
export interface SystemdProbeIo {
  hasProcSelf?: () => boolean;
  readComm?: (pid: number) => string | undefined;
  readCmdline?: (pid: number) => string[] | undefined;
  readPpid?: (pid: number) => number | undefined;
  hasSystemdBootMarker?: () => boolean;
  readSelfCgroup?: () => string | undefined;
  readCgroup?: (pid: number) => string | undefined;
}

export interface StartDaemonOptions {
  dataDir: string;
  cliFile: string;
  forwardArgs?: string[];
  startTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export type StartDaemonResult =
  | { status: "already_running"; pid?: number; mode?: DaemonMode; logFile: string; lockFile: string }
  | {
      status: "started";
      pid: number;
      childPid?: number;
      address?: string;
      timedOutReady?: boolean;
      logFile: string;
      lockFile: string;
    };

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

// ─── 内部常量与基础工具 ───────────────────────────────────────────────────────

const LOCK_CONFLICT_EXIT = 75;
const LOCK_IO_EXIT = 74;
const LOCK_RETRY_BACKOFF_MS: readonly number[] = [50, 100, 150];
const LOCK_RELEASE_TIMEOUT_MS = 2_000;
const LOCK_STDERR_LIMIT_BYTES = 2048;

const HANDSHAKE_FD = 3;
const MIN_LOG_MAX_BYTES = 1024;
const MIN_RESTART_DELAY_MS = 50;
const MAX_FIRST_ERROR_TAIL = 4096;
const MAX_CMDLINE_PREVIEW_LEN = 240;

const HANDSHAKE_RACE_GRACE_MS = 100;
const DUPLICATE_EXIT_WAIT_MS = 500;
const FAILED_START_EXIT_WAIT_MS = 2_000;
const POST_EOF_EXIT_WAIT_MS = 1_000;
const PARENT_DEATH_POLL_MS = 2_000;
const STOP_POLL_INTERVAL_MS = 100;
const FORCE_KILL_WAIT_MS = 3_000;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errnoCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("code" in err)) return undefined;
  const { code } = err as NodeJS.ErrnoException;
  return typeof code === "string" ? code : undefined;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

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

function isInsideDir(target: string, baseDir: string): boolean {
  const rel = path.relative(path.resolve(baseDir), path.resolve(target));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function canonicalPath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

/** 仅对 `privateRoot` 自身及其内部子目录收紧为 0700，绝不修改外部自定义父目录的既有权限。 */
function ensureDir(dir: string, privateRoot: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (isInsideDir(dir, privateRoot)) {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // 非属主目录或不支持 POSIX 权限的文件系统忽略
    }
  }
}

function ensurePrivateFile(file: string, privateRoot: string): void {
  ensureDir(path.dirname(file), privateRoot);
  const fd = fs.openSync(file, "a", 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
  } catch {
    // 非属主文件或不支持 fchmod 的文件系统忽略
  } finally {
    fs.closeSync(fd);
  }
}

/** 向进程（或负值进程组）发送信号；目标已不存在（`ESRCH`）时静默忽略。 */
function sendSignal(target: number, signal: NodeJS.Signals, errorPrefix: string): void {
  try {
    process.kill(target, signal);
  } catch (err) {
    if (errnoCode(err) !== "ESRCH") {
      throw new Error(`${errorPrefix}：${errorMessage(err)}`);
    }
  }
}

// ─── Linux `/proc` 进程读取 ───────────────────────────────────────────────────

// `/proc/<pid>/stat` 在进程名 `(...)` 之后的空白分隔字段下标（0-based）
const PROC_STAT_STATE_IDX = 0;
const PROC_STAT_PPID_IDX = 1;
const PROC_STAT_PGRP_IDX = 2;
const DEAD_PROC_STATES = new Set(["Z", "X", "x"]);

function readProcStatFields(pid: number): string[] | undefined {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeIdx = raw.lastIndexOf(")");
    if (closeIdx < 0) return undefined;
    return raw.slice(closeIdx + 2).trim().split(/\s+/);
  } catch {
    return undefined;
  }
}

function readProcPpid(pid: number): number | undefined {
  const fields = readProcStatFields(pid);
  if (!fields) return undefined;
  const ppid = Number(fields[PROC_STAT_PPID_IDX]);
  return Number.isSafeInteger(ppid) && ppid >= 1 ? ppid : undefined;
}

function isZombieOrDead(pid: number): boolean {
  const fields = readProcStatFields(pid);
  return fields !== undefined && DEAD_PROC_STATES.has(fields[PROC_STAT_STATE_IDX] ?? "");
}

function readProcCmdline(pid: number): string[] | undefined {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
    const argv = raw.split("\0").filter(Boolean);
    return argv.length > 0 ? argv : undefined;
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

function describeProcessCommand(pid: number): string | undefined {
  const argv = readProcCmdline(pid);
  if (!argv?.length) return undefined;
  const joined = argv.join(" ").replace(/[\r\n\t]+/g, " ").trim();
  if (!joined) return undefined;
  return joined.length > MAX_CMDLINE_PREVIEW_LEN ? `${joined.slice(0, MAX_CMDLINE_PREVIEW_LEN)}...` : joined;
}

/** 判断目标 PID 是否仍在运行（PID <= 1 或僵尸/已终结状态返回 `false`；无权发信号但存在时返回 `true`）。 */
export function isDaemonPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return !isZombieOrDead(pid);
  } catch (err) {
    return errnoCode(err) === "EPERM";
  }
}

/** 读取目标 PID 所属的进程组 ID（PGID）；读不到 `/proc/<pid>/stat` 或值 <= 1 时返回 `undefined`。 */
export function getDaemonProcessGroupId(pid: number): number | undefined {
  const fields = readProcStatFields(pid);
  if (!fields) return undefined;
  const pgrp = Number(fields[PROC_STAT_PGRP_IDX]);
  return Number.isSafeInteger(pgrp) && pgrp > 1 ? pgrp : undefined;
}

// ─── Systemd 与容器前台检测 ───────────────────────────────────────────────────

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
 * 判断 cgroup 内容是否明确处于非 service 的 `.scope`（如 `session-*.scope`、`vte-spawn-*.scope`、`app-*.scope`）。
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
 * - 容器中 PID 1 为 tini/sh/node 时通过 `/proc/1/comm !== "systemd"` 精确排除，绝不无条件信任 `ppid === 1`。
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
  const isTty = opts?.isTty ?? Boolean(process.stdin.isTTY || process.stdout.isTTY);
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

// ─── 锁文件与单实例锁 ─────────────────────────────────────────────────────────

/** 独占锁持有脚本：拿到 flock 后输出 `LOCKED`，再阻塞读取 stdin 直到宿主关闭管道或崩溃。 */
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

/** 共享锁探测脚本：以 `flock -s -n` 非阻塞试探，不写入文件，冲突时以 `LOCK_CONFLICT_EXIT` 退出。 */
const LOCK_PROBE_SCRIPT = [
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

/** 计算锁文件与日志文件路径（优先读取 profile 指定的环境变量，否则落在 `dataDir` 下）。 */
export function resolveDaemonPaths(
  profile: DaemonProfile,
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): DaemonPaths {
  const lockFile = env[profile.envKeys.lock]?.trim() || path.join(dataDir, "daemon.lock");
  const logFile = env[profile.envKeys.log]?.trim() || path.join(dataDir, "logs", profile.defaultLogFileName);
  return { lockFile, logFile };
}

/** 读取锁文件中记录的持有者 PID 与运行模式；缺失或格式无效的字段返回 `undefined`。 */
export function readDaemonLockInfo(lockFile: string): DaemonLockInfo {
  try {
    const lines = fs.readFileSync(lockFile, "utf8").split(/\r?\n/);
    const first = lines[0]?.trim() ?? "";
    const second = lines[1]?.trim() ?? "";
    const modeMatch = second.match(/^mode=(supervisor|foreground|systemd|container)$/);
    const mode = modeMatch ? (modeMatch[1] as DaemonMode) : undefined;
    const minPid = mode === "container" ? 1 : 2;
    const pid = /^\d+$/.test(first) && Number(first) >= minPid ? Number(first) : undefined;
    return { pid, mode };
  } catch {
    return {};
  }
}

/** 读取锁文件中记录的持有者 PID（{@link readDaemonLockInfo} 的便捷包装）。 */
export function readDaemonLockPid(lockFile: string): number | undefined {
  return readDaemonLockInfo(lockFile).pid;
}

/**
 * 共享锁探测（`flock -s -n`）：
 * - 锁文件不存在返回 `false`；存在但不可读抛出错误（fail-closed）；
 * - 缺失 `flock` 返回 127 并抛错，绝不伪装为已运行。
 */
export function isDaemonLockHeld(
  profile: DaemonProfile,
  lockFile: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    fs.lstatSync(lockFile);
  } catch (err) {
    if (errnoCode(err) === "ENOENT") return false;
    throw new Error(`无法访问锁文件 ${lockFile}：${errorMessage(err)}`);
  }

  const res = getRunner(profile).probeSync("/bin/sh", ["-c", LOCK_PROBE_SCRIPT, "_", lockFile], { env });
  if (res.error) throw new Error(`检测进程锁失败：${res.error.message}`);
  if (res.status === LOCK_CONFLICT_EXIT) return true;
  if (res.status === 0) return false;

  const detail = (res.stderr ?? "").trim();
  const suffix = detail ? `：${detail}` : "";
  throw new Error(
    `检测进程锁失败（退出码 ${res.status ?? "null"}，请确认系统已安装 flock 且锁文件可读）${suffix}`,
  );
}

/** 为已持锁的 lock-holder 子进程构造幂等 `release()`：关闭 stdin 管道通知其退出，超时则 SIGKILL。 */
function createLockRelease(holder: ChildProcess): () => Promise<void> {
  let releasePromise: Promise<void> | undefined;
  const forceKillHolder = (): void => {
    try {
      holder.kill("SIGKILL");
    } catch {
      // 锁守护进程可能已退出
    }
  };

  return (): Promise<void> =>
    (releasePromise ??= (async () => {
      if (holder.exitCode !== null || holder.signalCode !== null) return;
      // 等待锁守护进程退出期间临时 ref 句柄，避免无其他活跃句柄时顶层 await 被事件循环提前以退出码 13 中止
      holder.ref();
      await new Promise<void>((done) => {
        let finished = false;
        const finish = (): void => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          holder.off("exit", finish);
          holder.unref();
          done();
        };
        const timer = setTimeout(() => {
          forceKillHolder();
          finish();
        }, LOCK_RELEASE_TIMEOUT_MS);

        holder.once("exit", finish);
        try {
          holder.stdin?.end();
        } catch {
          forceKillHolder();
          finish();
        }
      });
    })());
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

    const cleanupFailure = (): void => {
      holder.stdout?.destroy();
      holder.stderr?.destroy();
      try {
        holder.stdin?.end();
      } catch {
        // 管道可能已关闭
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
      resolve({
        status: "acquired",
        handle: { lockFile, pid: ownerPid, mode, release: createLockRelease(holder) },
      });
    });

    holder.stderr?.on("data", (chunk: Buffer) => {
      if (errBuf.length < LOCK_STDERR_LIMIT_BYTES) errBuf += chunk.toString("utf8");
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
      const suffix = detail ? `：${detail}` : "";
      reject(new Error(`获取进程锁失败（退出码 ${code ?? "null"}）${suffix}`));
    });
  });
}

function resolveAliveHolderPid(info: DaemonLockInfo): number | undefined {
  if (info.mode === "container" && info.pid === 1) return 1;
  if (info.pid !== undefined && isDaemonPidAlive(info.pid)) return info.pid;
  return undefined;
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
  for (let i = 0; i <= LOCK_RETRY_BACKOFF_MS.length; i++) {
    const attempt = await tryAcquireLockOnce(profile, lockFile, ownerPid, opts.mode, env);
    if (attempt.status === "acquired") return attempt;
    if (i < LOCK_RETRY_BACKOFF_MS.length) await sleep(LOCK_RETRY_BACKOFF_MS[i]);
  }

  // 若重试后锁已无人持有（如与瞬时共享锁探测擦肩），再尝试一次；仍冲突则视为持续并发竞争
  if (!isDaemonLockHeld(profile, lockFile, env)) {
    const finalTry = await tryAcquireLockOnce(profile, lockFile, ownerPid, opts.mode, env);
    if (finalTry.status === "acquired") return finalTry;
    throw new Error(`无法获取进程锁 ${lockFile}（持续发生并发竞争），请稍后重试`);
  }

  const info = readDaemonLockInfo(lockFile);
  return {
    status: "conflict",
    holderPid: resolveAliveHolderPid(info),
    holderMode: info.mode,
    lockFile,
  };
}

// ─── 进程身份核验 ─────────────────────────────────────────────────────────────

const SHELL_BINARIES = new Set(["sh", "bash", "dash"]);
const INLINE_SHELL_FLAG_RE = /^-[A-Za-z]*c[A-Za-z]*$/;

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
    : profile.processIdentity.scriptSuffixes.map((suffix) => ({
        suffix,
        packageName: profile.processIdentity.packageName,
      }));

  for (const rule of rules) {
    const boundary = normalizeBoundarySuffix(rule.suffix);
    if (!norm.endsWith(boundary)) continue;
    // 从完整脚本路径去掉后缀得到项目根（如 `/repo/src/cli.ts` 去掉 `/src/cli.ts` 得 `/repo`）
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

/**
 * 核验 `argv[0]` 属于允许的运行时/二进制，并提取紧邻 `"run"` 之前的脚本入口参数 `argv[runIdx - 1]`。
 * 拒绝选项形参（`runIdx > 1 && scriptArg.startsWith("-")`）与 `sh -c` / `bash -ec` 内联命令伪造。
 */
function extractRunScriptArg(
  argv: string[],
  allowedBinaryNames: string[],
): { runIdx: number; scriptArg: string } | undefined {
  const exe = path.basename(argv[0]);
  const allowedExes = new Set([
    "node",
    "nodejs",
    path.basename(process.execPath),
    ...SHELL_BINARIES,
    ...allowedBinaryNames,
  ]);
  if (!allowedExes.has(exe)) return undefined;

  const runIdx = argv.indexOf("run");
  if (runIdx <= 0) return undefined;

  const scriptArg = argv[runIdx - 1];
  if (runIdx > 1 && scriptArg.startsWith("-")) return undefined;

  if (runIdx >= 2 && SHELL_BINARIES.has(exe) && argv.slice(1, runIdx).some((a) => INLINE_SHELL_FLAG_RE.test(a))) {
    return undefined;
  }
  return { runIdx, scriptArg };
}

/**
 * 精确校验目标 PID 的 argv，非 procfs 或读取失败均 fail-closed 返回 `false`。
 * - 强制要求存在 `"run"` 子命令，且只核验紧邻 `"run"` 之前的脚本/可执行入口 `argv[runIdx - 1]`
 *   （避免 `"run"` 后的普通尾参、`--import <cliFile> decoy.js run` 及 `sh -c`/`sh -ec` 伪造）；
 * - 若调用方传入了 `cliFile`：
 *   1. 目标进程相对路径必须基于目标进程自身的 `/proc/<pid>/cwd` 解析（读不到 cwd 时 fail-closed，绝不使用调用方的 `process.cwd()`）；
 *   2. 优先要求规范路径严格等于 `canonicalPath(cliFile)`；
 *   3. 兼容同项目的跨 worktree / checkout / 滚动发布目录：当规范路径命中带 `/` 边界后缀且对应项目根 `package.json` 的 `name` 与 profile 一致时放行，同时仍拒绝无关仓库脚本；
 * - 未传 `cliFile` 时才回退到精确可执行名或带路径边界的脚本后缀匹配（杜绝 `/usr/sbin/my-svc` 等前缀粘连误匹配）。
 */
export function isExpectedDaemonProcess(pid: number, profile: DaemonProfile, cliFile?: string): boolean {
  if (!fs.existsSync("/proc/self")) return false;
  const argv = readProcCmdline(pid);
  if (!argv?.length) return false;

  const entry = extractRunScriptArg(argv, profile.processIdentity.allowedBinaryNames);
  if (!entry) return false;
  const { runIdx, scriptArg } = entry;

  if (cliFile) {
    const target = canonicalPath(cliFile);
    const resolvedScript = resolveProcScriptArg(pid, scriptArg);
    if (!resolvedScript) return false;
    if (resolvedScript === target) return true;
    return matchesSamePackageCheckout(resolvedScript, profile);
  }

  // 直接以 PATH 中的可执行名启动（如 `my-svc run`）时允许裸名匹配
  const isBareBinaryName = runIdx === 1 && !scriptArg.includes("/") && !scriptArg.includes("\\");
  if (isBareBinaryName && profile.processIdentity.allowedBinaryNames.includes(scriptArg)) {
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
      // 扫描期间进程可能已退出
    }
  }
  return pids;
}

// ─── fd 3 握手与错误摘要 ──────────────────────────────────────────────────────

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

interface HandshakeReader {
  promise: Promise<HandshakePayload | undefined>;
  cancel(): void;
}

/** 读取并立即清除 `readyFd` 环境变量，避免向下游孙进程透传；无效或小于 3（0/1/2 为 stdio）时返回 `undefined`。 */
function consumeReadyFdEnv(envKey: string): number | undefined {
  const raw = process.env[envKey]?.trim();
  delete process.env[envKey];
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const fd = Number(raw);
  return fd >= HANDSHAKE_FD ? fd : undefined;
}

function parseHandshakeJson(text: string): HandshakePayload | undefined {
  try {
    return JSON.parse(text) as HandshakePayload;
  } catch {
    return undefined;
  }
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
      // 忽略重复关闭
    }
  }
}

function readHandshakeLine(stream: Readable): HandshakeReader {
  let done = false;
  let buf = "";
  let resolveFn!: (v: HandshakePayload | undefined) => void;
  const promise = new Promise<HandshakePayload | undefined>((resolve) => {
    resolveFn = resolve;
  });

  const finish = (value: HandshakePayload | undefined): void => {
    if (done) return;
    done = true;
    stream.off("data", onData);
    stream.off("end", onEnd);
    stream.off("close", onEnd);
    stream.off("error", onEnd);
    resolveFn(value);
  };

  const onData = (chunk: Buffer): void => {
    buf += chunk.toString("utf8");
    const nl = buf.indexOf("\n");
    if (nl < 0) return;
    finish(parseHandshakeJson(buf.slice(0, nl).trim()));
  };

  const onEnd = (): void => {
    const trimmed = buf.trim();
    finish(trimmed ? parseHandshakeJson(trimmed) : undefined);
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

/** 供托管工作进程（`run -v --_supervised`）在初始化就绪后通过 fd 3 通知 supervisor。 */
export function notifyDaemonReady(profile: DaemonProfile, payload: { address?: string } = {}): void {
  const fd = consumeReadyFdEnv(profile.envKeys.readyFd);
  if (fd === undefined) return;
  writeHandshakeFd(fd, {
    ok: true,
    pid: process.pid,
    ...(payload.address ? { address: payload.address } : {}),
  });
}

function extractReadableError(snippet: string): string {
  const lines = snippet
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith("错误：")) return lines[i].slice("错误：".length).trim();
  }
  return lines.slice(-3).join(" | ");
}

// ─── 轮转日志与父进程监听 ─────────────────────────────────────────────────────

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

  write(chunk: Buffer | string): void {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    if (!buf.length) return;
    try {
      if (this.fd === undefined) this.open();
      if (this.bytesWritten > 0 && this.bytesWritten + buf.length > this.maxBytes) {
        this.rotate();
      }
      if (this.fd === undefined) return;
      let offset = 0;
      while (offset < buf.length) {
        const written = fs.writeSync(this.fd, buf, offset, buf.length - offset);
        if (written <= 0) break;
        offset += written;
      }
      this.bytesWritten += offset;
    } catch {
      this.close();
    }
  }

  reopen(): void {
    this.close();
    try {
      this.open();
    } catch {
      // 外部轮转瞬间或磁盘临时异常不击溃 supervisor，下次 write 再尝试重新打开
    }
  }

  close(): void {
    if (this.fd === undefined) return;
    try {
      fs.closeSync(this.fd);
    } catch {
      // 忽略关闭失败
    }
    this.fd = undefined;
  }

  private open(): void {
    ensureDir(path.dirname(this.file), this.privateRoot);
    const fd = fs.openSync(this.file, "a", 0o600);
    this.fd = fd;
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      // 非属主文件或不支持 fchmod 的文件系统忽略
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
      // 文件可能已被外部移除或轮转，继续打开新日志
    }
    this.open();
  }
}

/** 监听父 supervisor 死亡（stdin pipe EOF + ppid 兜底），防止 supervisor 异常退出遗留孤儿 worker。 */
export function watchParentDeath(onParentExit: () => void): () => void {
  const initialPpid = process.ppid;
  let triggered = false;
  let ppidTimer: NodeJS.Timeout | undefined;

  const cleanup = (): void => {
    if (ppidTimer) {
      clearInterval(ppidTimer);
      ppidTimer = undefined;
    }
    process.stdin.off("end", fire);
    process.stdin.off("close", fire);
    process.stdin.pause();
  };

  const fire = (): void => {
    if (triggered) return;
    triggered = true;
    cleanup();
    onParentExit();
  };

  ppidTimer = setInterval(() => {
    if (process.ppid !== initialPpid) fire();
  }, PARENT_DEATH_POLL_MS);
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

// ─── 守护进程生命周期：启动（startDaemon） ────────────────────────────────────

interface ChildExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

type StartRaceResult =
  | { kind: "handshake"; payload: HandshakePayload | undefined }
  | { kind: "exit"; exit: ChildExitInfo }
  | { kind: "timeout" };

/** 启动后台常驻守护进程（零临时文件，经 fd 3 匿名管道握手，保留用户 umask）。 */
export async function startDaemon(profile: DaemonProfile, opts: StartDaemonOptions): Promise<StartDaemonResult> {
  const baseEnv = opts.env ?? process.env;
  const { lockFile, logFile } = resolveDaemonPaths(profile, opts.dataDir, baseEnv);
  ensureDir(opts.dataDir, opts.dataDir);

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
      env: { ...baseEnv, [profile.envKeys.readyFd]: String(HANDSHAKE_FD) },
    },
  );

  let stderrBuf = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderrBuf.length < MAX_FIRST_ERROR_TAIL) stderrBuf += chunk.toString("utf8");
  });

  const handshakeStream = child.stdio[HANDSHAKE_FD] as Readable | null;
  if (!handshakeStream) {
    child.kill("SIGKILL");
    throw new Error("内部错误：未能建立后台握手管道");
  }
  const handshake = readHandshakeLine(handshakeStream);

  const exitPromise = new Promise<ChildExitInfo>((resolve) => {
    child.once("error", (error) => resolve({ code: null, signal: null, error }));
    child.once("close", (code, signal) => resolve({ code, signal }));
  });

  const timeoutMs = opts.startTimeoutMs ?? profile.defaults.startTimeoutMs;
  let timer: NodeJS.Timeout | undefined;
  let interrupted = false;
  const onSigInt = (): void => {
    interrupted = true;
    handshake.cancel();
  };
  process.once("SIGINT", onSigInt);

  const timeoutPromise = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
    timer.unref?.();
  });

  const closePipes = (): void => {
    handshake.cancel();
    child.stderr?.destroy();
  };

  try {
    const race = await Promise.race<StartRaceResult>([
      handshake.promise.then((payload) => ({ kind: "handshake" as const, payload })),
      exitPromise.then((exit) => ({ kind: "exit" as const, exit })),
      timeoutPromise.then(() => ({ kind: "timeout" as const })),
    ]);

    return await resolveStartOutcome({
      profile,
      child,
      lockFile,
      logFile,
      race,
      interrupted,
      handshake,
      exitPromise,
      getStderr: () => stderrBuf,
      closePipes,
    });
  } finally {
    if (timer) clearTimeout(timer);
    process.off("SIGINT", onSigInt);
    closePipes();
  }
}

async function resolveStartOutcome(params: {
  profile: DaemonProfile;
  child: ChildProcess;
  lockFile: string;
  logFile: string;
  race: StartRaceResult;
  interrupted: boolean;
  handshake: HandshakeReader;
  exitPromise: Promise<ChildExitInfo>;
  getStderr: () => string;
  closePipes: () => void;
}): Promise<StartDaemonResult> {
  const { profile, child, lockFile, logFile, race, interrupted, handshake, exitPromise, getStderr, closePipes } = params;

  if (interrupted) {
    child.unref();
    throw new Error("已中断等待后台启动（进程仍在后台初始化，可用 status / stop 查看或停止）");
  }

  if (race.kind === "timeout") {
    child.unref();
    return {
      status: "started",
      pid: child.pid ?? 0,
      timedOutReady: true,
      logFile,
      lockFile,
    };
  }

  // 进程退出与 fd 3 写入可能近乎同时到达，给握手管道短暂宽限以读取结构化原因
  const payload =
    race.kind === "handshake"
      ? race.payload
      : await Promise.race([handshake.promise, sleep(HANDSHAKE_RACE_GRACE_MS).then(() => undefined)]);

  if (payload) {
    if (payload.ok) {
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
      closePipes();
      await Promise.race([exitPromise, sleep(DUPLICATE_EXIT_WAIT_MS)]);
      return {
        status: "already_running",
        pid: payload.holderPid,
        mode: payload.holderMode,
        logFile,
        lockFile,
      };
    }
    // 仅关闭握手管道，保留 stderr 至子进程退出收尾完成，避免同步写最终诊断信息时遇 EPIPE
    handshake.cancel();
    await Promise.race([exitPromise, sleep(FAILED_START_EXIT_WAIT_MS)]);
    throw new Error(payload.error || `${profile.serviceName} 后台启动失败`);
  }

  const exitInfo: ChildExitInfo =
    race.kind === "exit"
      ? race.exit
      : await Promise.race([exitPromise, sleep(POST_EOF_EXIT_WAIT_MS).then(() => ({ code: null, signal: null }))]);

  throw formatStartExitError(profile, logFile, exitInfo, getStderr());
}

function formatStartExitError(
  profile: DaemonProfile,
  logFile: string,
  exitInfo: ChildExitInfo,
  stderrBuf: string,
): Error {
  if (exitInfo.error) {
    return new Error(`启动后台进程失败：${exitInfo.error.message}`);
  }
  const detail = extractReadableError(stderrBuf);
  const signalPart = exitInfo.signal ? `，信号 ${exitInfo.signal}` : "";
  const reasonPart = detail ? `：${detail}` : `，请查看日志：${logFile}`;
  return new Error(`${profile.serviceName} 后台启动失败（退出码 ${exitInfo.code ?? "null"}${signalPart}）${reasonPart}`);
}

// ─── 守护进程生命周期：看护循环（runSupervisor） ─────────────────────────────

interface SupervisorRuntimeConfig {
  logMaxBytes: number;
  restartDelayMs: number;
  nonRetryable: ReadonlySet<number>;
}

interface WorkerRunOutcome {
  code: number | null;
  signal: NodeJS.Signals | null;
  firstOutputTail: string;
}

/** 内部后台守护循环（持有 flock 锁、按大小轮转日志、仅首轮真实就绪后才启用崩溃自动重启）。 */
export async function runSupervisor(profile: DaemonProfile, opts: RunSupervisorOptions): Promise<void> {
  // 父 CLI 握手后关闭 stderr 读端：忽略断管 EPIPE，防止 supervisor 因意外输出崩溃
  process.stderr.on("error", () => undefined);
  process.stdout.on("error", () => undefined);

  let parentReadyFd = consumeReadyFdEnv(profile.envKeys.readyFd);
  const reportParent = (payload: HandshakePayload): void => {
    if (parentReadyFd === undefined) return;
    const fd = parentReadyFd;
    parentReadyFd = undefined;
    writeHandshakeFd(fd, payload);
  };

  let lockHandle: DaemonLockHandle | undefined;
  let logger: RotatingLogWriter | undefined;
  const stopController = new AbortController();
  // 无父进程握手 fd（直接运行 `--_supervisor`）时无需等待首轮握手，直接启用崩溃重启
  let everReady = parentReadyFd === undefined;

  const appendSupervisorLog = (level: "info" | "warn" | "error", msg: string): void => {
    const record: Record<string, unknown> = { t: new Date().toISOString(), level };
    if (profile.logServiceField) record.service = profile.logServiceField;
    record.msg = msg;
    logger?.write(JSON.stringify(record) + "\n");
  };

  const onStop = (): void => stopController.abort();
  const onHup = (): void => logger?.reopen();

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
    const config = resolveSupervisorConfig(profile, opts);
    logger = new RotatingLogWriter(logFile, opts.dataDir, config.logMaxBytes);

    while (!stopController.signal.aborted) {
      const outcome = await runSupervisedWorkerOnce({
        profile,
        cliFile: opts.cliFile,
        workerArgs: opts.workerArgs ?? [],
        needHandshake: !everReady,
        stopSignal: stopController.signal,
        logger,
        logError: (msg) => appendSupervisorLog("error", msg),
        onReady: (childPid, address) => {
          everReady = true;
          reportParent({
            ok: true,
            pid: process.pid,
            childPid,
            ...(address ? { address } : {}),
          });
        },
      });

      if (stopController.signal.aborted) {
        if (!everReady) reportParent({ ok: false, error: "启动过程中收到停止信号" });
        break;
      }

      if (!everReady) {
        const reason =
          extractReadableError(outcome.firstOutputTail) ||
          `${profile.serviceName} 启动失败（退出码 ${outcome.code ?? "null"}）`;
        reportParent({ ok: false, error: reason });
        process.exitCode = outcome.code !== null && config.nonRetryable.has(outcome.code) ? outcome.code : 1;
        break;
      }

      if (outcome.code !== null && config.nonRetryable.has(outcome.code)) {
        appendSupervisorLog("error", `${profile.logProcessLabel} 以不可重试退出码 ${outcome.code} 退出，停止自动重启`);
        process.exitCode = outcome.code;
        break;
      }

      const exitLabel = outcome.code !== null ? String(outcome.code) : `信号 ${outcome.signal ?? "unknown"}`;
      const delaySec = Math.max(1, Math.round(config.restartDelayMs / 1000));
      appendSupervisorLog("warn", `${profile.logProcessLabel} 退出（${exitLabel}），${delaySec} 秒后重启`);

      await sleep(config.restartDelayMs, stopController.signal);
    }
  } catch (err) {
    reportParent({ ok: false, error: errorMessage(err) });
    process.exitCode = 1;
  } finally {
    process.off("SIGTERM", onStop);
    process.off("SIGINT", onStop);
    process.off("SIGHUP", onHup);
    logger?.close();
    await lockHandle?.release();
  }
}

function readMinNumericEnv(envKey: string, min: number, fallback: number): number {
  const raw = process.env[envKey]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

function resolveSupervisorConfig(profile: DaemonProfile, opts: RunSupervisorOptions): SupervisorRuntimeConfig {
  return {
    logMaxBytes: opts.logMaxBytes ?? readMinNumericEnv(profile.envKeys.logMaxBytes, MIN_LOG_MAX_BYTES, profile.defaults.logMaxBytes),
    restartDelayMs:
      opts.restartDelayMs ?? readMinNumericEnv(profile.envKeys.restartDelay, MIN_RESTART_DELAY_MS, profile.defaults.restartDelayMs),
    nonRetryable: new Set<number>([...(profile.nonRetryableExitCodes ?? []), ...(opts.nonRetryableExitCodes ?? [])]),
  };
}

function buildWorkerEnv(profile: DaemonProfile, needHandshake: boolean): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv[profile.envKeys.lock];
  delete childEnv[profile.envKeys.log];
  delete childEnv[profile.envKeys.logMaxBytes];
  delete childEnv[profile.envKeys.restartDelay];
  if (needHandshake) childEnv[profile.envKeys.readyFd] = String(HANDSHAKE_FD);
  else delete childEnv[profile.envKeys.readyFd];
  return childEnv;
}

async function runSupervisedWorkerOnce(params: {
  profile: DaemonProfile;
  cliFile: string;
  workerArgs: string[];
  needHandshake: boolean;
  stopSignal: AbortSignal;
  logger: RotatingLogWriter;
  logError: (msg: string) => void;
  onReady: (childPid: number | undefined, address: string | undefined) => void;
}): Promise<WorkerRunOutcome> {
  const { profile, cliFile, workerArgs, needHandshake, stopSignal, logger, logError, onReady } = params;
  const child = getRunner(profile).spawnHost(
    process.execPath,
    [...(profile.nodeArgs ?? DEFAULT_DAEMON_NODE_ARGS), cliFile, "run", "-v", "--_supervised", ...workerArgs],
    {
      stdio: needHandshake ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
      env: buildWorkerEnv(profile, needHandshake),
    },
  );
  child.stdin?.on("error", () => undefined);

  const terminateWorker = (): void => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill("SIGTERM");
    } catch {
      // worker 可能已退出
    }
    try {
      child.stdin?.end();
    } catch {
      // 管道可能已关闭
    }
  };
  if (stopSignal.aborted) terminateWorker();
  else stopSignal.addEventListener("abort", terminateWorker, { once: true });

  let workerReady = !needHandshake;
  let firstOutputTail = "";
  const captureOutput = (chunk: Buffer): void => {
    logger.write(chunk);
    if (!workerReady) {
      firstOutputTail += chunk.toString("utf8");
      if (firstOutputTail.length > MAX_FIRST_ERROR_TAIL) {
        firstOutputTail = firstOutputTail.slice(-MAX_FIRST_ERROR_TAIL);
      }
    }
  };
  child.stdout?.on("data", captureOutput);
  child.stderr?.on("data", captureOutput);

  let workerHandshake: HandshakeReader | undefined;
  if (needHandshake && child.stdio[HANDSHAKE_FD]) {
    workerHandshake = readHandshakeLine(child.stdio[HANDSHAKE_FD] as Readable);
    void workerHandshake.promise.then((data) => {
      if (!data?.ok) return;
      workerReady = true;
      onReady(child.pid, data.address);
    });
  }

  const exitResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("error", (err) => {
      logError(`拉起 ${profile.logProcessLabel} 失败：${err.message}`);
      resolve({ code: 1, signal: null });
    });
    child.once("close", (code, signal) => resolve({ code, signal }));
  });

  stopSignal.removeEventListener("abort", terminateWorker);
  workerHandshake?.cancel();
  return { ...exitResult, firstOutputTail };
}

// ─── 守护进程生命周期：停止（stopDaemon） ────────────────────────────────────

interface StopTarget {
  pid: number;
  isGroupLeader: boolean;
}

/** 优雅停止后台常驻进程（拒绝误停 systemd/容器/前台实例，精确校验 argv，支持强杀前后扩展钩子）。 */
export async function stopDaemon(profile: DaemonProfile, opts: StopDaemonOptions): Promise<StopDaemonResult> {
  const env = opts.env ?? process.env;
  const { lockFile } = resolveDaemonPaths(profile, opts.dataDir, env);

  if (!isDaemonLockHeld(profile, lockFile, env)) {
    return { status: "not_running", lockFile };
  }

  const target = resolveStopTarget(profile, lockFile, opts.cliFile);
  sendSignal(target.pid, "SIGTERM", `向进程 ${target.pid} 发送 SIGTERM 失败`);

  const gracefulTimeoutMs = opts.gracefulTimeoutMs ?? profile.defaults.stopTimeoutMs;
  const outcome = await waitForGracefulStop(profile, lockFile, target.pid, gracefulTimeoutMs, env);
  if (outcome === "stopped") {
    return { status: "stopped", pid: target.pid, forced: false, lockFile };
  }

  return forceKillDaemon(profile, opts, lockFile, target, env);
}

/** 校验锁持有者是否允许被 `stopDaemon` 终止，并确认命令行身份吻合。 */
function resolveStopTarget(profile: DaemonProfile, lockFile: string, cliFile?: string): StopTarget {
  const info = readDaemonLockInfo(lockFile);
  if (info.mode === "container") {
    const pidPart = info.pid ? `（PID ${info.pid}）` : "";
    throw new Error(`当前 ${profile.serviceName} 作为容器主进程运行${pidPart}，请通过容器命令停止`);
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

  if (!isExpectedDaemonProcess(pid, profile, cliFile)) {
    const actual = describeProcessCommand(pid);
    const actualPart = actual ? `（实际命令：${actual}）` : "";
    throw new Error(
      `拒绝终止 PID ${pid}：目标进程命令行与 ${profile.serviceName} 不匹配${actualPart}，请手动核查（锁文件：${lockFile}）`,
    );
  }

  return {
    pid,
    isGroupLeader: getDaemonProcessGroupId(pid) === pid,
  };
}

/** 轮询等待目标进程退出并释放锁；若期间被新实例接管锁则提前报错。 */
async function waitForGracefulStop(
  profile: DaemonProfile,
  lockFile: string,
  pid: number,
  gracefulTimeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<"stopped" | "still_alive"> {
  const deadline = Date.now() + gracefulTimeoutMs;
  while (Date.now() < deadline) {
    const alive = isDaemonPidAlive(pid);
    const held = isDaemonLockHeld(profile, lockFile, env);
    if (!held && !alive) return "stopped";

    if (!alive && held) {
      const holderPid = readDaemonLockPid(lockFile);
      if (holderPid && holderPid !== pid && isDaemonPidAlive(holderPid)) {
        throw new Error(`原进程 ${pid} 已退出，但锁 ${lockFile} 已被新进程（PID ${holderPid}）接管，请重新确认后再停止`);
      }
    }
    await sleep(STOP_POLL_INTERVAL_MS);
  }

  // 超时边界再检查一次（含 gracefulTimeoutMs === 0 或在最后一次休眠期间退出）
  if (!isDaemonPidAlive(pid)) {
    if (!isDaemonLockHeld(profile, lockFile, env)) return "stopped";
    const holderPid = readDaemonLockPid(lockFile);
    const holderPart = holderPid && holderPid !== pid ? `（当前持有者 PID ${holderPid}）` : "";
    throw new Error(`原进程 ${pid} 已退出，但锁 ${lockFile} 仍被占用${holderPart}，请手动排查`);
  }
  return "still_alive";
}

/** 优雅超时后的强杀流程：复核身份防 PID 复用 → 执行强杀钩子 → SIGKILL 进程组或进程树 → 确认锁释放。 */
async function forceKillDaemon(
  profile: DaemonProfile,
  opts: StopDaemonOptions,
  lockFile: string,
  target: StopTarget,
  env: NodeJS.ProcessEnv,
): Promise<StopDaemonResult> {
  const { pid, isGroupLeader } = target;
  if (!isExpectedDaemonProcess(pid, profile, opts.cliFile)) {
    const actual = describeProcessCommand(pid);
    const actualPart = actual ? `（实际命令：${actual}）` : "";
    throw new Error(
      `拒绝强制终止 PID ${pid}：复核目标进程身份失败，可能已发生 PID 复用${actualPart}（锁文件：${lockFile}）`,
    );
  }

  const childWorkers = findExpectedChildPids(pid, profile, opts.cliFile);
  const afterForceKill = opts.prepareForceKill?.({ pid, childWorkers, dataDir: opts.dataDir });

  if (isGroupLeader && getDaemonProcessGroupId(pid) === pid) {
    sendSignal(-pid, "SIGKILL", `强制终止进程 ${pid} 失败`);
  } else {
    sendSignal(pid, "SIGKILL", `强制终止进程 ${pid} 失败`);
    for (const childPid of childWorkers) {
      sendSignal(childPid, "SIGKILL", `强制终止进程 ${childPid} 失败`);
    }
  }

  if (afterForceKill) {
    await afterForceKill();
  }

  const forceDeadline = Date.now() + FORCE_KILL_WAIT_MS;
  while (Date.now() < forceDeadline) {
    if (!isDaemonLockHeld(profile, lockFile, env) && !isDaemonPidAlive(pid)) {
      return { status: "stopped", pid, forced: true, lockFile };
    }
    await sleep(STOP_POLL_INTERVAL_MS);
  }

  const lockState = isDaemonLockHeld(profile, lockFile, env) ? "占用" : "已释放";
  throw new Error(
    `进程 ${pid} 在超时与强制终止后仍未彻底结束（锁状态=${lockState}，进程存活=${isDaemonPidAlive(pid)}，锁文件：${lockFile}）`,
  );
}
