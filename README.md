# daemon-core

零外部依赖的 Node 后台常驻与单实例管理内核。两种用法：

- **独立使用**：自带 `daemon-core` 命令，不写代码就能把任意命令变成单实例后台常驻服务——`daemon-core run web -- python3 -m http.server`；
- **作为库**：`defineDaemonProfile` + `runDaemonCli` 两个调用，给自己的 Node 服务加上 `run / run -v / stop / status` 命令行。

两种用法共用同一套机制：

- **单实例锁**：lock-holder 子进程经 `flock` 持有 `<data_dir>/daemon.lock`，supervisor / 前台 `run -v` / systemd / 容器 PID 1 共用同一把锁。
- **supervisor**：fd 3 就绪握手、就绪后崩溃按退避自动重启、`nonRetryableExitCodes`（如 78）立即停止、按大小轮转日志与 SIGHUP 重开。
- **stop**：先 SIGTERM 主进程并等待优雅退出，超时再 SIGKILL 整个进程组；只杀通过身份核验（`/proc/<pid>/cmdline` + `cwd` + 项目包名）的进程。
- **托管检测**：`detectManagedForegroundMode` 识别 systemd / 容器，托管时保持前台。

## 独立使用（不写代码）

```bash
npm i -g daemon-core                                   # 已依赖 daemon-core 的项目里直接用 npx daemon-core

daemon-core run web -- python3 -m http.server 8000     # 后台常驻：单实例、崩溃自动重启、日志轮转
daemon-core status web                                 # 退出码 0 运行中 / 3 未运行；--json 给出 PID、命令与路径
daemon-core list                                       # 列出全部服务
daemon-core stop web                                   # 优雅停止整棵进程树
```

| 命令 | 作用 |
|---|---|
| `daemon-core run <name> [选项] -- <command> [args…]` | 后台常驻；命令的输出写入 `<数据目录>/logs/daemon.log`（20 MiB 轮转）；同名服务已在运行时不重复启动 |
| `daemon-core run <name> -v -- <command>` | 前台运行（`--foreground`），退出码即命令的退出码；systemd / 容器 PID 1 下自动前台 |
| `daemon-core stop <name>` | 停止；只杀通过身份核验的进程 |
| `daemon-core status <name> [--json]` | 退出码 0 运行中 / 3 未运行 |
| `daemon-core list [--json]` | 列出默认位置（`$DAEMON_CORE_HOME`）下的全部服务 |

| `run` 选项 | 默认 | 含义 |
|---|---|---|
| `--ready-after <ms>` | 1000 | 命令存活满该时长即视为启动成功：`run` 此时才返回 0，崩溃自动重启也只在首次就绪后启用；在此之前退出则 `run` 报告启动失败并给出命令最后的输出 |
| `--restart-delay <ms>` | 5000 | 崩溃后重启间隔；命令以 `78` 退出则不再重启 |
| `--stop-timeout <ms>` | 10000 | 停止时 SIGTERM 后最多等多久再 SIGKILL（进程组清空即结束，不必等满） |
| `--data-dir <dir>` | `$DAEMON_CORE_HOME/<name>`，即 `~/.daemon-core/<name>` | 锁与日志所在目录（`stop` / `status` 需给同一个目录；这类服务不出现在 `list` 里） |

- 选项写在 `--` 之前，`--` 之后的内容原样作为要托管的命令（不经 shell；需要管道、重定向时写 `-- sh -c '…'`）。命令继承 `run` 时的工作目录与环境变量；`daemon-core --version` 打印版本。
- 命令必须保持在前台运行（不要自己后台化 / daemonize），否则会被当作“就绪前退出”。就绪后的任何退出（包括退出码 0）都会在 `--restart-delay` 后重启，只有 `78` 例外；前台 `-v` 不重启，命令退出即结束。
- 命令运行在独立的会话 / 进程组里：停止时 SIGTERM 发给**整个进程组**并等它清空，超过 `--stop-timeout` 才 SIGKILL；命令自行退出时立即清扫它留下的同组后代。所以 `sh -c`、`npm start` 这类不转发信号的包装也能完整、优雅地停掉。自行 `setsid` 脱离进程组的后代不在管辖范围内。
- 后台运行时命令的 stdout / stderr 是管道（经托管进程转给 supervisor 写日志），不是终端。
- 进程结构是 supervisor → 托管进程 → 命令。托管进程被 `kill -9` 时来不及清理命令，为此它把命令的 PID + 启动时间 + boot id 记在 `<数据目录>/command.json`：supervisor 重新拉起命令前、以及 `stop` 结束后，都会按记录对仍存活的同一个进程补上同样的停止流程。这是尽力而为的保险——三项身份任何一项对不上或读不到 `/proc` 时不动任何进程；命令本身已退出、只剩同组后代时也不动。
- 实现只在下文的库 API 之上组装（[src/standalone.ts](src/standalone.ts)），锁、supervisor、身份核验与库用法完全相同。

## 作为库使用（开箱即用）

```jsonc
// package.json
"dependencies": {
  "daemon-core": "^0.3.0"
}
```

```ts
// src/cli.ts
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineDaemonProfile, runDaemonCli } from "daemon-core";

const profile = defineDaemonProfile({ serviceName: "my-svc", cliFile: fileURLToPath(import.meta.url) });

process.exitCode = await runDaemonCli(profile, {
  dataDir: path.join(os.homedir(), ".my-svc"),
  async run(ctx) {
    const server = await startMyServer(ctx.args);
    ctx.ready({ address: server.address }); // 后台 run 等到这里才报告启动成功
    await ctx.untilStopped();               // SIGTERM / Ctrl+C / supervisor 退出
    await server.close();
  },
});
```

得到的命令行：

| 命令 | 作用 |
|---|---|
| `my-svc run [服务参数…]` | 后台常驻；就绪后崩溃按退避自动重启；日志 `<dataDir>/logs/daemon.log`（20 MiB 轮转） |
| `my-svc run -v` | 前台运行（`--foreground`）；systemd / 容器 PID 1 下自动前台 |
| `my-svc stop` | SIGTERM 主进程并等待优雅退出，超时 SIGKILL 进程组；只杀通过身份核验的进程 |
| `my-svc status [--json]` | 退出码 0 运行中 / 3 未运行 |

- `run` 里未识别的参数（以及 `--` 之后的全部参数）原样进入 `ctx.args`；`dataDir` 也可以写成 `(args) => …`，例如按 `--config` 计算。
- 命令必须写在最前（`my-svc run --config x`）；`-v` / `--json` / `--help` 若是给服务的参数，放在 `--` 之后。
- `run` 返回（或抛错）即服务结束，进程随即以返回值退出（默认 0、抛错 1；返回 `78` 时 supervisor 不再重启）。等待期间 CLI 负责保活，服务不需要自备常驻句柄。
- 完整可运行示例见 [examples/hello-http.ts](examples/hello-http.ts)。

### 默认配置（`defineDaemonProfile`）

只需 `serviceName` 与 `cliFile`，其余自动推导，均可逐项覆盖：

| 项 | 默认值 |
|---|---|
| 环境变量 | 前缀 = serviceName 大写下划线（`my-svc` → `MY_SVC`）：`_DAEMON_LOCK_FILE`、`_DAEMON_LOG_FILE`、`_DAEMON_LOG_MAX_BYTES`、`_DAEMON_READY_FD`、`_DAEMON_RESTART_DELAY_MS`（统一带 `_DAEMON_`，不与宿主自己的 `MY_SVC_LOG` 等冲突） |
| 超时 | 重启间隔 5s、启动就绪 15s、优雅停止 20s、日志上限 20 MiB（`timeouts` 覆盖） |
| 进程身份 | `packageName` = cliFile 向上最近的 `package.json` 的 `name`；脚本后缀 = cliFile 相对项目根的路径 |
| worker node 参数 | `.ts/.mts/.cts` 入口带 `--experimental-strip-types`，`.js` 入口为空 |
| 不可重试退出码 | `[78]` |
| 日志文件 | `daemon.log`；systemd 下 `stop` 提示 `systemctl stop <serviceName>` |

## 平台要求

两种用法都只支持 Linux（需要 `flock` 命令与 `/proc`；Alpine 的 busybox 自带 `flock`）。macOS 上 `run` 会因缺少 `flock` 直接报错；即使装了 `flock`，没有 `/proc` 时身份核验恒为否，`stop` 会拒绝终止进程。

## 底层 API

如果宿主自带较复杂的 CLI，不适合直接套用 `runDaemonCli`，可以直接调用底层内核：`startDaemon` / `runSupervisor` / `stopDaemon` / `acquireDaemonLock` /
`notifyDaemonReady` / `watchParentDeath` 等，自行组装完整 `DaemonProfile`。宿主入口会以
`node <profile.nodeArgs> <cliFile> run --_supervisor …` 与 `… run -v --_supervised …` 被重新拉起，CLI 需自行分派（`runDaemonCli` 就是这套分派的标准实现）。

自带命令行解析、但想沿用标准 worker 行为的宿主可以只用 `runDaemonService(profile, { dataDir, supervised, run })`：它负责前台持锁（`supervised` 时改为核验父进程确为持锁 supervisor）、信号转 `ctx.signal`、保活、就绪通知，并在 `run` 结束后释放锁、直接退出进程；仅在服务未能开始运行时返回原因（`not_supervised` / `conflict`）。独立 CLI 就是这样组装的。

## 为什么提交 dist/

Node 拒绝对 `node_modules` 内的 `.ts` 做类型剥离（`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`），
所以发布的是 `tsc` 编译后的 `dist/index.js` + `dist/index.d.ts`，宿主安装时零构建步骤。

## 开发与发布

```bash
npm ci
npm run check        # typecheck + build + test（端到端用例仅在 Linux 运行，macOS 自动跳过）
```

1. 改 `src/`（`core.ts` 内核、`profile.ts` 默认配置、`cli.ts` 命令行、`standalone.ts` + `bin.ts` 独立 CLI）并补测试（端到端用例跑的是 `dist/`，所以先 `npm run build`）。
2. 把 `src/` 与重新编译的 `dist/` **一起提交**，推到 main，**等 main 的 CI 变绿**（`check:dist` 会重新编译并要求零差异）。
3. 升 `package.json` 版本并提交，在干净工作区跑 `npm run release:check`，再打 tag：`git tag -a vX.Y.Z -m vX.Y.Z && git push origin main vX.Y.Z`（[publish.yml](.github/workflows/publish.yml) 会校验 tag 与 version 一致并通过 npm Trusted Publishing / OIDC 自动发布到 npm 官方 registry；**首次发布新包**需先本地执行 `npm login && npm publish`，再到 npmjs.com 包设置页绑定 Trusted Publisher）。
4. 在依赖本包的宿主项目中升级 `daemon-core` 版本，重新安装依赖并运行对应校验。

## License

[MIT](LICENSE)
