import { describe, expect, test } from "vitest";
import { keepLinkFragment, takeKeptFragment } from "../src/lib/stepLink.ts";

describe("ui-steplink-keep-blank", () => {
  test("ui-steplink-keep-blank", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("window", { sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) } });
    keepLinkFragment("home-help", "abc-1"); keepLinkFragment("home-help", "");
    expect(takeKeptFragment("home-help")).toBe("");
  });
});
