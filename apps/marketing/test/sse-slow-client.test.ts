import { describe, expect, test } from "vitest";
import { MarketingEventHub } from "../src/sse.ts";

const blob = "x".repeat(16 * 1024);

async function collect(response: Response, wanted: number): Promise<number> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let seen = 0;
  let buffered = "";
  while (seen < wanted) {
    const { done, value } = await reader.read();
    if (done) break;
    buffered += decoder.decode(value, { stream: true });
    seen = buffered.split("event: marketing_update").length - 1;
  }
  await reader.cancel().catch(() => undefined);
  return seen;
}

describe("marketing SSE slow client queue bound", () => {
  test("drops a client that stops reading while a reading client receives every event", async () => {
    const hub = new MarketingEventHub({ keepaliveMs: 60_000 });
    hub.createStreamResponse();
    const reading = hub.createStreamResponse();
    expect(hub.clientCount()).toBe(2);
    const collected = collect(reading, 40);
    for (let index = 0; index < 40; index += 1) {
      hub.publish("overview", { blob, index });
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await collected).toBe(40);
    expect(hub.clientCount()).toBe(1);
    hub.closeAll();
  });

  test("the keepalive path also drops a client whose queue is over the bound", async () => {
    const hub = new MarketingEventHub({ keepaliveMs: 100 });
    hub.createStreamResponse();
    for (let index = 0; index < 17; index += 1) {
      hub.publish("overview", { blob, index });
    }
    expect(hub.clientCount()).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(hub.clientCount()).toBe(0);
    hub.closeAll();
  });
});
