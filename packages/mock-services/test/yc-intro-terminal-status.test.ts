import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("YC intro accept/decline is terminal", () => {
  const servers: MockServicesServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await s.stop(true);
    }
  });

  it("refuses to flip or repeat a decided intro", async () => {
    const mock = await startMockServices({ seed: 42 });
    servers.push(mock);

    const created = (await (
      await fetch(`${mock.url}/jobs/yc/intros`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ targetKind: "cofounder", targetId: "yc_cof_nyc_01", senderName: "Sam" }),
      })
    ).json()) as { ok: boolean; intro: { id: string; status: string } };
    expect(created.ok).toBe(true);
    expect(created.intro.status).toBe("requested");

    const accept = await fetch(`${mock.url}/jobs/yc/intros/${created.intro.id}/accept`, { method: "POST" });
    expect(accept.status).toBe(200);
    expect(((await accept.json()) as { intro: { status: string } }).intro.status).toBe("accepted");

    for (const verb of ["decline", "accept"]) {
      const again = await fetch(`${mock.url}/jobs/yc/intros/${created.intro.id}/${verb}`, { method: "POST" });
      expect(again.status, verb).toBe(409);
      const body = (await again.json()) as { ok: boolean; error: string; status: string };
      expect(body.ok).toBe(false);
      expect(body.error).toBe("intro_not_requested");
      expect(body.status).toBe("accepted");
    }

    const listed = (await (await fetch(`${mock.url}/jobs/yc/intros`)).json()) as {
      intros: Array<{ id: string; status: string }>;
    };
    expect(listed.intros.find((i) => i.id === created.intro.id)?.status).toBe("accepted");
  });
});
