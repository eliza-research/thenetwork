import { randomUUID } from 'node:crypto';
import { fetchWithHost } from "../../core/src/runtime/fetch.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { expect, test } from 'vitest';
import { startStack, newPhone, webJoin, Browser, connectMcp, VERIFIER } from '../../../tests/e2e/harness.ts';
import { createServiceMcp } from '../service/serve.ts';
import { createPublicApi } from '../../platform/src/api.ts';
import type { AppId } from "../../platform/src/apps.ts";
import { turnstileFromEnv } from "../../platform/src/turnstile.ts";
import { PgOAuthStore } from "../../mcp/src/pg-store.ts";
import { pkceS256 } from '../../mcp/src/util.ts';
import { SQL } from '../../core/src/runtime/postgres.ts';
import { proxySignature, signProxyHeaders } from '../../platform/src/proxy.ts';
import { loadConfig, normalizeEdge } from '../../../deploy/backend/backend.ts';
import { MINUTE, SimClock } from '@thenetwork/core';
import { applySchema } from '../../db/dev-pg.ts';
import { RELAY_PATH, SET_STATE_PATH, TURN_PATH, UPDATES_PATH, type NetworkRouteAuthorityV1, type TurnRequest } from '../../core/src/svc/contract.ts';
import { svcSign } from '../../core/src/svc/svc-auth.ts';
import { DryRunAdapter } from '../service/channel.ts';
import { NetworkService } from '../service/service.ts';

const origin='https://slop-qa.example.test', secret='stage-proxy-secret-'.repeat(3);
test('staging authority keeps signed HTTP API and OAuth on its configured app origin', async()=>{
 const originalFetch=globalThis.fetch; let verifiedHostname=new URL(origin).hostname; let mcpBotChecks=0;
 globalThis.fetch=(async(input:any,init?:RequestInit)=>{if(String(input)==='https://challenges.cloudflare.com/turnstile/v0/siteverify'){mcpBotChecks++;return Response.json({success:true,hostname:verifiedHostname})}return originalFetch(input,init)}) as typeof fetch;
 const st=await startStack(); let server:HttpServer|undefined; let mcp:Awaited<ReturnType<typeof createServiceMcp>>;
 const env={PLATFORM_ENV:'staging', NODE_ENV:'production', STAGING_SITE_ORIGINS:JSON.stringify({slop:origin}),PLATFORM_HASH_KEY:'stage-hash-key-'.repeat(3),PLATFORM_SESSION_SECRET:'dev-only-platform-session-secret',PLATFORM_PROXY_SECRET:secret,TURNSTILE_SITE_KEY:'stage-key',TURNSTILE_SECRET_KEY:'fixture-secret',LEAK_LABEL_KEY:'labels'.repeat(8),DATABASE_URL:st.url,MIGRATE_ON_BOOT:'0',OTP_PROVIDER:'twilio',TWILIO_ACCOUNT_SID:'fixture',TWILIO_AUTH_TOKEN:'fixture',TWILIO_VERIFY_SERVICE_SID:'fixture'};
 const bootEnv={...env,NETWORK_PUBLIC_EVENTS_DATABASE_URL:st.url,SERVICE_TURN_SECRET:'stage-turn-secret-'.repeat(3),NETWORK_SERVICE_TOKENS:`admin@*:${'stage-staff-token-'.repeat(3)}`,OTP_PROVIDER:'blooio',BLOOIO_API_KEY:'fixture',BLOOIO_FROM:'+12125550142',PHOTO_STORAGE:'r2',SURPLUS_API_KEY:'fixture',CLOUDFLARE_AI_TOKEN:'fixture',CLOUDFLARE_ACCOUNT_ID:'fixture'};
 const config=loadConfig(bootEnv);
 try{
  const phone=newPhone(); await webJoin(st,'slop',phone,{age:30});
  const person=(await st.svc.publicApi.accounts.personFor(phone))!;
  const allowedHosts:string[][]=[];
  const api=createPublicApi({store:st.svc.people,env,hashKey:'dev-only-platform-hash-key',now:()=>st.clock.now(),otp:st.otp,turnstile:{verify:async(_token,_ip,hosts)=>{allowedHosts.push([...(hosts??[])]);return hosts?.includes(new URL(origin).hostname)??false}},minStartMs:0,minVerifyMs:0});
  // The mounted API and MCP must share the staged cookie namespace and session owner.
  Object.defineProperty(st.svc,'publicApi',{value:api,configurable:true});
  const mcpLog: string[] = [];
  mcp=await createServiceMcp(st.svc,{env,databaseUrl:st.url,migrate:false,now:()=>st.clock.now(),log:line=>mcpLog.push(line)});
  server=await serveHttp({hostname:'127.0.0.1',port:0,async fetch(req){
   const edge=await normalizeEdge(req,secret,config.hostMap,st.clock.now());
   if (!edge.edge) return new Response("edge_required", {status:421});
   return (await mcp?.fetch(edge.req))??(await api.fetch(edge.req))??new Response('not found',{status:404});
  }});
  const call=async(path:string,body?:unknown,browser?:Browser,form?:Record<string,string>,extraHeaders:Record<string,string>={},requestHost=new URL(origin).host)=>{
   const method=body===undefined&&!form?'GET':'POST';const headers=new Headers({'host':requestHost,'origin':origin});
   const facts={method,path,host:requestHost,ip:'203.0.113.42',ts:Math.floor(st.clock.now()/1000)};
   headers.set('x-network-proxy-host',facts.host);headers.set('x-network-proxy-ip',facts.ip);headers.set('x-network-proxy-ts',String(facts.ts));headers.set('x-network-proxy-sig',await proxySignature(secret,facts));
   for(const [key,value]of Object.entries(extraHeaders))headers.set(key,value);
   if(browser)headers.set('cookie',browser.header()); if(body!==undefined)headers.set('content-type','application/json'); if(form)headers.set('content-type','application/x-www-form-urlencoded');
   const res=await fetchWithHost(`http://127.0.0.1:${server!.port}${path}`,{method,headers,body:form?new URLSearchParams(form).toString():body===undefined?undefined:JSON.stringify(body),redirect:'manual'});browser?.take(res);return res;
  };
  const discovery=await call('/.well-known/oauth-authorization-server');expect(discovery.status).toBe(200);
  const metadata=await discovery.json() as any;expect(metadata.issuer).toBe(origin);expect(metadata.authorization_endpoint).toBe(`${origin}/oauth/authorize`);
  const resource=await(await call('/.well-known/oauth-protected-resource/mcp')).json() as any;expect(resource.resource).toBe(`${origin}/mcp`);
  const app=await(await call('/api/app')).json() as any;expect(app.id).toBe('slop');expect(app.domain).toBe(new URL(origin).host);
  const browser=new Browser();st.clock.advance(31_000);
  expect((await call('/api/auth/otp/start',{phone,turnstileToken:'fixture'},browser)).status).toBe(200);
  expect(allowedHosts.at(-1)).toEqual([new URL(origin).hostname]);
  const verify=await call('/api/auth/otp/verify',{phone,code:st.otp.last(phone)},browser);expect(verify.status).toBe(200);expect(verify.headers.get('set-cookie')).toContain('__Host-sid=');expect(verify.headers.get('set-cookie')).toContain('Secure');
  const info=await(await call('/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'app_info',arguments:{app:'slop'}}})).json() as any;
  expect(info.result.structuredContent.site).toBe(origin);expect(info.result.structuredContent.join.url).toBe(`${origin}/SKILL.md`);
  expect((await call('/mcp/openai',{jsonrpc:'2.0',id:1,method:'tools/list'})).status).toBe(404);
  const stageStack={...st,sites:{...st.sites,slop:{...st.sites.slop,origin}},site:async(_app:string,path:string,init:any={})=>call(path,init.json,init.browser,init.form?{...init.form,...(path==='/oauth/authorize/phone'?{'cf-turnstile-response':'fixture'}:{})}:undefined)} as typeof st;
  const connection=await connectMcp(stageStack,'slop',phone,{browser:new Browser(),redirect:'https://chatgpt.com/connector_platform_oauth_redirect'});
  expect(connection.html, mcpLog.join("\n")).toContain('action="/oauth/authorize/consent"');
  expect(connection.html).toContain('data-brand="slop"');
  expect(connection.html).toContain('Return to chatgpt.com.');
  expect(connection.token?.access_token,connection.html).toEqual(expect.any(String));
  expect(mcpBotChecks).toBe(1);
  expect(new URL(connection.location!).searchParams.get('iss')).toBe(origin);
  const protectedCall=(name:string,args:Record<string,unknown>={})=>call('/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},undefined,undefined,{authorization:`Bearer ${connection.token!.access_token}`});
  const status=await(await protectedCall('check_status'))!.json() as any;expect(status.result.structuredContent).toMatchObject({app:'slop',status:'active'});
  const about="I'm Rae,30, in Williamsburg, seeking a long-term relationship. I like climbing and live music.";
  expect(((await (await protectedCall('submit_profile',{about})).json()) as any).result.structuredContent.submitted).toBe(true);
  const db=new SQL({url:st.url,max:1});
  try{const rows=await db`select msg.body from network.members m join network.messages msg on msg.member_id=m.id where m.app_id='slop' and m.person_id=${person.id} and msg.type='agent_profile'`;expect(rows.map(r=>r.body)).toEqual(["Private profile from the member's agent."]);expect((await db`select 1 from network.messages where body=${about}`).length).toBe(0)}finally{await db.close()}
  expect(((await(await protectedCall('check_status')).json()) as any).result.structuredContent).toMatchObject({app:'slop',status:'active'});
  const wrongQuery=new URLSearchParams({response_type:'code',client_id:connection.client.client_id,redirect_uri:'https://chatgpt.com/connector_platform_oauth_redirect',code_challenge:pkceS256(VERIFIER),code_challenge_method:'S256',resource:'https://slop.date/mcp'});
  expect((await call(`/oauth/authorize?${wrongQuery}`,undefined,browser)).status).toBe(400);
  expect((await call('/.well-known/oauth-authorization-server',undefined,undefined,undefined,{},'slop.date')).status).toBe(421);
  expect((await call('/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'check_status',arguments:{}}},undefined,undefined,{authorization:`Bearer ${connection.token!.access_token}`,origin:'https://peon.biz'},'peon.biz')).status).toBe(401);
  const wrong=new Request('https://slop.date/mcp',{method:'POST',headers:{authorization:`Bearer ${connection.token!.access_token}`,'content-type':'application/json'},body:'{}'});
  expect((await mcp!.fetch(wrong))!.status).toBe(404);
  const canonical=new Request('http://127.0.0.1/api/app',{headers:{host:'slop.date'}});
  expect((await api.fetch(canonical))!.status).toBe(404);
  expect((await call('/.well-known/oauth-authorization-server',undefined,undefined,undefined,{host:new URL(origin).host},'slop.date')).status).toBe(421);
  expect(config.hostMap['slop.date']).toBeUndefined();expect(config.hostMap['peon.biz']).toBe('peon');
  for(const [key,value] of Object.entries({badApp:JSON.stringify({other:origin}),path:JSON.stringify({slop:origin+'/join'}),credentials:JSON.stringify({slop:'https://user:pw@preview.example.test'}),canonical:JSON.stringify({slop:'https://slop.date'}),canonicalDot:JSON.stringify({slop:'https://slop.date.'}),duplicateDot:JSON.stringify({slop:origin,peon:'https://slop-qa.example.test.'}),encodedHost:JSON.stringify({slop:'https://%73lop.date'}),duplicate:JSON.stringify({slop:origin,peon:origin}),sharedHostnamePorts:JSON.stringify({slop:origin+':8443',peon:origin+':9443'})})){
   expect(()=>loadConfig({...bootEnv,STAGING_SITE_ORIGINS:value}),key).toThrow(/STAGING_SITE_ORIGINS/);
  }
  expect(()=>loadConfig({...bootEnv,PLATFORM_ENV:'production'})).toThrow(/STAGING_SITE_ORIGINS/);
  expect(()=>loadConfig({...bootEnv,DEPLOY_TARGET:'production'})).toThrow(/STAGING_SITE_ORIGINS/);
  expect(()=>loadConfig({...bootEnv,BACKEND_EXTRA_HOSTS:'slop-qa.example.test=peon'})).toThrow(/conflicts/);
  expect(()=>loadConfig({...bootEnv,BACKEND_EXTRA_HOSTS:'slop.date=slop'})).toThrow(/conflicts/);

 }finally{globalThis.fetch=originalFetch;await server?.stop(true);await (mcp?.store as any)?.close?.();await st.close()}
},180000);

// spec/authorizationPages.md, "The phone page sends a code or tells why it did not"
test("LT-SITE-03 checks host-aware Turnstile and OTP timing over signed HTTP", async () => {
  const stack = await startStack();
  const originalFetch = globalThis.fetch;
  const hosts = { ntwrk: "ntwrk-turnstile.example.test", peon: "peon-turnstile.example.test" };
  const hostMap: Record<string, AppId> = { [hosts.ntwrk]: "ntwrk", [hosts.peon]: "peon" };
  const origins = { ntwrk: `https://${hosts.ntwrk}`, peon: `https://${hosts.peon}` };
  const env = {
    PLATFORM_ENV: "staging", STAGING_SITE_ORIGINS: JSON.stringify(origins),
    PLATFORM_PROXY_SECRET: secret, TURNSTILE_SITE_KEY: "fixture-widget", TURNSTILE_SECRET_KEY: "fixture-verifier",
  };
  const ip = "203.0.113.49";
  const browser = new Browser();
  let server: HttpServer | undefined;
  let verifier: HttpServer | undefined;
  let mcp: Awaited<ReturnType<typeof createServiceMcp>>;
  let verifierCalls = 0;

  try {
    const localVerifier = await serveHttp({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      expect(request.method).toBe("POST");
      expect(new URL(request.url).pathname).toBe("/turnstile/v0/siteverify");
      const fields = new URLSearchParams(await request.text());
      expect(fields.get("secret")).toBe(env.TURNSTILE_SECRET_KEY);
      expect(fields.get("remoteip")).toBe(ip);
      const response = fields.get("response");
      verifierCalls++;
      return Response.json(response === hosts.ntwrk || response === hosts.peon
        ? { success: true, hostname: response } : { success: false });
    } });
    verifier = localVerifier;
    globalThis.fetch = async (input, init) => {
      if (String(input) !== "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
        throw new Error("Unexpected fetch in the local Turnstile fixture");
      }
      return originalFetch(new URL("/turnstile/v0/siteverify", localVerifier.url), { ...init, redirect: "error" });
    };

    const api = createPublicApi({
      store: stack.svc.people, env, proxySecret: secret, hostMap, now: () => stack.clock.now(),
      hashKey: "fixture-turnstile-hash-key", sessionSecret: "fixture-turnstile-session",
      otp: stack.otp, turnstile: turnstileFromEnv(env),
    });
    Object.defineProperty(stack.svc, "publicApi", { value: api, configurable: true });
    mcp = await createServiceMcp(stack.svc, { env, proxySecret: secret, databaseUrl: stack.url, migrate: false, log: () => {} });
    expect(mcp).toBeDefined();
    const routed = await serveHttp({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      const edge = await normalizeEdge(request, secret, hostMap, stack.clock.now());
      if (!edge.edge) return new Response(null, { status: 421 });
      return await mcp?.fetch(edge.req) ?? await api.fetch(edge.req) ?? new Response(null, { status: 404 });
    } });
    server = routed;

    const call = async (app: keyof typeof hosts, path: string, body?: string, form = false) => {
      const method = body === undefined ? "GET" : "POST";
      const signed = await signProxyHeaders(secret, { method, path, host: hosts[app], ip, ts: Math.floor(stack.clock.now() / 1000) });
      const headers = new Headers({ ...signed, host: hosts[app], origin: origins[app] });
      if (app === "ntwrk") headers.set("cookie", browser.header());
      if (body !== undefined) headers.set("content-type", form ? "application/x-www-form-urlencoded" : "application/json");
      const started = performance.now();
      const response = await fetchWithHost(new URL(path, routed.url), { method, headers, body, signal: AbortSignal.timeout(8_000) });
      if (app === "ntwrk") browser.take(response);
      return { response, elapsedMs: performance.now() - started };
    };
    const redirect = "http://127.0.0.1:5299/callback";
    const { response: registration } = await call("ntwrk", "/oauth/register", JSON.stringify({
      client_name: "Local Turnstile fixture", redirect_uris: [redirect], token_endpoint_auth_method: "none",
    }));
    expect(registration.status).toBe(201);
    const client = await registration.json() as { client_id: string };
    const query = new URLSearchParams({
      response_type: "code", client_id: client.client_id, redirect_uri: redirect,
      code_challenge: pkceS256(VERIFIER), code_challenge_method: "S256", resource: origins.ntwrk + "/mcp",
    });
    const { response: opened } = await call("ntwrk", "/oauth/authorize?" + query.toString());
    expect(opened.status).toBe(200);
    expect(opened.headers.get("content-security-policy")).toContain("https://challenges.cloudflare.com");
    const phoneView = await opened.text();
    expect(phoneView).toContain(env.TURNSTILE_SITE_KEY);
    const rid = /name="rid" value="([^"]+)"/.exec(phoneView)?.[1];
    if (!rid) throw new Error("The local connector did not open the phone form");

    for (const app of ["ntwrk", "peon"] as const) {
      const phone = newPhone();
      const isConnector = app === "ntwrk";
      const path = isConnector ? "/oauth/authorize/phone" : "/api/auth/otp/start";
      const otherHost = isConnector ? hosts.peon : hosts.ntwrk;
      for (const [label, responseToken, accepted] of [
        ["missing", undefined, false], ["invalid", "invalid-verifier-fixture", false],
        ["wrong host", otherHost, false], ["same host", hosts[app], true],
      ] as const) {
        const sendsBefore = stack.otp.sent.length;
        const callsBefore = verifierCalls;
        const body = isConnector
          ? new URLSearchParams({ rid, phone, ...(responseToken ? { "cf-turnstile-response": responseToken } : {}) }).toString()
          : JSON.stringify({ phone, turnstileToken: responseToken });
        const { response, elapsedMs } = await call(app, path, body, isConnector);
        const detail = `${app}: ${label}`;
        expect(response.status, detail).toBe(accepted ? 200 : 400);
        if (isConnector) {
          const html = await response.text();
          expect(html, detail).toContain(accepted ? 'action="/oauth/authorize/code"' : "Please complete the check and try again.");
        } else {
          expect(await response.json(), detail).toEqual(accepted ? { ok: true } : { ok: false, error: "turnstile" });
        }
        if (accepted || !isConnector) expect(elapsedMs, detail).toBeGreaterThanOrEqual(700);
        expect(verifierCalls - callsBefore, detail).toBe(responseToken ? 1 : 0);
        expect(stack.otp.sent.length - sendsBefore, detail).toBe(accepted ? 1 : 0);
      }
    }
    const { response: cancelled } = await call("ntwrk", "/oauth/authorize/cancel", new URLSearchParams({ rid }).toString(), true);
    expect(cancelled.status).toBe(303);
    await cancelled.body?.cancel();
  } finally {
    globalThis.fetch = originalFetch;
    await server?.stop(true);
    await verifier?.stop(true);
    if (mcp?.store instanceof PgOAuthStore) await mcp.store.close();
    await stack.close();
  }
}, 180_000);

test('staging route authority enforces Eliza v4 networkAuthority on /internal/relay, /internal/updates, and /internal/set-state', async () => {
  const dbName = `staging_v4_route_${randomUUID().replaceAll('-', '')}`;
  const admin = new SQL({ url: `postgres://${process.env.USER ?? 'postgres'}@127.0.0.1:54339/postgres`, max: 1 });
  const dbUrl = `postgres://${process.env.USER ?? 'postgres'}@127.0.0.1:54339/${dbName}`;
  const turnSecret = 'staging-v4-route-authority-secret-20261130';
  const clock = new SimClock(Date.UTC(2026, 9, 9, 16));
  const authority: NetworkRouteAuthorityV1 = {
    version: 1,
    routeId: 'staging-v4-route',
    generation: 'gen-1',
    audience: 'network-staging-qa',
    realmId: 'staging-qa',
  };
  const policy = {
    authority,
    admitUntil: clock.now() + 10 * MINUTE,
    drainUntil: clock.now() + 20 * MINUTE,
  };
  let service: NetworkService | undefined;
  let http: HttpServer | undefined;
  let db: SQL | undefined;
  try {
    await admin.unsafe(`create database ${dbName}`);
    await applySchema(dbUrl, { lockTimeout: '5s' });
    db = new SQL({ url: dbUrl, max: 4 });
    await db`update platform.settings set value='staging' where key='environment'`;
    service = new NetworkService({
      url: dbUrl,
      clock,
      photoStorage: null,
      instance: 'staging-v4-route-authority',
      env: {
        PLATFORM_ENV: 'staging',
        PLATFORM_HASH_KEY: 'staging-v4-route-hash-key-fixture-2026',
        SERVICE_TURN_SECRET: turnSecret,
        NETWORK_ROUTE_AUTHORITY_POLICY: JSON.stringify(policy),
      },
      networks: [{ id: 'friends:nyc', matchingEnabled: false }],
      network: { seed: 1 },
      log: () => {},
      adapter: () => new DryRunAdapter(() => {}),
    });
    await service.start();
    http = await serveHttp({ hostname: '127.0.0.1', port: 0, fetch: req => service!.fetch(req) });

    const signedPost = async (path: string, id: string, bodyObj: object) => {
      const body = JSON.stringify(bodyObj);
      return fetch(new URL(path, http!.url), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...await svcSign(turnSecret, { method: 'POST', path, id, body, nowS: Math.floor(clock.now() / 1000) }),
        },
        body,
      });
    };
    const phone = '+12125550941';
    const mkTurn = (messageId: string, text: string): TurnRequest => ({
      messageId,
      channel: 'blooio',
      from: phone,
      to: null,
      text,
      transport: 'imessage',
      receivedAt: clock.now(),
      app: 'friends',
      networkAuthority: authority,
    });
    for (const [index, text] of [
      'friends.help',
      'Nora, 29',
      'I enjoy hiking and cooking',
      'Saturday afternoons work for me',
      'Small groups are good',
    ].entries()) {
      if (index >= 2) clock.advance(MINUTE);
      const res = await signedPost(TURN_PATH, `stage-setup-${index}`, mkTurn(`stage-setup-${index}`, text));
      expect(res.status).toBe(200);
    }

    const openId = 'stage-v4-open';
    const openText = 'What should I wear tonight?';
    const openedRes = await signedPost(TURN_PATH, openId, mkTurn(openId, openText));
    expect(openedRes.status).toBe(200);
    const opened = await openedRes.json() as any;
    expect(opened.outcome).toBe('open');
    const memberId = opened.memberId as string;

    const bound = { networkAuthority: authority, memberId, channel: 'blooio' as const, app: 'friends' as const, messageId: openId };

    const relayReq = { ...bound, itemId: null, text: openText };
    const { networkAuthority: _omitted, ...relayNoAuth } = relayReq;
    expect((await signedPost(RELAY_PATH, openId, relayNoAuth)).status).toBe(403);
    for (const badAuth of [
      { ...authority, generation: 'gen-old' },
      { ...authority, realmId: 'production' },
      { ...authority, audience: 'other' },
      { ...authority, routeId: 'other-route' },
    ]) {
      expect((await signedPost(RELAY_PATH, openId, { ...relayReq, networkAuthority: badAuth })).status).toBe(403);
    }
    const relayOk = await signedPost(RELAY_PATH, openId, relayReq);
    expect(relayOk.status).toBe(200);
    expect(await relayOk.json()).toEqual({ decision: 'none', senderNotice: '', delivered: false, replayed: false });
    const relayReplay = await signedPost(RELAY_PATH, openId, relayReq);
    expect(relayReplay.status).toBe(200);
    expect(await relayReplay.json()).toEqual({ decision: 'none', senderNotice: '', delivered: false, replayed: true });

    const updatesOk = await signedPost(UPDATES_PATH, openId, bound);
    expect(updatesOk.status).toBe(200);
    expect(await updatesOk.json()).toEqual({ items: [] });
    expect((await signedPost(UPDATES_PATH, openId, { ...bound, networkAuthority: { ...authority, generation: 'gen-old' } })).status).toBe(403);

    const stateKey = `state:${memberId}:${openId}`;
    const stateReq = { ...bound, idempotencyKey: stateKey, state: 'busy' as const, from: null, until: null, note: null };
    const stateOk = await signedPost(SET_STATE_PATH, stateKey, stateReq);
    expect(stateOk.status).toBe(200);
    expect(await stateOk.json()).toMatchObject({ previous: 'open', current: 'busy', replayed: false, unchanged: false });
    expect((await signedPost(SET_STATE_PATH, stateKey, { ...stateReq, networkAuthority: { ...authority, realmId: 'wrong' } })).status).toBe(403);

    clock.advance(policy.drainUntil - clock.now());
    expect((await signedPost(RELAY_PATH, openId, relayReq)).status).toBe(403);
    expect((await signedPost(UPDATES_PATH, openId, bound)).status).toBe(403);
    expect((await signedPost(SET_STATE_PATH, stateKey, stateReq)).status).toBe(403);
  } finally {
    await http?.stop(true);
    await service?.close();
    await db?.close();
    await admin.unsafe(`drop database if exists ${dbName} with (force)`);
    await admin.close();
  }
}, 120_000);
