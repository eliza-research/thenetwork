import { SimClock, type Clock } from "../../packages/core/src/clock.ts";
import { TrafficRecorder, type FaultRule, type TrafficRecord } from "./runtime.ts";
import { createLoopbackTlsBundle, type LoopbackTlsBundle } from "./tls.ts";
import { createBlooioTwin, type BlooioTwin, type BlooioTwinOptions } from "./services/blooio.ts";
import { createCfAccessTwin, type CfAccessTwin, type CfAccessTwinOptions } from "./services/cf-access.ts";
import { createElizaCloudTwin, type ElizaCloudTwin, type ElizaCloudTwinOptions } from "./services/eliza-cloud.ts";
import { createExternalRecsTwin, type ExternalRecsTwin, type ExternalRecsTwinOptions } from "./services/external-recs.ts";
import { createLlmTwin, type LlmTwin, type LlmTwinOptions } from "./services/llm.ts";
import { createLumaTwin, type LumaTwin, type LumaTwinOptions } from "./services/luma.ts";
import { createMeetupTwin, type MeetupTwin, type MeetupTwinOptions } from "./services/meetup.ts";
import { createPublicEventsTwin, type PublicEventsTwin, type PublicEventsTwinOptions } from "./services/public-events.ts";
import { createR2Twin, type R2Twin, type R2TwinOptions } from "./services/r2.ts";
import { createTurnstileTwin, type TurnstileTwin, type TurnstileTwinOptions } from "./services/turnstile.ts";
import { createTwilioVerifyTwin, type TwilioVerifyTwin, type TwilioVerifyTwinOptions } from "./services/twilio-verify.ts";
import { createVenuesTwin, type VenuesTwin, type VenuesTwinOptions } from "./services/venues.ts";
import { createWebhooksSinkTwin, type WebhooksSinkTwin } from "./services/webhooks-sink.ts";
import { createWorkCommsTwin, type WorkCommsTwin, type WorkCommsTwinOptions } from "./services/work-comms.ts";
import { createWorkersAiTwin, type WorkersAiTwin, type WorkersAiTwinOptions } from "./services/workers-ai.ts";

export type TwinServiceName =
  | "blooio"
  | "blooio-media-https"
  | "twilio-verify"
  | "turnstile"
  | "llm"
  | "llm-surplus"
  | "llm-openai"
  | "workers-ai"
  | "r2"
  | "venues"
  | "venues-google"
  | "venues-yelp"
  | "luma"
  | "meetup"
  | "eliza-cloud"
  | "eliza-cloud-https"
  | "public-events"
  | "cf-access"
  | "webhooks-sink"
  | "webhooks-sink-https"
  | "external-recs"
  | "work-comms";

export interface TwinFleetEnvOptions {
  otpProvider?: "twilio" | "blooio" | "dev_console";
  cloudAuthMode?: string;
  cloudAuthSiteOrigin?: string;
}

export interface TwinFleetOptions {
  clock?: Clock;
  blooio?: Omit<BlooioTwinOptions, "clock" | "traffic" | "tls">;
  twilioVerify?: Omit<TwilioVerifyTwinOptions, "clock" | "traffic">;
  turnstile?: Omit<TurnstileTwinOptions, "clock" | "traffic">;
  llm?: Omit<LlmTwinOptions, "clock" | "traffic">;
  workersAi?: Omit<WorkersAiTwinOptions, "clock" | "traffic">;
  r2?: Omit<R2TwinOptions, "clock" | "traffic">;
  venues?: Omit<VenuesTwinOptions, "clock" | "traffic">;
  luma?: Omit<LumaTwinOptions, "clock" | "traffic">;
  meetup?: Omit<MeetupTwinOptions, "clock" | "traffic">;
  elizaCloud?: Omit<ElizaCloudTwinOptions, "clock" | "traffic" | "tls">;
  publicEvents?: Omit<PublicEventsTwinOptions, "clock" | "traffic">;
  cfAccess?: Omit<CfAccessTwinOptions, "clock" | "traffic">;
  externalRecs?: Omit<ExternalRecsTwinOptions, "clock" | "traffic">;
  workComms?: Omit<WorkCommsTwinOptions, "clock" | "traffic">;
}

interface StartedTwins {
  tls: LoopbackTlsBundle;
  blooio: BlooioTwin;
  twilioVerify: TwilioVerifyTwin;
  turnstile: TurnstileTwin;
  llm: LlmTwin;
  workersAi: WorkersAiTwin;
  r2: R2Twin;
  venues: VenuesTwin;
  luma: LumaTwin;
  meetup: MeetupTwin;
  elizaCloud: ElizaCloudTwin;
  publicEvents: PublicEventsTwin;
  cfAccess: CfAccessTwin;
  webhooksSink: WebhooksSinkTwin;
  externalRecs: ExternalRecsTwin;
  workComms: WorkCommsTwin;
}

/**
 * Orchestrates all 14 external-service digital twins on ephemeral loopback ports (127.0.0.1:0)
 * sharing one deterministic Clock, one TrafficRecorder, and one ephemeral loopback TLS CA.
 */
export class TwinFleet {
  readonly clock: Clock;
  readonly recorder: TrafficRecorder;
  private readonly opts: TwinFleetOptions;
  private started?: StartedTwins;

  constructor(opts: TwinFleetOptions = {}) {
    this.clock = opts.clock ?? new SimClock();
    this.recorder = new TrafficRecorder();
    this.opts = opts;
  }

  static async start(opts: TwinFleetOptions = {}): Promise<TwinFleet> {
    const fleet = new TwinFleet(opts);
    await fleet.start();
    return fleet;
  }

  get running(): boolean {
    return this.started !== undefined;
  }

  private req(): StartedTwins {
    if (!this.started) throw new Error("TwinFleet is not started; call await fleet.start() first");
    return this.started;
  }

  get tls(): LoopbackTlsBundle { return this.req().tls; }
  get blooio(): BlooioTwin { return this.req().blooio; }
  get twilioVerify(): TwilioVerifyTwin { return this.req().twilioVerify; }
  get turnstile(): TurnstileTwin { return this.req().turnstile; }
  get llm(): LlmTwin { return this.req().llm; }
  get workersAi(): WorkersAiTwin { return this.req().workersAi; }
  get r2(): R2Twin { return this.req().r2; }
  get venues(): VenuesTwin { return this.req().venues; }
  get luma(): LumaTwin { return this.req().luma; }
  get meetup(): MeetupTwin { return this.req().meetup; }
  get elizaCloud(): ElizaCloudTwin { return this.req().elizaCloud; }
  get publicEvents(): PublicEventsTwin { return this.req().publicEvents; }
  get cfAccess(): CfAccessTwin { return this.req().cfAccess; }
  get webhooksSink(): WebhooksSinkTwin { return this.req().webhooksSink; }
  get externalRecs(): ExternalRecsTwin { return this.req().externalRecs; }
  get workComms(): WorkCommsTwin { return this.req().workComms; }

  async start(): Promise<this> {
    if (this.started) return this;
    const tls = createLoopbackTlsBundle();
    const shared = { clock: this.clock, traffic: this.recorder };

    try {
      const [
        blooio,
        twilioVerify,
        turnstile,
        llm,
        workersAi,
        r2,
        venues,
        luma,
        meetup,
        elizaCloud,
        publicEvents,
        cfAccess,
        webhooksSink,
        externalRecs,
        workComms,
      ] = await Promise.all([
        createBlooioTwin({ ...this.opts.blooio, ...shared, tls }),
        createTwilioVerifyTwin({ ...this.opts.twilioVerify, ...shared }),
        createTurnstileTwin({ ...this.opts.turnstile, ...shared }),
        createLlmTwin({ ...this.opts.llm, ...shared }),
        createWorkersAiTwin({ ...this.opts.workersAi, ...shared }),
        createR2Twin({ ...this.opts.r2, ...shared }),
        createVenuesTwin({ ...this.opts.venues, ...shared }),
        createLumaTwin({ ...this.opts.luma, ...shared }),
        createMeetupTwin({ ...this.opts.meetup, ...shared }),
        createElizaCloudTwin({ ...this.opts.elizaCloud, ...shared, tls }),
        createPublicEventsTwin({ ...this.opts.publicEvents, ...shared }),
        createCfAccessTwin({ ...this.opts.cfAccess, ...shared }),
        createWebhooksSinkTwin({ ...shared, tls }),
        createExternalRecsTwin({ ...this.opts.externalRecs, ...shared }),
        createWorkCommsTwin({ ...this.opts.workComms, ...shared }),
      ]);

      this.started = {
        tls,
        blooio,
        twilioVerify,
        turnstile,
        llm,
        workersAi,
        r2,
        venues,
        luma,
        meetup,
        elizaCloud,
        publicEvents,
        cfAccess,
        webhooksSink,
        externalRecs,
        workComms,
      };
      return this;
    } catch (err) {
      tls.cleanup();
      throw err;
    }
  }

  async stop(): Promise<void> {
    const s = this.started;
    if (!s) return;
    this.started = undefined;
    await Promise.all([
      s.blooio.stop(),
      s.twilioVerify.stop(),
      s.turnstile.stop(),
      s.llm.stop(),
      s.workersAi.stop(),
      s.r2.stop(),
      s.venues.stop(),
      s.luma.stop(),
      s.meetup.stop(),
      s.elizaCloud.stop(),
      s.publicEvents.stop(),
      s.cfAccess.stop(),
      s.webhooksSink.stop(),
      s.externalRecs.stop(),
      s.workComms.stop(),
    ]);
    s.tls.cleanup();
  }

  async reset(): Promise<void> {
    const s = this.req();
    s.blooio.reset();
    s.twilioVerify.reset();
    s.turnstile.reset();
    s.llm.reset();
    s.workersAi.reset();
    s.r2.reset();
    s.venues.reset();
    s.luma.reset();
    s.meetup.reset();
    s.elizaCloud.reset();
    s.publicEvents.reset();
    await s.cfAccess.reset();
    s.webhooksSink.reset();
    s.externalRecs.reset();
    s.workComms.reset();
    this.recorder.clear();
  }

  env(options: TwinFleetEnvOptions = {}): Record<string, string> {
    const s = this.req();
    return {
      PLATFORM_ENV: "dev",
      ...s.tls.env(),

      BLOOIO_API_BASE: s.blooio.baseUrl,
      BLOOIO_API_KEY: s.blooio.apiKey,
      BLOOIO_WEBHOOK_SECRET: s.blooio.webhookSecret,
      BLOOIO_FROM: s.blooio.defaultLine,
      BLOOIO_PHONE_NUMBER: s.blooio.defaultLine,

      OTP_PROVIDER: options.otpProvider ?? "twilio",
      TWILIO_VERIFY_BASE_URL: s.twilioVerify.baseUrl,
      TWILIO_ACCOUNT_SID: s.twilioVerify.accountSid,
      TWILIO_AUTH_TOKEN: s.twilioVerify.authToken,
      TWILIO_VERIFY_SERVICE_SID: s.twilioVerify.serviceSid,

      TURNSTILE_VERIFY_URL: s.turnstile.verifyUrl,
      TURNSTILE_SECRET_KEY: s.turnstile.defaultSecret,
      TURNSTILE_SITE_KEY: s.turnstile.defaultSiteKey,
      TURNSTILE_SCRIPT_URL: s.turnstile.scriptUrl,

      SURPLUS_BASE_URL: s.llm.surplusBaseUrl,
      SURPLUS_API_KEY: s.llm.surplusApiKey,
      OPENAI_BASE_URL: s.llm.openaiBaseUrl,
      OPENAI_API_KEY: s.llm.openaiApiKey,

      CLOUDFLARE_AI_BASE_URL: s.workersAi.baseUrl,
      CLOUDFLARE_AI_TOKEN: s.workersAi.token,
      CLOUDFLARE_ACCOUNT_ID: s.workersAi.accountId,

      R2_ENDPOINT: s.r2.endpoint,
      R2_BUCKET: s.r2.photosBucket.bucket,
      R2_ACCESS_KEY_ID: s.r2.photosBucket.accessKeyId,
      R2_SECRET_ACCESS_KEY: s.r2.photosBucket.secretAccessKey,

      BACKUP_R2_ENDPOINT: s.r2.endpoint,
      BACKUP_R2_BUCKET: s.r2.backupsBucket.bucket,
      BACKUP_R2_ACCESS_KEY_ID: s.r2.backupsBucket.accessKeyId,
      BACKUP_R2_SECRET_ACCESS_KEY: s.r2.backupsBucket.secretAccessKey,

      TRAJECTORY_R2_ENDPOINT: s.r2.endpoint,
      TRAJECTORY_R2_BUCKET: s.r2.trajectoriesBucket.bucket,
      TRAJECTORY_R2_ACCESS_KEY_ID: s.r2.trajectoriesBucket.accessKeyId,
      TRAJECTORY_R2_SECRET_ACCESS_KEY: s.r2.trajectoriesBucket.secretAccessKey,

      GOOGLE_PLACES_BASE_URL: s.venues.googleBaseUrl,
      GOOGLE_PLACES_API_KEY: s.venues.googleApiKey,
      YELP_API_BASE_URL: s.venues.yelpBaseUrl,
      YELP_API_KEY: s.venues.yelpApiKey,
      YELP_MCP_URL: s.venues.yelpMcpUrl,
      YELP_MCP_API_KEY: s.venues.yelpApiKey,

      LUMA_API_BASE_URL: s.luma.baseUrl,
      LUMA_API_KEY: s.luma.apiKey,
      LUMA_WEBHOOK_SECRET: s.luma.webhookSecret,

      MEETUP_GRAPHQL_URL: s.meetup.graphqlUrl,
      MEETUP_OAUTH_ACCESS_TOKEN: s.meetup.oauthAccessToken,

      NETWORK_CLOUD_DELIVERY_ORIGIN: s.elizaCloud.origin,
      NETWORK_CLOUD_AUTH_MODE: options.cloudAuthMode ?? "staging-local",
      NETWORK_CLOUD_AUTH_LOGIN_ORIGIN: s.elizaCloud.origin,
      NETWORK_CLOUD_AUTH_API_ORIGIN: s.elizaCloud.origin,
      NETWORK_CLOUD_AUTH_SITE_ORIGIN: options.cloudAuthSiteOrigin ?? "http://127.0.0.1:5101",
      SERVICE_TURN_SECRET: s.elizaCloud.serviceSecret,
      NETWORK_CALENDAR_FREE_BUSY_SECRET: s.elizaCloud.calendarSecret,
      NETWORK_CLOUD_AUTH_SERVER_TOKEN: s.elizaCloud.stagingServerToken,

      PUBLIC_EVENTS_FEED_URL: s.publicEvents.feedUrl,
      MUNICIPAL_OPENDATA_BASE_URL: s.publicEvents.municipalBaseUrl,

      OBSERVATORY_CF_ACCESS_TEAM: s.cfAccess.team,
      OBSERVATORY_CF_ACCESS_AUD: s.cfAccess.aud,
      OBSERVATORY_CF_ACCESS_CERTS_URL: s.cfAccess.certsUrl,

      ALERT_WEBHOOK_URL: s.webhooksSink.alertWebhookUrl,
      OPS_HEARTBEAT_URL: s.webhooksSink.opsHeartbeatUrl,
      BACKUP_HEARTBEAT_URL: s.webhooksSink.backupHeartbeatUrl,
      MARKETING_ATTRIBUTION_URL: s.webhooksSink.marketingAttributionUrl,
      TELEMETRY_SINK_URL: s.webhooksSink.telemetrySinkUrl,
      OBSERVATORY_TILE_URL: s.webhooksSink.tileUrlTemplate,
      OBS_TILE_URL: s.webhooksSink.tileUrlTemplate,

      WORK_EMAIL_API_URL: s.workComms.workEmailApiUrl,
      WORK_EMAIL_API_KEY: s.workComms.workEmailApiKey,
      VIDEO_MEETING_API_URL: s.workComms.videoMeetingApiUrl,
      VIDEO_MEETING_API_KEY: s.workComms.videoMeetingApiKey,

      LUMA_WEB_BASE_URL: s.externalRecs.lumaWebBaseUrl,
      EVENTBRITE_API_BASE_URL: s.externalRecs.eventbriteApiBaseUrl,
      EVENTBRITE_API_TOKEN: s.externalRecs.eventbriteApiToken,
      EVENTBRITE_ORG_ID: s.externalRecs.eventbriteOrgId,
      EVENTBRITE_WEB_BASE_URL: s.externalRecs.eventbriteWebBaseUrl,
      PARTIFUL_WEB_BASE_URL: s.externalRecs.partifulWebBaseUrl,
      ATS_GREENHOUSE_BASE_URL: s.externalRecs.greenhouseBaseUrl,
      ATS_LEVER_BASE_URL: s.externalRecs.leverBaseUrl,
      ATS_ASHBY_BASE_URL: s.externalRecs.ashbyBaseUrl,
      INDEED_MCP_URL: s.externalRecs.indeedMcpUrl,
      INDEED_MCP_TOKEN: s.externalRecs.indeedMcpToken,
      ADZUNA_API_BASE_URL: s.externalRecs.adzunaBaseUrl,
      ADZUNA_APP_ID: s.externalRecs.adzunaAppId,
      ADZUNA_APP_KEY: s.externalRecs.adzunaAppKey,
      HN_ALGOLIA_BASE_URL: s.externalRecs.hnAlgoliaUrl,
      TASKRABBIT_API_BASE_URL: s.externalRecs.taskrabbitBaseUrl,
      TASKRABBIT_API_TOKEN: s.externalRecs.taskrabbitApiToken,
      THUMBTACK_API_BASE_URL: s.externalRecs.thumbtackBaseUrl,
      THUMBTACK_API_TOKEN: s.externalRecs.thumbtackApiToken,
    };
  }

  fault(service: TwinServiceName, rule: FaultRule): void {
    const s = this.req();
    switch (service) {
      case "blooio":
        s.blooio.fault(rule);
        break;
      case "blooio-media-https":
        s.blooio.mediaHttpsServer?.fault(rule);
        break;
      case "twilio-verify":
        s.twilioVerify.fault(rule);
        break;
      case "turnstile":
        s.turnstile.fault(rule);
        break;
      case "llm":
        s.llm.fault("surplus", rule);
        s.llm.fault("openai", rule);
        break;
      case "llm-surplus":
        s.llm.fault("surplus", rule);
        break;
      case "llm-openai":
        s.llm.fault("openai", rule);
        break;
      case "workers-ai":
        s.workersAi.fault(rule);
        break;
      case "r2":
        s.r2.fault(rule);
        break;
      case "venues":
        s.venues.fault(rule);
        break;
      case "venues-google":
        s.venues.faultGoogle(rule);
        break;
      case "venues-yelp":
        s.venues.faultYelp(rule);
        break;
      case "luma":
        s.luma.fault(rule);
        break;
      case "meetup":
        s.meetup.fault(rule);
        break;
      case "eliza-cloud":
        s.elizaCloud.server.fault(rule);
        break;
      case "eliza-cloud-https":
        s.elizaCloud.httpsServer?.fault(rule);
        break;
      case "public-events":
        s.publicEvents.fault(rule);
        break;
      case "cf-access":
        s.cfAccess.fault(rule);
        break;
      case "webhooks-sink":
        s.webhooksSink.fault(rule);
        break;
      case "webhooks-sink-https":
        s.webhooksSink.faultHttps(rule);
        break;
      case "external-recs":
        s.externalRecs.fault(rule);
        break;
      case "work-comms":
        s.workComms.fault(rule);
        break;
    }
  }

  clearFaults(service?: TwinServiceName): void {
    const s = this.req();
    if (!service) {
      s.blooio.clearFaults();
      s.blooio.mediaHttpsServer?.clearFaults();
      s.twilioVerify.clearFaults();
      s.turnstile.clearFaults();
      s.llm.clearFaults();
      s.workersAi.clearFaults();
      s.r2.clearFaults();
      s.venues.clearFaults();
      s.luma.clearFaults();
      s.meetup.clearFaults();
      s.elizaCloud.clearFaults();
      s.publicEvents.clearFaults();
      s.cfAccess.clearFaults();
      s.webhooksSink.clearFaults();
      s.externalRecs.clearFaults();
      s.workComms.clearFaults();
      return;
    }
    switch (service) {
      case "blooio": s.blooio.clearFaults(); break;
      case "blooio-media-https": s.blooio.mediaHttpsServer?.clearFaults(); break;
      case "twilio-verify": s.twilioVerify.clearFaults(); break;
      case "turnstile": s.turnstile.clearFaults(); break;
      case "llm": s.llm.clearFaults(); break;
      case "llm-surplus": s.llm.clearFaults("surplus"); break;
      case "llm-openai": s.llm.clearFaults("openai"); break;
      case "workers-ai": s.workersAi.clearFaults(); break;
      case "r2": s.r2.clearFaults(); break;
      case "venues": s.venues.clearFaults(); break;
      case "venues-google": s.venues.google.clearFaults(); break;
      case "venues-yelp": s.venues.yelp.clearFaults(); break;
      case "luma": s.luma.clearFaults(); break;
      case "meetup": s.meetup.clearFaults(); break;
      case "eliza-cloud": s.elizaCloud.server.clearFaults(); break;
      case "eliza-cloud-https": s.elizaCloud.httpsServer?.clearFaults(); break;
      case "public-events": s.publicEvents.clearFaults(); break;
      case "cf-access": s.cfAccess.clearFaults(); break;
      case "webhooks-sink": s.webhooksSink.server.clearFaults(); break;
      case "webhooks-sink-https": s.webhooksSink.httpsServer.clearFaults(); break;
      case "external-recs": s.externalRecs.clearFaults(); break;
      case "work-comms": s.workComms.clearFaults(); break;
    }
  }

  traffic(service?: TwinServiceName): readonly TrafficRecord[] {
    if (!service) return this.recorder.list();
    if (service === "llm") {
      return this.recorder.list().filter((r) => r.service === "llm-surplus" || r.service === "llm-openai");
    }
    if (service === "venues") {
      return this.recorder.list().filter((r) => r.service === "venues-google" || r.service === "venues-yelp");
    }
    if (service === "blooio") {
      return this.recorder.list().filter((r) => r.service === "blooio" || r.service === "blooio-media-https");
    }
    if (service === "eliza-cloud") {
      return this.recorder.list().filter((r) => r.service === "eliza-cloud" || r.service === "eliza-cloud-https");
    }
    if (service === "webhooks-sink") {
      return this.recorder.list().filter((r) => r.service === "webhooks-sink" || r.service === "webhooks-sink-https");
    }
    return this.recorder.list(service);
  }

  clearTraffic(service?: TwinServiceName): void {
    if (!service) {
      this.recorder.clear();
      return;
    }
    if (service === "llm") {
      this.recorder.clear("llm-surplus");
      this.recorder.clear("llm-openai");
      return;
    }
    if (service === "venues") {
      this.recorder.clear("venues-google");
      this.recorder.clear("venues-yelp");
      return;
    }
    if (service === "blooio") {
      this.recorder.clear("blooio");
      this.recorder.clear("blooio-media-https");
      return;
    }
    if (service === "eliza-cloud") {
      this.recorder.clear("eliza-cloud");
      this.recorder.clear("eliza-cloud-https");
      return;
    }
    if (service === "webhooks-sink") {
      this.recorder.clear("webhooks-sink");
      this.recorder.clear("webhooks-sink-https");
      return;
    }
    this.recorder.clear(service);
  }
}
