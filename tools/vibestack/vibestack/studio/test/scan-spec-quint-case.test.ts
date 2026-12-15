import { expect, test } from "vitest";
import { scanSpec } from "../../scan.ts";

test("a quint fence is read whatever case its language tag is written in", () => {
  for (const tag of ["quint", "Quint", "QUINT", "Quint extra"]) {
    const kinds = scanSpec(["## Story", "### Rule", `\`\`\`${tag}`, "val x = 1", "```"].join("\n")).map((line) => line.kind);
    expect(kinds, tag).toEqual(["story", "rule", "open quint", "quint", "close"]);
  }
  const other = scanSpec(["```quintx", "val x = 1", "```"].join("\n")).map((line) => line.kind);
  expect(other).toEqual(["open", "fenced", "close"]);
});
