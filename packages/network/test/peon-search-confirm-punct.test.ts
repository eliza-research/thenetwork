import { describe, expect, test } from "vitest";
import { peonSearchCommand } from "../service/peon-candidate-search.ts";

describe("peonSearchCommand confirm punctuation", () => {
  test("an exclamation or repeated full stop still confirms or cancels", () => {
    expect(peonSearchCommand("confirm job search search_aaaaaaaaaaaaaaaa!")).toEqual({ kind: "confirm", reference: "search_aaaaaaaaaaaaaaaa" });
    expect(peonSearchCommand("cancel job search search_aaaaaaaaaaaaaaaa!")).toEqual({ kind: "cancel", reference: "search_aaaaaaaaaaaaaaaa" });
    expect(peonSearchCommand("confirm peon job search search_aaaaaaaaaaaaaaaa..")).toEqual({ kind: "confirm", reference: "search_aaaaaaaaaaaaaaaa" });
  });
  test("plain and malformed commands keep their reading", () => {
    expect(peonSearchCommand("confirm job search search_aaaaaaaaaaaaaaaa.")).toEqual({ kind: "confirm", reference: "search_aaaaaaaaaaaaaaaa" });
    expect(peonSearchCommand("confirm job search search_aaaaaaaaaaaaaaaa please")).toBeUndefined();
    expect(peonSearchCommand("job search!")).toEqual({ kind: "draft" });
  });
});
