import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";
describe("classify invite neighbor/teammate/classmate", () => {
  test("neighbor, teammate and classmate invites read like friend invites", () => {
    expect(classify("my neighbor Sarah wants to join")).toMatchObject({ kind: "invite_friend", friendName: "Sarah" });
    expect(classify("my teammate Sarah wants to join")).toMatchObject({ kind: "invite_friend", friendName: "Sarah" });
    expect(classify("my classmate Sarah wants to join")).toMatchObject({ kind: "invite_friend", friendName: "Sarah" });
    expect(classify("my friend Sarah wants to join")).toMatchObject({ kind: "invite_friend", friendName: "Sarah" });
  });
});
