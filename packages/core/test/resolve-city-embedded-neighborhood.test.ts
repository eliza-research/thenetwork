import { describe, expect, test } from "vitest";
import { resolveCity } from "../src/cities.ts";

describe("resolveCity embedded unambiguous neighborhood", () => {
  test("resolves an unambiguous neighborhood inside free-form text", () => {
    expect(resolveCity("living in Williamsburg")).toBe("nyc");
    expect(resolveCity("free couch, pickup in Williamsburg")).toBe("nyc");
    expect(resolveCity("pickup in SoBe")).toBe("miami");
    expect(resolveCity("near WeHo")).toBe("la");
    expect(resolveCity("pickup in Wynwood")).toBe("miami");
  });

  test("keeps exact and embedded city controls", () => {
    expect(resolveCity("Williamsburg")).toBe("nyc");
    expect(resolveCity("living in downtown chicago")).toBe("chicago");
  });

  test("does not resolve an embedded ambiguous neighborhood", () => {
    expect(resolveCity("pickup in Chinatown")).toBeUndefined();
    expect(resolveCity("near Downtown")).toBeUndefined();
    expect(resolveCity("meet in FiDi")).toBeUndefined();
  });

  test("does not resolve neighborhoods from two cities, whatever the alias lengths", () => {
    expect(resolveCity("Williamsburg and Wynwood")).toBeUndefined();
    expect(resolveCity("Wynwood and Williamsburg")).toBeUndefined();
    expect(resolveCity("pickup in Williamsburg or Wynwood")).toBeUndefined();
  });

  test("still resolves two neighborhoods from the same city", () => {
    expect(resolveCity("Williamsburg and Bushwick")).toBe("nyc");
  });

  test("does not resolve a negated neighborhood, but a later valid one wins", () => {
    expect(resolveCity("not in Williamsburg")).toBeUndefined();
    expect(resolveCity("not in Williamsburg, pickup in Wynwood")).toBe("miami");
    expect(resolveCity("not in Wynwood, pickup in Williamsburg")).toBe("nyc");
  });

  test("does not resolve a neighborhood negated across a longer clause", () => {
    expect(resolveCity("not living anywhere near Williamsburg")).toBeUndefined();
    expect(resolveCity("never lived anywhere near Williamsburg")).toBeUndefined();
    expect(resolveCity("no longer based anywhere near Williamsburg")).toBeUndefined();
    expect(resolveCity("not living anywhere near Williamsburg, pickup in Wynwood")).toBe("miami");
    expect(resolveCity("not sure, pickup in Williamsburg")).toBe("nyc");
    expect(resolveCity("not living in Chicago, pickup in Williamsburg")).toBe("nyc");
  });
});
