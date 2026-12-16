import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand dig suggestions", () => {
  test("dig reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("dig dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("dig work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("dig without a category opens nothing", () => {
    expect(participationCommand("dig my photos")).toBeUndefined();
    expect(participationCommand("dig sam")).toBeUndefined();
  });
});
