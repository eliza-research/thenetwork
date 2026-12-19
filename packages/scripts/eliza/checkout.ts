import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export interface ElizaLock {
  remote: string;
  branch: string;
  commit: string;
}

export interface ElizaCheckout {
  repo: string;
  linkPath: string;
  root: string;
  remote: string;
  branch: string;
  commit: string;
}

export interface ReadyStamp {
  commit: string;
  packages: string[];
}

export interface PinCheckOptions {
  offline?: boolean;
}

interface LockOwner {
  pid: number;
  token: string;
  startedAt: number;
}

const LOCK_FILE = "eliza.lock.json";
const STAMP_DIR = ".thenetwork";
const STAMP_FILE = "ready.json";
const LOCK_GRACE_MS = 5_000;
const LOCK_POLL_MS = 5_000;
const LOCK_STALE_MS = 3_600_000;
const ALIGNED_DEPS = ["effect", "vibelang-runtime"] as const;
const PREPARED_PACKAGES = ["@elizaos/core", "@elizaos/plugin-network"] as const;
const PACKAGE_DIRS = [
  { name: "@elizaos/core", rel: "packages/core" },
  { name: "@elizaos/plugin-network", rel: "packages/plugin-network" },
] as const;

function pnpmCommand(): string {
  return process.platform === "win32" ? "pnpm.cmd" : "pnpm";
}

function findRepoRoot(startDir = import.meta.dirname): string {
  let current = path.resolve(startDir);
  for (;;) {
    if (existsSync(path.join(current, LOCK_FILE))) return current;
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error(`Could not locate ${LOCK_FILE} above ${startDir}`);
    }
    current = parent;
  }
}

function assertSafeGitArg(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("-") || /[\s\0-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`Invalid ${label}: "${value}"`);
  }
  return trimmed;
}

function assertSafeRemote(value: string, label: string): string {
  const remote = assertSafeGitArg(value, label);
  if (/^[a-z][a-z0-9+.-]*::/i.test(remote)) {
    throw new Error(`Invalid ${label}: git transport helpers are not allowed`);
  }
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(remote);
  if (scheme && !["https", "http", "ssh", "git"].includes(scheme[1]!.toLowerCase())) {
    throw new Error(`Invalid ${label}: unsupported git remote scheme`);
  }
  return remote;
}

function assertSafeBranch(value: string, label: string): string {
  const branch = assertSafeGitArg(value, label);
  const badPart = branch.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".lock"));
  if (
    branch === "@" || branch.startsWith("+") || branch.endsWith(".") || branch.includes("..") ||
    branch.includes("@{") || branch.includes("//") || /[~^:?*[\\]/.test(branch) || badPart
  ) {
    throw new Error(`Invalid ${label}: not a plain branch name`);
  }
  return branch;
}

export function readLock(repoRoot = findRepoRoot()): ElizaLock {
  const filePath = path.join(repoRoot, LOCK_FILE);
  const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
  const remote = parsed.remote;
  const branch = parsed.branch;
  const commit = parsed.commit;
  if (typeof remote !== "string") {
    throw new Error(`${filePath}: missing or invalid "remote"`);
  }
  if (typeof branch !== "string") {
    throw new Error(`${filePath}: missing or invalid "branch"`);
  }
  if (typeof commit !== "string" || !/^[0-9a-f]{40}$/.test(commit.trim())) {
    throw new Error(`${filePath}: "commit" must be a 40-char lowercase hex SHA`);
  }
  return {
    remote: assertSafeRemote(remote, `${filePath} "remote"`),
    branch: assertSafeBranch(branch, `${filePath} "branch"`),
    commit: commit.trim(),
  };
}

export function checkout(): ElizaCheckout {
  const repo = findRepoRoot();
  const lock = readLock(repo);
  const root = process.env.NETWORK_ELIZA_DIR
    ? path.resolve(process.env.NETWORK_ELIZA_DIR)
    : path.join(os.homedir(), ".cache", "thenetwork", "eliza-vibestack", lock.commit.slice(0, 12));
  const rawRemote = process.env.NETWORK_ELIZA_SOURCE;
  const remote =
    rawRemote !== undefined && rawRemote.trim() !== ""
      ? assertSafeRemote(rawRemote, "NETWORK_ELIZA_SOURCE")
      : lock.remote;
  return {
    repo,
    linkPath: path.join(repo, ".eliza"),
    root,
    remote,
    branch: lock.branch,
    commit: lock.commit,
  };
}

function runCommand(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; inherit?: boolean } = {},
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    stdio: options.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
  });
  if (result.error) {
    throw result.error;
  }
  return {
    status: result.status ?? 1,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
  };
}

function mustRun(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; inherit?: boolean } = {},
): string {
  const res = runCommand(command, args, options);
  if (res.status !== 0) {
    const detail = [res.stderr.trim(), res.stdout.trim()].filter(Boolean).join("\n");
    throw new Error(
      `Command failed (exit ${res.status}): ${command} ${args.join(" ")}${detail ? `\n${detail}` : ""}`,
    );
  }
  return res.stdout;
}

function isolatedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (
      key === "INIT_CWD" ||
      key === "PNPM_SCRIPT_SRC_DIR" ||
      key === "PNPM_PACKAGE_NAME" ||
      key.startsWith("npm_lifecycle_") ||
      key.startsWith("npm_package_") ||
      key.startsWith("npm_config_")
    ) {
      continue;
    }
    env[key] = value;
  }
  env.CI = "1";
  return env;
}

function gitHead(root: string): string | undefined {
  if (!existsSync(path.join(root, ".git"))) return undefined;
  const res = runCommand("git", ["rev-parse", "HEAD"], { cwd: root });
  return res.status === 0 ? res.stdout.trim() : undefined;
}

function stampPath(root: string): string {
  return path.join(root, STAMP_DIR, STAMP_FILE);
}

function readStamp(root: string): ReadyStamp | undefined {
  const file = stampPath(root);
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    if (typeof parsed.commit !== "string" || !Array.isArray(parsed.packages)) return undefined;
    const packages = parsed.packages.filter((p): p is string => typeof p === "string");
    return { commit: parsed.commit, packages };
  } catch {
    return undefined;
  }
}

function artifactsPresent(root: string): boolean {
  return PACKAGE_DIRS.every(({ rel }) => {
    const base = path.join(root, rel, "dist", "src");
    return existsSync(path.join(base, "index.js")) && existsSync(path.join(base, "index.d.ts"));
  });
}

export function ready(at: ElizaCheckout): boolean {
  const stamp = readStamp(at.root);
  if (!stamp || stamp.commit !== at.commit) return false;
  if (!PREPARED_PACKAGES.every((pkg) => stamp.packages.includes(pkg))) return false;
  if (gitHead(at.root) !== at.commit) return false;
  return artifactsPresent(at.root);
}

function readDependencies(pkgJsonPath: string): Record<string, string> {
  const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
    dependencies?: Record<string, string>;
  };
  return parsed.dependencies ?? {};
}

function assertRuntimeAlignment(at: ElizaCheckout): void {
  const elizaPkgPath = path.join(at.root, "packages", "plugin-network", "package.json");
  const localPkgPath = path.join(at.repo, "packages", "core", "package.json");
  const elizaDeps = readDependencies(elizaPkgPath);
  const localDeps = readDependencies(localPkgPath);
  for (const dep of ALIGNED_DEPS) {
    const elizaVersion = elizaDeps[dep];
    const localVersion = localDeps[dep];
    if (!elizaVersion || !localVersion || elizaVersion !== localVersion) {
      throw new Error(
        `Version mismatch for "${dep}": pinned Eliza plugin-network has "${elizaVersion ?? "missing"}", @thenetwork/core has "${localVersion ?? "missing"}". Move both together.`,
      );
    }
  }
}

function linked(at: ElizaCheckout): ElizaCheckout {
  assertRuntimeAlignment(at);
  try {
    const existing = lstatSync(at.linkPath);
    if (!existing.isSymbolicLink()) {
      throw new Error(
        `${at.linkPath} exists and is not a symlink. Remove it and re-run \`pnpm eliza\`.`,
      );
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const tmpLink = path.join(at.repo, `.eliza.tmp.${process.pid}.${randomBytes(6).toString("hex")}`);
  try {
    symlinkSync(at.root, tmpLink, "dir");
    renameSync(tmpLink, at.linkPath);
  } catch (error) {
    rmSync(tmpLink, { force: true });
    throw error;
  }
  return at;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readLockOwner(ownerFile: string): LockOwner | undefined {
  try {
    const parsed = JSON.parse(readFileSync(ownerFile, "utf8")) as Record<string, unknown>;
    if (
      typeof parsed.pid !== "number" ||
      typeof parsed.token !== "string" ||
      typeof parsed.startedAt !== "number"
    ) {
      return undefined;
    }
    return { pid: parsed.pid, token: parsed.token, startedAt: parsed.startedAt };
  } catch {
    return undefined;
  }
}

function releaseLock(lockDir: string, ownerFile: string, token: string): void {
  const owner = readLockOwner(ownerFile);
  if (!owner || owner.token !== token) return;
  rmSync(lockDir, { recursive: true, force: true });
}

async function acquireLock(lockDir: string, ownerFile: string): Promise<void> {
  for (;;) {
    try {
      mkdirSync(lockDir);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let ageMs = 0;
      try {
        ageMs = Date.now() - statSync(lockDir).mtimeMs;
      } catch {
        continue;
      }
      const owner = readLockOwner(ownerFile);
      const expired = ageMs > LOCK_STALE_MS;
      const deadOwner = ageMs >= LOCK_GRACE_MS && (!owner || !isPidAlive(owner.pid));
      if (expired || deadOwner) {
        rmSync(lockDir, { recursive: true, force: true });
        continue;
      }
      await delay(LOCK_POLL_MS);
    }
  }
}

async function alone<T>(at: ElizaCheckout, work: () => Promise<T>): Promise<T> {
  const lockDir = `${at.root}.building`;
  const ownerFile = path.join(lockDir, "owner.json");
  const token = randomBytes(12).toString("hex");
  mkdirSync(path.dirname(at.root), { recursive: true });

  await acquireLock(lockDir, ownerFile);
  const ownerTmp = path.join(lockDir, `owner.${process.pid}.${token}.tmp`);
  try {
    const owner: LockOwner = { pid: process.pid, token, startedAt: Date.now() };
    writeFileSync(ownerTmp, `${JSON.stringify(owner, null, 2)}\n`, "utf8");
    renameSync(ownerTmp, ownerFile);
  } catch (error) {
    rmSync(lockDir, { recursive: true, force: true });
    throw error;
  }

  try {
    return await work();
  } finally {
    releaseLock(lockDir, ownerFile, token);
  }
}

function isRemoteUrl(source: string): boolean {
  return /^(?:https?:\/\/|ssh:\/\/|git@|git:\/\/)/i.test(source);
}

async function buildBase(at: ElizaCheckout): Promise<void> {
  if (!existsSync(path.join(at.root, ".git"))) {
    rmSync(at.root, { recursive: true, force: true });
    mkdirSync(path.dirname(at.root), { recursive: true });
    const cloneArgs = [
      "clone",
      "--no-checkout",
      ...(isRemoteUrl(at.remote) ? ["--filter=blob:none"] : []),
      "--",
      at.remote,
      at.root,
    ];
    mustRun("git", cloneArgs, { inherit: true });
  } else {
    const currentRemote = runCommand("git", ["remote", "get-url", "origin"], { cwd: at.root });
    if (currentRemote.status === 0 && currentRemote.stdout.trim() !== at.remote) {
      mustRun("git", ["remote", "set-url", "origin", "--", at.remote], { cwd: at.root });
    }
  }

  const hasCommit =
    runCommand("git", ["rev-parse", "--verify", "--quiet", `${at.commit}^{commit}`], {
      cwd: at.root,
    }).status === 0;
  if (!hasCommit) {
    const fetchedCommit = runCommand("git", ["fetch", "origin", at.commit], {
      cwd: at.root,
      inherit: true,
    });
    if (fetchedCommit.status !== 0) {
      mustRun("git", ["fetch", "origin", at.branch], { cwd: at.root, inherit: true });
    }
  }

  mustRun("git", ["checkout", "--force", "--detach", at.commit], { cwd: at.root, inherit: true });

  const env = isolatedEnv();
  mustRun(pnpmCommand(), ["install", "--frozen-lockfile", "--prefer-offline", "--ignore-scripts"], {
    cwd: at.root,
    env,
    inherit: true,
  });

  if (!existsSync(path.join(at.root, "packages", "core", "gen"))) {
    mustRun(process.execPath, ["vibestack/spec.ts", "gen", "--owner", "core"], {
      cwd: at.root,
      env,
      inherit: true,
    });
  }
  if (!existsSync(path.join(at.root, "packages", "plugin-network", "gen", "network.effect.vibe"))) {
    mustRun(process.execPath, ["vibestack/spec.ts", "gen", "--owner", "network"], {
      cwd: at.root,
      env,
      inherit: true,
    });
  }

  mustRun(
    pnpmCommand(),
    ["--filter", "@elizaos/core", "--filter", "@elizaos/plugin-network", "build"],
    { cwd: at.root, env, inherit: true },
  );

  if (!artifactsPresent(at.root)) {
    throw new Error(`Pinned Eliza build finished without expected dist outputs in ${at.root}`);
  }

  const stampDir = path.join(at.root, STAMP_DIR);
  mkdirSync(stampDir, { recursive: true });
  const stamp: ReadyStamp = { commit: at.commit, packages: [...PREPARED_PACKAGES] };
  const tmpStamp = path.join(stampDir, `ready.tmp.${process.pid}.json`);
  writeFileSync(tmpStamp, `${JSON.stringify(stamp, null, 2)}\n`, "utf8");
  renameSync(tmpStamp, stampPath(at.root));
}

export async function prepare(): Promise<ElizaCheckout> {
  const at = checkout();
  if (ready(at)) return linked(at);
  await alone(at, async () => {
    if (!ready(at)) {
      await buildBase(at);
    }
  });
  return linked(at);
}

export function prepared(): ElizaCheckout {
  const at = checkout();
  if (!ready(at)) {
    throw new Error(
      `Pinned Eliza checkout (${at.commit.slice(0, 12)}) is not prepared at ${at.root}. Run \`pnpm eliza\`.`,
    );
  }
  return linked(at);
}

export function link(): boolean {
  const at = checkout();
  if (ready(at)) {
    linked(at);
    return true;
  }
  process.stdout.write("Run pnpm eliza to prepare the pinned Eliza v4 checkout.\n");
  return false;
}

export function required(): ElizaCheckout | undefined {
  try {
    return prepared();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
    return undefined;
  }
}

export function pinProblems(options: PinCheckOptions = {}): string[] {
  const problems: string[] = [];
  let lock: ElizaLock;
  try {
    lock = readLock();
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }

  if (lock.branch !== "develop") {
    problems.push(`eliza.lock.json branch must be "develop", got "${lock.branch}"`);
  }
  if (!/^[0-9a-f]{40}$/.test(lock.commit)) {
    problems.push(`eliza.lock.json commit must be a 40-char lowercase hex SHA, got "${lock.commit}"`);
  }

  let at: ElizaCheckout;
  try {
    at = prepared();
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
    return problems;
  }

  try {
    if (realpathSync(at.linkPath) !== realpathSync(at.root)) {
      problems.push(`.eliza symlink (${at.linkPath}) does not resolve to ${at.root}`);
    }
  } catch (error) {
    problems.push(`Could not resolve .eliza symlink: ${error instanceof Error ? error.message : String(error)}`);
  }

  const head = gitHead(at.root);
  if (head !== lock.commit) {
    problems.push(`Pinned Eliza HEAD (${head ?? "unknown"}) does not match eliza.lock.json (${lock.commit})`);
  }

  const status = runCommand("git", ["status", "--porcelain"], { cwd: at.root });
  if (status.status !== 0) {
    problems.push(`git status failed in ${at.root}: ${status.stderr.trim()}`);
  } else {
    const dirty = status.stdout
      .split(/\r?\n/)
      .filter((line) => line.length > 0 && !/^\?\? \.thenetwork\//.test(line));
    if (dirty.length > 0) {
      problems.push(
        `Pinned Eliza checkout at ${at.root} is dirty (never edit .eliza; land changes upstream and repin):\n${dirty.join("\n")}`,
      );
    }
  }

  if (!options.offline) {
    const isAncestor = () =>
      runCommand("git", ["merge-base", "--is-ancestor", lock.commit, "refs/remotes/origin/develop"], {
        cwd: at.root,
      }).status === 0;
    if (!isAncestor()) {
      const fetched = runCommand("git", ["fetch", "--quiet", "origin", "develop"], { cwd: at.root });
      if (fetched.status !== 0) {
        problems.push(`Could not fetch origin develop in ${at.root}: ${fetched.stderr.trim()}`);
      } else if (!isAncestor()) {
        problems.push(`Pinned Eliza commit ${lock.commit} is not reachable from origin/develop`);
      }
    }
  }

  return problems;
}
