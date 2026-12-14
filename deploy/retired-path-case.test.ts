import { describe, expect, test } from "vitest";
import { workerPathKind } from "./router.ts";

describe("retired site paths", () => {
  test("a cased spelling of a retired path is still retired", () => {
    expect(workerPathKind("/SETTINGS")).toBe("SettingsPath");
    expect(workerPathKind("/Join.HTML")).toBe("JoinPath");
    expect(workerPathKind("/settings")).toBe("SettingsPath");
  });
  test("other paths keep their kind", () => {
    expect(workerPathKind("/pricing")).toBeUndefined();
    expect(workerPathKind("/api/members")).toBe("BackendPath");
    expect(workerPathKind("/API/members")).toBeUndefined();
  });
});
