import { describe, expect, test } from "vitest";
import { domainOfTag } from "../src/persona.ts";

describe("sim-domainoftag-prototype", () => {
  test("sim-domainoftag-prototype", () => {
    expect(domainOfTag("toString")).toBe("toString");
    expect(domainOfTag("constructor")).toBe("constructor");
    expect(domainOfTag("ai")).toBe("ai");
    expect(domainOfTag("unknown_tag")).toBe("unknown_tag");
  });
});
