import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("bloo-base-url-query-fragment", () => {
  test("bloo-base-url-query-fragment", () => {
    expect(new BlooioClient({ apiKey: "k", baseUrl: "https://api.example/v4?x=1#frag" }).baseUrl).toBe("https://api.example/v4");
    expect(new BlooioClient({ apiKey: "k", baseUrl: "https://api.example/v4/" }).baseUrl).toBe("https://api.example/v4");
  });
});
