import { describe, expect, test } from "vitest";
import { checkout } from "../src/checkout.ts";

describe("harness-source-transport-helper", () => {
  test("harness-source-transport-helper", () => {
    process.env.NETWORK_ELIZA_SOURCE = "ext::sh";
    expect(() => checkout()).toThrow(/NETWORK_ELIZA_SOURCE/);
    process.env.NETWORK_ELIZA_SOURCE = "https://github.com/example/eliza.git";
    expect(checkout().remote).toBe("https://github.com/example/eliza.git");
    delete process.env.NETWORK_ELIZA_SOURCE;
  });
});
