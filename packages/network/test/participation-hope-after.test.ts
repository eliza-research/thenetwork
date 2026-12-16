import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hope after suggestions", () => {
  test("hope after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hope after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hope after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("hope after without a category opens nothing", () => {
    expect(participationCommand("hope after my photos")).toBeUndefined();
    expect(participationCommand("hope after sam")).toBeUndefined();
  });
});
