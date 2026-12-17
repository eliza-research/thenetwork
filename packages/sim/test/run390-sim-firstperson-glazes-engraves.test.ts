import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-glazes-engraves", () => {
  test("sim-firstperson-glazes-engraves", () => {
    expect(firstPerson("glazes on weekends")).toBe("glaze on weekends"); expect(firstPerson("is calm and engraves daily")).toBe("I'm calm and engrave daily"); expect(firstPerson("engraves the plate, glazes the bowl")).toBe("engrave the plate, glaze the bowl");
    expect(firstPerson("avoids crowds")).toBe("avoid crowds"); expect(firstPerson("sells glazes and engraves")).toBe("sells glazes and engraves"); expect(firstPerson("keeps two glazes")).toBe("keeps two glazes");
  });
});
