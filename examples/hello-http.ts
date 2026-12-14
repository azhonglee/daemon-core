/*
 * 最小完整示例：一个 HTTP 服务，具备后台常驻、崩溃自动重启、单实例、stop / status。
 *
 *   node --experimental-strip-types examples/hello-http.ts run --port 8787   # 后台启动
 *   node --experimental-strip-types examples/hello-http.ts status
 *   node --experimental-strip-types examples/hello-http.ts run -v            # 前台运行（Ctrl+C 停止）
 *   node --experimental-strip-types examples/hello-http.ts stop
 *
 * 宿主项目里把 "daemon-core" 写进 dependencies 后，写法与这里完全相同（这里经包自引用导入已编译的 dist/）。
 * 需要 Linux（flock 与 /proc）。
 */
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineDaemonProfile, runDaemonCli } from "daemon-core";

// 只需服务名与入口文件；环境变量名、超时、进程身份规则、node 参数全部自动推导
const profile = defineDaemonProfile({
  serviceName: "hello-http",
  cliFile: fileURLToPath(import.meta.url),
});

process.exitCode = await runDaemonCli(profile, {
  dataDir: process.env.HELLO_HTTP_DATA_DIR ?? path.join(os.homedir(), ".hello-http"),
  async run(ctx) {
    const i = ctx.args.indexOf("--port");
    const port = i >= 0 ? Number(ctx.args[i + 1]) : 8787;
    const server = http.createServer((_req, res) => res.end(`hello from pid ${process.pid}\n`));
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));

    ctx.ready({ address: `http://127.0.0.1:${port}` }); // 后台 run 等到这里才报告启动成功
    await ctx.untilStopped(); // SIGTERM / Ctrl+C / supervisor 退出
    await new Promise<void>((resolve) => server.close(() => resolve()));
  },
});
