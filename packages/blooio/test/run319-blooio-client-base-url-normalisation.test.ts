import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("blooio-client-base-url-normalisation", () => {
  test("blooio-client-base-url-normalisation", () => {
    expect(new BlooioClient({ apiKey: "k", baseUrl: " https://api.example.test/v4/// " }).baseUrl).toBe("https://api.example.test/v4");
    expect(new BlooioClient({ apiKey: "k", baseUrl: "https://api.example.test/v4" }).baseUrl).toBe("https://api.example.test/v4");
  });
});
