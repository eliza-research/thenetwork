import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand leap after suggestions", () => {
  test("leap after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("leap after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("leap after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("leap after without a category opens nothing", () => {
    expect(participationCommand("leap after my photos")).toBeUndefined();
    expect(participationCommand("leap after sam")).toBeUndefined();
  });
});
