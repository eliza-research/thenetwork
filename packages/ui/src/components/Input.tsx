import type { ComponentProps } from "react";
import { cn, focusRing } from "../lib/cn.ts";

export type InputProps = Omit<ComponentProps<"input">, "children"> & {
  /** Marks the value as refused, visibly and through `aria-invalid`. */
  invalid?: boolean;
};

/** A single-line text field. Name it with a `Label` or `aria-label`. */
const INPUT_MODES = new Set(["none", "text", "decimal", "numeric", "tel", "search", "email", "url"]);

export function inputModeOf(inputMode: string | undefined): InputProps["inputMode"] {
  const normalized = inputMode?.trim().toLowerCase();
  return normalized && INPUT_MODES.has(normalized) ? (normalized as InputProps["inputMode"]) : undefined;
}

const ENTER_KEY_HINTS = new Set(["enter", "done", "go", "next", "previous", "search", "send"]);

export function inputEnterKeyHintOf(enterKeyHint: string | undefined): InputProps["enterKeyHint"] {
  const normalized = enterKeyHint?.trim().toLowerCase();
  return normalized && ENTER_KEY_HINTS.has(normalized) ? (normalized as InputProps["enterKeyHint"]) : undefined;
}

export function Input({ invalid = false, className, inputMode, enterKeyHint, ...props }: InputProps) {
  return (
    <input
      inputMode={inputModeOf(inputMode)}
      enterKeyHint={inputEnterKeyHintOf(enterKeyHint)}
      aria-invalid={invalid || undefined}
      className={cn(
        focusRing,
        "h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:focus-visible:ring-destructive",
        className,
      )}
      {...props}
    />
  );
}
