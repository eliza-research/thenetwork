import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand desire suggestions", () => {
  test("desire reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("desire dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("desire work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("desire without a category opens nothing", () => {
    expect(participationCommand("desire my photos")).toBeUndefined();
    expect(participationCommand("desire sam")).toBeUndefined();
  });
});
