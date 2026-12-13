import { describe, expect, test } from "vitest";
import { extractCofounderDetails } from "../src/classify.ts";

describe("extractCofounderDetails paying users and shipped stage", () => {
  test("reads paying users and paying clients as the revenue stage", () => {
    expect(extractCofounderDetails("We have paying users").stage).toBe("revenue");
    expect(extractCofounderDetails("We have paying clients").stage).toBe("revenue");
    expect(extractCofounderDetails("We have paying customers").stage).toBe("revenue");
  });

  test("reads shipped and in production as the launched stage", () => {
    expect(extractCofounderDetails("We shipped last month").stage).toBe("launched");
    expect(extractCofounderDetails("The product is in production").stage).toBe("launched");
    expect(extractCofounderDetails("We launched last month").stage).toBe("launched");
  });

  test("a negated paying-users or shipped statement sets no stage", () => {
    expect(extractCofounderDetails("No paying users yet").stage).toBeUndefined();
    expect(extractCofounderDetails("Not shipped yet").stage).toBeUndefined();
  });
});
