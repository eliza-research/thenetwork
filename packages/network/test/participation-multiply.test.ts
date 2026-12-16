import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand multiply suggestions", () => {
  test("multiply reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("multiply dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("multiply work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("multiply without a category opens nothing", () => {
    expect(participationCommand("multiply my photos")).toBeUndefined();
    expect(participationCommand("multiply sam")).toBeUndefined();
  });
});
