import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("BlooioClient api key whitespace", () => {
  test("sends a padded api key trimmed in the Authorization header", async () => {
    let authorization: string | undefined;
    const client = new BlooioClient({
      apiKey: "  test-key\n",
      fetch: async (_input, init) => {
        authorization = (init?.headers as Record<string, string>).Authorization;
        return new Response(JSON.stringify({ data: { valid: true } }), {
          headers: { "content-type": "application/json" },
        });
      },
    });
    await expect(client.getMe()).resolves.toEqual({ valid: true });
    expect(authorization).toBe("Bearer test-key");
  });

  test("refuses a whitespace-only api key", () => {
    expect(() => new BlooioClient({ apiKey: "  \n" })).toThrow("BlooioClient requires an apiKey");
  });
});
