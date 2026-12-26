import { lstat, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

interface Change {
  target: string;
  workspace: string;
  next: string;
  previous: string;
  conflict?: string;
  backedUp: boolean;
  installed: boolean;
}

type Stage = (target: string, conflict?: string) => Promise<string>;

// Build every directory beside its destination so copying can fail without
// touching live files and each move stays on the destination filesystem.
export async function replaceSkillDirectories(prepare: (stage: Stage) => Promise<void>): Promise<void> {
  const changes: Change[] = [];
  const cleanup = new Set<string>();
  try {
    await prepare(async (target, conflict) => {
      const parent = dirname(target);
      await mkdir(parent, { recursive: true });
      const workspace = await mkdtemp(join(parent, ".skillroster-"));
      cleanup.add(workspace);
      const next = join(workspace, "next");
      await mkdir(next);
      changes.push({
        target, workspace, next, previous: join(workspace, "previous"),
        ...(conflict ? { conflict } : {}), backedUp: false, installed: false,
      });
      return next;
    });

    for (const change of changes) {
      const existing = await lstat(change.target).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (existing) {
        if (change.conflict) throw new Error(change.conflict);
        if (!existing.isDirectory()) throw new Error(`Expected a skill directory: ${change.target}`);
        await rename(change.target, change.previous);
        change.backedUp = true;
      }
      await rename(change.next, change.target);
      change.installed = true;
    }
  } catch (error) {
    const failures: Error[] = [];
    for (const change of changes.reverse()) {
      try {
        if (change.installed) await rename(change.target, change.next);
        if (change.backedUp) await rename(change.previous, change.target);
      } catch (cause) {
        // Never delete a backup if the filesystem also refuses the restore.
        cleanup.delete(change.workspace);
        failures.push(new Error(`Restore ${change.target} from ${change.workspace}`, { cause }));
      }
    }
    if (failures.length) {
      throw new AggregateError([error, ...failures], failures.map((item) => item.message).join("\n"));
    }
    throw error;
  } finally {
    await Promise.all([...cleanup].map((path) => rm(path, { recursive: true, force: true })));
  }
}
