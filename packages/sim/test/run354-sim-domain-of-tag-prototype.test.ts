import { describe, expect, test } from "vitest";
import { domainOfTag } from "../src/persona.ts";

describe("sim-domain-of-tag-prototype", () => {
  test("sim-domain-of-tag-prototype", () => {
    { expect(domainOfTag("toString")).toBe("toString"); expect(domainOfTag("constructor")).toBe("constructor"); }
    { expect(typeof domainOfTag("climbing")).toBe("string"); expect(domainOfTag("some_new_tag")).toBe("some_new_tag"); }
  });
});
