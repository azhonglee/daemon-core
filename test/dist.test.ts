/*
 * 发布产物一致性：宿主经 git tag 直接安装已提交的 dist/，因此 dist 必须与 src 同步。
 * 这里校验导出清单一致；CI 另外以 `npm run check:dist` 重新编译并要求 dist 零差异。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("dist", () => {
  it("dist/index.js 与 src/index.ts 的运行时导出完全一致，且存在类型声明", async () => {
    const src = await import("../src/index.ts");
    const dist = (await import(path.join(ROOT, "dist", "index.js"))) as Record<string, unknown>;
    assert.deepEqual(Object.keys(dist).sort(), Object.keys(src).sort());
    assert.ok(fs.existsSync(path.join(ROOT, "dist", "index.d.ts")));
  });

  it("package.json exports 指向 dist，且发布清单只含 dist", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
      exports: Record<string, { types?: string; default?: string } | string>;
      files: string[];
      dependencies?: Record<string, string>;
    };
    assert.deepEqual(pkg.exports["."], { types: "./dist/index.d.ts", default: "./dist/index.js" });
    assert.deepEqual(pkg.files, ["dist"]);
    assert.equal(pkg.dependencies, undefined, "daemon-core 必须保持零运行时依赖");
  });

  it("package.json bin 指向带 shebang 与可执行位的 dist/bin.js（独立 CLI 入口）", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { bin?: Record<string, string> };
    assert.deepEqual(pkg.bin, { "daemon-core": "dist/bin.js" });
    const binFile = path.join(ROOT, "dist", "bin.js");
    assert.ok(fs.readFileSync(binFile, "utf8").startsWith("#!/usr/bin/env node\n"), "dist/bin.js 需以 shebang 开头");
    assert.ok((fs.statSync(binFile).mode & 0o111) !== 0, "dist/bin.js 需带可执行位（git checkout 后可直接运行）");
  });

  it("src 仅依赖 node: 内置模块与包内相对模块（core.ts 零本地导入）", () => {
    const srcDir = path.join(ROOT, "src");
    const files = fs.readdirSync(srcDir).filter((f) => f.endsWith(".ts"));
    assert.ok(files.includes("index.ts"));
    for (const f of files) {
      const text = fs.readFileSync(path.join(srcDir, f), "utf8");
      const { importedFiles } = ts.preProcessFile(text, true, true);
      for (const { fileName: spec } of importedFiles) {
        if (spec.startsWith("./")) {
          assert.notEqual(f, "core.ts", `core.ts 是内核，禁止本地导入：${spec}`);
          assert.match(spec, /^\.\/[a-z-]+\.ts$/, `${f}: 相对导入须带 .ts 后缀：${spec}`);
          assert.ok(fs.existsSync(path.join(srcDir, spec)), `${f}: ${spec} 不存在`);
        } else {
          assert.match(spec, /^node:/, `${f}: 非内置导入：${spec}`);
        }
      }
    }
  });
});
