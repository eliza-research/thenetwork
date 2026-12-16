import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand uplift suggestions", () => {
  test("uplift reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("uplift dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("uplift work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("uplift without a category opens nothing", () => {
    expect(participationCommand("uplift my photos")).toBeUndefined();
    expect(participationCommand("uplift sam")).toBeUndefined();
  });
});
