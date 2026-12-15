import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("bloo-client-baseurl-credentials", () => {
  test("bloo-client-baseurl-credentials", () => {
    expect(() => new BlooioClient({ apiKey: "k", baseUrl: "https://user:pass@api.blooio.com/v4" })).toThrow("credentials");
    expect(new BlooioClient({ apiKey: "k", baseUrl: "https://api.blooio.com/v4" }).baseUrl).toBe("https://api.blooio.com/v4");
  });
});
