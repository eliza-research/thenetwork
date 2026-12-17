import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-mows-rakes", () => {
  test("sim-firstperson-mows-rakes", () => {
    expect(firstPerson("mows on weekends")).toBe("mow on weekends"); expect(firstPerson("is calm and rakes daily")).toBe("I'm calm and rake daily"); expect(firstPerson("rakes the leaves, mows the lawn")).toBe("rake the leaves, mow the lawn");
    expect(firstPerson("avoids crowds")).toBe("avoid crowds"); expect(firstPerson("sells rakes and mows")).toBe("sells rakes and mows"); expect(firstPerson("mows are on sale")).toBe("mows are on sale"); expect(firstPerson("has rakes and mows")).toBe("I have rakes and mows");
    expect(firstPerson("is selling rakes and mows")).toBe("I'm selling rakes and mows");
    expect(firstPerson("is calm and mows daily")).toBe("I'm calm and mow daily");
    expect(firstPerson("is selling mows and rakes")).toBe("I'm selling mows and rakes");
  });
});
