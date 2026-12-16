import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hungry after suggestions", () => {
  test("hungry after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hungry after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hungry after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("hungry after without a category opens nothing", () => {
    expect(participationCommand("hungry after my photos")).toBeUndefined();
    expect(participationCommand("hungry after sam")).toBeUndefined();
  });
});
