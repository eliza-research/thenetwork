import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand begin suggestions", () => {
  test("begin reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("begin dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("begin work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("begin without a category opens nothing", () => {
    expect(participationCommand("begin my photos")).toBeUndefined();
    expect(participationCommand("begin sam")).toBeUndefined();
  });
});
