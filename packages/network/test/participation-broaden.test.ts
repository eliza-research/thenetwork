import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand broaden suggestions", () => {
  test("broaden reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("broaden dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("broaden work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("broaden without a category opens nothing", () => {
    expect(participationCommand("broaden my photos")).toBeUndefined();
    expect(participationCommand("broaden sam")).toBeUndefined();
  });
});
