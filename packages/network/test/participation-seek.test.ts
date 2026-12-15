import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand seek suggestions", () => {
  test("seek reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("seek dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("seek work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("seek without a category opens nothing", () => {
    expect(participationCommand("seek my photos")).toBeUndefined();
    expect(participationCommand("seek sam")).toBeUndefined();
  });
});
