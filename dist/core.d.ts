import { type ChildProcess, type SpawnOptions, type SpawnSyncReturns } from "node:child_process";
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
export type AcquireDaemonLockResult = {
    status: "acquired";
    handle: DaemonLockHandle;
} | {
    status: "conflict";
    holderPid?: number;
    holderMode?: DaemonMode;
    lockFile: string;
};
export interface DaemonProcessRunner {
    spawnHost(cmd: string, args: string[], opts: Omit<SpawnOptions, "env"> & {
        env: NodeJS.ProcessEnv;
    }): ChildProcess;
    spawnLock(cmd: string, args: string[], opts: Omit<SpawnOptions, "env"> & {
        env: NodeJS.ProcessEnv;
    }): ChildProcess;
    probeSync(cmd: string, args: string[], opts: {
        env: NodeJS.ProcessEnv;
    }): SpawnSyncReturns<string>;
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
        checkoutRules?: Array<{
            suffix: string;
            packageName: string;
        }>;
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
export declare const DEFAULT_DAEMON_NODE_ARGS: readonly string[];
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
export type StartDaemonResult = {
    status: "already_running";
    pid?: number;
    mode?: DaemonMode;
    logFile: string;
    lockFile: string;
} | {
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
export type StopDaemonResult = {
    status: "not_running";
    lockFile: string;
} | {
    status: "stopped";
    pid: number;
    forced: boolean;
    lockFile: string;
};
/** 判断目标 PID 是否仍在运行（PID <= 1 或僵尸/已终结状态返回 `false`；无权发信号但存在时返回 `true`）。 */
export declare function isDaemonPidAlive(pid: number): boolean;
/** 读取目标 PID 所属的进程组 ID（PGID）；读不到 `/proc/<pid>/stat` 或值 <= 1 时返回 `undefined`。 */
export declare function getDaemonProcessGroupId(pid: number): number | undefined;
/**
 * 判断 cgroup 内容是否明确处于非 service 的 `.scope`（如 `session-*.scope`、`vte-spawn-*.scope`、`app-*.scope`）。
 * systemd service 单元运行在 `*.service` 下，不会直接落在 `*.scope` 内，可用于拦截桌面终端 / SSH 孤儿 reparent 误判。
 * 混合模式下优先采用 systemd 权威层级 `name=systemd`，纯 cgroup v2 下采用统一层级 `0::`。
 */
export declare function isNonServiceScopeCgroup(cgroupText: string | undefined): boolean;
/**
 * 核验目标祖先链是否由 systemd 直接或经常见 ExecStart 包装层托管启动：
 * - 支持直接 ExecStart（父进程为 systemd），也兼容多层 shell / 包装器（zsh/bash/sh/flock/timeout/env/sudo/shebang 脚本等）；
 * - 中间包装祖先仅放行已知包装器白名单且（当 cgroup 可读时）必须与自身位于同一 cgroup，防止 code-server / terminal service 误判；
 * - 容器中 PID 1 为 tini/sh/node 时通过 `/proc/1/comm !== "systemd"` 精确排除，绝不无条件信任 `ppid === 1`。
 */
export declare function isDirectSystemdParent(ppid: number, ioOverrides?: SystemdProbeIo): boolean;
/**
 * 检测当前是否已处于 systemd 托管或容器 PID 1 前台环境（避免旧单元/容器运行 `run` 进入重启循环）。
 * - 容器 PID 1 始终走前台（`"container"`）；
 * - 交互式 TTY 一律不判为 systemd；
 * - 非 TTY 下，`NOTIFY_SOCKET` 直接判为 `"systemd"`；
 * - `INVOCATION_ID` 仅在非 `.scope` cgroup 且父进程确为 systemd 时判为 `"systemd"`，
 *   避免桌面终端/SSH 中执行 `nohup bin/my-svc run &` 或孤儿 reparent 被误判为 systemd。
 */
export declare function detectManagedForegroundMode(env?: NodeJS.ProcessEnv, opts?: {
    isTty?: boolean;
    parentIsSystemd?: boolean;
    probeIo?: SystemdProbeIo;
}): "systemd" | "container" | undefined;
/** 计算锁文件与日志文件路径（优先读取 profile 指定的环境变量，否则落在 `dataDir` 下）。 */
export declare function resolveDaemonPaths(profile: DaemonProfile, dataDir: string, env?: NodeJS.ProcessEnv): DaemonPaths;
/** 读取锁文件中记录的持有者 PID 与运行模式；缺失或格式无效的字段返回 `undefined`。 */
export declare function readDaemonLockInfo(lockFile: string): DaemonLockInfo;
/** 读取锁文件中记录的持有者 PID（{@link readDaemonLockInfo} 的便捷包装）。 */
export declare function readDaemonLockPid(lockFile: string): number | undefined;
/**
 * 共享锁探测（`flock -s -n`）：
 * - 锁文件不存在返回 `false`；存在但不可读抛出错误（fail-closed）；
 * - 缺失 `flock` 返回 127 并抛错，绝不伪装为已运行。
 */
export declare function isDaemonLockHeld(profile: DaemonProfile, lockFile: string, env?: NodeJS.ProcessEnv): boolean;
/** 原子获取单实例独占锁（遇瞬时探测冲突退避重试，复核锁状态后才返回 conflict）。 */
export declare function acquireDaemonLock(profile: DaemonProfile, opts: {
    dataDir: string;
    ownerPid?: number;
    mode: DaemonMode;
    env?: NodeJS.ProcessEnv;
}): Promise<AcquireDaemonLockResult>;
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
export declare function isExpectedDaemonProcess(pid: number, profile: DaemonProfile, cliFile?: string): boolean;
/** 供托管工作进程（`run -v --_supervised`）在初始化就绪后通过 fd 3 通知 supervisor。 */
export declare function notifyDaemonReady(profile: DaemonProfile, payload?: {
    address?: string;
}): void;
/** 监听父 supervisor 死亡（stdin pipe EOF + ppid 兜底），防止 supervisor 异常退出遗留孤儿 worker。 */
export declare function watchParentDeath(onParentExit: () => void): () => void;
/** 启动后台常驻守护进程（零临时文件，经 fd 3 匿名管道握手，保留用户 umask）。 */
export declare function startDaemon(profile: DaemonProfile, opts: StartDaemonOptions): Promise<StartDaemonResult>;
/** 内部后台守护循环（持有 flock 锁、按大小轮转日志、仅首轮真实就绪后才启用崩溃自动重启）。 */
export declare function runSupervisor(profile: DaemonProfile, opts: RunSupervisorOptions): Promise<void>;
/** 优雅停止后台常驻进程（拒绝误停 systemd/容器/前台实例，精确校验 argv，支持强杀前后扩展钩子）。 */
export declare function stopDaemon(profile: DaemonProfile, opts: StopDaemonOptions): Promise<StopDaemonResult>;
