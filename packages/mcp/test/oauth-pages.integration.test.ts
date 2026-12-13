// The OAuth pages: CSP form targets, the retry link and escaping, through the real handler and renderers.
import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { codePage, consentPage, messagePage, phonePage } from "../src/pages.ts";
import { CHALLENGE, connect, origin, PHONE_A, register, setup } from "./harness.ts";

const PEON = "peon.biz";
const app = defaultApps().peon;
const csp = (r: Response) => r.headers.get("content-security-policy")!;
const formAction = (r: Response) => /form-action [^;]*/.exec(csp(r))![0]!;

async function phonePageFor(redirectUri: string) {
  const env = setup();
  const reg = await register(env, PEON, { redirect_uris: [redirectUri] });
  const q = new URLSearchParams({
    response_type: "code", client_id: reg.body.client_id, redirect_uri: redirectUri,
    code_challenge: CHALLENGE, code_challenge_method: "S256", state: "x",
  });
  const start = await env.fetch(new Request(`${origin(PEON)}/oauth/authorize?${q}`));
  const page = await start.clone().text();
  const rid = /name="rid" value="([^"]+)"/.exec(page)![1]!;
  const cookie = /((?:__Host-)?mcp_auth=[^;]+)/.exec(start.headers.get("set-cookie")!)![1]!;
  const cancel = await env.fetch(new Request(`${origin(PEON)}/oauth/authorize/cancel`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie, origin: origin(PEON) },
    body: new URLSearchParams({ rid }).toString(),
  }));
  return { start, cancel };
}

describe("Cancel reaches the client", () => {
  test.each([
    ["https://client.example/callback", "https://client.example"],
    ["http://127.0.0.1:5299/callback", "http://127.0.0.1:5299"],
    ["http://localhost:6274/oauth/callback", "http://localhost:6274"],
  ])("phone page of %s allows the redirect of its own Cancel", async (redirectUri, source) => {
    const { start, cancel } = await phonePageFor(redirectUri);
    expect(formAction(start)).toBe(`form-action 'self' ${source}`);
    expect(cancel.status).toBe(303);
    const to = new URL(cancel.headers.get("location")!);
    expect(to.origin).toBe(source);
    expect(to.searchParams.get("error")).toBe("access_denied");
  });

  test("code page lists the redirect origin it is given and nothing else", () => {
    expect(formAction(codePage(app, "rid", "0123", { redirectOrigin: "https://client.example" }))).toBe("form-action 'self' https://client.example");
    expect(formAction(codePage(app, "rid", "0123", { redirectOrigin: "http://127.0.0.1:5299" }))).toBe("form-action 'self' http://127.0.0.1:5299");
    expect(formAction(codePage(app, "rid", "0123"))).toBe("form-action 'self'");
  });

  // The handler must give the redirect origin to both code pages: after the phone step, and after a wrong code.
  test.each([
    ["https://client.example/callback", "https://client.example"],
    ["http://127.0.0.1:5299/callback", "http://127.0.0.1:5299"],
    ["http://localhost:6274/oauth/callback", "http://localhost:6274"],
  ])("code pages of %s from the handler allow the redirect origin", async (redirectUri, source) => {
    const env = setup();
    const reg = await register(env, PEON, { redirect_uris: [redirectUri] });
    const q = new URLSearchParams({
      response_type: "code", client_id: reg.body.client_id, redirect_uri: redirectUri,
      code_challenge: CHALLENGE, code_challenge_method: "S256", state: "x",
    });
    const start = await env.fetch(new Request(`${origin(PEON)}/oauth/authorize?${q}`));
    const rid = /name="rid" value="([^"]+)"/.exec(await start.clone().text())![1]!;
    const cookie = /((?:__Host-)?mcp_auth=[^;]+)/.exec(start.headers.get("set-cookie")!)![1]!;
    const post = (path: string, form: Record<string, string>) => env.fetch(new Request(`${origin(PEON)}${path}`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie, origin: origin(PEON) },
      body: new URLSearchParams({ rid, ...form }).toString(),
    }));
    env.clock.t += 31_000;
    const code = await post("/oauth/authorize/phone", { phone: PHONE_A });
    expect(code.status).toBe(200);
    expect(await code.clone().text()).toContain('action="/oauth/authorize/code"');
    expect(formAction(code)).toBe(`form-action 'self' ${source}`);
    const wrong = env.provider.last(PHONE_A) === "999999" ? "888888" : "999999";
    const again = await post("/oauth/authorize/code", { code: wrong });
    expect(again.status).toBe(400);
    expect(await again.clone().text()).toContain("did not work");
    expect(await again.clone().text()).toContain('action="/oauth/authorize/code"');
    expect(formAction(again)).toBe(`form-action 'self' ${source}`);
  });

  test("a host that only starts like a loopback name stays https", async () => {
    const { start } = await phonePageFor("https://localhost.evil.example/cb");
    expect(formAction(start)).toBe("form-action 'self' https://localhost.evil.example");
  });
});

describe("CSP form targets", () => {
  test.each(["https://x;sandbox;y.example", "https://a,b.example", "https://a b.example", "https://a\tb.example"])("%j cannot enter the header", target => {
    const res = consentPage(app, "rid", "Client", "host", target, []);
    expect(formAction(res)).toBe("form-action 'self'");
    expect(csp(res).split("; ")).toHaveLength(10);
    expect(csp(res)).not.toContain(",");
  });

  test("a clean target stays", () => {
    expect(formAction(consentPage(app, "rid", "Client", "host", "https://chatgpt.com", []))).toBe("form-action 'self' https://chatgpt.com");
  });
});

describe("the retry link stays on the site", () => {
  const link = async (path: string) => /<a\b[^>]*href="([^"]*)"[^>]*>Try again<\/a>/.exec(await messagePage(app, "Please try again", "x", 503, path).text())?.[1];

  test.each(["/\\evil.example", "/\t/evil.example", "/\n/evil.example", "/\r\\evil.example", "//evil.example", "https://evil.example/", "evil", "", "/ok\\path"])("%j gives no link", async path => {
    expect(await link(path)).toBeUndefined();
  });

  test.each(["/oauth/cloud-return?rid=abc_DEF-123", "/oauth/retry?rid=abc_DEF-123", "/oauth/consents", "/", "/a/b?x=1&y=2"])("%j gives a same-site link", async path => {
    const shown = (await link(path))!.replaceAll("&amp;", "&");
    expect(shown).toBe(path);
    expect(new URL(shown, "https://peon.biz").origin).toBe("https://peon.biz");
  });
});

test("a client name cannot add markup to the consent page", async () => {
  const hostile = `"><script>alert('x')</script>&amp;`;
  const html = await consentPage(app, "rid", hostile, "host", "https://client.example", []).text();
  expect(html).toContain("&quot;&gt;&lt;script&gt;alert(&#x27;x&#x27;)&lt;/script&gt;&amp;amp;");
  expect(html).not.toContain("<script>alert");
});

describe("sibling-domain isolation on /oauth/authorize and signup HTML", () => {
  test.each([
    ["slop.date", ["friends.help", "peon.biz", "ntwrk Friend"]],
    ["peon.biz", ["friends.help", "slop.date", "ntwrk Friend"]],
  ] as const)("%s /oauth/authorize signup HTML never mentions sibling app domains", async (host, forbidden) => {
    const env = setup();
    const reg = await register(env, host);
    const q = new URLSearchParams({
      response_type: "code", client_id: reg.body.client_id, redirect_uri: "https://client.example/callback",
      code_challenge: CHALLENGE, code_challenge_method: "S256", state: "iso",
    });
    const start = await env.fetch(new Request(`${origin(host)}/oauth/authorize?${q}`));
    const phoneHtml = await start.clone().text();
    const rid = /name="rid" value="([^"]+)"/.exec(phoneHtml)![1]!;
    const jar = new Map<string, string>();
    const takeCookies = (res: Response) => {
      for (const h of res.headers.getSetCookie()) {
        const pair = h.split(";")[0]!;
        const eq = pair.indexOf("=");
        if (eq > 0) jar.set(pair.slice(0, eq), pair.slice(eq + 1));
      }
    };
    takeCookies(start);
    const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const post = (path: string, form: Record<string, string>) => env.fetch(new Request(`${origin(host)}${path}`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie: cookieHeader(), origin: origin(host) },
      body: new URLSearchParams({ rid, ...form }).toString(),
    }));
    env.clock.t += 31_000;
    const codeRes = await post("/oauth/authorize/phone", { phone: PHONE_A });
    takeCookies(codeRes);
    const codeHtml = await codeRes.text();
    const consentRes = await post("/oauth/authorize/code", { code: env.provider.last(PHONE_A)! });
    takeCookies(consentRes);
    const consentHtml = await consentRes.text();
    const signupRes = await post("/oauth/authorize/signup", { decision: "open" });
    const signupHtml = await signupRes.text();
    expect(signupRes.status).toBe(200);
    expect(signupHtml).toContain("Matching on this app is for adults only. People aged 13–17 can choose the separate Friends lane.");
    for (const html of [phoneHtml, codeHtml, consentHtml, signupHtml]) {
      for (const bad of forbidden) expect(html).not.toContain(bad);
    }
  });
});

describe("hub /oauth/consents unnamed assistant label", () => {
  test("unnamed assistant on ntwrk.party renders without contradictory '(as it calls itself)' while named assistants keep it", async () => {
    const env = setup();
    const unnamed = await connect(env, "ntwrk.party", PHONE_A, { register: { client_name: null } });
    const cookie = /((?:__Host-)?(?:mcp_)?sid[^;]+)/.exec(unnamed.flow.siteCookie!)![1]!;
    const named = await connect(env, "ntwrk.party", PHONE_A, { register: { client_name: "Custom Helper" }, cookie });
    expect(named.token.access_token).toBeTruthy();

    const res = await env.fetch(new Request(`${origin("ntwrk.party")}/oauth/consents`, { headers: { cookie } }));
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain("<strong>An unnamed assistant (The Network)</strong></p>");
    expect(html).not.toContain("An unnamed assistant (The Network)</strong> (as it calls itself)");
    expect(html).not.toContain("An unnamed assistant (The Network) (as it calls itself)");
    expect(html).toContain("<strong>Custom Helper (The Network)</strong> (as it calls itself)");
  });
});

describe("dev-only loopback Turnstile script and CIMD gating", () => {
  test("phonePage uses TURNSTILE_SCRIPT_URL and widens CSP only when PLATFORM_ENV=dev with loopback URL", async () => {
    const devRes = phonePage(app, "rid", {
      turnstileSiteKey: "1x00000000000000000000AA",
      env: { PLATFORM_ENV: "dev", TURNSTILE_SCRIPT_URL: "http://127.0.0.1:45555/turnstile/v0/api.js" },
    });
    const devHtml = await devRes.text();
    const devCsp = csp(devRes);
    expect(devHtml).toContain('src="http://127.0.0.1:45555/turnstile/v0/api.js"');
    expect(devCsp).toContain("script-src http://127.0.0.1:45555");
    expect(devCsp).toContain("frame-src http://127.0.0.1:45555");
    expect(devCsp).not.toContain("challenges.cloudflare.com");

    const prodRes = phonePage(app, "rid", {
      turnstileSiteKey: "1x00000000000000000000AA",
      env: { PLATFORM_ENV: "production", TURNSTILE_SCRIPT_URL: "http://127.0.0.1:45555/turnstile/v0/api.js" },
    });
    const prodHtml = await prodRes.text();
    const prodCsp = csp(prodRes);
    expect(prodHtml).toContain('src="https://challenges.cloudflare.com/turnstile/v0/api.js"');
    expect(prodCsp).toContain("script-src https://challenges.cloudflare.com");
    expect(prodCsp).not.toContain("127.0.0.1");
  });

  test("loopback CIMD client_id fetch is allowed only when dev and PLATFORM_ENV=dev", async () => {
    const clientId = "http://127.0.0.1:45556/client.json";
    const cimdFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          client_id: clientId,
          client_name: "Loopback CIMD Client",
          redirect_uris: ["http://127.0.0.1:45556/callback"],
          token_endpoint_auth_method: "none",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const devEnv = setup({ env: { PLATFORM_ENV: "dev" }, cimdFetch });
    const q = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "http://127.0.0.1:45556/callback",
      code_challenge: CHALLENGE,
      code_challenge_method: "S256",
      state: "cimd-dev",
    });
    const devRes = await devEnv.fetch(new Request(`${origin(PEON)}/oauth/authorize?${q}`));
    expect(devRes.status).toBe(200);

    const prodEnv = setup({ env: { PLATFORM_ENV: "production" }, cimdFetch });
    const prodRes = await prodEnv.fetch(new Request(`${origin(PEON)}/oauth/authorize?${q}`));
    expect(prodRes.status).toBe(400);
  });
});
