import { describe, expect, test } from "vitest";
import { edgeId } from "../src/store.ts";

describe("edgeId", () => {
  test("a separator inside one member id does not forge another edge", () => {
    expect(edgeId("knows", "a|b", "c")).not.toBe(edgeId("knows", "a", "b|c"));
    expect(edgeId("invited_by", "a>b", "c")).not.toBe(edgeId("invited_by", "a", "b>c"));
    expect(edgeId("knows:x", "a", "b")).not.toBe(edgeId("knows", "x:a", "b"));
  });

  test("a symmetric edge keeps one id in either direction, a directed one does not", () => {
    expect(edgeId("knows", "a", "b")).toBe(edgeId("knows", "b", "a"));
    expect(edgeId("invited_by", "a", "b")).not.toBe(edgeId("invited_by", "b", "a"));
  });
});
