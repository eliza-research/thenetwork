import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand climb after suggestions", () => {
  test("climb after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("climb after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("climb after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("climb after without a category opens nothing", () => {
    expect(participationCommand("climb after my photos")).toBeUndefined();
    expect(participationCommand("climb after sam")).toBeUndefined();
  });
});
