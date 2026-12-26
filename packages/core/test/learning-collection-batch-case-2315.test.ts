import { describe, expect, test } from "vitest";
import { parseNetworkCollectionCommand } from "../src/svc/learning-collection-command.ts";

const batch = "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA";
const scope = "gmail from 2026-10-01T00:00:00Z until 2026-10-08T00:00:00Z timezone America/Los_Angeles fields interest retain delete";

describe("parseNetworkCollectionCommand batch id case", () => {
  test("an uppercase batch UUID reads as the same batch, in canonical case", () => {
    expect(parseNetworkCollectionCommand(`collect ${batch}`)).toEqual({ kind: "help", batchId: batch.toLowerCase() });
    expect(parseNetworkCollectionCommand(`collect ${batch} ${scope}`)).toMatchObject({ kind: "collect", batchId: batch.toLowerCase() });
  });

  test("an uppercase id with a bad UUID version is still refused", () => {
    expect(parseNetworkCollectionCommand("collect AAAAAAAA-AAAA-0AAA-8AAA-AAAAAAAAAAAA")).toBeUndefined();
  });
});
