import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand start up suggestions", () => {
  test("start up reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("start up dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("start up work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("start up without a category opens nothing", () => {
    expect(participationCommand("start up my photos")).toBeUndefined();
    expect(participationCommand("start up sam")).toBeUndefined();
  });
});
