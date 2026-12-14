import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { DAEMON_CLI_EXIT, runDaemonService, type DaemonRunContext } from "./cli.ts";
import {
  detectManagedForegroundMode,
  getDaemonProcessGroupId,
  isDaemonLockHeld,
  isDaemonPidAlive,
  readDaemonLockInfo,
  resolveDaemonPaths,
  runSupervisor,
  startDaemon,
  stopDaemon,
  type DaemonMode,
} from "./core.ts";
import {
  DAEMON_PROFILE_DEFAULTS,
  defineDaemonProfile,
  findPackageRoot,
  type DefinedDaemonProfile,
} from "./profile.ts";

/*
 * 独立 CLI：不写任何代码，把任意命令作为单实例后台常驻服务运行（包的 `bin`，见 `bin.ts`）。
 *
 *   daemon-core run <name> [选项] -- <command> [args…]   后台常驻（`-v` 前台）
 *   daemon-core stop <name>
 *   daemon-core status <name> [--json]
 *   daemon-core list [--json]
 *
 * 只在内核公开 API 之上组装：supervisor / 单实例锁 / 日志轮转 / 进程身份核验全部沿用 `core.ts`，
 * worker 形态沿用 `cli.ts` 的 `runDaemonService`；这里新增的只有“托管一条外部命令”
 * （进程结构：supervisor → 托管进程 → 命令）：
 *   - 命令运行在独立会话 / 进程组里。停止时对整个进程组发 SIGTERM，等进程组清空，超过 `stop-timeout` 改发 SIGKILL；
 *     命令自行退出时立即清扫它遗留在组里的后代——`sh -c`、`npm start` 这类不转发信号的包装也能被完整、优雅地停掉；
 *   - 命令存活满 `ready-after` 即视为就绪（后台 `run` 此时才报告启动成功，崩溃自动重启也只在首次就绪后启用）；
 *   - 后台形态下命令的输出先到托管进程、再转给 supervisor 写日志：supervisor 的日志管道只有托管进程持有，
 *     所以无论命令的后代怎样占着输出，托管进程一退出 supervisor 就能察觉并重启；
 *   - 托管进程把命令的 PID + 启动时间 + boot id 写进 `<dataDir>/command.json`。托管进程若被 SIGKILL（来不及清理），
 *     下一次拉起命令前、以及 `stop` 结束后，都会按这份记录终止仍然存活的同一个进程。三项身份有任何一项对不上
 *     （PID 已被复用、机器重启过）或读不到 `/proc` 时一律不动（fail-closed）；组长已退出后残留的同组后代同样不动。
 */

// ─── 常量、用法文本与基础辅助 ─────────────────────────────────────────────────

const CLI_NAME = "daemon-core";
const HOME_ENV = "DAEMON_CORE_HOME";
const ENV_PREFIX = "DAEMON_CORE";
const RECORD_FILE = "command.json";

const DEFAULT_READY_AFTER_MS = 1_000;
const DEFAULT_STOP_TIMEOUT_MS = 10_000;
/** `stop` 在托管进程自己的 `stop-timeout` 之外多等的余量：让“托管进程强杀命令后自行退出”先于“stop 强杀 supervisor” */
const STOP_MARGIN_MS = 5_000;
/** 后台 `run` 等待就绪的上限在 `ready-after` 之外留出的余量 */
const START_MARGIN_MS = 5_000;
const MIN_RESTART_DELAY_MS = 50;
/** `setTimeout` 的上限 */
const MAX_DURATION_MS = 2 ** 31 - 1;
/** SIGKILL 之后等待进程真正消失的上限 */
const KILL_WAIT_MS = 3_000;
const POLL_MS = 50;
/** 等进程组清空时，隔多久按 `/proc` 细查一次“是否只剩僵尸” */
const ZOMBIE_SCAN_MS = 250;
/** 命令退出后等它的输出收尾的上限（脱离进程组的后代可能一直占着管道，不能无限等） */
const OUTPUT_DRAIN_MS = 1_000;
const SIGNAL_EXIT_OFFSET = 128;
const SERVICE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const USAGE = [
  `用法：${CLI_NAME} <命令> [选项]`,
  "",
  "把任意命令作为单实例后台常驻服务运行（崩溃自动重启、日志轮转、优雅停止）。",
  "",
  "命令：",
  "  run <name> [选项] -- <command> [args…]   后台常驻启动（日志写入 <数据目录>/logs/daemon.log）",
  "  stop <name>                               停止（SIGTERM 等待优雅退出，超时强制终止）",
  "  status <name> [--json]                    查看状态（退出码 0 运行中，3 未运行）",
  "  list [--json]                             列出默认位置下的全部服务",
  "  --version                                 打印版本",
  "",
  "run 选项：",
  "  -v, --foreground       前台运行（systemd / 容器内会自动前台）",
  `  --ready-after <ms>     命令存活满该时长即视为启动成功（默认 ${DEFAULT_READY_AFTER_MS}）`,
  `  --restart-delay <ms>   崩溃后重启间隔（默认 ${DAEMON_PROFILE_DEFAULTS.restartDelayMs}）；命令以 78 退出则不再重启`,
  `  --stop-timeout <ms>    停止时 SIGTERM 后等待多久再 SIGKILL 命令进程组（默认 ${DEFAULT_STOP_TIMEOUT_MS}）`,
  "",
  "run / stop / status 通用选项：",
  `  --data-dir <dir>       服务数据目录（锁、日志），默认 $${HOME_ENV}/<name>（未设置时为 ~/.daemon-core/<name>）`,
].join("\n");

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errnoCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("code" in err)) return undefined;
  const { code } = err as NodeJS.ErrnoException;
  return typeof code === "string" ? code : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─── 命令行解析（parseStandaloneArgs） ────────────────────────────────────────

type StandaloneCommand = "run" | "stop" | "status" | "list" | "help" | "version";
type ActionCommand = Exclude<StandaloneCommand, "help" | "version">;

export interface StandaloneArgs {
  command: StandaloneCommand;
  name?: string;
  dataDir?: string;
  foreground: boolean;
  json: boolean;
  /** 内部：当前进程是 supervisor */
  supervisor: boolean;
  /** 内部：当前进程是 supervisor 拉起的托管进程 */
  supervised: boolean;
  readyAfterMs?: number;
  restartDelayMs?: number;
  stopTimeoutMs?: number;
  /** `--` 之后要托管的命令（原样） */
  exec: string[];
}

class UsageError extends Error {}

type OptionSpec =
  | { kind: "flag"; apply: (args: StandaloneArgs) => void }
  | { kind: "value"; apply: (args: StandaloneArgs, value: string, flag: string) => void };

/** 单一选项定义表：每个选项的形态（布尔/带值）与解析逻辑集中在一处，并由类型系统约束各命令的允许列表。 */
const OPTION_SPECS = {
  "-v": {
    kind: "flag",
    apply: (args) => {
      args.foreground = true;
    },
  },
  "--foreground": {
    kind: "flag",
    apply: (args) => {
      args.foreground = true;
    },
  },
  "--json": {
    kind: "flag",
    apply: (args) => {
      args.json = true;
    },
  },
  "--_supervisor": {
    kind: "flag",
    apply: (args) => {
      args.supervisor = true;
    },
  },
  "--_supervised": {
    kind: "flag",
    apply: (args) => {
      args.supervised = true;
    },
  },
  "--data-dir": {
    kind: "value",
    apply: (args, value) => {
      args.dataDir = value;
    },
  },
  "--ready-after": {
    kind: "value",
    apply: (args, value, flag) => {
      args.readyAfterMs = parseDuration(flag, value, 0);
    },
  },
  "--restart-delay": {
    kind: "value",
    apply: (args, value, flag) => {
      args.restartDelayMs = parseDuration(flag, value, MIN_RESTART_DELAY_MS);
    },
  },
  "--stop-timeout": {
    kind: "value",
    apply: (args, value, flag) => {
      args.stopTimeoutMs = parseDuration(flag, value, 0);
    },
  },
} satisfies Record<string, OptionSpec>;

type OptionFlag = keyof typeof OPTION_SPECS;

const COMMON_OPTIONS: readonly OptionFlag[] = ["--data-dir"];
const OPTIONS_BY_COMMAND: Record<ActionCommand, ReadonlySet<OptionFlag>> = {
  run: new Set<OptionFlag>([
    ...COMMON_OPTIONS,
    "-v",
    "--foreground",
    "--ready-after",
    "--restart-delay",
    "--stop-timeout",
    "--_supervisor",
    "--_supervised",
  ]),
  stop: new Set<OptionFlag>(COMMON_OPTIONS),
  status: new Set<OptionFlag>([...COMMON_OPTIONS, "--json"]),
  list: new Set<OptionFlag>(["--json"]),
};

/** 解析独立 CLI 的命令行；用法错误抛出带说明的错误。选项只在 `--` 之前解析，之后的内容原样作为要托管的命令。 */
export function parseStandaloneArgs(argv: readonly string[]): StandaloneArgs {
  const args: StandaloneArgs = {
    command: "help",
    foreground: false,
    json: false,
    supervisor: false,
    supervised: false,
    exec: [],
  };
  const [first, ...rest] = argv;
  if (first === undefined) throw new UsageError("缺少命令");
  if (first === "help" || first === "-h" || first === "--help") return args;
  if (first === "--version" || first === "-V") return { ...args, command: "version" };
  if (first.startsWith("-")) throw new UsageError(`命令必须写在最前：${CLI_NAME} <run|stop|status|list> …（收到 ${first}）`);
  if (!isActionCommand(first)) throw new UsageError(`未知命令：${first}`);

  args.command = first;
  const allowed = OPTIONS_BY_COMMAND[first];
  const positionals: string[] = [];
  let hasSeparator = false;

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--") {
      hasSeparator = true;
      args.exec = rest.slice(i + 1);
      break;
    }
    if (arg === "-h" || arg === "--help") return { ...args, command: "help" };
    if (!arg.startsWith("-")) {
      positionals.push(arg);
      continue;
    }

    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const hasInlineValue = eq > 0;
    const flag = hasInlineValue ? arg.slice(0, eq) : arg;
    if (!isAllowedOption(flag, allowed)) throw new UsageError(`${first} 不支持选项 ${flag}`);

    const spec = OPTION_SPECS[flag];
    if (spec.kind === "value") {
      // `--opt=value` 的取值不设限；分开写时，紧跟的另一个选项（或 `--`）不算取值
      const value = hasInlineValue ? arg.slice(eq + 1) : rest[i + 1];
      if (value === undefined || value === "" || (!hasInlineValue && value.startsWith("-"))) {
        throw new UsageError(`${flag} 缺少取值`);
      }
      if (!hasInlineValue) i++;
      spec.apply(args, value, flag);
    } else {
      if (hasInlineValue) throw new UsageError(`${flag} 不接受取值`);
      spec.apply(args);
    }
  }

  validateParsedArgs(first, args, positionals, hasSeparator);
  return args;
}

function isActionCommand(cmd: string): cmd is ActionCommand {
  return cmd === "run" || cmd === "stop" || cmd === "status" || cmd === "list";
}

function isAllowedOption(flag: string, allowed: ReadonlySet<OptionFlag>): flag is OptionFlag {
  return allowed.has(flag as OptionFlag);
}

function parseDuration(flag: string, raw: string, min: number): number {
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < min || value > MAX_DURATION_MS) {
    throw new UsageError(`${flag} 需要 ${min} 到 ${MAX_DURATION_MS} 之间的毫秒整数（收到 ${raw}）`);
  }
  return value;
}

function validateParsedArgs(
  command: ActionCommand,
  args: StandaloneArgs,
  positionals: string[],
  hasSeparator: boolean,
): void {
  if (command === "list") {
    if (positionals.length > 0) throw new UsageError(`多余的参数：${positionals[0]}`);
  } else {
    const [name, extra] = positionals;
    if (name === undefined) throw new UsageError(`缺少服务名：${CLI_NAME} ${command} <name>`);
    if (extra !== undefined) {
      throw new UsageError(
        command === "run" ? `多余的参数：${extra}（要托管的命令请写在 -- 之后）` : `多余的参数：${extra}`,
      );
    }
    if (!SERVICE_NAME_RE.test(name)) {
      throw new UsageError(`服务名不合法（${JSON.stringify(name)}）：需字母数字开头，仅含字母数字 . _ -，最长 64`);
    }
    args.name = name;
  }

  if (command === "run") {
    if (args.exec.length === 0) {
      throw new UsageError(`缺少要托管的命令：${CLI_NAME} run <name> [选项] -- <command> [args…]`);
    }
  } else if (hasSeparator) {
    throw new UsageError(`${command} 不接受 -- 之后的命令`);
  }
}

// ─── 命令实例记录（command.json） ─────────────────────────────────────────────

/** 托管进程写下的命令实例记录：只由持锁一侧（托管进程）写入与删除，`stop` / `status` 只读。 */
interface CommandRecord {
  pid: number;
  /** `/proc/<pid>/stat` 的 `starttime`（自开机起的时钟滴答）；读不到（非 Linux）时为 `null` */
  startTime: string | null;
  /** `/proc/sys/kernel/random/boot_id`：`starttime` 只在同一次开机内可比；读不到时为 `null` */
  bootId: string | null;
  command: string[];
  stopTimeoutMs: number;
  startedAt: string;
}

function recordPath(dataDir: string): string {
  return path.join(dataDir, RECORD_FILE);
}

function isValidCommandRecord(value: unknown): value is CommandRecord {
  if (typeof value !== "object" || value === null) return false;
  const raw = value as Record<string, unknown>;
  return (
    typeof raw.pid === "number" &&
    Number.isSafeInteger(raw.pid) &&
    raw.pid > 1 &&
    (raw.startTime === null || typeof raw.startTime === "string") &&
    (raw.bootId === null || typeof raw.bootId === "string") &&
    Array.isArray(raw.command) &&
    raw.command.every((arg) => typeof arg === "string") &&
    typeof raw.stopTimeoutMs === "number" &&
    Number.isSafeInteger(raw.stopTimeoutMs) &&
    raw.stopTimeoutMs >= 0 &&
    raw.stopTimeoutMs <= MAX_DURATION_MS
  );
}

function readCommandRecord(dataDir: string): CommandRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(recordPath(dataDir), "utf8"));
    return isValidCommandRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function writeCommandRecord(dataDir: string, record: CommandRecord): void {
  const file = recordPath(dataDir);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** 只删除仍是 `own` 的记录：锁已易主时（supervisor 被 SIGKILL 后新实例已启动）不碰新实例写下的记录。 */
function removeCommandRecord(dataDir: string, own: CommandRecord): void {
  const current = readCommandRecord(dataDir);
  if (!current || current.pid !== own.pid || current.startTime !== own.startTime || current.bootId !== own.bootId) {
    return;
  }
  try {
    fs.unlinkSync(recordPath(dataDir));
  } catch {
    // 已被移除即可
  }
}

// ─── Linux `/proc` 与进程组清理 ───────────────────────────────────────────────

// `/proc/<pid>/stat` 在进程名 `(...)` 之后的空白分隔字段下标（0-based）
const PROC_STAT_STATE_IDX = 0;
const PROC_STAT_PGRP_IDX = 2;
const PROC_STAT_START_TIME_IDX = 19;
const DEAD_PROC_STATES = new Set(["Z", "X", "x"]);

interface ProcStat {
  /** 第 3 项：进程状态（`Z` / `X` 为已结束、等待回收） */
  state: string;
  /** 第 5 项：进程组 ID */
  pgrp: number;
  /** 第 22 项 `starttime`：同一次开机内，与 PID 一起唯一标识一个进程实例 */
  startTime: string;
}

function readProcStat(pid: number): ProcStat | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeIdx = stat.lastIndexOf(")");
    if (closeIdx < 0) return undefined;
    const fields = stat.slice(closeIdx + 2).trim().split(/\s+/);
    const state = fields[PROC_STAT_STATE_IDX];
    const pgrp = Number(fields[PROC_STAT_PGRP_IDX]);
    const startTime = fields[PROC_STAT_START_TIME_IDX];
    if (!state || !Number.isSafeInteger(pgrp) || startTime === undefined || !/^\d+$/.test(startTime)) {
      return undefined;
    }
    return { state, pgrp, startTime };
  } catch {
    return undefined;
  }
}

function readBootId(): string | undefined {
  try {
    return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

/** 进程组是否还存在（`kill(-pgid, 0)`；只剩僵尸成员时同样为真）。 */
function groupExists(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return errnoCode(err) === "EPERM";
  }
}

/**
 * 按 `/proc` 判断进程组里是否只剩僵尸成员。孤儿没人回收时（容器里 PID 1 不是 init，或 daemon-core 自己就是 PID 1）
 * 这会一直持续，而它们早已结束，不该再占用 `stop-timeout`。读不到 `/proc` 或一个成员都没看到时返回 `false`（按“仍有成员”处理）。
 */
function groupHasOnlyZombies(pgid: number): boolean {
  let entries: string[];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return false;
  }
  let zombies = 0;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const stat = readProcStat(Number(entry));
    if (!stat || stat.pgrp !== pgid) continue;
    if (!DEAD_PROC_STATES.has(stat.state)) return false;
    zombies++;
  }
  return zombies > 0;
}

/** 等进程组清空（或只剩僵尸）；到 `deadline` 仍有成员则返回 `false`。 */
async function waitGroupEmpty(pgid: number, deadline: number): Promise<boolean> {
  let nextScan = 0;
  while (groupExists(pgid)) {
    const now = Date.now();
    if (now >= nextScan) {
      if (groupHasOnlyZombies(pgid)) return true;
      nextScan = now + ZOMBIE_SCAN_MS;
    }
    if (now >= deadline) return false;
    await sleep(POLL_MS);
  }
  return true;
}

/**
 * 记录里的命令是否仍是同一个存活进程：同一次开机（boot id）、同一个 PID、同一个启动时间，且仍是进程组组长
 * （命令以 `detached` 启动，必为组长）。任何一项无法核验或对不上都视为否——之后不会对它发任何信号。
 */
function isRecordedCommandAlive(record: CommandRecord): boolean {
  return (
    record.startTime !== null &&
    record.bootId !== null &&
    readBootId() === record.bootId &&
    isDaemonPidAlive(record.pid) &&
    readProcStat(record.pid)?.startTime === record.startTime &&
    getDaemonProcessGroupId(record.pid) === record.pid
  );
}

/**
 * 终止记录里遗留的命令进程组，流程与托管进程自己的停止一致：SIGTERM，等进程组清空，超过它的 `stop-timeout` 改发 SIGKILL。
 * 只有组长通过身份核验才会开始；此后连续观察这个进程组——组存在期间它的 PGID 不会被复用，所以组长退出后仍可以
 * 继续等待、强杀它的同组后代。组长的 PID 上若换成了别的进程（PID 复用），立即收手。
 * 返回是否确有存活的遗留实例；无权发信号或杀不掉时抛错（调用方据此拒绝继续，绝不在旧实例还活着时拉起新的）。
 */
async function terminateRecordedCommand(record: CommandRecord): Promise<boolean> {
  if (!isRecordedCommandAlive(record)) return false;
  const { pid } = record;
  const send = (sig: NodeJS.Signals): void => {
    try {
      process.kill(-pid, sig);
    } catch (err) {
      if (errnoCode(err) !== "ESRCH") {
        throw new Error(`无法向遗留的命令进程组（PID ${pid}）发送 ${sig}：${errorMessage(err)}`);
      }
    }
  };

  send("SIGTERM");
  if (await waitGroupEmpty(pid, Date.now() + record.stopTimeoutMs)) return true;

  // 组长还在则必须仍是记录里的那个进程；组长已退出则是它留下的同组后代
  if (isDaemonPidAlive(pid) && !isRecordedCommandAlive(record)) return true;
  send("SIGKILL");
  if (!(await waitGroupEmpty(pid, Date.now() + KILL_WAIT_MS))) {
    throw new Error(`遗留的命令进程组（PID ${pid}）无法终止`);
  }
  return true;
}

/** 拉起新命令前：上一个托管进程若没来得及清理（被 SIGKILL），先终止它留下的命令进程组，确认清空后才继续。 */
async function reapStaleCommand(dataDir: string): Promise<void> {
  const stale = readCommandRecord(dataDir);
  if (!stale) return;
  await terminateRecordedCommand(stale);
  removeCommandRecord(dataDir, stale);
}

// ─── 输出中继与外部命令托管（runServiceCommand） ──────────────────────────────

export interface ServiceCommandOptions {
  /** 要托管的命令及其参数（不经 shell） */
  command: readonly string[];
  /** 命令存活满该时长即报告就绪 */
  readyAfterMs: number;
  /** 停止时 SIGTERM 后等待多久再 SIGKILL 命令进程组 */
  stopTimeoutMs: number;
  /** 命令的环境变量，默认 `process.env` */
  env?: NodeJS.ProcessEnv;
}

interface CommandExitResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

interface ProcessGroupController {
  requestStop(): void;
  isStopRequested(): boolean;
  finishAfterExit(): Promise<void>;
}

/**
 * 托管一条外部命令直到它退出（{@link runDaemonService} 的服务主体）。返回值即托管进程的退出码：
 * 被要求停止时为 0，否则为命令自身的退出码（被信号杀死时为 `128 + 信号值`）；命令无法启动时抛错。
 */
export async function runServiceCommand(ctx: DaemonRunContext, opts: ServiceCommandOptions): Promise<number> {
  const [file, ...args] = opts.command;
  if (file === undefined) throw new Error("缺少要托管的命令");
  const supervised = ctx.mode === "supervisor";

  // 1. 先清理上一任托管进程被 SIGKILL 时可能遗留的命令实例；后台期间忽略 SIGHUP（给 supervisor 重开日志用）
  const ignoreHangup = (): void => undefined;
  if (supervised) process.on("SIGHUP", ignoreHangup);
  try {
    await reapStaleCommand(ctx.dataDir);
  } finally {
    process.off("SIGHUP", ignoreHangup);
  }
  if (ctx.signal.aborted) return DAEMON_CLI_EXIT.OK;

  // 2. 在独立会话 / 进程组中启动命令；后台经管道中继输出，避免日志管道泄漏给后代进程
  const output = supervised ? "pipe" : "inherit";
  const child = spawn(file, args, {
    stdio: ["ignore", output, output],
    detached: true,
    env: opts.env ?? process.env,
  });
  const exited = new Promise<CommandExitResult>((resolve) => {
    child.once("error", (error) => resolve({ code: null, signal: null, error }));
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const outputClosed = new Promise<void>((resolve) => {
    child.once("error", () => resolve());
    child.once("close", () => resolve());
  });
  const stopRelay = supervised ? relayOutput(child) : undefined;

  // 3. 绑定进程组停机控制器、身份记录与就绪计时器
  const group = createProcessGroupController(child.pid, opts.stopTimeoutMs);
  let readyTimer: NodeJS.Timeout | undefined;
  const requestStop = (): void => {
    clearTimeout(readyTimer);
    group.requestStop();
  };
  // 前台：终端关闭（SIGHUP）默认会直接杀死托管进程、来不及清理，按停止处理；后台继续忽略
  const onHangup = supervised ? ignoreHangup : requestStop;
  process.on("SIGHUP", onHangup);
  ctx.signal.addEventListener("abort", requestStop, { once: true });

  const ownRecord = child.pid !== undefined ? tryWriteCommandRecord(ctx.dataDir, child.pid, opts) : undefined;
  if (child.pid !== undefined) {
    readyTimer = setTimeout(() => ctx.ready(), opts.readyAfterMs);
  }

  // 4. 等待命令退出并清扫同组残留后代、收尾日志中继、移除本实例记录
  const result = await exited;
  clearTimeout(readyTimer);
  await group.finishAfterExit();

  process.off("SIGHUP", onHangup);
  ctx.signal.removeEventListener("abort", requestStop);
  if (stopRelay) {
    await Promise.race([outputClosed, sleep(OUTPUT_DRAIN_MS)]);
    await stopRelay();
  }
  if (ownRecord) removeCommandRecord(ctx.dataDir, ownRecord);

  if (result.error) throw new Error(`无法启动命令 ${file}：${result.error.message}`);
  return computeCommandExitCode(result, group.isStopRequested());
}

/** 封装命令进程组的停机信号、超时强杀与异常退出兜底（托管进程任何方式退出都带走命令进程组）。 */
function createProcessGroupController(pid: number | undefined, stopTimeoutMs: number): ProcessGroupController {
  let warned = false;
  let stopRequested = false;
  let killDeadline = 0;
  let killTimer: NodeJS.Timeout | undefined;

  const signalGroup = (sig: NodeJS.Signals): void => {
    if (pid === undefined) return;
    try {
      process.kill(-pid, sig);
    } catch (err) {
      // ESRCH：进程组已不存在。其余（如命令提权后的 EPERM）说明我们管不了它，留下痕迹
      if (errnoCode(err) !== "ESRCH" && !warned) {
        warned = true;
        console.error(`警告：无法向命令进程组（PID ${pid}）发送 ${sig}：${errorMessage(err)}`);
      }
    }
  };

  // 托管进程以任何方式退出（含第二次信号的强制退出、未捕获异常）都带走命令进程组：绝不出现“锁已释放但命令仍在运行”
  const onProcessExit = (): void => signalGroup("SIGKILL");
  if (pid !== undefined) process.on("exit", onProcessExit);

  return {
    requestStop(): void {
      if (stopRequested) return;
      stopRequested = true;
      signalGroup("SIGTERM");
      killDeadline = Date.now() + stopTimeoutMs;
      killTimer = setTimeout(() => signalGroup("SIGKILL"), stopTimeoutMs);
    },
    isStopRequested(): boolean {
      return stopRequested;
    },
    async finishAfterExit(): Promise<void> {
      // 组长已退出，但同组的其他进程（`sh -c` 包装后面真正的服务）可能还在优雅关闭：等进程组清空，最迟到 stop-timeout
      if (stopRequested && pid !== undefined) await waitGroupEmpty(pid, killDeadline);
      clearTimeout(killTimer);
      // 命令自行退出：立即清扫它遗留在进程组里的后代；被要求停止：到这里要么已清空，要么已超时
      if (pid !== undefined && groupExists(pid)) signalGroup("SIGKILL");
      if (pid !== undefined) process.off("exit", onProcessExit);
    },
  };
}

/** 等 `stream` 把已排队的数据交给内核（进程随后会直接退出）；断管或超时都不阻塞。 */
function flushStream(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise((resolve) => {
    if (stream.destroyed || stream.writableEnded) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, OUTPUT_DRAIN_MS);
    stream.write("", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** 把命令的 stdout / stderr 转给托管进程自己的输出（即 supervisor 的日志管道）；返回收尾函数。 */
function relayOutput(child: ChildProcess): () => Promise<void> {
  const pairs: Array<[Readable, NodeJS.WriteStream]> = [];
  if (child.stdout) pairs.push([child.stdout, process.stdout]);
  if (child.stderr) pairs.push([child.stderr, process.stderr]);

  const detach = pairs.map(([from, to]) => {
    // supervisor 已不在（断管）时丢弃输出而不是让托管进程崩溃：停止流程由父进程死亡监听触发
    const onError = (): void => {
      from.resume();
    };
    to.on("error", onError);
    from.on("error", () => undefined);
    from.pipe(to, { end: false });
    return (): void => {
      to.off("error", onError);
    };
  });

  return async () => {
    for (const [from, to] of pairs) {
      from.unpipe(to);
      from.destroy();
    }
    await Promise.all(pairs.map(([, to]) => flushStream(to)));
    for (const off of detach) off();
  };
}

function tryWriteCommandRecord(
  dataDir: string,
  pid: number,
  opts: ServiceCommandOptions,
): CommandRecord | undefined {
  const record: CommandRecord = {
    pid,
    startTime: readProcStat(pid)?.startTime ?? null,
    bootId: readBootId() ?? null,
    command: [...opts.command],
    stopTimeoutMs: opts.stopTimeoutMs,
    startedAt: new Date().toISOString(),
  };
  try {
    writeCommandRecord(dataDir, record);
    return record;
  } catch (err) {
    // 记录只是托管进程被 SIGKILL 时的保险，写不进去不影响服务本身
    console.error(`警告：无法写入命令记录 ${recordPath(dataDir)}：${errorMessage(err)}`);
    return undefined;
  }
}

function computeCommandExitCode(result: CommandExitResult, stopRequested: boolean): number {
  if (stopRequested) return DAEMON_CLI_EXIT.OK;
  if (result.code !== null) return result.code;
  const signalNumber = result.signal ? (os.constants.signals[result.signal] ?? 0) : 0;
  return SIGNAL_EXIT_OFFSET + signalNumber;
}

// ─── 独立 CLI 命令分派（runStandaloneCli） ────────────────────────────────────

export interface StandaloneCliOptions {
  /**
   * 本 CLI 的入口文件（`bin.ts` / `dist/bin.js` 的绝对路径）：supervisor 与托管进程以它重新拉起，
   * 也是 `stop` 核验进程身份的依据（入口路径 + 所在包的 `package.json` `name`）。
   */
  entryFile: string;
  /** 默认 `process.argv.slice(2)` */
  argv?: readonly string[];
  /** 用于读取 `DAEMON_CORE_HOME`，默认 `process.env` */
  env?: NodeJS.ProcessEnv;
  /** 输出（便于测试），默认 `console.log` / `console.error` */
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

interface Service {
  name: string;
  dataDir: string;
  profile: DefinedDaemonProfile;
}

interface ServiceStatus {
  name: string;
  running: boolean;
  /** 持锁进程：后台时是 supervisor，前台时是托管进程 */
  pid: number | null;
  mode: DaemonMode | null;
  /** 正在被托管的命令；未运行或记录缺失时为 `null` */
  command: string[] | null;
  commandPid: number | null;
  dataDir: string;
  lockFile: string;
  logFile: string;
}

type LineWriter = (line: string) => void;

/** 运行独立 CLI，返回进程退出码（退出码约定同 {@link DAEMON_CLI_EXIT}；前台 `run` 结束时直接以命令的退出码退出进程）。 */
export async function runStandaloneCli(opts: StandaloneCliOptions): Promise<number> {
  const out: LineWriter = opts.stdout ?? ((line) => console.log(line));
  const err: LineWriter = opts.stderr ?? ((line) => console.error(line));

  let args: StandaloneArgs;
  try {
    args = parseStandaloneArgs(opts.argv ?? process.argv.slice(2));
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    err(e.message);
    err(USAGE);
    return DAEMON_CLI_EXIT.USAGE;
  }

  if (args.command === "help") {
    out(USAGE);
    return DAEMON_CLI_EXIT.OK;
  }
  if (args.command === "version") {
    out(`${CLI_NAME} ${readVersion(opts.entryFile)}`);
    return DAEMON_CLI_EXIT.OK;
  }

  try {
    const home = resolveHome(opts.env ?? process.env);
    if (args.command === "list") return cmdList(home, opts.entryFile, args.json, out);

    const name = args.name as string;
    const dataDir = path.resolve(args.dataDir ?? path.join(home, name));
    const svc = defineService(name, dataDir, opts.entryFile, args.readyAfterMs);
    switch (args.command) {
      case "status":
        return cmdStatus(svc, args.json, out);
      case "stop":
        return await cmdStop(svc, out);
      case "run":
        return await cmdRun(args, svc, args.dataDir !== undefined, out, err);
    }
  } catch (e) {
    err(errorMessage(e));
    return DAEMON_CLI_EXIT.ERROR;
  }
}

function cmdStatus(svc: Service, json: boolean, out: LineWriter): number {
  const st = inspectService(svc);
  if (json) {
    out(JSON.stringify(st));
  } else if (st.running) {
    out(`${st.name} 运行中${describeHolder(st.pid ?? undefined, st.mode ?? undefined)}`);
    if (st.command) {
      const cmdPidPart = st.commandPid ? `（PID ${st.commandPid}）` : "";
      out(`命令：${st.command.join(" ")}${cmdPidPart}`);
    }
    if (!st.mode || st.mode === "supervisor") out(`日志：${st.logFile}`);
  } else {
    out(`${st.name} 未运行`);
  }
  return st.running ? DAEMON_CLI_EXIT.OK : DAEMON_CLI_EXIT.NOT_RUNNING_OR_CONFLICT;
}

function cmdList(home: string, entryFile: string, json: boolean, out: LineWriter): number {
  const services = listServiceNames(home).map((name) =>
    inspectService(defineService(name, path.join(home, name), entryFile)),
  );

  if (json) {
    out(JSON.stringify(services));
  } else if (services.length === 0) {
    out(`没有服务（${home}）`);
  } else {
    const width = Math.max(...services.map((s) => s.name.length));
    for (const s of services) {
      const state = s.running ? `运行中${describeHolder(s.pid ?? undefined, s.mode ?? undefined)}` : "未运行";
      const commandPart = s.command ? `  ${s.command.join(" ")}` : "";
      out(`${s.name.padEnd(width)}  ${state}${commandPart}`);
    }
  }
  return DAEMON_CLI_EXIT.OK;
}

async function cmdStop(svc: Service, out: LineWriter): Promise<number> {
  const { profile, dataDir, name } = svc;
  // 先读记录：之后只会处理“这一个”命令实例（PID + 启动时间 + boot id），不受 stop 期间新实例启动的影响
  const before = readCommandRecord(dataDir);
  const res = await stopDaemon(profile, {
    dataDir,
    cliFile: profile.cliFile,
    gracefulTimeoutMs: (before?.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS) + STOP_MARGIN_MS,
  });

  if (res.status === "not_running") {
    out(`${name} 未在运行`);
  } else {
    const forcedPart = res.forced ? "，超时后强制终止" : "";
    out(`${name} 已停止（PID ${res.pid}${forcedPart}）`);
  }

  // 托管进程若是被强杀的（或早已不在），命令进程组没人清理：按记录补上同样的优雅停止。
  // 走到这里说明锁已释放——前台 / systemd / 容器实例在 stopDaemon 里就已抛错，不会到达此处
  if (before && (await terminateRecordedCommand(before))) {
    out(`已清理遗留的命令进程组（PID ${before.pid}）`);
  }
  return DAEMON_CLI_EXIT.OK;
}

async function cmdRun(
  args: StandaloneArgs,
  svc: Service,
  customDataDir: boolean,
  out: LineWriter,
  err: LineWriter,
): Promise<number> {
  const { profile, dataDir, name } = svc;
  const cliFile = profile.cliFile;
  const readyAfterMs = args.readyAfterMs ?? DEFAULT_READY_AFTER_MS;
  const stopTimeoutMs = args.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;

  // supervisor / 托管进程以同一份规范化参数重新拉起（数据目录已转为绝对路径）
  const forward = [
    name,
    "--data-dir",
    dataDir,
    "--ready-after",
    String(readyAfterMs),
    "--stop-timeout",
    String(stopTimeoutMs),
    ...(args.restartDelayMs !== undefined ? ["--restart-delay", String(args.restartDelayMs)] : []),
    "--",
    ...args.exec,
  ];

  if (args.supervisor) {
    await runSupervisor(profile, {
      dataDir,
      cliFile,
      workerArgs: forward,
      ...(args.restartDelayMs !== undefined ? { restartDelayMs: args.restartDelayMs } : {}),
    });
    return typeof process.exitCode === "number" ? process.exitCode : DAEMON_CLI_EXIT.OK;
  }

  if (!args.foreground && !args.supervised && !detectManagedForegroundMode()) {
    const res = await startDaemon(profile, { dataDir, cliFile, forwardArgs: forward });
    if (res.status === "already_running") {
      out(`${name} 已在运行${describeHolder(res.pid, res.mode)}，无需重复启动`);
      return DAEMON_CLI_EXIT.OK;
    }
    const dataDirFlag = customDataDir ? ` --data-dir ${dataDir}` : "";
    out(`${name} 已在后台启动（PID ${res.pid}）`);
    if (res.timedOutReady) err("警告：已启动但等待就绪超时，请查看日志确认");
    out(`日志：${res.logFile}`);
    out(`停止：${CLI_NAME} stop ${name}${dataDirFlag}`);
    return DAEMON_CLI_EXIT.OK;
  }

  // 命令不应看到内核的内部环境变量（就绪 fd 等），否则嵌套的 daemon-core 会误用
  const commandEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.values(profile.envKeys)) delete commandEnv[key];

  const rejected = await runDaemonService(profile, {
    dataDir,
    supervised: args.supervised,
    label: name,
    stderr: err,
    run: (ctx) => runServiceCommand(ctx, { command: args.exec, readyAfterMs, stopTimeoutMs, env: commandEnv }),
  });
  if (rejected.status === "not_supervised") {
    err(`--_supervised 是内部参数，只能由 ${CLI_NAME} 的 supervisor 使用；请改用 \`${CLI_NAME} run ${name} -- <command>\``);
    return DAEMON_CLI_EXIT.USAGE;
  }
  err(`${name} 已在运行${describeHolder(rejected.holderPid, rejected.holderMode)}，拒绝重复启动`);
  return DAEMON_CLI_EXIT.NOT_RUNNING_OR_CONFLICT;
}

function resolveHome(env: NodeJS.ProcessEnv): string {
  return path.resolve(env[HOME_ENV]?.trim() || path.join(os.homedir(), ".daemon-core"));
}

function defineService(
  name: string,
  dataDir: string,
  entryFile: string,
  readyAfterMs = DEFAULT_READY_AFTER_MS,
): Service {
  const startTimeoutMs = Math.min(
    MAX_DURATION_MS,
    Math.max(DAEMON_PROFILE_DEFAULTS.startTimeoutMs, readyAfterMs + START_MARGIN_MS),
  );
  const profile = defineDaemonProfile({
    serviceName: name,
    cliFile: entryFile,
    envPrefix: ENV_PREFIX,
    timeouts: { startTimeoutMs },
  });
  // 所有服务共用同一组环境变量名：锁 / 日志路径的环境变量覆盖对多服务没有意义，还会让 run 与 stop 看到不同的锁。
  // 独立 CLI 的路径只由数据目录决定
  delete process.env[profile.envKeys.lock];
  delete process.env[profile.envKeys.log];
  return { name, dataDir, profile };
}

function inspectService(svc: Service): ServiceStatus {
  const { lockFile, logFile } = resolveDaemonPaths(svc.profile, svc.dataDir);
  const running = isDaemonLockHeld(svc.profile, lockFile);
  const info = running ? readDaemonLockInfo(lockFile) : {};
  const record = running ? readCommandRecord(svc.dataDir) : undefined;
  return {
    name: svc.name,
    running,
    pid: info.pid ?? null,
    mode: info.mode ?? null,
    command: record?.command ?? null,
    commandPid: record && isRecordedCommandAlive(record) ? record.pid : null,
    dataDir: svc.dataDir,
    lockFile,
    logFile,
  };
}

function listServiceNames(home: string): string[] {
  try {
    return fs
      .readdirSync(home, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          SERVICE_NAME_RE.test(entry.name) &&
          fs.existsSync(path.join(home, entry.name, "daemon.lock")),
      )
      .map((entry) => entry.name)
      .sort();
  } catch (err) {
    if (errnoCode(err) === "ENOENT") return [];
    throw err;
  }
}

function modeLabel(mode: DaemonMode | undefined): string {
  switch (mode) {
    case "systemd":
      return "systemd 托管";
    case "container":
      return "容器主进程";
    case "foreground":
      return "前台";
    default:
      return "后台";
  }
}

function describeHolder(pid: number | undefined, mode: DaemonMode | undefined): string {
  const pidPart = pid ? `，PID ${pid}` : "";
  return `（${modeLabel(mode)}${pidPart}）`;
}

function readVersion(entryFile: string): string {
  try {
    const root = findPackageRoot(entryFile)?.root;
    if (!root) return "unknown";
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}
