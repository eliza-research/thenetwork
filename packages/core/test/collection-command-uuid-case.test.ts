import { describe, expect, it } from "vitest";
import { parseNetworkCollectionCommand } from "../src/svc/learning-collection-command.ts";

const lower = "123e4567-e89b-42d3-a456-426614174000";
const upper = lower.toUpperCase();
const scope = "gmail from 2026-01-01T00:00:00Z until 2026-01-02T00:00:00Z timezone UTC fields interest retain keep";

describe("parseNetworkCollectionCommand batch id case", () => {
  it("accepts an uppercase batch id and returns it lowercased", () => {
    expect(parseNetworkCollectionCommand(`collect ${upper}`)).toEqual({ kind: "help", batchId: lower });
    const collect = parseNetworkCollectionCommand(`collect ${upper} ${scope}`);
    expect(collect?.kind).toBe("collect");
    expect(collect?.batchId).toBe(lower);
  });
  it("keeps lowercase ids and still rejects a bad version", () => {
    expect(parseNetworkCollectionCommand(`collect ${lower}`)).toEqual({ kind: "help", batchId: lower });
    expect(parseNetworkCollectionCommand(`collect ${upper.replace("-42D3-", "-62D3-")}`)).toBeUndefined();
  });
});
