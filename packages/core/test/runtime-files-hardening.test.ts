import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fileAt, writePath } from "../src/runtime/files.ts";

describe("core runtime files hardening", () => {
  it("validates file paths and freezes returned fileAt handles", () => {
    expect(() => fileAt("")).toThrow(TypeError);
    expect(() => fileAt("bad\0path.txt")).toThrow(TypeError);
    expect(() => fileAt(null as never)).toThrow(TypeError);
    expect(() => fileAt(new URL("https://example.com/a.txt"))).toThrow(TypeError);

    const handle = fileAt("/tmp/nonexistent-runtime-files-test.json");
    expect(Object.isFrozen(handle)).toBe(true);
    expect(handle.type).toBe("application/json");
  });

  it("validates path and payload before creating directories or files in writePath", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tn-files-hardening-"));
    try {
      const target = join(dir, "nested", "out.txt");
      await expect(writePath(target, null as never)).rejects.toThrow(TypeError);
      await expect(writePath(target, 123 as never)).rejects.toThrow(TypeError);
      await expect(writePath(target, { blob: "not-a-fn" } as never)).rejects.toThrow(TypeError);
      await expect(writePath("bad\0file.txt", "ok")).rejects.toThrow(TypeError);
      expect(await fileAt(target).exists()).toBe(false);

      await writePath(target, "hello");
      expect(await fileAt(target).text()).toBe("hello");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
