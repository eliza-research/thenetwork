import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand seek after suggestions", () => {
  test("seek after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("seek after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("seek after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("seek after without a category opens nothing", () => {
    expect(participationCommand("seek after my photos")).toBeUndefined();
    expect(participationCommand("seek after sam")).toBeUndefined();
  });
});
