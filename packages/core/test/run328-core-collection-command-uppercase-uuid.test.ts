import { describe, expect, test } from "vitest";
import { parseNetworkCollectionCommand } from "../src/svc/learning-collection-command.ts";

describe("core-collection-command-uppercase-uuid", () => {
  test("core-collection-command-uppercase-uuid", () => {
    expect(parseNetworkCollectionCommand("collect 123E4567-E89B-42D3-A456-426614174000")).toEqual({ kind: "help", batchId: "123E4567-E89B-42D3-A456-426614174000" });
    expect(parseNetworkCollectionCommand("collect 123e4567-e89b-42d3-a456-426614174000")).toEqual({ kind: "help", batchId: "123e4567-e89b-42d3-a456-426614174000" }); expect(parseNetworkCollectionCommand("collect not-a-uuid")).toBeUndefined();
  });
});
