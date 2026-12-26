import { Container, getContainer } from "@cloudflare/containers";
import { backendSettings } from "./settings.ts";

interface Env {
  BACKEND: DurableObjectNamespace<NetworkBackend>;
  BACKEND_ENABLED: string;
  BACKEND_RUNTIME_CONFIG: string;
  PLATFORM_ENV: string;
  BUILD_ID: string;
}

/** The shared Network backend (apps/backend) running as a singleton Cloudflare Container. */
export class NetworkBackend extends Container<Env> {
  defaultPort = 8790;
  sleepAfter = "15m";
  entrypoint = ["node", "--import", "tsx", "apps/backend/server.ts"];

  constructor(ctx: ConstructorParameters<typeof Container<Env>>[0], env: Env) {
    super(ctx, env);
    this.envVars = backendSettings(env);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (env.BACKEND_ENABLED !== "true") {
      return new Response("Backend deployment inactive", { status: 503 });
    }
    return getContainer(env.BACKEND, "backend").fetch(request);
  },
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    if (env.BACKEND_ENABLED !== "true") return;
    const response = await getContainer(env.BACKEND, "backend").fetch("http://backend/healthz");
    await response.body?.cancel();
    if (!response.ok) {
      throw new Error(`Backend health check failed (${response.status})`);
    }
  },
};
