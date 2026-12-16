import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand yearn after suggestions", () => {
  test("yearn after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("yearn after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("yearn after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("yearn after without a category opens nothing", () => {
    expect(participationCommand("yearn after my photos")).toBeUndefined();
    expect(participationCommand("yearn after sam")).toBeUndefined();
  });
});
