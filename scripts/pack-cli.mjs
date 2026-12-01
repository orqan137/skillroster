import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageManager = process.env.npm_execpath;
if (!packageManager || !process.env.npm_config_user_agent?.startsWith("pnpm/")) {
  throw new Error("Run this script through pnpm pack:cli or pnpm test:package.");
}
const output = join(root, "artifacts", "packages");
const temporary = await mkdtemp(join(tmpdir(), "skillroster-package-"));

async function pnpm(args, cwd) {
  const result = await exec(process.execPath, [packageManager, ...args], {
    cwd,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    timeout: 180_000,
  });
  return result.stdout;
}

async function stagePackage() {
  const directory = join(temporary, "package");
  await mkdir(directory);
  // Keep the built workspace layout: the CLI locates the web client and demo
  // fixtures relative to its own module, independently of the caller's cwd.
  for (const path of [
    "apps/cli/dist/index.cjs",
    "apps/web/dist-server/server.cjs",
    "apps/web/dist",
    "examples/skills",
    "LICENSE",
    "NOTICE",
  ]) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await cp(join(root, path), join(directory, path), { recursive: true });
  }
  await chmod(join(directory, "apps/cli/dist/index.cjs"), 0o755);
  await writeFile(join(directory, "apps/web/package.json"), JSON.stringify({ name: "@skillspace/web", private: true }));
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const require = createRequire(join(root, "apps/cli/package.json"));
  const lock = require("yaml").parse(await readFile(join(root, "pnpm-lock.yaml"), "utf8"));
  const dependencies = {};
  for (const workspace of ["apps/cli", "apps/web", "packages/core", "packages/git", "packages/schemas", "packages/opencode-plugin"]) {
    for (const [name, dependency] of Object.entries(lock.importers[workspace].dependencies ?? {})) {
      if (name.startsWith("@skillspace/")) continue;
      const version = dependency.version.split("(")[0];
      assert.match(version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/, `Non-registry dependency: ${name}`);
      assert.ok(!dependencies[name] || dependencies[name] === version, `Conflicting runtime versions: ${name}`);
      dependencies[name] = version;
    }
  }
  await writeFile(join(directory, "package.json"), `${JSON.stringify({
    name: "skillroster",
    version: manifest.version,
    private: true,
    description: manifest.description,
    license: manifest.license,
    engines: manifest.engines,
    repository: { type: "git", url: "https://github.com/orqan137/skillroster.git" },
    bin: { skillroster: "apps/cli/dist/index.cjs", skillspace: "apps/cli/dist/index.cjs" },
    files: ["apps", "examples/skills", "LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.txt", "README.md"],
    dependencies: Object.fromEntries(Object.entries(dependencies).sort(([a], [b]) => a.localeCompare(b))),
  }, null, 2)}\n`);
  await writeFile(join(directory, "README.md"), `# SkillRoster\n\nInstallable preview built from the SkillRoster source tree. Requires Node.js 22+ and Git.\n\nInstall this tarball with npm install, then run skillroster demo --no-open. The local demo uses sample data and does not scan your agent directories.\n\nThis package is private to prevent accidental registry publication. It is not an npm release or a standalone executable. Runtime dependencies are installed by npm; direct versions are pinned to the source lockfile.\n\n[Documentation](https://github.com/orqan137/skillroster#readme) · [Security](https://github.com/orqan137/skillroster/blob/main/SECURITY.md)\n`);
  const licenses = JSON.parse(await pnpm(["licenses", "list", "--prod", "--json"], root));
  const notices = ["SkillRoster production dependency notices (including bundled web assets).\n"];
  for (const packages of Object.values(licenses)) {
    for (const dependency of packages) {
      notices.push(`\n## ${dependency.name} ${dependency.versions.join(", ")} (${dependency.license})\n`);
      for (const location of dependency.paths) {
        const files = await readdir(location, { withFileTypes: true });
        for (const file of files.filter((entry) => entry.isFile() && /^(licen[sc]e|copying|notice)([.-]|$)/i.test(entry.name))) {
          notices.push(await readFile(join(location, file.name), "utf8"));
        }
      }
    }
  }
  await writeFile(join(directory, "THIRD_PARTY_NOTICES.txt"), notices.join("\n"));
  return { directory, version: manifest.version };
}

async function unusedPort() {
  const server = createServer();
  await new Promise((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
  const port = server.address().port;
  await new Promise((done, reject) => server.close((error) => error ? reject(error) : done()));
  return port;
}

async function stopDemo(child, exited) {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === "win32") {
    await exec("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, timeout: 10_000 }).catch((error) => {
      if (child.exitCode === null) throw error;
    });
  } else {
    try { process.kill(-child.pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
  }
  const stopped = await Promise.race([exited.then(() => true), new Promise((done) => setTimeout(() => done(false), 5000))]);
  if (!stopped) {
    if (process.platform !== "win32") {
      try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    await Promise.race([exited, new Promise((_, reject) => setTimeout(() => reject(new Error("Packaged demo did not stop")), 5000))]);
  }
}

async function smoke(tarball, version) {
  const consumer = join(temporary, "consumer");
  await mkdir(consumer);
  await writeFile(join(consumer, "package.json"), JSON.stringify({ name: "skillroster-install-check", private: true }));
  await pnpm(["add", tarball, "--ignore-scripts"], consumer);
  // Execute through the package manager's installed bin, not the source tree.
  assert.equal((await pnpm(["exec", "skillroster", "--cli-version"], consumer)).trim(), version);
  assert.match(await pnpm(["exec", "skillroster", "--help"], consumer), /Git-native team collaboration/);
  const port = await unusedPort();
  const executable = join(consumer, "node_modules/skillroster/apps/cli/dist/index.cjs");
  const child = spawn(process.execPath, [executable, "demo", "--no-open", "--directory", join(temporary, "demo"), "--port", String(port)], {
    cwd: consumer,
    windowsHide: true,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, SKILLSPACE_WEB_DIRECTORY: "", SKILLSPACE_SOURCES_CONFIG: "" },
  });
  let log = "";
  child.stdout.on("data", (data) => { log += data; });
  child.stderr.on("data", (data) => { log += data; });
  let spawnError;
  child.once("error", (error) => { spawnError = error; });
  const exited = new Promise((done) => child.once("exit", done));
  try {
    const url = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let attempt = 0; attempt < 120; attempt++) {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null) throw new Error(`Packaged demo exited: ${log}`);
      try {
        const health = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1000) });
        ready = health.ok;
      } catch { /* Wait for the child server. */ }
      if (ready) break;
      await new Promise((done) => setTimeout(done, 250));
    }
    assert.ok(ready, `Packaged demo did not start: ${log}`);
    const htmlResponse = await fetch(url, { signal: AbortSignal.timeout(5000) });
    assert.ok(htmlResponse.ok);
    const html = await htmlResponse.text();
    assert.match(html, /<div id="root"/);
    const asset = html.match(/src="([^"]+\.js)"/)?.[1];
    assert.ok(asset, "The packaged dashboard must include its compiled JavaScript");
    const javascript = await fetch(new URL(asset, url), { signal: AbortSignal.timeout(5000) });
    assert.ok(javascript.ok);
    assert.match(javascript.headers.get("content-type"), /javascript/);
    assert.match(log, /3 members · 3 skills · 2 projects · 4 reviews/);
    console.log("Package smoke passed: installed bin, demo fixtures, health, HTML and JavaScript asset.");
  } finally {
    await stopDemo(child, exited);
  }
}

try {
  const { directory, version } = await stagePackage();
  await mkdir(output, { recursive: true });
  await pnpm(["pack", "--pack-destination", output], directory);
  const tarball = join(output, `skillroster-${version}.tgz`);
  console.log(`Created ${tarball}`);
  if (process.argv.includes("--smoke")) await smoke(tarball, version);
} finally {
  // Only remove the exact mkdtemp directory created by this invocation.
  assert.equal(dirname(resolve(temporary)), resolve(tmpdir()));
  assert.ok(basename(temporary).startsWith("skillroster-package-"));
  await rm(temporary, { recursive: true, force: true });
}
