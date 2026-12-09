import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("YC intro decision is terminal", () => {
  let mock: MockServicesServer;
  let receiver: HttpServer;
  const received: Array<{ type?: string }> = [];

  beforeAll(async () => {
    receiver = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        received.push((await req.json()) as { type?: string });
        return Response.json({ ok: true });
      },
    });
    mock = await startMockServices({
      port: 0,
      clock: new SimClock(Date.UTC(2026, 10, 1, 14, 0, 0)),
      seed: 42,
    });
    await fetch(`${mock.url}/_mock/webhooks/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "wh_yc_terminal",
        service: "yc",
        url: `${receiver.url.toString().replace(/\/$/, "")}/wh/yc`,
        secret: "sec_yc_terminal",
        events: ["*"],
      }),
    });
  });

  afterAll(async () => {
    await mock.stop(true);
    await receiver.stop(true);
  });

  async function createIntro(senderName: string): Promise<string> {
    const res = await fetch(`${mock.url}/jobs/yc/intros`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ targetKind: "cofounder", targetId: "yc_cof_nyc_01", senderName }),
    });
    expect(res.status).toBe(201);
    const json = (await res.json()) as { intro: { id: string; status: string } };
    expect(json.intro.status).toBe("requested");
    return json.intro.id;
  }

  async function decide(introId: string, verb: "accept" | "decline"): Promise<Response> {
    return fetch(`${mock.url}/jobs/yc/intros/${introId}/${verb}`, { method: "POST" });
  }

  it("refuses to flip a declined intro to accepted and dispatches no second webhook", async () => {
    const introId = await createIntro("Declined Sender");
    const decline = await decide(introId, "decline");
    expect(decline.status).toBe(200);
    expect(((await decline.json()) as { intro: { status: string } }).intro.status).toBe("declined");

    const flip = await decide(introId, "accept");
    expect(flip.status).toBe(409);
    const flipJson = (await flip.json()) as { ok: boolean; error: string; status: string };
    expect(flipJson.ok).toBe(false);
    expect(flipJson.error).toBe("intro_already_decided");
    expect(flipJson.status).toBe("declined");

    const repeat = await decide(introId, "decline");
    expect(repeat.status).toBe(409);

    const list = (await (await fetch(`${mock.url}/jobs/yc/intros`)).json()) as {
      intros: Array<{ id: string; status: string }>;
    };
    expect(list.intros.find((intro) => intro.id === introId)?.status).toBe("declined");
    expect(received.filter((event) => event.type === "intro.declined")).toHaveLength(1);
    expect(received.filter((event) => event.type === "intro.accepted")).toHaveLength(0);
  });

  it("refuses to flip an accepted intro to declined", async () => {
    const introId = await createIntro("Accepted Sender");
    const accept = await decide(introId, "accept");
    expect(accept.status).toBe(200);
    expect(((await accept.json()) as { intro: { status: string } }).intro.status).toBe("accepted");

    const flip = await decide(introId, "decline");
    expect(flip.status).toBe(409);
    const flipJson = (await flip.json()) as { ok: boolean; error: string; status: string };
    expect(flipJson.ok).toBe(false);
    expect(flipJson.error).toBe("intro_already_decided");
    expect(flipJson.status).toBe("accepted");

    const list = (await (await fetch(`${mock.url}/jobs/yc/intros`)).json()) as {
      intros: Array<{ id: string; status: string }>;
    };
    expect(list.intros.find((intro) => intro.id === introId)?.status).toBe("accepted");
    expect(received.filter((event) => event.type === "intro.accepted")).toHaveLength(1);
    expect(received.filter((event) => event.type === "intro.declined")).toHaveLength(1);
  });
});
