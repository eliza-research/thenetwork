import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand respect suggestions", () => {
  test("respect reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("respect dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("respect work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("respect without a category opens nothing", () => {
    expect(participationCommand("respect my photos")).toBeUndefined();
    expect(participationCommand("respect sam")).toBeUndefined();
  });
});
