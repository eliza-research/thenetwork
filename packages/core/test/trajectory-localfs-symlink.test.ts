import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalFsTrajectoryBlobStore } from "../src/trajectory/blob-store.ts";

describe("LocalFsTrajectoryBlobStore symlink containment", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });

  async function setup() {
    const base = await mkdtemp(join(tmpdir(), "traj-localfs-"));
    dirs.push(base);
    const root = join(base, "root");
    const outside = join(base, "outside");
    await mkdir(root, { recursive: true });
    await mkdir(outside, { recursive: true });
    await symlink(outside, join(root, "link"), "dir");
    return { root, outside, store: new LocalFsTrajectoryBlobStore(root) };
  }

  it("refuses to write through a symlinked directory inside the root", async () => {
    const { outside, store } = await setup();
    await expect(store.put("link/evil.txt", new TextEncoder().encode("x"))).rejects.toThrow(/escapes root/);
    await expect(readFile(join(outside, "evil.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses to read or delete through a symlinked directory inside the root", async () => {
    const { outside, store } = await setup();
    await writeFile(join(outside, "secret.txt"), "secret");
    await expect(store.get("link/secret.txt")).rejects.toThrow(/escapes root/);
    await expect(store.delete("link/secret.txt")).rejects.toThrow(/escapes root/);
    await expect(readFile(join(outside, "secret.txt"), "utf8")).resolves.toBe("secret");
  });

  it("still round-trips a plain key inside the root", async () => {
    const { store } = await setup();
    await store.put("a/b.txt", new TextEncoder().encode("hello"));
    await expect(store.get("a/b.txt")).resolves.toEqual(new TextEncoder().encode("hello"));
    await store.delete("a/b.txt");
    await expect(store.get("a/b.txt")).resolves.toBeUndefined();
  });
});
