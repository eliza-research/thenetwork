import { describe, expect, test } from "vitest";
import { MemoryCorpRepository } from "../src/repository.ts";

describe("corp-repository-restore-version", () => {
  test("corp-repository-restore-version", async () => {
    const repo = new MemoryCorpRepository(); await expect(repo.restore({ version: 2 } as never)).rejects.toThrow("unsupported");
    const repo2 = new MemoryCorpRepository(); await expect(repo2.restore(await repo2.snapshot())).resolves.toBeUndefined();
  });
});
