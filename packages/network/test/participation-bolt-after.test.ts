import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand bolt after suggestions", () => {
  test("bolt after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bolt after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bolt after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("bolt after without a category opens nothing", () => {
    expect(participationCommand("bolt after my photos")).toBeUndefined();
    expect(participationCommand("bolt after sam")).toBeUndefined();
  });
});
