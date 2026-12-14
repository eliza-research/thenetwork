import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand quiet hours till", () => {
  test("till reads as the range separator like until and to", () => {
    expect(participationCommand("quiet hours 10 pm to 8 am")).toEqual({ kind: "quiet", hours: [22, 8] });
    expect(participationCommand("quiet hours 10 pm until 8 am")).toEqual({ kind: "quiet", hours: [22, 8] });
    expect(participationCommand("quiet hours 10 pm till 8 am")).toEqual({ kind: "quiet", hours: [22, 8] });
    expect(participationCommand("set my quiet hours from 10:30 pm till 7:30 am")).toEqual({ kind: "quiet", hours: [22.5, 7.5] });
  });

  test("a till range without two real hours is still incomplete", () => {
    expect(participationCommand("quiet hours 10 pm till Sam")?.kind).toBe("quiet");
    expect((participationCommand("quiet hours 10 pm till Sam") as { hours?: unknown }).hours).toBeUndefined();
    expect((participationCommand("quiet hours till 8 am") as { hours?: unknown }).hours).toBeUndefined();
  });
});
