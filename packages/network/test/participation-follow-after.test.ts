import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand follow after suggestions", () => {
  test("follow after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("follow after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("follow after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("follow after without a category opens nothing", () => {
    expect(participationCommand("follow after my photos")).toBeUndefined();
    expect(participationCommand("follow after sam")).toBeUndefined();
  });
});
