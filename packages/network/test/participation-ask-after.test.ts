import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand ask after suggestions", () => {
  test("ask after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("ask after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("ask after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("ask after without a category opens nothing", () => {
    expect(participationCommand("ask after my photos")).toBeUndefined();
    expect(participationCommand("ask after sam")).toBeUndefined();
  });
});
