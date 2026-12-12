import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isModuleMaterialPath, MODULE_MATERIAL_FILE, parseModuleMaterial, type ModuleMaterial } from "../../internal/contracts/src/steward/module-material";

export async function stageModuleMaterial(directory: string, input: {
  sourceDirectory: string;
  source: string[];
  artifacts: string[];
  build: ModuleMaterial["build"];
}) {
  const { source, artifacts, build, sourceDirectory } = input;
  function checkPath(path: string) {
    if (path === MODULE_MATERIAL_FILE || !isModuleMaterialPath(path)) throw new Error(`Unsafe staged module path: ${path}`);
  }
  const contents: ModuleMaterial["artifacts"] = [];
  async function record(path: string) {
    checkPath(path);
    const file = join(directory, path);
    const stat = await lstat(file);
    if (stat.isDirectory()) {
      for (const entry of await readdir(file)) await record(`${path}/${entry}`);
      return;
    }
    if (!stat.isFile()) throw new Error(`Module artifact must be a regular file: ${path}`);
    const sha256 = createHash("sha256").update(await readFile(file)).digest("hex");
    contents.push({ path, sha256, ...(stat.mode & 0o111 ? { executable: true } : {}) });
  }
  for (const path of artifacts) await record(path);
  const material = parseModuleMaterial({ schema: 1, source: [...source].sort(),
    artifacts: contents.sort((a, b) => a.path.localeCompare(b.path)), build });
  for (const path of source) {
    checkPath(path);
    const to = join(directory, path);
    const from = path === "module.json" ? to : join(sourceDirectory, path);
    if (!(await lstat(from)).isFile()) throw new Error(`Module source must be a regular file: ${path}`);
    if (from === to) continue;
    await mkdir(dirname(to), { recursive: true });
    await copyFile(from, to);
  }
  await writeFile(join(directory, MODULE_MATERIAL_FILE), JSON.stringify(material, null, 2) + "\n");
  return material;
}
