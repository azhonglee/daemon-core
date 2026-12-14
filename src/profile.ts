import fs from "node:fs";
import path from "node:path";
import { DEFAULT_DAEMON_NODE_ARGS, type DaemonProcessRunner, type DaemonProfile } from "./core.ts";

/*
 * 默认配置：只给 `serviceName` 与 `cliFile` 即可得到完整、可用的 DaemonProfile。
 *
 * 推导规则（均可逐项覆盖）：
 *   - 环境变量名：`envPrefix`（默认 `serviceName` 转大写下划线）+ `_DAEMON_LOCK_FILE` / `_DAEMON_LOG_FILE` /
 *     `_DAEMON_LOG_MAX_BYTES` / `_DAEMON_READY_FD` / `_DAEMON_RESTART_DELAY_MS`
 *     （统一带 `_DAEMON_`，避免与宿主自己的 `<P>_LOG` 之类变量冲突）；
 *   - 进程身份：从 `cliFile` 向上找最近的 `package.json`，取其 `name` 为 `packageName`，`cliFile` 相对项目根的路径为脚本后缀；
 *   - worker node 参数：`.ts` / `.mts` / `.cts` 入口带 `--experimental-strip-types`，`.js` 入口为空；
 *   - 超时与日志上限：DAEMON_PROFILE_DEFAULTS；不可重试退出码默认 `[78]`（`EX_CONFIG`）。
 */

// ─── 公开类型与默认常量 ───────────────────────────────────────────────────────

/** 默认超时与日志上限 */
export const DAEMON_PROFILE_DEFAULTS: Readonly<DaemonProfile["defaults"]> = Object.freeze({
  restartDelayMs: 5_000,
  startTimeoutMs: 15_000,
  stopTimeoutMs: 20_000,
  logMaxBytes: 20 * 1024 * 1024,
});

/** 默认不可重试退出码：`EX_CONFIG`（配置错误重启也无济于事） */
export const DEFAULT_NON_RETRYABLE_EXIT_CODES: readonly number[] = Object.freeze([78]);

export interface DaemonProfileInput {
  /** 服务名（字母数字开头，仅含字母数字 `.` `_` `-`），用于日志、报错与默认 systemd 提示 */
  serviceName: string;
  /** 宿主 CLI 入口文件的绝对路径（通常为 `fileURLToPath(import.meta.url)`），supervisor / worker 会以它重新拉起 */
  cliFile: string;
  /** 环境变量名前缀，默认由 `serviceName` 推导（`my-svc` → `MY_SVC`） */
  envPrefix?: string;
  /** 默认日志文件名（位于 `<dataDir>/logs/`），默认 `daemon.log` */
  logFileName?: string;
  /** 崩溃重启日志中的进程短名，默认 `serviceName` */
  logProcessLabel?: string;
  /** 可选 JSON 日志 `service` 字段 */
  logServiceField?: string;
  /** 超时与日志上限覆盖项，未给的取 {@link DAEMON_PROFILE_DEFAULTS} */
  timeouts?: Partial<DaemonProfile["defaults"]>;
  /** 不可重试退出码，默认 `[78]` */
  nonRetryableExitCodes?: readonly number[];
  /** 进程身份：项目 `package.json` 名，默认从 `cliFile` 向上查找 */
  packageName?: string;
  /** 进程身份：带 `/` 边界的脚本后缀，默认 `cliFile` 相对项目根的路径 */
  scriptSuffixes?: readonly string[];
  /** 进程身份：以 shebang 可执行名直接运行时允许的 `argv[0]` 名称（如 `my-svc`） */
  binaryNames?: readonly string[];
  /** 进程身份：精确 `(suffix, packageName)` 配对规则（兼容改名或迁移前的旧路径） */
  checkoutRules?: DaemonProfile["processIdentity"]["checkoutRules"];
  /** systemd 托管时 `stop` 的提示，默认给出 `systemctl stop <serviceName>` */
  systemdStopHint?: (pid: number) => string;
  /** worker node 参数，默认按 `cliFile` 扩展名推导 */
  nodeArgs?: readonly string[];
  /** 自定义子进程启动器 */
  runner?: DaemonProcessRunner;
}

/** {@link defineDaemonProfile} 的返回值：完整 profile，另带推导用的入口文件。 */
export type DefinedDaemonProfile = DaemonProfile & { readonly cliFile: string };

// ─── 公开推导与构造 API ───────────────────────────────────────────────────────

const SERVICE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ENV_PREFIX_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const TS_ENTRY_RE = /\.[cm]?ts$/;

/** `my-svc.v2` → `MY_SVC_V2` */
export function envPrefixFromServiceName(serviceName: string): string {
  const prefix = serviceName
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return /^[0-9]/.test(prefix) ? `S_${prefix}` : prefix;
}

/** 从 `fromFile` 所在目录向上找最近的 `package.json`，返回项目根与包名；找不到返回 `undefined`。 */
export function findPackageRoot(fromFile: string): { root: string; name: string } | undefined {
  let dir = path.dirname(fromFile);
  for (;;) {
    const pkgFile = path.join(dir, "package.json");
    if (fs.existsSync(pkgFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pkgFile, "utf8")) as { name?: unknown };
        if (typeof parsed.name === "string" && parsed.name.trim()) {
          return { root: dir, name: parsed.name.trim() };
        }
      } catch {
        // 解析失败继续向上找
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** 由最小输入推导完整 {@link DaemonProfile}；输入不合法时抛出带说明的错误（启动前 fail-fast）。 */
export function defineDaemonProfile(input: DaemonProfileInput): DefinedDaemonProfile {
  const serviceName = input.serviceName?.trim() ?? "";
  if (!SERVICE_NAME_RE.test(serviceName)) {
    throw new Error(
      `daemon-core: serviceName 不合法（${JSON.stringify(input.serviceName)}）：需字母数字开头，仅含字母数字 . _ -，最长 64`,
    );
  }
  if (!input.cliFile || !path.isAbsolute(input.cliFile)) {
    throw new Error(
      `daemon-core: cliFile 必须是绝对路径（通常传 fileURLToPath(import.meta.url)），收到 ${JSON.stringify(input.cliFile)}`,
    );
  }
  const cliFile = canonicalPath(input.cliFile);

  const envPrefix = input.envPrefix ?? envPrefixFromServiceName(serviceName);
  if (!ENV_PREFIX_RE.test(envPrefix)) {
    throw new Error(`daemon-core: envPrefix 不合法（${JSON.stringify(envPrefix)}）：需大写字母开头，仅含 A-Z 0-9 _`);
  }

  return {
    cliFile,
    serviceName,
    logProcessLabel: input.logProcessLabel ?? serviceName,
    ...(input.logServiceField ? { logServiceField: input.logServiceField } : {}),
    defaultLogFileName: input.logFileName ?? "daemon.log",
    envKeys: {
      lock: `${envPrefix}_DAEMON_LOCK_FILE`,
      log: `${envPrefix}_DAEMON_LOG_FILE`,
      logMaxBytes: `${envPrefix}_DAEMON_LOG_MAX_BYTES`,
      readyFd: `${envPrefix}_DAEMON_READY_FD`,
      restartDelay: `${envPrefix}_DAEMON_RESTART_DELAY_MS`,
    },
    defaults: resolveDefaults(input.timeouts),
    processIdentity: resolveProcessIdentity(cliFile, input),
    systemdStopHint:
      input.systemdStopHint ??
      ((pid) =>
        `当前 ${serviceName} 由 systemd 托管运行（PID ${pid}），请使用 \`systemctl stop ${serviceName}\`（或 \`systemctl --user stop ${serviceName}\`）停止`),
    nonRetryableExitCodes: [...(input.nonRetryableExitCodes ?? DEFAULT_NON_RETRYABLE_EXIT_CODES)],
    nodeArgs: input.nodeArgs ?? (TS_ENTRY_RE.test(cliFile) ? DEFAULT_DAEMON_NODE_ARGS : []),
    ...(input.runner ? { runner: input.runner } : {}),
  };
}

// ─── 内部校验与解析辅助 ───────────────────────────────────────────────────────

function canonicalPath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function assertPositiveInt(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`daemon-core: ${name} 必须是正整数（收到 ${value}）`);
  }
}

function resolveDefaults(overrides?: Partial<DaemonProfile["defaults"]>): DaemonProfile["defaults"] {
  // 仅跳过显式 undefined；保留其余已提供的自有键（含 null 或拼写错误的键），统一经 assertPositiveInt 校验
  const definedEntries = Object.entries(overrides ?? {}).filter(([, value]) => value !== undefined);
  const resolved = { ...DAEMON_PROFILE_DEFAULTS, ...Object.fromEntries(definedEntries) } as DaemonProfile["defaults"];
  for (const [key, value] of Object.entries(resolved)) {
    assertPositiveInt(`timeouts.${key}`, value);
  }
  return resolved;
}

function resolveProcessIdentity(cliFile: string, input: DaemonProfileInput): DaemonProfile["processIdentity"] {
  let packageName = input.packageName;
  let scriptSuffixes = input.scriptSuffixes ? [...input.scriptSuffixes] : undefined;

  if (!packageName || !scriptSuffixes) {
    const pkg = findPackageRoot(cliFile);
    if (!pkg) {
      throw new Error(
        `daemon-core: 在 ${cliFile} 的上级目录中找不到带 name 的 package.json，无法推导进程身份；请显式传 packageName 与 scriptSuffixes`,
      );
    }
    packageName ??= pkg.name;
    scriptSuffixes ??= [`/${path.relative(pkg.root, cliFile).split(path.sep).join("/")}`];
  }
  if (scriptSuffixes.length === 0) {
    throw new Error("daemon-core: scriptSuffixes 不能为空");
  }

  return {
    allowedBinaryNames: [...(input.binaryNames ?? [])],
    scriptSuffixes,
    packageName,
    ...(input.checkoutRules ? { checkoutRules: input.checkoutRules.map((rule) => ({ ...rule })) } : {}),
  };
}
