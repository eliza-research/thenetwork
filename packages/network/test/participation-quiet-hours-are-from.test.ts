import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("quiet hours stated with are from", () => {
  test("both named endpoints are read, like are and from on their own", () => {
    expect(participationCommand("quiet hours are from 10 pm to 8 am")).toEqual({ kind: "quiet", hours: [22, 8] });
    expect(participationCommand("my quiet hours are from 10:30 pm until 7:30 am please")).toEqual({ kind: "quiet", hours: [22.5, 7.5] });
    expect(participationCommand("quiet hours are 10 pm to 8 am")).toEqual({ kind: "quiet", hours: [22, 8] });
    expect(participationCommand("quiet hours from 10 pm to 8 am")).toEqual({ kind: "quiet", hours: [22, 8] });
  });

  test("a missing or invalid endpoint still needs clarification", () => {
    expect(participationCommand("quiet hours are from 10 pm")).toEqual({ kind: "quiet" });
    expect(participationCommand("quiet hours are from 25 pm to 8 am")).toEqual({ kind: "quiet" });
    expect(participationCommand("she said quiet hours are from 10 pm to 8 am")).toBeUndefined();
  });
});
