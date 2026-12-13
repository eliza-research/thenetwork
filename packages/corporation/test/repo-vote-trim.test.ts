import { describe, expect, test } from "vitest";
import { MemoryCorpRepository } from "../src/repository.ts";
describe("MemoryCorpRepository assembly vote trimming", () => {
  test("a padded duplicate vote is refused", async () => {
    const repo = new MemoryCorpRepository();
    const vote = {
      id: "vote1", proposalId: "prop1", voterId: "voter1", choice: "for",
      weightUnits: 1, minorExcluded: true, castAtMs: 1000,
    } as never;
    await repo.insertAssemblyVote(vote);
    await expect(repo.insertAssemblyVote({
      ...(vote as object), id: "vote2", proposalId: " prop1 ", voterId: " voter1 ",
    } as never)).rejects.toThrow(/duplicate vote/);
    expect(await repo.listAssemblyVotes(" prop1 ")).toHaveLength(1);
  });
});
