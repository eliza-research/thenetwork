// spec/sitePages.md, "The update handoff accepts only a canonical reference on the hub"
import type { Brand } from "../../../core/src/generated/brandIdentity.ts";
import { Button } from "./Button.tsx";
import { PageShell } from "./PageShell.tsx";

export type UpdateHandoffViewProps = {
  brand: Brand;
  buttons: readonly { href: string; label: string }[];
};

export function handoffButtonsOf(buttons: readonly { href: string; label: string }[]): { href: string; label: string }[] {
  const seen = new Set<string>();
  const out: { href: string; label: string }[] = [];
  for (const button of buttons) {
    const href = button.href.trim();
    const label = button.label.trim();
    const key = `${href}\n${label}`;
    if (!href || !label || seen.has(key)) continue;
    seen.add(key);
    out.push({ href, label });
  }
  return out;
}

export function UpdateHandoffView({ brand, buttons }: UpdateHandoffViewProps) {
  return (
    <PageShell brand={brand}>
      <div className="flex max-w-sm flex-col gap-6 pt-8">
        <h1 className="text-3xl font-semibold tracking-tight">Open your update</h1>
        <div className="grid gap-3">
          {handoffButtonsOf(buttons).map(({ href, label }) => (
            <Button key={`${href}\n${label}`} asChild size="lg" variant="outline" className="h-12 justify-start">
              <a href={href} rel="noreferrer">{label}</a>
            </Button>
          ))}
        </div>
      </div>
    </PageShell>
  );
}
