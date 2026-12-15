import type { ComponentProps } from "react";
import { cn, focusRing } from "../lib/cn.ts";

export type TextareaProps = Omit<ComponentProps<"textarea">, "children"> & {
  /** Marks the value as refused, visibly and through `aria-invalid`. */
  invalid?: boolean;
};

/** A text field of several lines that grows with what it holds. Name it with a `Label` or `aria-label`. */
export function Textarea({ invalid = false, rows, className, "aria-invalid": ariaInvalid, ...props }: TextareaProps) {
  const rowCount = rows === undefined ? undefined : Number.isFinite(rows) && rows >= 1 ? Math.floor(rows) : 2;
  return (
    <textarea
      rows={rowCount}
      className={cn(
        focusRing,
        "field-sizing-content min-h-9 w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:focus-visible:ring-destructive",
        className,
      )}
      {...props}
      aria-invalid={invalid || ariaInvalid || undefined}
    />
  );
}
