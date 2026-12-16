import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand sprint after suggestions", () => {
  test("sprint after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sprint after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sprint after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("sprint after without a category opens nothing", () => {
    expect(participationCommand("sprint after my photos")).toBeUndefined();
    expect(participationCommand("sprint after sam")).toBeUndefined();
  });
});
