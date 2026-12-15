import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand welcome suggestions", () => {
  test("welcome reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("welcome dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("welcome work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("welcome without a category opens nothing", () => {
    expect(participationCommand("welcome my photos")).toBeUndefined();
    expect(participationCommand("welcome sam")).toBeUndefined();
  });
});
