// 防止本机 npm 镜像地址写进 package-lock.json（CI 与其他机器无法访问）：resolved 只允许官方 registry 或 GitHub git 依赖。
import fs from "node:fs";

const ALLOWED = [
  /^https:\/\/registry\.npmjs\.org\//,
  /^git\+https:\/\/github\.com\//,
  /^git\+ssh:\/\/git@github\.com\//,
];
const lock = JSON.parse(fs.readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
const bad = Object.entries(lock.packages ?? {})
  .filter(([name, meta]) => name && meta.resolved && !ALLOWED.some((re) => re.test(meta.resolved)))
  .map(([name, meta]) => `${name}: ${meta.resolved}`);
if (bad.length) {
  console.error(`package-lock.json 含非官方来源（请用 --registry=https://registry.npmjs.org 重新安装）：\n${bad.join("\n")}`);
  process.exit(1);
}
console.log("package-lock.json resolved 来源检查通过");
