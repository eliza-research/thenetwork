import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand trail after suggestions", () => {
  test("trail after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("trail after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("trail after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("trail after without a category opens nothing", () => {
    expect(participationCommand("trail after my photos")).toBeUndefined();
    expect(participationCommand("trail after sam")).toBeUndefined();
  });
});
