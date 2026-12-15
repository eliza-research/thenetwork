import { describe, expect, test } from "vitest";
import { parseNetworkCollectionScope } from "../src/svc/learning-collection-command.ts";

describe("core-collection-offset-range", () => {
  test("core-collection-offset-range", () => {
    { expect(parseNetworkCollectionScope("gmail from 2026-01-01T00:00:00+23:59 until 2026-01-02T00:00:00+23:59 timezone UTC fields interest retain keep")).toBeUndefined(); expect(parseNetworkCollectionScope("gmail from 2026-01-01T00:00:00-12:01 until 2026-01-02T00:00:00-12:01 timezone UTC fields interest retain keep")).toBeUndefined(); }
    { expect(parseNetworkCollectionScope("gmail from 2026-01-01T00:00:00+14:00 until 2026-01-02T00:00:00+14:00 timezone UTC fields interest retain keep")).toBeDefined(); expect(parseNetworkCollectionScope("gmail from 2026-01-01T00:00:00-12:00 until 2026-01-02T00:00:00-12:00 timezone UTC fields interest retain keep")).toBeDefined(); }
  });
});
