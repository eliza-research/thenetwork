import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand enjoy suggestions", () => {
  test("enjoy reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enjoy dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enjoy work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("enjoy without a category opens nothing", () => {
    expect(participationCommand("enjoy my photos")).toBeUndefined();
    expect(participationCommand("enjoy sam")).toBeUndefined();
  });
});
