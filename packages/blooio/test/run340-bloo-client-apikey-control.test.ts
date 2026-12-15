import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("bloo-client-apikey-control", () => {
  test("bloo-client-apikey-control", () => {
    expect(() => new BlooioClient({ apiKey: "k\nInjected: 1" })).toThrow("apiKey");
    expect(new BlooioClient({ apiKey: "k" }).baseUrl).toContain("blooio");
  });
});
