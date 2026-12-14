import { describe, expect, test } from "vitest";
import { appendCorpQueryParams } from "../src/http.ts";

describe("corp-http-blank-cursor", () => {
  test("corp-http-blank-cursor", () => {
    expect(appendCorpQueryParams("/x", { cursor: "   " })).toBe("/x");
  });
});
