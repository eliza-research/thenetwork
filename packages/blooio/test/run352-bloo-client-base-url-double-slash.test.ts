import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("bloo-client-base-url-double-slash", () => {
  test("bloo-client-base-url-double-slash", () => {
    expect(new BlooioClient({ apiKey: "k", baseUrl: "https://api.blooio.com/v4" + "/" + "/" }).baseUrl).toBe("https://api.blooio.com/v4");
    expect(new BlooioClient({ apiKey: "k", baseUrl: "https://api.blooio.com/v4/" }).baseUrl).toBe("https://api.blooio.com/v4");
  });
});
