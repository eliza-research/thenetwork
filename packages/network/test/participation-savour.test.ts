import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand savour suggestions", () => {
  test("savour reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("savour dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("savour work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("savour without a category opens nothing", () => {
    expect(participationCommand("savour my photos")).toBeUndefined();
    expect(participationCommand("savour sam")).toBeUndefined();
  });
});
