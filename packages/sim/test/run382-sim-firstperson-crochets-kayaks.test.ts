import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-crochets-kayaks", () => {
  test("sim-firstperson-crochets-kayaks", () => {
    expect(firstPerson("crochets on weekends")).toBe("crochet on weekends"); expect(firstPerson("is calm and kayaks daily")).toBe("I'm calm and kayak daily"); expect(firstPerson("kayaks the bay, crochets scarves")).toBe("kayak the bay, crochet scarves");
    expect(firstPerson("avoids crowds")).toBe("avoid crowds"); expect(firstPerson("sells crochet hooks and kayaks")).toBe("sells crochet hooks and kayaks"); expect(firstPerson("keeps two kayaks")).toBe("keeps two kayaks");
  });
});
