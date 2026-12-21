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
      expect(lab.canQueue(20)).toBe(true);
    } finally {
      await rm(dir, { force: true });
    }
  });

  test("concurrent starts whose first saves fail release their queue reservation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lab-s448-"));
    const lab = new Lab({ dir });
    await lab.list();
    await rm(dir, { recursive: true, force: true });
    await writeFile(dir, "not a directory");
    try {
      const req = { arms: ["consent"] as const, seeds: [1, 2, 3], days: 1, app: "ntwrk" as const };
      const results = await Promise.allSettled([lab.start({ ...req, arms: [...req.arms], seeds: [...req.seeds] }, "a"), lab.start({ ...req, arms: [...req.arms], seeds: [...req.seeds] }, "b")]);
      expect(results.every(r => r.status === "rejected")).toBe(true);
      expect(lab.queued).toBe(0);
      expect(lab.canQueue(20)).toBe(true);
      expect(await lab.list()).toEqual([]);
    } finally {
      await rm(dir, { force: true });
    }
  });
});
