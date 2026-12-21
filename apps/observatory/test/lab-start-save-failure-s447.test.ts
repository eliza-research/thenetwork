import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { Lab } from "../src/lab.ts";

describe("Lab.start", () => {
  test("a run whose first save fails is not left queued for a later start to execute", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lab-s447-"));
    const lab = new Lab({ dir });
    await lab.list();
    await rm(dir, { recursive: true, force: true });
    await writeFile(dir, "not a directory");
    try {
      await expect(lab.start({ arms: ["consent"], seeds: [1], days: 1, app: "ntwrk" }, "test")).rejects.toThrow();
      expect(lab.queued).toBe(0);
      expect(await lab.list()).toEqual([]);
    } finally {
      await rm(dir, { force: true });
    }
  });
});
