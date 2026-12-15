import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand come back to suggestions", () => {
  test("come back to reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("come back to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("come back to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("come back to without a category opens nothing", () => {
    expect(participationCommand("come back to my photos")).toBeUndefined();
    expect(participationCommand("come back to sam")).toBeUndefined();
  });
});
