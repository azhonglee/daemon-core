/*
 * daemon-core 公开入口。
 *   - 开箱即用：defineDaemonProfile（默认配置）+ runDaemonCli（run / run -v / stop / status 命令行）；
 *   - 底层内核：core.ts 的 startDaemon / runSupervisor / stopDaemon / acquireDaemonLock 等（供自带复杂 CLI 的宿主直接组装）。
 * 独立 CLI（`daemon-core run <name> -- <command>`，standalone.ts + bin.ts）是包的 `bin`，不属于库 API，不在这里导出。
 */
export * from "./core.js";
export * from "./profile.js";
export * from "./cli.js";
