import { describe, expect, test } from "vitest";
import { parseNetworkCollectionCommand } from "../src/svc/learning-collection-command.ts";

describe("core-collection-batch-uuid-v7", () => {
  test("core-collection-batch-uuid-v7", () => {
    { expect(parseNetworkCollectionCommand("collect 0192b3c4-7d5e-7f60-8a1b-2c3d4e5f6a7b")).toEqual({ kind: "help", batchId: "0192b3c4-7d5e-7f60-8a1b-2c3d4e5f6a7b" }); }
    { expect(parseNetworkCollectionCommand("collect 123e4567-e89b-42d3-a456-426614174000")).toEqual({ kind: "help", batchId: "123e4567-e89b-42d3-a456-426614174000" }); expect(parseNetworkCollectionCommand("collect not-a-uuid")).toBeUndefined(); }
  });
});
