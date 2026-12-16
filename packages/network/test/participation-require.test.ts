import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand require suggestions", () => {
  test("require reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("require dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("require work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("require without a category opens nothing", () => {
    expect(participationCommand("require my photos")).toBeUndefined();
    expect(participationCommand("require sam")).toBeUndefined();
  });
});
