import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand pursue suggestions", () => {
  test("pursue reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("pursue dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("pursue work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("pursue without a category opens nothing", () => {
    expect(participationCommand("pursue my photos")).toBeUndefined();
    expect(participationCommand("pursue sam")).toBeUndefined();
  });
});
