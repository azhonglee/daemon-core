# AGENTS.md — daemon-core

- 只依赖 `node:` 内置模块，禁止新增运行时依赖（`test/dist.test.ts` 守卫）。`src/core.ts` 是内核（零本地导入），`profile.ts`（默认配置）与 `cli.ts`（命令行）只在其公开 API 之上组装，`index.ts` 只做再导出。`standalone.ts`（独立 CLI：`daemon-core run <name> -- <command>`）与 `bin.ts`（包的 `bin` 入口）同样只在公开 API 之上组装，不从 `index.ts` 导出。
- 独立 CLI 托管的是外部命令：对命令进程组发信号前必须先核验身份（`command.json` 的 PID + 启动时间 + boot id），核验不了一律不动；记录文件只由持锁一侧（托管进程）写入与删除。
- 新增/修改公开 API 必须保持向后兼容（部分宿主项目会直接调用底层 API）；破坏性变更升主版本号。
- TypeScript：`strict`、`erasableSyntaxOnly`、`verbatimModuleSyntax`；禁止 `enum` / `namespace` / 构造函数参数属性；纯类型用 `import type`。
- 修改 `src/` 后必须 `npm run build` 并把 `dist/` 一起提交；CI `check:dist` 要求零差异。
- 行为变更必须补测试；端到端用例依赖 Linux `flock` 与 `/proc`，在 macOS 上会跳过，以 CI（Ubuntu）为准。
- 这是承载单实例锁、进程身份核验与进程组强杀的安全/可靠性内核，任何放宽身份核验或锁语义的改动需要显式回归测试。
- 发布：升版本 → 跑 `npm run release:check` → tag `vX.Y.Z`（推送 tag 由 `.github/workflows/publish.yml` 经 npm OIDC 自动发包；首次发包须先本地 `npm publish` 并在 npmjs.com 绑定 Trusted Publisher） → 依赖本包的宿主项目更新版本并各自跑全量校验。
