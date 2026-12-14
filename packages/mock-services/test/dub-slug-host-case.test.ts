import { describe, expect, test } from "vitest";
import { extractDubSlugsFromText } from "../src/services/citizens.ts";

describe("dub slug extraction", () => {
  test("a capitalised short-link host still yields its slug", () => {
    expect(extractDubSlugsFromText("see https://GO.NTWRK.PARTY/AbC-1 and Go.Ntwrk.Party./x_2"))
      .toEqual(["AbC-1", "x_2"]);
  });

  test("plain paths and lookalike hosts keep their meaning", () => {
    expect(extractDubSlugsFromText("go.ntwrk.party/plain /go/local /GO/upper notgo.ntwrk.party/skip"))
      .toEqual(["plain", "local", "upper"]);
  });
});
