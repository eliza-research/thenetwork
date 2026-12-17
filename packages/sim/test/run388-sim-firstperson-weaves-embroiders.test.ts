import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-weaves-embroiders", () => {
  test("sim-firstperson-weaves-embroiders", () => {
    expect(firstPerson("weaves on weekends")).toBe("weave on weekends"); expect(firstPerson("is calm and embroiders daily")).toBe("I'm calm and embroider daily"); expect(firstPerson("embroiders the cloth, weaves the rug")).toBe("embroider the cloth, weave the rug");
    expect(firstPerson("avoids crowds")).toBe("avoid crowds"); expect(firstPerson("sells looms and weaves")).toBe("sells looms and weaves"); expect(firstPerson("keeps two weaves")).toBe("keeps two weaves");
  });
});
