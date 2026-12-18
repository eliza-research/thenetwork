import type { Clock } from "@thenetwork/core";
import { BlooioClient } from "@thenetwork/blooio/client";
import { BlooioAdapter as ProviderAdapter } from "@thenetwork/blooio/adapter";
import { resolveSenderLine } from "@thenetwork/blooio/line";
import { BlooioAdapter } from "./channel.ts";
import { CloudChannelAdapter } from "./cloud-channel.ts";
import type { ChannelName } from "./line-staff-boot.ts";
import type { ServiceOptions } from "./service.ts";

/** Boot policy validates the selected channel. An absent factory keeps the runtime's dry-run adapter. */
export function channelFactory(channel: ChannelName, clock: Clock, env: NodeJS.ProcessEnv): ServiceOptions["adapter"] {
  if (channel === "dry-run") return undefined;
  if (channel !== "blooio" && channel !== "eliza_cloud") throw new Error(`unknown send channel: ${channel}`);
  return (_net, rt) => {
    const from = resolveSenderLine(env);
    const options = { clock, from, app: rt.app.id, city: rt.city, env };
    if (channel === "eliza_cloud") {
      return new CloudChannelAdapter({ ...options, origin: env.NETWORK_CLOUD_DELIVERY_ORIGIN!, secret: env.SERVICE_TURN_SECRET! });
    }
    const provider = new ProviderAdapter(new BlooioClient({ apiKey: env.BLOOIO_API_KEY!, env }), from);
    return new BlooioAdapter({ ...options, provider });
  };
}
