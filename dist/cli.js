import { acquireDaemonLock, detectManagedForegroundMode, isDaemonLockHeld, notifyDaemonReady, readDaemonLockInfo, resolveDaemonPaths, runSupervisor, startDaemon, stopDaemon, watchParentDeath, } from "./core.js";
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
export const DAEMON_CLI_EXIT = Object.freeze({
    OK: 0,
    ERROR: 1,
    USAGE: 2,
    /** `status` 未运行，或前台 `run -v` 因已有实例被拒绝 */
    NOT_RUNNING_OR_CONFLICT: 3,
});
const EX_CONFIG = 78;
function parseArgs(argv) {
    const out = { command: undefined, foreground: false, json: false, supervisor: false, supervised: false, help: false, rest: [], forward: [] };
    let passthrough = false;
    for (const arg of argv) {
        if (passthrough) {
            out.rest.push(arg);
            out.forward.push(arg);
            continue;
        }
        if (out.command === undefined && !arg.startsWith("-")) {
            out.command = arg;
            continue;
        }
        switch (arg) {
            case "-v":
            case "--foreground":
                out.foreground = true;
                break;
            case "--json":
                out.json = true;
                break;
            case "--_supervisor":
                out.supervisor = true;
                break;
            case "--_supervised":
                out.supervised = true;
                break;
            case "-h":
            case "--help":
                out.help = true;
                break;
            case "--":
                passthrough = true;
                out.forward.push(arg);
                break;
            default:
                out.rest.push(arg);
                out.forward.push(arg);
        }
    }
    return out;
}
function usage(name) {
    return [
        `用法：${name} <命令> [选项] [服务参数…]`,
        "",
        "命令：",
        "  run              后台常驻启动（崩溃自动重启，日志写入 <dataDir>/logs/）",
        "  run -v           前台运行（--foreground；systemd / 容器内会自动前台）",
        "  stop             停止后台实例",
        "  status [--json]  查看运行状态（退出码 0 运行中，3 未运行）",
    ].join("\n");
}
function errMessage(err) {
    return err instanceof Error ? err.message : String(err);
}
function describeMode(mode) {
    switch (mode) {
        case "systemd":
            return "由 systemd 托管";
        case "container":
            return "作为容器主进程";
        case "foreground":
            return "在前台";
        default:
            return "在后台";
    }
}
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
export async function runDaemonCli(profile, opts) {
    const out = opts.stdout ?? ((line) => console.log(line));
    const err = opts.stderr ?? ((line) => console.error(line));
    const name = opts.commandName ?? profile.serviceName;
    const cliFile = opts.cliFile ?? profile.cliFile;
    if (!cliFile) {
        err("daemon-core: 缺少 cliFile（用 defineDaemonProfile 生成 profile，或在 runDaemonCli 选项里传 cliFile）");
        return DAEMON_CLI_EXIT.ERROR;
    }
    const argv = opts.argv ?? process.argv.slice(2);
    const args = parseArgs(argv);
    if (args.help || args.command === "help") {
        out(usage(name));
        return DAEMON_CLI_EXIT.OK;
    }
    if (argv.length > 0 && argv[0].startsWith("-")) {
        err(`命令必须写在最前：${name} <run|stop|status> [选项]（收到 ${argv[0]}）`);
        err(usage(name));
        return DAEMON_CLI_EXIT.USAGE;
    }
    if (args.command === undefined || !["run", "stop", "status"].includes(args.command)) {
        err(args.command === undefined ? "缺少命令" : `未知命令：${args.command}`);
        err(usage(name));
        return DAEMON_CLI_EXIT.USAGE;
    }
    let dataDir;
    try {
        dataDir = typeof opts.dataDir === "function" ? opts.dataDir(args.rest) : opts.dataDir;
        if (!dataDir)
            throw new Error("dataDir 为空");
    }
    catch (e) {
        err(`无法确定数据目录：${errMessage(e)}`);
        // supervisor 托管的 worker 重试也无济于事：以 EX_CONFIG 退出，避免无限重启
        return args.supervised ? EX_CONFIG : DAEMON_CLI_EXIT.ERROR;
    }
    try {
        switch (args.command) {
            case "status":
                return status(profile, dataDir, args.json, out);
            case "stop":
                return await stop(profile, dataDir, cliFile, name, out);
            default:
                return await run(profile, opts, { args, dataDir, cliFile, name, out, err });
        }
    }
    catch (e) {
        err(errMessage(e));
        return DAEMON_CLI_EXIT.ERROR;
    }
}
function status(profile, dataDir, json, out) {
    const { lockFile, logFile } = resolveDaemonPaths(profile, dataDir);
    const running = isDaemonLockHeld(profile, lockFile);
    const info = running ? readDaemonLockInfo(lockFile) : {};
    if (json) {
        out(JSON.stringify({ running, pid: info.pid ?? null, mode: info.mode ?? null, lockFile, logFile }));
    }
    else if (running) {
        out(`${profile.serviceName} 正${describeMode(info.mode)}运行${info.pid ? `（PID ${info.pid}）` : ""}`);
        if (!info.mode || info.mode === "supervisor")
            out(`日志：${logFile}`);
    }
    else {
        out(`${profile.serviceName} 未运行`);
    }
    return running ? DAEMON_CLI_EXIT.OK : DAEMON_CLI_EXIT.NOT_RUNNING_OR_CONFLICT;
}
async function stop(profile, dataDir, cliFile, name, out) {
    const res = await stopDaemon(profile, { dataDir, cliFile });
    if (res.status === "not_running") {
        out(`${name} 未在运行`);
    }
    else {
        out(`${name} 已停止（PID ${res.pid}${res.forced ? "，超时后强制终止" : ""}）`);
    }
    return DAEMON_CLI_EXIT.OK;
}
async function run(profile, opts, c) {
    const { args, dataDir, cliFile, name, out, err } = c;
    // supervisor：只负责拉起与看护 worker
    if (args.supervisor) {
        await runSupervisor(profile, { dataDir, cliFile, workerArgs: args.forward });
        return typeof process.exitCode === "number" ? process.exitCode : DAEMON_CLI_EXIT.OK;
    }
    const managed = detectManagedForegroundMode();
    if (!args.foreground && !args.supervised && !managed) {
        const res = await startDaemon(profile, { dataDir, cliFile, forwardArgs: args.forward });
        if (res.status === "already_running") {
            out(`${name} 已${describeMode(res.mode)}运行${res.pid ? `（PID ${res.pid}）` : ""}，无需重复启动`);
            return DAEMON_CLI_EXIT.OK;
        }
        out(`${name} 已在后台启动（PID ${res.pid}）`);
        if (res.address)
            out(`地址：${res.address}`);
        if (res.timedOutReady)
            err(`警告：已启动但等待就绪超时，请查看日志确认`);
        out(`日志：${res.logFile}`);
        out(`停止：${name} stop`);
        return DAEMON_CLI_EXIT.OK;
    }
    const rejected = await runDaemonService(profile, {
        dataDir,
        run: opts.run,
        args: args.rest,
        supervised: args.supervised,
        label: name,
        stderr: err,
    });
    if (rejected.status === "not_supervised") {
        err(`--_supervised 是内部参数，只能由 ${name} 的 supervisor 使用；请改用 \`${name} run\` 或 \`${name} run -v\``);
        return DAEMON_CLI_EXIT.USAGE;
    }
    err(`${name} 已${describeMode(rejected.holderMode)}运行${rejected.holderPid ? `（PID ${rejected.holderPid}）` : ""}，拒绝重复启动`);
    return DAEMON_CLI_EXIT.NOT_RUNNING_OR_CONFLICT;
}
/**
 * 以前台或托管 worker 的形态运行服务主体（{@link runDaemonCli} 的 `run -v` / `run -v --_supervised` 就是它）：
 * 持有单实例锁（supervised 时改为核验父进程确为持锁 supervisor）、把 SIGINT / SIGTERM 与 supervisor 退出转成
 * `ctx.signal`、在 `run` 结束前保活事件循环，并在 `run` 结束后释放锁、**直接退出进程**。
 *
 * 正常路径不会返回；只有服务未能开始运行时才返回原因，由调用方决定提示与退出码。
 */
export async function runDaemonService(profile, opts) {
    const err = opts.stderr ?? ((line) => console.error(line));
    const label = opts.label ?? profile.serviceName;
    const { dataDir } = opts;
    const supervised = opts.supervised === true;
    // `--_supervised` 是内部参数：只接受由持锁 supervisor 拉起的进程，防止复制 ps 中的命令行绕过单实例锁
    if (supervised) {
        const { lockFile } = resolveDaemonPaths(profile, dataDir);
        if (!isDaemonLockHeld(profile, lockFile) || readDaemonLockInfo(lockFile).pid !== process.ppid) {
            return { status: "not_supervised" };
        }
    }
    // 前台（-v / systemd / 容器）必须自己持锁；supervisor 托管的 worker 由 supervisor 持锁
    let lock;
    const mode = supervised ? "supervisor" : (detectManagedForegroundMode() ?? "foreground");
    if (!supervised) {
        const acquired = await acquireDaemonLock(profile, { dataDir, mode });
        if (acquired.status === "conflict") {
            return { status: "conflict", holderPid: acquired.holderPid, holderMode: acquired.holderMode };
        }
        lock = acquired.handle;
    }
    const controller = new AbortController();
    let signals = 0;
    const onSignal = (sig) => {
        signals++;
        // 第二次信号：优雅关闭卡住时允许强制退出
        if (signals > 1)
            process.exit(128 + (sig === "SIGINT" ? 2 : 15));
        controller.abort();
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    const unwatchParent = supervised ? watchParentDeath(() => controller.abort()) : undefined;
    let readied = false;
    const ctx = {
        mode,
        dataDir,
        args: Object.freeze([...(opts.args ?? [])]),
        signal: controller.signal,
        ready(info) {
            if (readied)
                return;
            readied = true;
            notifyDaemonReady(profile, info ?? {});
        },
        untilStopped() {
            if (controller.signal.aborted)
                return Promise.resolve();
            return new Promise((resolve) => controller.signal.addEventListener("abort", () => resolve(), { once: true }));
        },
    };
    // 信号监听与 unref 的锁持有子进程都不会保活事件循环：run 未结束前由这里保活，服务无需自备常驻句柄
    const keepAlive = setInterval(() => undefined, 2 ** 31 - 1);
    let code;
    try {
        const ret = await opts.run(ctx);
        code = typeof ret === "number" ? ret : DAEMON_CLI_EXIT.OK;
    }
    catch (e) {
        err(`${label} 运行失败：${errMessage(e)}`);
        code = DAEMON_CLI_EXIT.ERROR;
    }
    clearInterval(keepAlive);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    unwatchParent?.();
    await lock?.release().catch(() => undefined);
    // run 结束即服务结束：直接退出，连同未关闭的服务一起终止，绝不在释放锁后继续运行
    process.exit(code);
}
