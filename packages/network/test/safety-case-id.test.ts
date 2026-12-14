// Safety case ids leave their Network (the staff console merges cases across apps by id and
// closes a case by id through the service), so they carry the app/city scope like report ids
// (network.ts sid). Before the fix every runtime's first case was "sc1": the console's merged
// view dropped all but one app's case, and a close could land on another runtime's case.
// spec/safetyCase.md, "A recorded hold or lift updates the open case"
import { describe, expect, test } from "vitest";
import { Mini } from "./mini.ts";

const adult = (id: string, name: string) => ({ id, name, age: 34, area: "Williamsburg", interests: ["climbing"], wants: [{ objective: "find a climbing partner", category: "hobby" as const }] });

describe("safety case ids", () => {
  test("the first case of each app/city runtime has a distinct, scoped id", async () => {
    const worlds = [
      new Mini([adult("a", "Ari Lee")]),
      new Mini([adult("a", "Ari Lee")], { city: "sf" }),
      new Mini([adult("a", "Ari Lee")], { app: "slop" }),
    ];
    const ids: string[] = [];
    for (const w of worlds) {
      await w.onboard("a");
      expect(w.net.holdMember("a", "staff", "review")).toEqual({ ok: true });
      const cases = w.net.safetyCases();
      expect(cases).toHaveLength(1);
      ids.push(cases[0]!.id);
    }
    expect(ids).toEqual(["sc1", "ntwrk.sf.sc1", "slop.sc1"]);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
