// #/ Job feed: JobPosted and BaselineTallied folded with the rest of the state.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
import { useApp } from "../app.jsx";
import { href } from "../router.mjs";
import { filterJobs, jobSummary, JOB_STATUS } from "../lib/chain.mjs";
import { fmtAmount, parseAmount } from "../lib/format.mjs";
import { Card } from "../ui/Card.jsx";
import { StatusBadge } from "../ui/StatusBadge.jsx";
import { DeadlineBadge } from "../ui/DeadlineBadge.jsx";
import { Badge } from "../ui/Badge.jsx";

function toBase(text, decimals) {
  try {
    return text ? parseAmount(text, decimals).toString() : "";
  } catch {
    return "";
  }
}

export function Jobs() {
  const { data, profile, route } = useApp();
  const q = route.query;
  const now = data.head?.timestamp ?? 0;
  const asset = profile?.asset;
  const setQuery = (patch) => {
    window.location.hash = href("jobs", {}, { ...q, ...patch });
  };
  const jobs = data.state
    ? filterJobs(
        data.state,
        { status: q.status || "all", min: toBase(q.min, asset?.decimals), max: toBase(q.max, asset?.decimals), deadline: q.deadline || "any" },
        now,
      )
    : [];

  return (
    <section>
      <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Bounties</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Rewards escrowed against failing tests. A random bonded committee re-runs the tests and the reward pays on pass.
          </p>
        </div>
        <a href={href("post")} className="rounded-full bg-primary px-5 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90">
          Post a bounty
        </a>
      </div>
      <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-4">
        <label>
          <span className="label">Status</span>
          <select className="field" value={q.status || "all"} onChange={(e) => setQuery({ status: e.target.value === "all" ? "" : e.target.value })}>
            <option value="all">All</option>
            {JOB_STATUS.slice(1).map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
        </label>
        <label>
          <span className="label">Min reward ({asset?.symbol})</span>
          <input className="field" inputMode="decimal" defaultValue={q.min ?? ""} onBlur={(e) => setQuery({ min: e.target.value.trim() })} />
        </label>
        <label>
          <span className="label">Max reward ({asset?.symbol})</span>
          <input className="field" inputMode="decimal" defaultValue={q.max ?? ""} onBlur={(e) => setQuery({ max: e.target.value.trim() })} />
        </label>
        <label>
          <span className="label">Deadline</span>
          <select className="field" value={q.deadline || "any"} onChange={(e) => setQuery({ deadline: e.target.value === "any" ? "" : e.target.value })}>
            <option value="any">Any</option>
            <option value="open">Not passed</option>
            <option value="24h">Within 24h</option>
            <option value="7d">Within 7 days</option>
          </select>
        </label>
      </div>
      {data.loading && !data.state ? <p className="text-sm text-muted-foreground">{data.progress || "Scanning the chain"}</p> : null}
      {data.state && !jobs.length ? <p className="text-sm text-muted-foreground">No job matches. Posted jobs appear here from JobPosted events.</p> : null}
      <div className="grid gap-4 md:grid-cols-2">
        {jobs.map((j) => {
          const s = jobSummary(data.state, j.jobId, now);
          return (
            <a key={j.jobId} href={href("job", { id: j.jobId })} className="block">
              <Card className="p-5 transition-colors hover:border-border">
                <div className="flex items-center gap-2">
                  <span className="text-sm text-muted-foreground tabular-nums">Job {j.jobId}</span>
                  <StatusBadge status={s.status} />
                  <Badge variant="warning" className="ml-auto">UNAUDITED TESTNET</Badge>
                </div>
                <div className="mt-4 text-3xl font-semibold tracking-tight tabular-nums">{fmtAmount(s.reward, asset)}</div>
                <dl className="mt-4 grid grid-cols-3 gap-2 text-xs">
                  <div>
                    <dt className="text-muted-foreground">Fees per attempt</dt>
                    <dd className="tabular-nums">{fmtAmount(s.fees, asset)}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Claim bond</dt>
                    <dd className="tabular-nums">{fmtAmount(s.claimBond, asset)}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Live submissions</dt>
                    <dd className="tabular-nums">{s.liveSubs} of {s.totalSubs}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Baseline</dt>
                    <dd>{s.baseline}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Hidden tests</dt>
                    <dd>{s.hidden ? "yes" : "no"}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Deadline</dt>
                    <dd><DeadlineBadge at={s.deadline} now={now} /></dd>
                  </div>
                </dl>
              </Card>
            </a>
          );
        })}
      </div>
    </section>
  );
}
