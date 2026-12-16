import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand sanction suggestions", () => {
  test("sanction reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sanction dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sanction work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("sanction without a category opens nothing", () => {
    expect(participationCommand("sanction my photos")).toBeUndefined();
    expect(participationCommand("sanction sam")).toBeUndefined();
  });
});
