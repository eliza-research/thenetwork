import { describe, expect, it } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participation command weekday abbreviations and dotted hours", () => {
  it("pause until Mon and quiet hours 10.30 pm to 8 am are read", () => {
    expect(participationCommand("pause until Mon")).toEqual(participationCommand("pause until Monday"));
    expect(participationCommand("quiet hours 10.30 pm to 8 am")).toEqual(participationCommand("quiet hours 10:30 pm to 8 am"));
  });
});
