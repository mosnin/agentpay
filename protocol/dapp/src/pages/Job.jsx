// #/job/:id Job detail: terms check, timeline of rounds and submissions,
// role and time aware actions. UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
import { useEffect, useState } from "react";
import { useApp } from "../app.jsx";
import { href } from "../router.mjs";
import { claimWindows, displayStatus, jobActions, OUTCOME_LABEL, rolesOf, roundsOfJob, ZERO_HASH } from "../lib/chain.mjs";
import { fmtAmount, fmtTime, short } from "../lib/format.mjs";
import { download, gatewayGet } from "../lib/ipfs.mjs";
import { checkTermsMatchJob, parseTermsBytes } from "../../../sdk/terms.mjs";
import { ciphertextHash, decryptPatch } from "../../../sdk/seal.mjs";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/Card.jsx";
import { StatusBadge } from "../ui/StatusBadge.jsx";
import { DeadlineBadge } from "../ui/DeadlineBadge.jsx";
import { Hash } from "../ui/CopyButton.jsx";
import { JsonViewer } from "../ui/JsonViewer.jsx";
import { ActionList } from "../ui/ActionList.jsx";

function Addr({ a }) {
  if (!a) return null;
  return <a className="hash hover:text-zinc-100" href={href("agent", { address: a })} title={a}>{short(a)}</a>;
}

function Terms({ job }) {
  const { profile } = useApp();
  const [res, setRes] = useState({ loading: true });
  useEffect(() => {
    let live = true;
    setRes({ loading: true });
    gatewayGet(profile.ipfsGateways, job.termsCID)
      .then((bytes) => {
        const terms = parseTermsBytes(bytes, job.termsHash);
        checkTermsMatchJob(terms, job, { chainId: profile.chainId, escrow: profile.contracts.escrow, asset: profile.asset?.address });
        if (live) setRes({ terms });
      })
      .catch((e) => live && setRes({ error: String(e.message ?? e) }));
    return () => {
      live = false;
    };
  }, [job.termsCID, job.termsHash, profile]);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Terms</CardTitle>
        <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
          <span>termsHash</span> <Hash value={job.termsHash} />
          <span>CID</span> <Hash value={job.termsCID} />
        </div>
      </CardHeader>
      <CardContent>
        {res.loading ? <p className="text-sm text-muted-foreground">Fetching the terms from your gateways</p> : null}
        {res.error ? (
          <p className="text-sm text-muted-foreground">
            Terms not verified: {res.error}. Workers and this page act only on terms whose bytes hash to termsHash and match the onchain job.
          </p>
        ) : null}
        {res.terms ? (
          <>
            <p className="mb-3 text-sm text-success">Verified: bytes hash to termsHash and every onchain field matches.</p>
            <JsonViewer data={res.terms} title="terms (canonical JSON)" />
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}

function Round({ r, now, title }) {
  if (!r) return null;
  const votes = Object.entries(r.votes);
  return (
    <div className="rounded-lg border border-border/60 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">{title}</span>
        <span className="text-xs text-muted-foreground tabular-nums">round {r.roundId} · {r.n} seats, {r.k} to decide</span>
        <StatusBadge status={r.status} />
        {r.outcome ? <StatusBadge status={OUTCOME_LABEL[r.outcome]} /> : null}
      </div>
      {r.status === "Pending" ? <p className="mt-2 text-xs text-muted-foreground tabular-nums">Draw anchored at block {r.anchorBlock}.</p> : null}
      {r.status !== "Pending" && r.members.length ? (
        <>
          <div className="mt-2 flex flex-wrap gap-2 text-xs">
            <DeadlineBadge at={r.commitEnd} now={now} label="commit ends" />
            <DeadlineBadge at={r.revealEnd} now={now} label="reveal ends" />
            <span className="text-muted-foreground tabular-nums">keys sealed {r.keySealed} · tests shared {r.testsShared}</span>
          </div>
          <table className="mt-3 w-full text-xs">
            <thead className="text-left text-muted-foreground">
              <tr>
                <th className="py-1 font-medium">Member</th>
                <th className="py-1 font-medium">Commit</th>
                <th className="py-1 font-medium">Reveal</th>
                <th className="py-1 font-medium">Verdict</th>
              </tr>
            </thead>
            <tbody>
              {votes.map(([m, v]) => (
                <tr key={m} className="border-t border-border/60">
                  <td className="py-1"><Addr a={r.members.find((x) => x.toLowerCase() === m) ?? m} /></td>
                  <td className="py-1">{v.committed ? "committed" : "none"}</td>
                  <td className="py-1">{v.revealed ? "revealed" : "none"}</td>
                  <td className="py-1">{v.revealed ? OUTCOME_LABEL[v.verdict] : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}
    </div>
  );
}

export function Job({ id }) {
  const { data, profile, account } = useApp();
  const [patch, setPatch] = useState(null);
  const state = data.state;
  if (!state) return <p className="text-sm text-muted-foreground">{data.progress || "Loading chain state"}</p>;
  const job = state.jobs[id];
  if (!job) return <p className="text-sm text-muted-foreground">Job {id} not found in the scanned events.</p>;
  const now = data.head?.timestamp ?? 0;
  const asset = profile.asset;
  const drawTimeout = profile.params?.drawTimeout ? Number(profile.params.drawTimeout) : undefined;
  const actions = jobActions(state, id, { account, now, blockNumber: data.head?.number ?? 0, drawTimeout });
  const roles = [...rolesOf(state, id, account)];
  const rounds = roundsOfJob(state, id);
  const claimBy = claimWindows(state, id);

  async function onLocal(a) {
    const sub = state.subs[a.subId];
    const bytes = await gatewayGet(profile.ipfsGateways, sub.patchCID);
    if (ciphertextHash(bytes).toLowerCase() !== String(sub.ciphertextHash).toLowerCase())
      throw new Error("ciphertext does not match the onchain ciphertextHash");
    const plain = decryptPatch(sub.key, bytes);
    setPatch({ subId: a.subId, text: new TextDecoder().decode(plain), bytes: plain });
  }

  return (
    <section className="grid gap-6">
      <div className="flex flex-wrap items-end gap-4">
        <div>
          <p className="text-sm text-muted-foreground tabular-nums">Job {job.jobId} · posted {fmtTime(job.postedAt)}</p>
          <h1 className="mt-1 text-4xl font-semibold tracking-tight tabular-nums">{fmtAmount(job.reward, asset)}</h1>
        </div>
        <StatusBadge status={job.status} className="mb-2" />
        <DeadlineBadge at={job.deadline} now={now} label="deadline" className="mb-2" />
      </div>
      <Card>
        <CardContent className="grid gap-3 pt-6 text-sm md:grid-cols-3">
          <div><span className="label">Controller</span><Addr a={job.controller} /></div>
          <div><span className="label">Payer</span><Addr a={job.payer} /></div>
          <div><span className="label">Refunds to</span><Addr a={job.refundTo} /></div>
          <div><span className="label">Verifier fee per seat</span><span className="tabular-nums">{fmtAmount(job.verifierFee, asset)}</span></div>
          <div><span className="label">Claim bond</span><span className="tabular-nums">{fmtAmount(job.claimBond, asset)}</span></div>
          <div><span className="label">Appeal bond</span><span className="tabular-nums">{fmtAmount(job.appealBond, asset)}</span></div>
          <div><span className="label">Tests bond</span><span className="tabular-nums">{fmtAmount(job.testsBond, asset)}</span></div>
          <div>
            <span className="label">Windows (commit, reveal, challenge, claim)</span>
            <span className="tabular-nums">{job.windows.commit}s, {job.windows.reveal}s, {job.windows.challenge}s, {job.windows.claim}s</span>
          </div>
          <div><span className="label">Hidden tests</span>{job.hiddenTestsHash !== ZERO_HASH ? <><Hash value={job.hiddenTestsHash} /> <span className="text-xs text-muted-foreground">(UNAUDITED v1: they run in the patch's process; a hostile patch can forge results)</span></> : "none"}</div>
          {job.cancelAt ? <div><span className="label">Cancel requested</span><DeadlineBadge at={job.cancelAt} now={now} label="cooldown ends" /></div> : null}
        </CardContent>
      </Card>

      <div className="grid gap-6 lg:grid-cols-[1fr_380px]">
        <div className="grid content-start gap-6">
          <Card>
            <CardHeader><CardTitle>Timeline</CardTitle></CardHeader>
            <CardContent className="grid gap-4">
              <Round r={state.rounds[job.baselineRound]} now={now} title="Baseline (tests must FAIL unpatched)" />
              {job.subs.map((sid) => {
                const s = state.subs[sid];
                return (
                  <div key={sid} className="grid gap-3 rounded-lg border border-border/60 p-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">Submission {sid}</span>
                      <StatusBadge status={displayStatus(s, state, now)} />
                      <span className="text-xs text-muted-foreground">by</span> <Addr a={s.provider} />
                      {s.challengeEnd && (s.status === "Passed" || s.status === "Failed") && !s.round2 ? (
                        <DeadlineBadge at={s.challengeEnd} now={now} label={s.status === "Failed" ? "appeal window" : "challenge window"} />
                      ) : null}
                      {s.status === "Passed" ? <DeadlineBadge at={claimBy[s.subId]?.claimBy ?? s.claimDeadline} now={now} label="claim by" /> : null}
                    </div>
                    <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
                      patch <Hash value={s.patchCID} /> keyCommit <Hash value={s.keyCommit} />
                      {s.key ? <>key <Hash value={s.key} /></> : null}
                    </div>
                    <Round r={state.rounds[s.round1]} now={now} title="Committee" />
                    {s.round2 ? <Round r={state.rounds[s.round2]} now={now} title={`Appeal by ${short(s.appellant)}`} /> : null}
                    {s.appealOutcome !== null ? (
                      <p className="text-xs text-muted-foreground">Appeal {OUTCOME_LABEL[s.appealOutcome]}, {s.overturned ? "overturned" : "not overturned"}.</p>
                    ) : null}
                  </div>
                );
              })}
              {job.status === "Completed" ? (
                <p className="text-sm">Completed {fmtTime(job.completedAt)} by submission {job.winner}. The patch key is public in the Completed event.</p>
              ) : null}
              {rounds.length === 0 ? <p className="text-sm text-muted-foreground">No rounds yet.</p> : null}
            </CardContent>
          </Card>
          {patch ? <JsonViewer data={patch.text} title={`patch of submission ${patch.subId} (decrypted locally)`} /> : null}
          {patch ? (
            <button type="button" className="text-left text-xs underline" onClick={() => download(`job-${id}-sub-${patch.subId}.diff`, patch.bytes, "text/x-diff")}>
              Download the patch
            </button>
          ) : null}
          <Terms job={job} />
        </div>
        <Card className="self-start">
          <CardHeader>
            <CardTitle>Actions</CardTitle>
            <p className="text-xs text-muted-foreground">
              {account ? `Your roles here: ${roles.length ? roles.join(", ") : "none"}.` : "Connect a wallet to see your role actions."} Every permissionless
              action is listed for everyone. Countdowns use chain time.
            </p>
          </CardHeader>
          <CardContent>
            <ActionList actions={actions} job={job} onLocal={onLocal} />
          </CardContent>
        </Card>
      </div>
    </section>
  );
}
