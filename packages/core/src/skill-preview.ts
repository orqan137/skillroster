import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export interface SkillFileChange {
  kind: "added" | "changed" | "removed";
  path: string;
}

// List leaves without walking through links. Only a missing destination root
// counts as an empty install. Propagate other errors to avoid a partial preview.
async function listFiles(root: string, local: boolean): Promise<Set<string>> {
  const files = new Set<string>();
  const info = await lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (!local || error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!info) return files;
  if (!info.isDirectory()) throw new Error(`Expected a skill directory: ${root}`);

  async function visit(prefix: string): Promise<void> {
    for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
      const path = prefix + entry.name;
      if (entry.isDirectory()) await visit(`${path}/`);
      else if (local || entry.isFile()) files.add(path);
      else throw new Error(`Cannot preview non-regular release file: ${path}`);
    }
  }

  await visit("");
  return files;
}

async function sameFile(source: string, target: string): Promise<boolean> {
  const [release, local] = await Promise.all([lstat(source), lstat(target)]);
  if (!local.isFile() || release.size !== local.size || release.mode !== local.mode) return false;
  const [next, current] = await Promise.all([readFile(source), readFile(target)]);
  return next.equals(current);
}

export async function previewSkillFiles(source: string, target: string): Promise<SkillFileChange[]> {
  const [release, local] = await Promise.all([listFiles(source, false), listFiles(target, true)]);
  const changes: SkillFileChange[] = [];
  for (const path of [...new Set([...release, ...local])].sort()) {
    if (!local.has(path)) changes.push({ kind: "added", path });
    else if (!release.has(path)) changes.push({ kind: "removed", path });
    else if (!(await sameFile(join(source, path), join(target, path)))) {
      changes.push({ kind: "changed", path });
    }
  }
  return changes;
}
