import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand revive suggestions", () => {
  test("revive reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("revive dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("revive work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("revive without a category opens nothing", () => {
    expect(participationCommand("revive my photos")).toBeUndefined();
    expect(participationCommand("revive sam")).toBeUndefined();
  });
});
