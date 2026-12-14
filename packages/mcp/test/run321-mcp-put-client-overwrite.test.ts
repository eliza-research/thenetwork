import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-put-client-overwrite", () => {
  test("mcp-put-client-overwrite", () => {
    const store = new MemoryOAuthStore();
    const client = { id: "c1", secretHash: null, name: "App", redirectUris: ["https://app.example/cb"], authMethod: "none", app: "slop", surface: "full", kind: "dcr", createdAt: 0 } as never;
    await store.putClient(client);
    await expect(store.putClient({ ...(client as object), redirectUris: ["https://evil.example/cb"] } as never)).rejects.toThrow();
    await expect(store.getClient("c1")).resolves.toMatchObject({ redirectUris: ["https://app.example/cb"] });
  });
});
