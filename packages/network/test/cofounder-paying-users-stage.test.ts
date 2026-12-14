import { describe, expect, test } from "vitest";
import { extractCofounderDetails } from "../src/classify.ts";

describe("extractCofounderDetails paying users stage", () => {
  test("paying users and paying clients read revenue like paying customers", () => {
    expect(extractCofounderDetails("we have paying customers").stage).toBe("revenue");
    expect(extractCofounderDetails("we have paying users").stage).toBe("revenue");
    expect(extractCofounderDetails("we have paying clients").stage).toBe("revenue");
  });

  test("free users and a pre-revenue beta are not revenue stage", () => {
    expect(extractCofounderDetails("we have free users").stage).toBeUndefined();
    expect(extractCofounderDetails("pre-revenue with beta users").stage).toBe("launched");
  });
});
