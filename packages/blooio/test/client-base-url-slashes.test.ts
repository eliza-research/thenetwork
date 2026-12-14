import { describe, expect, it } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("BlooioClient baseUrl", () => {
  it("strips every trailing slash so request paths join cleanly", () => {
    const c = new BlooioClient({ apiKey: "k", baseUrl: "https://api.example.com/v4///" });
    expect(c.baseUrl).toBe("https://api.example.com/v4");
  });
});
