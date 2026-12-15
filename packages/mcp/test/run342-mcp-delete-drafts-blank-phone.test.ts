import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-delete-drafts-blank-phone", () => {
  test("mcp-delete-drafts-blank-phone", async () => {
    const store = new MemoryOAuthStore();
    await store.deleteSignupDrafts(" ", "ntwrk" as never);
    await store.deleteSignupDrafts("", "ntwrk" as never);
    expect(store).toBeDefined();
  });
});
