import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand favor suggestions", () => {
  test("favor reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("favor dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("favor work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("favor without a category opens nothing", () => {
    expect(participationCommand("favor my photos")).toBeUndefined();
    expect(participationCommand("favor sam")).toBeUndefined();
  });
});
