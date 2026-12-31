import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { addProjectSkill, createProject, installProjectSkills, previewProjectSkills, publishSkill } from "./store.js";

// Exercise the real filesystem, but make copy/rename failures reproducible on every OS.
vi.mock(import("node:fs/promises"), async (load) => {
  const fs = await load();
  return { ...fs, copyFile: vi.fn(fs.copyFile), cp: vi.fn(fs.cp), rename: vi.fn(fs.rename) };
});

let root: string;
const input = { owner: "hong", version: "1.0.0" };
const name = "spring-review";
const original = "---\nname: spring-review\ndescription: Review Spring code\n---\nOriginal";
const updated = original.replace("Original", "Updated");

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "skillroster-update-"));
  await writeFile(join(root, "SKILL.md"), original);
  await publishSkill(root, { ...input, sourceDirectory: root });
  await writeFile(join(root, "SKILL.md"), updated);
});

afterEach(async () => {
  vi.resetAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function failReplacements(target: string, count = 1) {
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  let remaining = count;
  vi.mocked(rename).mockImplementation(async (from, to) => {
    if (to === target && remaining > 0) {
      remaining -= 1;
      throw new Error("Cannot rename");
    }
    await fs.rename(from, to);
  });
}

it.each(["copy", "rename"])("preserves the current skill and permits a retry after a publication %s failure", async (failure) => {
  const current = join(root, "skills", input.owner, name);
  const releases = join(root, "releases", input.owner, name);
  const metadata = await readFile(join(current, "skill.yaml"), "utf8");
  const next = { ...input, sourceDirectory: root, version: "1.1.0" };
  if (failure === "copy") vi.mocked(copyFile).mockRejectedValueOnce(new Error("Cannot copy"));
  else await failReplacements(current);

  await expect(publishSkill(root, next)).rejects.toThrow(`Cannot ${failure}`);
  expect(await readFile(join(current, "SKILL.md"), "utf8")).toBe(original);
  expect(await readFile(join(current, "skill.yaml"), "utf8")).toBe(metadata);
  expect(await readdir(dirname(current))).toEqual([name]);
  expect(await readdir(releases)).toEqual([input.version]);

  await publishSkill(root, next);
  expect(await readFile(join(current, "SKILL.md"), "utf8")).toBe(updated);
  expect(await readFile(join(releases, input.version, "SKILL.md"), "utf8")).toBe(original);
  expect(await readFile(join(releases, next.version, "SKILL.md"), "utf8")).toBe(updated);
});

it.each(["copy", "rename"])("preserves all agents' local edits after an installation %s failure", async (failure) => {
  await createProject(root, { name: "web", displayName: "Web", tags: [], verificationCommands: [], createdBy: input.owner });
  await addProjectSkill(root, "web", `${input.owner}/${name}`, input.version);
  const local = join(root, "project");
  const targets = [".agents", ".opencode"].map((dir) => join(local, dir, "skills", name));
  for (const target of targets) {
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "SKILL.md"), "Local version");
  }
  if (failure === "copy") vi.mocked(cp).mockRejectedValueOnce(new Error("Cannot copy"));
  else await failReplacements(join(local, ".opencode", "skills", name));

  const install = () => installProjectSkills(root, "web", local, ["codex", "opencode"]);
  await expect(install()).rejects.toThrow(`Cannot ${failure}`);
  for (const target of targets) {
    expect(await readFile(join(target, "SKILL.md"), "utf8")).toBe("Local version");
    expect(await readdir(dirname(target))).toEqual([name]);
  }

  await install();
  for (const target of targets) {
    expect(await readFile(join(target, "SKILL.md"), "utf8")).toBe(original);
    expect(await readdir(dirname(target))).toEqual([name]);
  }
});

it("rejects an occupied release path without replacing the active skill", async () => {
  const blocked = join(root, "releases", input.owner, name, "1.1.0");
  await writeFile(blocked, "Existing file");
  await expect(publishSkill(root, { ...input, sourceDirectory: root, version: "1.1.0" }))
    .rejects.toThrow("Skill release already exists");
  expect(await readFile(blocked, "utf8")).toBe("Existing file");
  expect(await readFile(join(root, "skills", input.owner, name, "SKILL.md"), "utf8")).toBe(original);
});

it("keeps the first target untouched if a later staging directory cannot be created", async () => {
  await createProject(root, { name: "web", displayName: "Web", tags: [], verificationCommands: [], createdBy: input.owner });
  await addProjectSkill(root, "web", `${input.owner}/${name}`, input.version);
  const local = join(root, "project");
  const first = join(local, ".agents", "skills", name);
  await mkdir(first, { recursive: true });
  await writeFile(join(first, "SKILL.md"), "Local edit");
  await writeFile(join(local, ".opencode"), "Not a directory");
  await expect(installProjectSkills(root, "web", local, ["codex", "opencode"])).rejects.toThrow();
  expect(await readFile(join(first, "SKILL.md"), "utf8")).toBe("Local edit");
  expect(await readdir(dirname(first))).toEqual([name]);
});

it("retains a recoverable backup if the replacement and restore both fail", async () => {
  const owner = join(root, "skills", input.owner);
  await failReplacements(join(owner, name), 2);
  await expect(publishSkill(root, { ...input, sourceDirectory: root, version: "1.1.0" }))
    .rejects.toThrow(AggregateError);
  const [backup] = await readdir(owner);
  expect(backup).toMatch(/^\.skillroster-/);
  expect(await readFile(join(owner, String(backup), "previous", "SKILL.md"), "utf8")).toBe(original);
  expect(await readdir(join(root, "releases", input.owner, name))).toEqual([input.version]);
});

it("previews file replacements for each agent and matches a subsequent install", async () => {
  await createProject(root, { name: "web", displayName: "Web", tags: [], verificationCommands: [], createdBy: input.owner });
  const binary = join(root, "sample.bin");
  await writeFile(binary, Buffer.from([0xff, 0]));
  const version = "1.1.0";
  await publishSkill(root, {
    ...input, sourceDirectory: root, version, references: [{ location: binary, includeFile: true }],
  });
  await addProjectSkill(root, "web", `${input.owner}/${name}`, version);
  const local = join(root, "project");
  const agents = join(local, ".agents", "skills");
  const skill = join(agents, name);
  await mkdir(join(skill, "attachments"), { recursive: true });
  await writeFile(join(skill, "SKILL.md"), updated);
  await writeFile(join(skill, "attachments", "sample.bin"), Buffer.from([0xfe, 0]));
  await writeFile(join(skill, "attachments", ".hidden"), "personal");
  await writeFile(join(agents, "unmanaged"), "keep");
  await installProjectSkills(root, "web", local, ["claude"]);

  const targets = ["CODEX", "opencode", "codex", "claude"];
  const preview = () => previewProjectSkills(root, "web", local, targets);
  vi.clearAllMocks();
  expect(await preview()).toMatchObject([
    { target: "codex", skills: [{ name, version, changes: [
      { kind: "removed", path: "attachments/.hidden" },
      { kind: "changed", path: "attachments/sample.bin" },
    ] }] },
    { target: "opencode", skills: [{ name, version, changes: [
      { kind: "added", path: "SKILL.md" },
      { kind: "added", path: "attachments/sample.bin" },
    ] }] },
    { target: "claude", skills: [{ name, version, changes: [] }] },
  ]);
  expect(cp).not.toHaveBeenCalled();
  expect(rename).not.toHaveBeenCalled();
  expect(await readdir(local)).not.toContain(".opencode");
  expect(await readFile(join(skill, "attachments", ".hidden"), "utf8")).toBe("personal");
  await installProjectSkills(root, "web", local, targets);
  expect(await readFile(join(agents, "unmanaged"), "utf8")).toBe("keep");
  expect(await readdir(join(skill, "attachments"))).toEqual(["sample.bin"]);
  expect(await readFile(join(skill, "attachments", "sample.bin"))).toEqual(await readFile(binary));
  expect((await preview()).flatMap((item) => item.skills.map((skill) => skill.changes))).toEqual([[], [], []]);
});

it.skipIf(process.platform === "win32")("treats local links as leaves and rejects a linked installation root", async () => {
  await createProject(root, { name: "web", displayName: "Web", tags: [], verificationCommands: [], createdBy: input.owner });
  await addProjectSkill(root, "web", `${input.owner}/${name}`, input.version);
  const local = join(root, "project");
  const skill = join(local, ".opencode", "skills", name);
  await mkdir(skill, { recursive: true });
  await symlink(root, join(skill, "loop"), "dir");
  await symlink(join(root, "releases", input.owner, name, input.version, "SKILL.md"), join(skill, "SKILL.md"));
  expect(await previewProjectSkills(root, "web", local)).toMatchObject([
    { skills: [{ changes: [
      { kind: "changed", path: "SKILL.md" },
      { kind: "removed", path: "loop" },
    ] }] },
  ]);
  await mkdir(join(local, ".agents", "skills"), { recursive: true });
  await symlink(skill, join(local, ".agents", "skills", name), "dir");
  await expect(previewProjectSkills(root, "web", local, ["codex"])).rejects.toThrow("Expected a skill directory");
});
