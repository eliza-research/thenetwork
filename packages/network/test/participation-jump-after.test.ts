import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand jump after suggestions", () => {
  test("jump after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("jump after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("jump after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("jump after without a category opens nothing", () => {
    expect(participationCommand("jump after my photos")).toBeUndefined();
    expect(participationCommand("jump after sam")).toBeUndefined();
  });
});
