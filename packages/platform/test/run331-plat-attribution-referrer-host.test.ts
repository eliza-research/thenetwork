import { describe, expect, test } from "vitest";
import { parseAttribution } from "../src/accounts.ts";

describe("plat-attribution-referrer-host", () => {
  test("plat-attribution-referrer-host", () => {
    expect(parseAttribution({ referrerHost: "https://Example.COM/path" })).toBe("invalid"); expect(parseAttribution({ referrerHost: "example.com/path" })).toBe("invalid");
    expect(parseAttribution({ referrerHost: "Example.COM" })).toEqual({ referrerHost: "example.com" }); expect(parseAttribution({ referrerHost: "example.com:99999" })).toBe("invalid"); expect(parseAttribution({ referrerHost: "example.com:65536" })).toBe("invalid"); expect(parseAttribution({ referrerHost: "example.com:65535" })).toEqual({ referrerHost: "example.com:65535" }); expect(parseAttribution({ referrerHost: "Example.COM." })).toEqual({ referrerHost: "example.com" }); expect(parseAttribution({ referrerHost: "example.com.:8080" })).toEqual({ referrerHost: "example.com:8080" });
  });
});
