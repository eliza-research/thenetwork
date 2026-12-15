import { describe, expect, test } from "vitest";
import { cookieValue } from "../src/util.ts";

describe("mcp-cookie-invalid-percent-later", () => {
  test("mcp-cookie-invalid-percent-later", () => {
    expect(cookieValue("sid=%zz; sid=good", "sid")).toBe("good");
    expect(cookieValue("sid=good; theme=dark", "sid")).toBe("good");
    expect(cookieValue("sid=%zz", "sid")).toBeUndefined();
  });
});
