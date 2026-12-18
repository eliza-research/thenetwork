import { publicAppId } from "../../packages/core/src/types.ts";
import { expect, test } from "vitest";
import { jsonLogger } from "../../deploy/backend/backend.ts";
import { TURN_PATH, type TurnRequest, type TurnResponse } from "../../packages/core/src/svc/contract.ts";
import { SVC_SIG_HEADER, svcSign } from "../../packages/core/src/svc/svc-auth.ts";
import { WEBHOOK_PATH } from "../../packages/network/service/service.ts";
import { connectMcp, newPhone, pgAvailable, rpc, startStack, toolData, TURN_SECRET, VERIFIER, webJoin } from "./harness.ts";

test.skipIf(!pgAvailable)("backend JSON logs keep operation diagnostics without OTP, OAuth, Blooio or signed turn data", async () => {
  const lines: string[] = [];
  const stack = await startStack({ log: jsonLogger(line => lines.push(line), { svc: "backend" }) });
  const phone = newPhone();
  const webhookPhone = newPhone();
  const profileDetail = "I restore antique fountain pens every Sunday.";
  const webhookText = "I keep my field notes in a plum-colored sketchbook.";
  const turnText = "I'd like help organizing my collection of blue pottery this weekend.";
  try {
    const joined = await webJoin(stack, "friendship", phone, { age: 30, about: profileDetail });
    expect(joined.res.status).toBe(200);
    expect(joined.b.jar.size).toBeGreaterThan(0);
    const cookies = [...joined.b.jar.values()];
    expect((await stack.site("friendship", "/api/me", { browser: joined.b })).status).toBe(200);
    const oauth = await connectMcp(stack, "friendship", phone, { browser: joined.b });
    expect(oauth.reg.status).toBe(201);
    const accessToken = oauth.token?.access_token;
    const refreshToken = oauth.token?.refresh_token;
    const authCode = oauth.location && new URL(oauth.location).searchParams.get("code");
    const otp = stack.otp.last(phone);
    expect([accessToken, refreshToken, authCode, otp]).toEqual(Array.from({ length: 4 }, () => expect.stringMatching(/\S+/)));
    const status = await rpc(stack, "friendship", "/mcp", "tools/call", { name: "check_status", arguments: {} }, accessToken);
    expect(status.res.status).toBe(200);
    expect(toolData(status)).toMatchObject({ status: "active" });

    expect(await stack.text(webhookPhone, webhookText)).toBe("join_asked");
    const turn: TurnRequest = { app: publicAppId("friendship"), from: phone, to: null, text: turnText, channel: "blooio", transport: "imessage",
      messageId: "log-redaction-signed-turn", receivedAt: stack.clock.now() };
    const body = JSON.stringify(turn);
    const signature = await svcSign(TURN_SECRET, { method: "POST", path: TURN_PATH, body, id: turn.messageId, nowS: Math.floor(stack.clock.now() / 1000) });
    const response = await fetch(`${stack.backendOrigin}${TURN_PATH}`, { method: "POST", headers: { "content-type": "application/json", ...signature }, body });
    expect(response.status).toBe(200);
    const turnResult: TurnResponse = await response.json();
    expect(turnResult).toMatchObject({ app: publicAppId("friendship"), memberId: expect.any(String) });

    const logs = lines.map(line => JSON.parse(line));
    const requests = logs.filter(row => row.msg === "http");
    expect(requests).toEqual(expect.arrayContaining([
      { svc: "backend", t: expect.any(String), level: "info", msg: "http", port: "public", method: "POST",
        route: "/api/auth/otp", status: 200, app: "friendship", ms: expect.any(Number) },
      ...["/oauth/token", "/mcp", WEBHOOK_PATH, TURN_PATH].map(route => expect.objectContaining({ route, method: "POST", status: 200 })),
    ]));
    const privateValues = [phone, webhookPhone, profileDetail, webhookText, turnText, VERIFIER, accessToken, refreshToken, authCode, otp,
      ...cookies, ...joined.b.jar.values(), signature[SVC_SIG_HEADER]];
    const output = lines.join("\n");
    expect(privateValues.filter(value => typeof value === "string" && output.includes(value)).length).toBe(0);
  } finally {
    await stack.close();
  }
}, 180_000);

test.skipIf(!pgAvailable)("backend logs only known Blooio block reasons when a reply is refused", async () => {
  const lines: string[] = [];
  const stack = await startStack({ twins: true, log: jsonLogger(line => lines.push(line), { svc: "backend" }) });
  const knownReason = "safety_reply_only";
  const providerNote = "synthetic-provider-note";
  try {
    for (const reason of [knownReason, providerNote]) {
      const phone = newPhone();
      stack.fleet.blooio.setSendError(phone, { status: 403, code: reason, times: 1 });
      expect(await stack.text(phone, "Hello, how does this work?")).toBe("join_asked");
    }
    await stack.svc.tick();
    const refusals = stack.fleet.traffic("blooio").filter(request => request.method === "POST" && request.path === "/v4/messages" && request.status === 403);
    expect(refusals).toHaveLength(2);
    expect(lines.some(line => line.includes(providerNote)), "provider diagnostics must not expose unrecognized metadata").toBe(false);
    const alerts = lines.map(line => JSON.parse(line)).filter(row => row.msg.startsWith("[blooio] alert "));
    for (const reason of [knownReason, "blocked"]) {
      expect(alerts.filter(row => row.msg.startsWith(`[blooio] alert ${reason} on `))).toHaveLength(1);
    }
  } finally {
    await stack.close();
  }
}, 180_000);
