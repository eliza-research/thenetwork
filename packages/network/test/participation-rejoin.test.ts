import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand rejoin suggestions", () => {
  test("rejoin reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("rejoin dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("rejoin work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("rejoin without a category opens nothing", () => {
    expect(participationCommand("rejoin my photos")).toBeUndefined();
    expect(participationCommand("rejoin sam")).toBeUndefined();
  });
});
