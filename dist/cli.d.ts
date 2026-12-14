import { type DaemonMode, type DaemonProfile } from "./core.ts";
/**
 * 开箱即用的命令行入口：宿主只写服务本身的 `run`，其余全部由这里接管。
 *
 *   <cli> run [-v|--foreground] [宿主参数…]   后台常驻（默认，supervisor 崩溃自动重启）/ 前台运行
 *   <cli> stop                                 停止（SIGTERM 主进程并等待优雅退出，超时 SIGKILL 进程组；只杀通过身份核验的进程）
 *   <cli> status [--json]                      查看运行状态（退出码：0 运行中，3 未运行）
 *
 * 命令必须写在最前（`<cli> run --config x`，而非 `<cli> --config x run`）。
 *
 * 自带命令行解析的宿主（如包自带的独立 CLI `daemon-core run <name> -- <command>`，见 standalone.ts）可以只复用
 * {@link runDaemonService}：它承担前台 / 托管 worker 形态下的持锁、信号、保活、就绪通知与“结束即退出”。
 *
 * 内部约定（宿主无需处理）：后台 run 以 `<cli> run --_supervisor …` 拉起 supervisor，
 * supervisor 以 `<cli> run -v --_supervised …` 拉起 worker；未识别的参数原样透传给 worker 的 `ctx.args`
 * （`--` 之后的参数一律透传，即使形如 `-v` / `--json` / `--help`；之前的这些会被 CLI 自身消费）。
 */
/** {@link runDaemonCli} 的退出码 */
export declare const DAEMON_CLI_EXIT: Readonly<{
    OK: 0;
    ERROR: 1;
    USAGE: 2;
    /** `status` 未运行，或前台 `run -v` 因已有实例被拒绝 */
    NOT_RUNNING_OR_CONFLICT: 3;
}>;
export interface DaemonRunContext {
    /** 当前运行形态：后台 supervisor 托管的 worker 为 `"supervisor"`，其余为 foreground / systemd / container */
    readonly mode: DaemonMode;
    readonly dataDir: string;
    /** 透传给服务的宿主参数（命令行中除 run / -v / --foreground 外的其余参数） */
    readonly args: readonly string[];
    /** 收到 SIGINT / SIGTERM 或 supervisor 退出时触发；服务应据此优雅关闭 */
    readonly signal: AbortSignal;
    /** 服务就绪后调用一次：后台 `run` 会等到这一刻才返回成功，崩溃自动重启也只在首次就绪后启用 */
    ready(info?: {
        address?: string;
    }): void;
    /** 等待停止信号（`signal` 触发）后 resolve */
    untilStopped(): Promise<void>;
}
export interface DaemonCliOptions {
    /** 宿主 CLI 入口文件（必须就是调用 runDaemonCli 的这个文件）；用 defineDaemonProfile 时可省略 */
    cliFile?: string;
    /** 数据目录（放 daemon.lock 与 logs/）；可按透传参数计算，例如读取 `--config` */
    dataDir: string | ((args: readonly string[]) => string);
    /**
     * 服务主体：就绪后调用 `ctx.ready()`，然后 `await ctx.untilStopped()` 再做清理。
     * 等待期间由 CLI 保持进程存活（服务无需自备常驻句柄）。
     * `run` 返回（或抛错）即视为服务结束：随后进程以返回的数字（默认 0，抛错为 1）**直接退出**，
     * 未关闭的服务会被一并终止——绝不会出现“锁已释放但服务仍在运行”的状态。返回 78 可让 supervisor 停止重启。
     */
    run(ctx: DaemonRunContext): void | number | Promise<void | number>;
    /** 默认 `process.argv.slice(2)` */
    argv?: readonly string[];
    /** 用法首行展示的命令名，默认 serviceName */
    commandName?: string;
    /** 输出（便于测试/嵌入），默认 console.log / console.error */
    stdout?: (line: string) => void;
    stderr?: (line: string) => void;
}
export interface DaemonServiceOptions {
    dataDir: string;
    /** 服务主体，语义同 {@link DaemonCliOptions.run} */
    run(ctx: DaemonRunContext): void | number | Promise<void | number>;
    /** 透传给服务的参数（`ctx.args`），默认为空 */
    args?: readonly string[];
    /**
     * 当前进程是 supervisor 以 `run -v --_supervised` 拉起的 worker：先核验父进程确为持锁 supervisor，不再自行持锁。
     * 省略或为 false 时按前台处理（终端 / systemd / 容器），由当前进程自己持锁。
     */
    supervised?: boolean;
    /** 报错中展示的服务名，默认 profile.serviceName */
    label?: string;
    /** 默认 console.error */
    stderr?: (line: string) => void;
}
/** {@link runDaemonService} 未能开始运行服务的原因（此时服务主体没有被调用） */
export type DaemonServiceRejection = 
/** 声称 supervised，但父进程不是持锁的 supervisor（内部参数被手动使用） */
{
    status: "not_supervised";
}
/** 已有实例持锁 */
 | {
    status: "conflict";
    holderPid?: number;
    holderMode?: DaemonMode;
};
/**
 * 运行守护进程命令行，返回进程退出码。典型用法：
 *
 * ```ts
 * const profile = defineDaemonProfile({ serviceName: "my-svc", cliFile: fileURLToPath(import.meta.url) });
 * process.exitCode = await runDaemonCli(profile, {
 *   dataDir: path.join(os.homedir(), ".my-svc"),
 *   async run(ctx) {
 *     const server = await startServer();
 *     ctx.ready({ address: server.address });
 *     await ctx.untilStopped();
 *     await server.close();
 *   },
 * });
 * ```
 */
export declare function runDaemonCli(profile: DaemonProfile & {
    readonly cliFile?: string;
}, opts: DaemonCliOptions): Promise<number>;
/**
 * 以前台或托管 worker 的形态运行服务主体（{@link runDaemonCli} 的 `run -v` / `run -v --_supervised` 就是它）：
 * 持有单实例锁（supervised 时改为核验父进程确为持锁 supervisor）、把 SIGINT / SIGTERM 与 supervisor 退出转成
 * `ctx.signal`、在 `run` 结束前保活事件循环，并在 `run` 结束后释放锁、**直接退出进程**。
 *
 * 正常路径不会返回；只有服务未能开始运行时才返回原因，由调用方决定提示与退出码。
 */
export declare function runDaemonService(profile: DaemonProfile, opts: DaemonServiceOptions): Promise<DaemonServiceRejection>;
