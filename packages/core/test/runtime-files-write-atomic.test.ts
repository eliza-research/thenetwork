import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writePath } from "../src/runtime/files.ts";

describe("writePath", () => {
  it("keeps the previous file when the source stream fails mid-write", async () => {
    const dir = await mkdtemp(join(tmpdir(), "write-path-"));
    const dest = join(dir, "out.txt");
    await writeFile(dest, "previous complete contents");
    const failing = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("partial-"));
        controller.error(new Error("source died"));
      },
    });
    await expect(writePath(dest, failing)).rejects.toThrow("source died");
    expect(await readFile(dest, "utf8")).toBe("previous complete contents");
    expect(await readdir(dir)).toEqual(["out.txt"]);
  });

  it("still writes strings and streams over an existing file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "write-path-"));
    const dest = join(dir, "nested", "out.txt");
    await writePath(dest, "first");
    await writePath(dest, new Blob(["second"]).stream());
    expect(await readFile(dest, "utf8")).toBe("second");
  });
});
