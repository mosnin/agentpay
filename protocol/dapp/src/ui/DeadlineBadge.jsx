// After components/shared/deadline-badge.tsx, driven by chain time (not the
// wall clock), because anvil time can be moved.
import { fmtDuration, fmtTime } from "../lib/format.mjs";
import { cn } from "./cn.mjs";

export function DeadlineBadge({ at, now, label, soon = 3600, className }) {
  if (!at) return null;
  const left = Number(at) - Number(now);
  const tone = left <= 0 ? "past" : left <= soon ? "soon" : "normal";
  return (
    <span
      title={fmtTime(at)}
      className={cn(
        "inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium tabular-nums",
        tone === "past" && "border-border/60 bg-muted/30 text-muted-foreground",
        tone === "soon" && "border-warning/40 bg-warning/10 text-warning",
        tone === "normal" && "border-border/60 bg-muted/30 text-muted-foreground",
        className,
      )}
    >
      {label ? `${label} ` : ""}
      {left <= 0 ? `passed ${fmtDuration(left)}` : `in ${fmtDuration(left)}`}
    </span>
  );
}
