import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

// Request paths are appended to baseUrl, so padding or extra trailing
// slashes would address " /v4/// /me" instead of the API root, and a query,
// fragment, or embedded credential in the base would corrupt every request
// (and leak through toJSON, which prints baseUrl).
describe("BlooioClient baseUrl", () => {
  test("a padded base URL with extra trailing slashes still addresses the API root", async () => {
    const seen: string[] = [];
    const client = new BlooioClient({
      apiKey: "synthetic-test-key",
      baseUrl: " https://api.blooio.com/v4/// ",
      fetch: async (input) => {
        seen.push(input);
        return Response.json({ data: {} });
      },
    });
    expect(client.baseUrl).toBe("https://api.blooio.com/v4");
    await client.getMe();
    expect(seen).toEqual(["https://api.blooio.com/v4/me"]);
  });

  test("a base URL with credentials, a query, or a fragment is refused", () => {
    for (const baseUrl of [
      "https://user:pass@api.blooio.com/v4",
      "https://api.blooio.com/v4?x=1",
      "https://api.blooio.com/v4#frag",
      "ftp://api.blooio.com/v4",
      "not a url",
    ]) {
      expect(() => new BlooioClient({ apiKey: "synthetic-test-key", baseUrl })).toThrow(/baseUrl/);
    }
  });

  test("the canonical base URL is unchanged", () => {
    const client = new BlooioClient({ apiKey: "synthetic-test-key", baseUrl: "https://api.blooio.com/v4/" });
    expect(client.baseUrl).toBe("https://api.blooio.com/v4");
  });
});
