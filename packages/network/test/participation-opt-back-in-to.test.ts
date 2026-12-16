import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand opt back in to suggestions", () => {
  test("opt back in to reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("opt back in to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("opt back in to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("opt back in to without a category opens nothing", () => {
    expect(participationCommand("opt back in to my photos")).toBeUndefined();
    expect(participationCommand("opt back in to sam")).toBeUndefined();
  });
});
