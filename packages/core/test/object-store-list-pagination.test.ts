import { describe, expect, it } from "vitest";
import { ObjectStore } from "../src/runtime/object-store.ts";

function storeWithPages(pages: Array<Record<string, unknown>>) {
  const store = new ObjectStore({
    endpoint: "https://example.invalid",
    bucket: "bucket",
    accessKeyId: "key",
    secretAccessKey: "secret",
    region: "auto",
  });
  const tokens: Array<string | undefined> = [];
  (store as unknown as { client: unknown }).client = {
    send: async (command: { input: { ContinuationToken?: string } }) => {
      tokens.push(command.input.ContinuationToken);
      return pages[tokens.length - 1];
    },
  };
  return { store, tokens };
}

describe("ObjectStore.list pagination", () => {
  it("follows the continuation token so keys past the first page are not lost", async () => {
    const { store, tokens } = storeWithPages([
      { Contents: [{ Key: "a" }, { Key: "b" }], IsTruncated: true, NextContinuationToken: "page-2" },
      { Contents: [{ Key: "c" }], IsTruncated: false },
    ]);
    await expect(store.list({ prefix: "" })).resolves.toEqual({
      contents: [{ key: "a" }, { key: "b" }, { key: "c" }],
      isTruncated: false,
    });
    expect(tokens).toEqual([undefined, "page-2"]);
  });

  it("reports truncation instead of looping when a truncated page has no token", async () => {
    const { store } = storeWithPages([
      { Contents: [{ Key: "a" }], IsTruncated: true },
    ]);
    await expect(store.list({ prefix: "" })).resolves.toEqual({
      contents: [{ key: "a" }],
      isTruncated: true,
    });
  });
});
