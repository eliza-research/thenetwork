import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand admire suggestions", () => {
  test("admire reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("admire dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("admire work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("admire without a category opens nothing", () => {
    expect(participationCommand("admire my photos")).toBeUndefined();
    expect(participationCommand("admire sam")).toBeUndefined();
  });
});
