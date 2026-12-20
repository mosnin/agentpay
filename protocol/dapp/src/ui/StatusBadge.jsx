// Status chip after components/shared/status-badge.tsx. Status hues appear only here.
import { cn } from "./cn.mjs";

const TONES = {
  success: { className: "border-success/30 bg-success/10 text-success", dot: "bg-success" },
  info: { className: "border-info/30 bg-info/10 text-info", dot: "bg-info" },
  warning: { className: "border-warning/30 bg-warning/10 text-warning", dot: "bg-warning" },
  danger: { className: "border-destructive/30 bg-destructive/10 text-destructive", dot: "bg-destructive" },
  neutral: { className: "border-border/60 bg-muted/40 text-muted-foreground", dot: "bg-muted-foreground" },
};

const STATUS_TONE = {
  Baseline: "info", Open: "info", Completed: "success", Cancelled: "neutral", Expired: "neutral", BadJob: "danger",
  Drawing: "info", Voting: "info", "Awaiting tally": "warning", Passed: "success", "Passed (final)": "success",
  "Passed (challenge open)": "warning", Failed: "danger", Appealed: "warning", Claimed: "success", Lapsed: "neutral",
  FailedFinal: "danger", Inconclusive: "neutral", "No pool": "neutral", Pending: "neutral", Resolved: "success",
  NoPool: "neutral", Released: "neutral", PASS: "success", FAIL: "danger", PASS_PUBLIC_ONLY: "warning", FLAKY: "warning",
  NO_QUORUM: "neutral", NO_POOL: "neutral",
};

export function StatusBadge({ status, tone, className }) {
  const t = TONES[tone ?? STATUS_TONE[status] ?? "neutral"];
  return (
    <span className={cn("inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-medium", t.className, className)}>
      <span className={cn("h-1.5 w-1.5 rounded-full", t.dot)} />
      {status}
    </span>
  );
}
