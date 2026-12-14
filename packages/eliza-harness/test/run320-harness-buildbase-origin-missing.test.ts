import { describe, expect, test } from "vitest";
import { prepare } from "../src/checkout.ts";

describe("harness-buildbase-origin-missing", () => {
  test("harness-buildbase-origin-missing", async () => {
    // setup: root is a git repo at the pinned commit with origin removed; prepare must re-add origin and finish
    await expect(prepare()).resolves.toBeDefined();
  });
});
