import { BlooioClient } from "../blooio/client.ts";
import type { ChannelAdapter, SendReceipt, SendRequest } from "../types.ts";

/** ChannelAdapter over the real Blooio API. */
export class BlooioAdapter implements ChannelAdapter {
  readonly kind = "blooio" as const;
  constructor(private client: BlooioClient, private defaultFrom?: string) {}

  send(req: SendRequest): Promise<SendReceipt> {
    return this.client.send({ ...req, from: req.from ?? this.defaultFrom });
  }
  startTyping(chatId: string) { return this.client.startTyping(chatId); }
  stopTyping(chatId: string) { return this.client.stopTyping(chatId); }
  markRead(chatId: string) { return this.client.markRead(chatId); }
}

function maskDestination(to: string): string {
  const digits = to.replace(/\D/g, "");
  if (digits.length >= 4) return `***${digits.slice(-4)}`;
  return "***";
}

export class DryRunAdapter implements ChannelAdapter {
  readonly kind;
  readonly sent: SendRequest[] = [];
  #n = 0;
  constructor(inner: ChannelAdapter, private log: (line: string) => void = console.log) { this.kind = inner.kind; }
  async send(req: SendRequest): Promise<SendReceipt> {
    this.sent.push(req);
    const len = req.text?.length ?? 0;
    this.log(`[dry-run] would send to ${maskDestination(req.to)} len=${len} (key ${req.idempotencyKey})`);
    return { providerMessageId: `dry_${++this.#n}`, status: "queued" };
  }
}
