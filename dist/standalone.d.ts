import { type DaemonRunContext } from "./cli.ts";
type StandaloneCommand = "run" | "stop" | "status" | "list" | "help" | "version";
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
/** 解析独立 CLI 的命令行；用法错误抛出带说明的错误。选项只在 `--` 之前解析，之后的内容原样作为要托管的命令。 */
export declare function parseStandaloneArgs(argv: readonly string[]): StandaloneArgs;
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
/**
 * 托管一条外部命令直到它退出（{@link runDaemonService} 的服务主体）。返回值即托管进程的退出码：
 * 被要求停止时为 0，否则为命令自身的退出码（被信号杀死时为 `128 + 信号值`）；命令无法启动时抛错。
 */
export declare function runServiceCommand(ctx: DaemonRunContext, opts: ServiceCommandOptions): Promise<number>;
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
/** 运行独立 CLI，返回进程退出码（退出码约定同 {@link DAEMON_CLI_EXIT}；前台 `run` 结束时直接以命令的退出码退出进程）。 */
export declare function runStandaloneCli(opts: StandaloneCliOptions): Promise<number>;
export {};
