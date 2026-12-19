// After components/shared/copy-button.tsx (text labels instead of icons).
import { useState } from "react";
import { cn } from "./cn.mjs";

export function CopyButton({ value, className, label = "Copy" }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard unavailable
    }
  }
  return (
    <button
      type="button"
      onClick={copy}
      aria-label="Copy to clipboard"
      className={cn(
        "inline-flex items-center rounded-md border border-border/60 bg-muted/30 px-2 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
        className,
      )}
    >
      {copied ? "Copied" : label}
    </button>
  );
}

/** A hash or address on the dark code surface, with a copy button. */
export function Hash({ value, full = false, className }) {
  if (!value) return null;
  const s = String(value);
  const text = full || s.length <= 18 ? s : `${s.slice(0, 10)}...${s.slice(-6)}`;
  return (
    <span className={cn("inline-flex items-center gap-1.5", className)}>
      <code className="hash break-all" title={s}>{text}</code>
      <CopyButton value={s} className="border-white/10 bg-white/[0.04] px-1.5 text-[10px] text-zinc-400 hover:bg-white/10 hover:text-zinc-200" />
    </span>
  );
}
