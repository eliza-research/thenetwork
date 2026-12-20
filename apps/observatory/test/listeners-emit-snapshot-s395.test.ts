import { describe, expect, test } from "vitest";
import { Listeners } from "../src/sources/source.ts";

describe("Listeners.emit", () => {
  test("a listener added during delivery waits for the next event", () => {
    const listeners = new Listeners<string>();
    const seen: string[] = [];
    listeners.add(x => { seen.push(`first:${x}`); listeners.add(y => seen.push(`late:${y}`)); });
    listeners.emit("one");
    expect(seen).toEqual(["first:one"]);
    listeners.emit("two");
    expect(seen).toEqual(["first:one", "first:two", "late:two"]);
  });

  test("a listener removed during delivery still hears the current event, then no more", () => {
    const listeners = new Listeners<string>();
    const seen: string[] = [];
    let removeSecond = () => {};
    listeners.add(() => removeSecond());
    removeSecond = listeners.add(x => seen.push(x));
    listeners.emit("one");
    listeners.emit("two");
    expect(seen).toEqual(["one"]);
  });
});
