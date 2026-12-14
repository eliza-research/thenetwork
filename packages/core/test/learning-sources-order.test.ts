import { describe, expect, test } from "vitest";
import { parseNetworkCollectionScope } from "../src/svc/learning-collection-command.ts";
describe("parseNetworkCollectionScope sources", () => {
  test("calendar,gmail names the same two sources as gmail,calendar", () => {
    const out = parseNetworkCollectionScope("calendar,gmail from 2026-01-01T00:00:00Z until 2026-01-02T00:00:00Z timezone UTC fields interest retain keep");
    expect(out?.sources).toEqual(["google_calendar", "gmail"]);
  });
});
