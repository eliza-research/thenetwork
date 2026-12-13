import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";
describe("classify link variants", () => {
  test("join pitches on fresh link hosts are sales spam, a bare link is not", () => {
    for (const s of ["join us at linktr.ee/example", "join our discord.gg/abc",
      "join the channel at t.me/example", "join at beacons.ai/example", "join via forms.gle/abc"]) {
      expect(classify(s).abuse, s).toContain("sales_spam");
    }
    expect(classify("see discord.gg/abc").abuse).not.toContain("sales_spam");
  });
});
