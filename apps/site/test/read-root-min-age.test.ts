import { describe, expect, it } from "vitest";
import { readRoot } from "../src/site.ts";
import { slopBrand } from "../../../packages/core/src/generated/brandIdentity.ts";

const rootWithAge = (minAge: string) => ({
  dataset: {
    page: "JoinPage",
    minAge,
    brandRecord: JSON.stringify(slopBrand),
    landingLinks: JSON.stringify({ prompt: "p", skillUrl: "s", joinMessage: "j", textLine: "t", messagesHref: "m" }),
  },
}) as unknown as HTMLElement;

describe("readRoot minimum join age", () => {
  it("refuses a zero, negative or non-decimal minimum age", () => {
    for (const bad of ["", "0", "-5", "0x12", "1e1", " 18 "]) {
      expect(readRoot(rootWithAge(bad), "")).toBeUndefined();
    }
  });
  it("reads a plain positive minimum age", () => {
    expect(readRoot(rootWithAge("18"), "")?.data.minJoinAge).toBe(18);
  });
});
