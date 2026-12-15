import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand fancy suggestions", () => {
  test("fancy reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("fancy dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("fancy work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("fancy without a category opens nothing", () => {
    expect(participationCommand("fancy my photos")).toBeUndefined();
    expect(participationCommand("fancy sam")).toBeUndefined();
  });
});
