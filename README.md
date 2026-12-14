# daemon-core

零外部依赖的 Node.js 后台常驻与单实例管理内核（支持 Linux，要求 Node.js `>= 22.13`）。

提供三种接入层次，底层共用同一套锁、看护循环与进程身份核验机制：

| 使用方式 | 适用场景 | 入口 |
|---|---|---|
| **独立 CLI** | 不写代码，直接把任意命令作为后台常驻服务运行 | `daemon-core run <name> -- <command>` |
| **开箱即用库** | 给自己的 Node.js 服务加上 `run / run -v / stop / status` 命令行 | `defineDaemonProfile` + `runDaemonCli` |
| **底层内核 API** | 宿主已有复杂 CLI，按需组合锁、看护循环与停机流程 | `runDaemonService` / `core.ts` 公开函数 |

## 核心机制

- **单实例独占锁**：由轻量 lock-holder 子进程经 `flock` 持有 `<dataDir>/daemon.lock`，后台 supervisor、前台 `run -v`、systemd 与容器 PID 1 共用同一把锁，不向 worker 或孙进程泄漏锁 fd。
- **supervisor 看护循环**：经 fd 3 匿名管道完成就绪握手，仅在首次真实就绪后启用崩溃自动重启；遇到不可重试退出码（默认 `78`）立即停止；内置按大小轮转日志（默认 20 MiB，保留 1 份 `.1` 备份）并支持 `SIGHUP` 热重开。
- **安全停机（`stop`）**：先向主进程发 `SIGTERM` 等待优雅退出，超时后 `SIGKILL` 进程组；发送 `SIGTERM` 前与超时升级 `SIGKILL` 前都会按 `/proc/<pid>/cmdline`（相对路径结合 `cwd`，跨目录 checkout 结合 `package.json` 的 `name`）复核目标命令行身份，防止误杀无关进程；自动拒绝停止前台、systemd 或容器主进程实例。
- **托管环境检测**：`detectManagedForegroundMode` 自动识别 systemd 与容器 PID 1，在这类环境下保持前台运行，避免与外部进程管理器冲突。

## 独立使用（不写代码）

### 安装与快速上手

```bash
# 全局安装（已依赖 daemon-core 的项目可直接用 npx daemon-core）
npm i -g daemon-core

daemon-core run web -- python3 -m http.server 8000   # 后台常驻：单实例、崩溃重启、日志轮转
daemon-core status web                                # 查看状态（退出码 0 运行中 / 3 未运行）
daemon-core status web --json                         # 输出 PID、命令与路径（JSON）
daemon-core list                                      # 列出默认目录下的全部服务
daemon-core stop web                                  # 优雅停止整棵进程树
```

### 命令

| 命令 | 说明 |
|---|---|
| `daemon-core run <name> [选项] -- <command> [args…]` | 后台常驻启动；输出写入 `<dataDir>/logs/daemon.log`（20 MiB 轮转）；同名服务已在运行时不重复启动 |
| `daemon-core run <name> -v -- <command> [args…]` | 前台运行（`--foreground`），退出码即命令自身退出码；systemd / 容器 PID 1 下自动前台 |
| `daemon-core stop <name>` | 优雅停止服务；只终止通过身份核验的进程 |
| `daemon-core status <name> [--json]` | 查看运行状态（退出码 `0` 运行中，`3` 未运行） |
| `daemon-core list [--json]` | 列出 `$DAEMON_CORE_HOME`（默认 `~/.daemon-core`）下所有已初始化（含 `daemon.lock`）的服务 |
| `daemon-core --version` | 打印当前版本（也可写 `-V`） |

### 选项

| 选项 | 适用命令 | 默认值 | 说明 |
|---|---|---|---|
| `-v, --foreground` | `run` | 关闭 | 前台运行，不启 supervisor，也不自动重启 |
| `--ready-after <ms>` | `run` | `1000` | 命令存活满该时长即视为启动成功：`run` 此时返回 `0`，崩溃自动重启也从此时启用；在此之前退出则判定启动失败并返回最后输出 |
| `--restart-delay <ms>` | `run` | `5000` | 崩溃后重启间隔（最小 `50`）；命令以 `78` 退出则不再重启 |
| `--stop-timeout <ms>` | `run` | `10000` | 停止时发 `SIGTERM` 后最多等待多久再 `SIGKILL` 命令进程组（进程组清空即结束，不必等满） |
| `--data-dir <dir>` | `run` / `stop` / `status` | `$DAEMON_CORE_HOME/<name>`（默认 `~/.daemon-core/<name>`） | 存放锁、日志与命令记录的目录（`stop` / `status` 需传同一目录；自定义目录的服务不会出现在 `list` 中） |
| `--json` | `status` / `list` | 关闭 | 以 JSON 格式输出状态信息 |

### 行为与进程管理

- **参数与命令要求**：选项必须写在 `--` 之前，`--` 之后的内容原样作为待托管命令直接执行（不经 shell；需要管道或重定向时写 `-- sh -c '…'`）。命令继承 `run` 时的工作目录与环境变量，且必须保持在前台运行（不要自行 daemonize，否则会被判为就绪前退出）。
- **重启规则**：后台模式下，首次就绪后的任何退出（包括退出码 `0`）都会在 `--restart-delay` 后重启，只有退出码 `78` 例外；前台 `-v` 不重启，命令退出即结束。
- **进程组停机**：命令运行在独立会话 / 进程组中。停止时向**整个进程组**发送 `SIGTERM` 并等待清空，超时才 `SIGKILL`；命令自行退出时立即清扫残留在同组里的后代。`sh -c`、`npm start` 这类不转发信号的包装进程也能被完整、优雅地停掉（自行 `setsid` 脱离进程组的后代不在管辖范围内）。
- **日志管道隔离**：后台运行时命令的 stdout / stderr 经托管进程转发给 supervisor 写日志（不是终端），supervisor 的日志管道不暴露给命令或其后代，因此后代占用输出管道不会阻断 supervisor 感知退出与重启。
- **异常孤儿兜底**：进程结构为 `supervisor → 托管进程 → 命令`。托管进程会把命令的 PID、启动时间与系统 boot id 写入 `<dataDir>/command.json`；若托管进程被 `kill -9` 来不及清理，下一次重启拉起新命令前以及 `stop` 结束后，都会核验这三项身份并确认目标仍是进程组组长，再对仍存活的同一个实例补上优雅停机。任意一项对不上或无法读取 `/proc` 时一律不动（命令组长已退出、仅剩同组后代时也不动）。

实现完全组装在库 API 之上（见 [src/standalone.ts](src/standalone.ts)）。

## 作为库使用（开箱即用）

### 安装与最小示例

```jsonc
// package.json
{
  "name": "my-svc",
  "type": "module",
  "dependencies": {
    "daemon-core": "^0.3.1"
  }
}
```

```ts
// src/cli.ts
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineDaemonProfile, runDaemonCli } from "daemon-core";

const profile = defineDaemonProfile({
  serviceName: "my-svc",
  cliFile: fileURLToPath(import.meta.url),
});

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

完整可运行示例见 [examples/hello-http.ts](examples/hello-http.ts)。

### 自动获得的命令与约定

| 命令 | 说明 |
|---|---|
| `my-svc run [服务参数…]` | 后台常驻；首次就绪后崩溃按 `restartDelayMs` 自动重启；日志写入 `<dataDir>/logs/daemon.log` |
| `my-svc run -v [服务参数…]` | 前台运行（`--foreground`）；systemd / 容器 PID 1 下自动前台 |
| `my-svc stop` | `SIGTERM` 等待优雅退出，超时 `SIGKILL` 进程组；只杀通过身份核验的进程 |
| `my-svc status [--json]` | 查看状态（退出码 `0` 运行中，`3` 未运行） |

- **退出码**：`0` 正常、`1` 运行错误、`2` 用法错误、`3` 未运行（`status`）或实例冲突（前台 `run -v`）。
- **参数透传**：命令必须写在最前（`my-svc run --config x`）；未识别的参数及 `--` 之后的全部参数进入 `ctx.args`（若需把 `-v` / `--json` / `--help` 传给服务，请放在 `--` 之后）。`dataDir` 支持传函数 `(args) => string`，便于按 `--config` 动态计算。
- **生命周期与保活**：等待期间 CLI 自动保持事件循环存活，服务无需自备常驻句柄。`run` 返回或抛错即视为服务结束：释放锁后进程以返回值直接退出（默认 `0`，抛错为 `1`；返回 `78` 时 supervisor 不再重启），防止出现“锁已释放但服务仍在运行”的状态。

### 默认配置（`defineDaemonProfile`）

只需传入 `serviceName` 与 `cliFile`，其余配置自动推导，且均可逐项覆盖：

| 配置项 | 默认推导规则 |
|---|---|
| 环境变量名 | 前缀取 `serviceName` 大写下划线（如 `my-svc` → `MY_SVC`），生成 `*_DAEMON_LOCK_FILE`、`*_DAEMON_LOG_FILE`、`*_DAEMON_LOG_MAX_BYTES`、`*_DAEMON_READY_FD`、`*_DAEMON_RESTART_DELAY_MS`（统一带 `_DAEMON_`，避免与宿主自有变量冲突） |
| 重启与超时 | 重启间隔 `5s`、启动就绪超时 `15s`、优雅停止超时 `20s`（经 `timeouts` 覆盖） |
| 日志与轮转 | 文件名 `daemon.log`、单文件上限 `20 MiB`（`timeouts.logMaxBytes` 覆盖）+ 1 份 `.1` 备份 |
| 进程身份 | `packageName` 取从 `cliFile` 向上找到的最近 `package.json` 的 `name`；`scriptSuffixes` 取 `cliFile` 相对项目根的路径 |
| Node 参数 | `.ts` / `.mts` / `.cts` 入口默认带 `--experimental-strip-types` 与 `--disable-warning=ExperimentalWarning`；其他入口（如 `.js` / `.mjs`）为空 `[]` |
| 不可重试退出码 | `[78]`（`EX_CONFIG`） |
| systemd 提示 | 提示使用 `systemctl stop <serviceName>`（或 `--user`） |

## 进阶：自定义 CLI 与底层 API

- **复用标准 worker 壳（`runDaemonService`）**：若宿主已有自己的命令行解析，但想沿用标准的前台持锁、`--_supervised` 父进程持锁核验、信号转 `ctx.signal`、事件循环保活、就绪通知及“结束即退出”行为，可直接调用 `runDaemonService(profile, { dataDir, supervised, run })`。正常路径不会返回；仅当服务未能启动时返回拒绝原因（`not_supervised` 或 `conflict`）。独立 CLI 就是基于它组装的。
- **直接调用底层内核（`core.ts`）**：需要高度定制启动参数、强杀前后钩子（`prepareForceKill`）或自定义子进程启动器（`runner`）时，可直接调用 `startDaemon`、`runSupervisor`、`stopDaemon`、`acquireDaemonLock`、`notifyDaemonReady`、`watchParentDeath`、`detectManagedForegroundMode` 等公开函数并手写 `DaemonProfile`。
  - 宿主入口会被内核以 `node <profile.nodeArgs> <cliFile> run --_supervisor …` 与 `… run -v --_supervised …` 重新拉起，宿主 CLI 需自行识别并分派这两个内部参数（`runDaemonCli` 即标准参考实现）。

## 平台与运行环境

- **Node.js**：`>= 22.13`（原生 ESM；`.ts` 入口依赖内置 `--experimental-strip-types`）。
- **操作系统**：仅支持 **Linux**（依赖 `flock` 命令与 `/proc` 文件系统；Alpine 的 busybox 已自带 `flock`）。
- **macOS**：`run` 会因缺少 `flock` 直接报错；即使手动安装 `flock`，由于没有 `/proc`，进程身份核验恒为否，`stop` 会 fail-closed 拒绝终止进程。单元测试中与平台无关的用例可在 macOS 运行，Linux 端到端用例会自动跳过。

## 开发与发布

### 源码结构

| 文件 | 职责与边界 |
|---|---|
| [src/core.ts](src/core.ts) | 守护进程内核（仅依赖 `node:*`，**零本地导入**） |
| [src/profile.ts](src/profile.ts) | 默认配置推导（`defineDaemonProfile`） |
| [src/cli.ts](src/cli.ts) | 开箱即用 CLI（`runDaemonCli`）与 worker 壳（`runDaemonService`） |
| [src/index.ts](src/index.ts) | 库公开入口，仅再导出 `core.ts` / `profile.ts` / `cli.ts` |
| [src/standalone.ts](src/standalone.ts) | 独立 CLI 与外部命令进程组托管（不从库入口导出） |
| [src/bin.ts](src/bin.ts) | `daemon-core` 可执行入口 |

### 本地校验

```bash
npm ci
npm run check           # typecheck + build + test（端到端用例在非 Linux 自动跳过）
npm run check:dist      # 重新编译并要求 dist/ 零差异
npm run check:lockfile  # 校验 package-lock.json 仅含官方来源
```

### 为什么提交 `dist/`

Node.js 拒绝对 `node_modules` 内的 `.ts` 文件执行类型剥离（`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`），因此仓库直接提交 `tsc` 编译后的 `dist/`（含 `.js` 与 `.d.ts`），宿主安装时无需额外构建步骤。

### 发布步骤

1. 修改 `src/` 并补充对应测试，运行 `npm run check`（端到端用例执行的是 `dist/`，会先自动编译）。
2. 将 `src/`、测试与重新编译的 `dist/` **一并提交**并推送到 `main`，等待 CI 变绿（CI 会执行 `check:dist`）。
3. 升级版本号（如 `npm version <x.y.z> --no-git-tag-version`，同步更新 `package.json` 与 `package-lock.json`）并提交，在干净工作区运行 `npm run release:check` 确认全部通过，再打 annotated tag 并推送：
   ```bash
   git tag -a vX.Y.Z -m vX.Y.Z
   git push origin main vX.Y.Z
   ```
   [publish.yml](.github/workflows/publish.yml) 会校验 tag 名与 `package.json` 的 `version` 一致，并通过 npm Trusted Publishing（OIDC）自动发布到 npm 官方 registry（**首次发布新包**需先本地执行 `npm login && npm publish`，再到 npmjs.com 包设置页绑定 Trusted Publisher）。
4. 在依赖本包的宿主项目中升级 `daemon-core` 版本，重新安装依赖并运行对应全量校验。

## License

[MIT](LICENSE)
