import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand like suggestions", () => {
  test("like reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("like dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("like work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("like without a category opens nothing", () => {
    expect(participationCommand("like my photos")).toBeUndefined();
    expect(participationCommand("like sam")).toBeUndefined();
  });
});
