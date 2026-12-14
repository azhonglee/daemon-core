import { type DaemonProcessRunner, type DaemonProfile } from "./core.ts";
/**
 * 默认配置：只给 `serviceName` 与 `cliFile` 即可得到完整、可用的 {@link DaemonProfile}。
 *
 * 推导规则（均可逐项覆盖）：
 *   - 环境变量名：`envPrefix`（默认 serviceName 转大写下划线）+ `_DAEMON_LOCK_FILE` / `_DAEMON_LOG_FILE` / `_DAEMON_LOG_MAX_BYTES` /
 *     `_DAEMON_READY_FD` / `_DAEMON_RESTART_DELAY_MS`（统一带 `_DAEMON_`，避免与宿主自己的 `<P>_LOG` 之类变量冲突）；
 *   - 进程身份：从 `cliFile` 向上找最近的 `package.json`，取其 `name` 为 `packageName`，`cliFile` 相对项目根的路径为脚本后缀；
 *   - worker node 参数：`.ts` / `.mts` / `.cts` 入口带 `--experimental-strip-types`，`.js` 入口为空；
 *   - 超时与日志上限：{@link DAEMON_PROFILE_DEFAULTS}；不可重试退出码默认 `[78]`（EX_CONFIG）。
 */
/** 默认超时与日志上限 */
export declare const DAEMON_PROFILE_DEFAULTS: Readonly<DaemonProfile["defaults"]>;
/** 默认不可重试退出码：EX_CONFIG（配置错误重启也无济于事） */
export declare const DEFAULT_NON_RETRYABLE_EXIT_CODES: readonly number[];
export interface DaemonProfileInput {
    /** 服务名（字母数字开头，仅含字母数字 . _ -），用于日志、报错与默认 systemd 提示 */
    serviceName: string;
    /** 宿主 CLI 入口文件的绝对路径（通常为 `fileURLToPath(import.meta.url)`），supervisor / worker 会以它重新拉起 */
    cliFile: string;
    /** 环境变量名前缀，默认由 serviceName 推导（`my-svc` → `MY_SVC`） */
    envPrefix?: string;
    /** 默认日志文件名（位于 `<dataDir>/logs/`），默认 `daemon.log` */
    logFileName?: string;
    /** 崩溃重启日志中的进程短名，默认 serviceName */
    logProcessLabel?: string;
    /** 可选 JSON 日志 service 字段 */
    logServiceField?: string;
    /** 超时与日志上限覆盖项，未给的取 {@link DAEMON_PROFILE_DEFAULTS} */
    timeouts?: Partial<DaemonProfile["defaults"]>;
    /** 不可重试退出码，默认 `[78]` */
    nonRetryableExitCodes?: readonly number[];
    /** 进程身份：项目 package.json 名，默认从 cliFile 向上查找 */
    packageName?: string;
    /** 进程身份：带 `/` 边界的脚本后缀，默认 cliFile 相对项目根的路径 */
    scriptSuffixes?: readonly string[];
    /** 进程身份：以 shebang 可执行名直接运行时允许的 argv[0] 名称（如 `my-svc`） */
    binaryNames?: readonly string[];
    /** 进程身份：精确 `(suffix, packageName)` 配对规则（兼容改名或迁移前的旧路径） */
    checkoutRules?: DaemonProfile["processIdentity"]["checkoutRules"];
    /** systemd 托管时 `stop` 的提示，默认给出 `systemctl stop <serviceName>` */
    systemdStopHint?: (pid: number) => string;
    /** worker node 参数，默认按 cliFile 扩展名推导 */
    nodeArgs?: readonly string[];
    /** 自定义子进程启动器 */
    runner?: DaemonProcessRunner;
}
/** {@link defineDaemonProfile} 的返回值：完整 profile，另带推导用的入口文件。 */
export type DefinedDaemonProfile = DaemonProfile & {
    readonly cliFile: string;
};
/** `my-svc.v2` → `MY_SVC_V2` */
export declare function envPrefixFromServiceName(serviceName: string): string;
/** 从 `fromFile` 所在目录向上找最近的 package.json，返回项目根与包名；找不到返回 undefined。 */
export declare function findPackageRoot(fromFile: string): {
    root: string;
    name: string;
} | undefined;
/** 由最小输入推导完整 {@link DaemonProfile}；输入不合法时抛出带说明的错误（启动前 fail-fast）。 */
export declare function defineDaemonProfile(input: DaemonProfileInput): DefinedDaemonProfile;
