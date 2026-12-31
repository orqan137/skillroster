import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { addProjectSkill, createProject, publishSkill } from "@skillspace/core";
import { simpleGit } from "simple-git";
import { expect, it } from "vitest";
import { saveTeamConnection } from "./config.js";
import { writeLocalProjectConfig } from "./project-config.js";

it("previews all requested targets offline without writing skills or installing OpenCode", async () => {
  const root = await mkdtemp(join(tmpdir(), "skillroster-sync-"));
  try {
    const registry = join(root, "team");
    const project = join(root, "project");
    const config = join(root, "config.yaml");
    await mkdir(registry);
    const git = simpleGit(registry);
    await git.init();
    // Any attempt to pull during the preview will fail.
    await git.addRemote("origin", join(root, "missing.git"));
    await writeFile(join(registry, "skillspace.yaml"), "kind: Team\n");
    await saveTeamConnection("test", { directory: registry, member: "alex" }, config);
    await writeLocalProjectConfig(project, await createProject(registry, {
      name: "web", displayName: "Web", tags: [], verificationCommands: [], createdBy: "alex",
    }));
    await writeFile(join(root, "SKILL.md"), "---\nname: test\ndescription: Test\n---\n");
    await publishSkill(registry, { sourceDirectory: root, owner: "alex", version: "1.0.0" });
    await addProjectSkill(registry, "web", "alex/test", "1.0.0");
    const installed = join(project, ".agents", "skills", "test");
    await mkdir(installed, { recursive: true });
    await writeFile(join(installed, "SKILL.md"), "private edit");
    await writeFile(join(installed, "notes.txt"), "private notes");
    const before = await readdir(project, { recursive: true });
    const cli = fileURLToPath(new URL("./index.ts", import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [
      "--import", "tsx", cli, "sync", "--directory", project, "--target", "codex", "opencode", "--dry-run",
    ], { env: { ...process.env, SKILLSPACE_CONFIG: config } });
    expect(stdout).toContain("local registry");
    expect(stdout).toContain("alex/test@1.0.0");
    expect(stdout).toMatch(/Codex.*changed "test\/SKILL.md".*removed "test\/notes.txt".*OpenCode.*added "test\/SKILL.md"/s);
    expect(stdout).not.toContain("private");
    expect(await readdir(project, { recursive: true })).toEqual(before);
    expect(await readFile(join(installed, "SKILL.md"), "utf8")).toBe("private edit");
    expect(await readFile(join(installed, "notes.txt"), "utf8")).toBe("private notes");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
