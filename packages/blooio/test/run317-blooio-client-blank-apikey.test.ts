import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("blooio-client-blank-apikey", () => {
  test("blooio-client-blank-apikey", () => {
    expect(() => new BlooioClient({ apiKey: "   " })).toThrow("requires an apiKey");
  });
});
