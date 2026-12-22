import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  PAGES_SITES,
  provisionPagesSites,
  resolveDeployPolicy,
  resolveStateLayer,
} from "./alchemy-sites.ts";

// Pages variables override the built worker. Check all projects before the first upload.
async function checkProductionPages(backend: string) {
  const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account, TURNSTILE_SITE_KEY: key } = process.env;
  if (!account || !token) throw new Error("Missing Cloudflare Pages credentials");
  if (!key?.startsWith("0x")) throw new Error("Missing production Turnstile site key");

  const get = (path: string) => fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/${path}`, {
    headers: { authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  const widget = await get(`challenges/widgets/${key}`);
  if (!widget.ok) {
    // Pages-only tokens may lack access to the Turnstile account.
    console.warn(`Could not verify Turnstile hostname coverage (${widget.status})`);
  } else {
    const isWidget = Schema.is(Schema.Struct({
      success: Schema.Literal(true),
      result: Schema.Struct({ domains: Schema.Array(Schema.String) }),
    }));
    const data: unknown = await widget.json();
    if (!isWidget(data)) throw new Error("Invalid Turnstile widget response");
    for (const { domain } of PAGES_SITES) {
      if (!data.result.domains.some(host => domain === host || domain.endsWith(`.${host}`))) {
        throw new Error(`Turnstile does not cover ${domain}`);
      }
    }
  }

  const binding = (value: string) => Schema.optionalKey(Schema.Struct({
    type: Schema.Literal("plain_text"),
    value: Schema.Literal(value),
  }));
  const anyPlainText = Schema.optionalKey(Schema.Struct({
    type: Schema.Literal("plain_text"),
    value: Schema.String,
  }));
  const expectedTelemetrySink = process.env.TELEMETRY_SINK_URL?.trim() || new URL("/internal/gtm/telemetry", backend).toString();
  for (const { app, domain, project } of PAGES_SITES) {
    const response = await get(`pages/projects/${project}`);
    const env_vars = Schema.Struct({
      APP_ID: binding(app),
      SITE_HOST: binding(domain),
      BACKEND_ORIGIN: binding(backend),
      PLATFORM_PROXY_SECRET: Schema.Struct({ type: Schema.Literal("secret_text") }),
      TELEMETRY_SINK_URL: anyPlainText,
      TELEMETRY_SALT: Schema.optionalKey(Schema.Union([
        Schema.Struct({ type: Schema.Literal("plain_text"), value: Schema.String }),
        Schema.Struct({ type: Schema.Literal("secret_text") }),
      ])),
      SHORTLINK_TARGETS: anyPlainText,
    });
    const matches = Schema.is(Schema.Struct({
      success: Schema.Literal(true),
      result: Schema.Struct({
        production_branch: Schema.Literal("main"),
        domains: Schema.Array(Schema.String),
        deployment_configs: Schema.Struct({ production: Schema.Struct({ env_vars }) }),
      }),
    }));
    const body: unknown = await response.json();
    if (!response.ok || !matches(body) || !body.result.domains.includes(domain)) {
      throw new Error(`${project}: check production branch, hostname and bindings (${response.status})`);
    }
    const configuredSink = body.result.deployment_configs.production.env_vars.TELEMETRY_SINK_URL?.value?.trim();
    if (!configuredSink) {
      console.warn(
        `${project}: TELEMETRY_SINK_URL is not explicitly bound; router will fall back to ${expectedTelemetrySink} using PLATFORM_PROXY_SECRET`,
      );
    }
  }
}

export default Alchemy.Stack(
  "TheNetworkSites",
  {
    providers: Cloudflare.providers(),
    state: resolveStateLayer("alchemy/thenetwork-sites/"),
  },
  Effect.gen(function* () {
    const stageName = yield* Alchemy.Stage;
    const { stageTarget, stageSlug, backendOrigin, commitSha } = resolveDeployPolicy(stageName);
    if (stageTarget.kind === "production" && process.env.NTWRK_ALLOW_DEPLOY === "1") {
      yield* Effect.promise(() => checkProductionPages(backendOrigin));
    }
    const sites = yield* provisionPagesSites({ stageTarget, stageSlug, commitSha, backendOrigin });
    return {
      stage: stageTarget.stage,
      backendOrigin,
      commitSha,
      sites,
    };
  }),
);
