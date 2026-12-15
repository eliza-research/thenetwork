import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand embrace suggestions", () => {
  test("embrace reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("embrace dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("embrace work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("embrace without a category opens nothing", () => {
    expect(participationCommand("embrace my photos")).toBeUndefined();
    expect(participationCommand("embrace sam")).toBeUndefined();
  });
});
