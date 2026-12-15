import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand worship suggestions", () => {
  test("worship reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("worship dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("worship work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("worship without a category opens nothing", () => {
    expect(participationCommand("worship my photos")).toBeUndefined();
    expect(participationCommand("worship sam")).toBeUndefined();
  });
});
