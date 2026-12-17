import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-felts-dyes", () => {
  test("sim-firstperson-felts-dyes", () => {
    expect(firstPerson("felts on weekends")).toBe("felt on weekends"); expect(firstPerson("is calm and dyes daily")).toBe("I'm calm and dye daily"); expect(firstPerson("dyes the cloth, felts the wool")).toBe("dye the cloth, felt the wool");
    expect(firstPerson("avoids crowds")).toBe("avoid crowds"); expect(firstPerson("sells dyes and felts")).toBe("sells dyes and felts"); expect(firstPerson("keeps two dyes")).toBe("keeps two dyes");
    expect(firstPerson("has dyes and felts")).toBe("I have dyes and felts"); expect(firstPerson("dyes are on sale")).toBe("dyes are on sale"); expect(firstPerson("felts are on sale")).toBe("felts are on sale");
  });
});
