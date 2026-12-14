import { describe, expect, test } from "vitest";
import { EventQueue } from "../src/scheduler.ts";

describe("sim-scheduler-event-copy", () => {
  test("sim-scheduler-event-copy", () => {
    const queue = new EventQueue(); const ev = queue.push(100, "a", null); ev.at = 999999; queue.push(200, "b", null); expect(queue.peek()?.kind).toBe("a"); expect(queue.peek()?.at).toBe(100); const peeked = queue.peek()!; peeked.at = 999999; expect(queue.pop()?.at).toBe(100);
    const queue2 = new EventQueue(); queue2.push(200, "b", null); queue2.push(100, "a", null); expect(queue2.pop()?.kind).toBe("a"); expect(queue2.pop()?.kind).toBe("b");
  });
});
