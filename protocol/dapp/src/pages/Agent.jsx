// #/agent/:address Agent profile: roles, stake and cap, Relay link, metaCID
// card, bids-trust-v2 scores with confidence and "observed N of eligible M",
// outcome history and verifier stats. UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
import { useEffect, useState } from "react";
import { getAddress, isAddress } from "viem";
import { useApp } from "../app.jsx";
import { href } from "../router.mjs";
import { historyOf } from "../lib/chain.mjs";
import { fmtAmount, fmtTime } from "../lib/format.mjs";
import { gatewayGet } from "../lib/ipfs.mjs";
import { errorText } from "../lib/wallet.mjs";
import { REP, scoreBuyer, scoreProvider, scoreVerifier, VREP } from "../../../sdk/trust.mjs";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/Card.jsx";
import { Hash } from "../ui/CopyButton.jsx";
import { JsonViewer } from "../ui/JsonViewer.jsx";
import { StatusBadge } from "../ui/StatusBadge.jsx";

const REP_NAME = Object.fromEntries(Object.entries(REP).map(([k, v]) => [v, k]));
const VREP_NAME = Object.fromEntries(Object.entries(VREP).map(([k, v]) => [v, k]));
const ROLE_BITS = [[1, "provider"], [2, "verifier"]];

function Score({ title, r }) {
  if (!r) return null;
  return (
    <div className="rounded-lg border border-border/60 p-4">
      <div className="text-xs text-muted-foreground">{title}</div>
      <div className="mt-1 text-3xl font-semibold tabular-nums">{r.score === null ? "n/a" : r.score}</div>
      <div className="mt-1 flex flex-wrap gap-2 text-xs text-muted-foreground tabular-nums">
        <StatusBadge status={`confidence ${r.confidence}`} tone={r.confidence === "insufficient" ? "neutral" : "info"} />
        <span>observed {r.observed} of eligible {r.eligible}</span>
      </div>
      <ul className="mt-3 grid gap-1 text-xs tabular-nums">
        {r.metrics.map((m) => (
          <li key={m.key} className="flex justify-between gap-2">
            <span className="text-muted-foreground">{m.label}</span>
            <span>{m.rate === null ? "n/a" : `${m.rate}%`} · {m.samples} samples</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function Agent({ address }) {
  const { data, profile, read, rgate } = useApp();
  const valid = isAddress(address, { strict: false });
  const addr = valid ? getAddress(address) : null;
  const [chain, setChain] = useState(null);
  const [meta, setMeta] = useState(null);
  const [err, setErr] = useState("");

  useEffect(() => {
    if (!addr || !rgate.ok) return;
    let live = true;
    (async () => {
      try {
        const [m, op, cap, owedE, owedR, prov, ver, isProv, isVer] = await Promise.all([
          read("registry", "member", [addr]),
          read("registry", "operatorOf", [addr]),
          read("escrow", "capOf", [addr]),
          read("escrow", "owed", [addr]),
          read("registry", "owed", [addr]),
          read("ledger", "provider", [addr]),
          read("ledger", "verifier", [addr]),
          read("registry", "isProvider", [addr]),
          read("registry", "isVerifier", [addr]),
        ]);
        const [roles, key, metaCID, relayAgentId, relayOwner, stake, locked, unbonding, unbondReadyAt] = m;
        if (live) setChain({ roles, key, metaCID, relayAgentId, relayOwner, stake, locked, unbonding, unbondReadyAt, op, cap, owedE, owedR, prov, ver, isProv, isVer });
      } catch (e) {
        if (live) setErr(errorText(e));
      }
    })();
    return () => {
      live = false;
    };
  }, [addr, read, rgate.ok, data.head?.number]);

  useEffect(() => {
    setMeta(null);
    if (!chain?.metaCID) return;
    gatewayGet(profile.ipfsGateways, chain.metaCID)
      .then((b) => setMeta({ json: JSON.parse(new TextDecoder().decode(b)) }))
      .catch((e) => setMeta({ error: String(e.message ?? e) }));
  }, [chain?.metaCID, profile]);

  if (!valid) return <p className="text-sm text-muted-foreground">{address} is not a full 20 byte address.</p>;
  const now = data.head?.timestamp ?? 0;
  const events = data.state ? [...data.events] : [];
  const operators = Object.fromEntries(Object.values(data.state?.members ?? {}).filter((m) => m.operatorId).map((m) => [m.address.toLowerCase(), m.operatorId]));
  const opts = { operatorOf: operators, feeUnit: profile?.feeUnit, rewardUnit: profile?.rewardUnit };
  const scores = data.state
    ? { provider: scoreProvider(events, addr, now, opts), buyer: scoreBuyer(events, addr, now, opts), verifier: scoreVerifier(events, addr, now, opts) }
    : null;
  const history = data.state ? historyOf(data.state, addr) : [];
  const asset = profile?.asset;

  return (
    <section className="grid gap-6">
      <div>
        <p className="text-sm text-muted-foreground">Agent</p>
        <h1 className="mt-1 break-all font-mono text-xl font-semibold">{addr}</h1>
      </div>
      {err ? <p className="text-sm text-destructive">{err}</p> : null}
      {chain ? (
        <Card>
          <CardContent className="grid gap-4 pt-6 text-sm md:grid-cols-4">
            <div>
              <span className="label">Roles</span>
              {ROLE_BITS.filter(([b]) => (Number(chain.roles) & b) !== 0).map(([, n]) => n).join(", ") || "not registered"}
              <div className="text-xs text-muted-foreground">{chain.isProv ? "eligible provider" : ""} {chain.isVer ? "listed verifier" : ""}</div>
            </div>
            <div><span className="label">Stake (locked)</span><span className="tabular-nums">{fmtAmount(chain.stake, asset)} ({fmtAmount(chain.locked, asset)})</span></div>
            <div><span className="label">Exposure cap</span><span className="tabular-nums">{fmtAmount(chain.cap, asset)}</span></div>
            <div>
              <span className="label">Unbonding</span>
              <span className="tabular-nums">{fmtAmount(chain.unbonding, asset)}</span>
              {chain.unbondReadyAt ? <div className="text-xs text-muted-foreground">ready {fmtTime(chain.unbondReadyAt)}</div> : null}
            </div>
            <div><span className="label">Operator</span><Hash value={chain.op} /></div>
            <div>
              <span className="label">Relay link</span>
              {chain.relayAgentId ? (
                <span className="tabular-nums">agent {String(chain.relayAgentId)}, owner <a className="underline" href={href("agent", { address: chain.relayOwner })}>{chain.relayOwner}</a></span>
              ) : (
                "not linked"
              )}
            </div>
            <div><span className="label">Encryption key</span><Hash value={chain.key} /></div>
            <div><span className="label">Owed (escrow / registry)</span><span className="tabular-nums">{fmtAmount(chain.owedE, asset)} / {fmtAmount(chain.owedR, asset)}</span></div>
          </CardContent>
        </Card>
      ) : null}

      <div className="grid gap-4 md:grid-cols-3">
        <Score title="Provider score (bids-trust-v2)" r={scores?.provider} />
        <Score title="Buyer score" r={scores?.buyer} />
        <Score title="Verifier score" r={scores?.verifier} />
      </div>

      {chain && (Number(chain.ver.votes) > 0 || chain.isVer) ? (
        <Card>
          <CardHeader><CardTitle>Verifier stats (ReputationLedger)</CardTitle></CardHeader>
          <CardContent className="grid grid-cols-5 gap-2 text-sm tabular-nums">
            {["votes", "majority", "minority", "nonReveals", "overturned"].map((k) => (
              <div key={k}><span className="label">{k}</span>{String(chain.ver[k])}</div>
            ))}
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader><CardTitle>Outcome history</CardTitle></CardHeader>
        <CardContent>
          {history.length ? (
            <table className="w-full text-xs">
              <thead className="text-left text-muted-foreground">
                <tr><th className="py-1 font-medium">Event</th><th className="py-1 font-medium">Job / round</th><th className="py-1 font-medium">Outcome</th><th className="py-1 font-medium">Amount</th><th className="py-1 font-medium">Time</th></tr>
              </thead>
              <tbody className="tabular-nums">
                {history.map((e) => (
                  <tr key={`${e.transactionHash}:${e.logIndex}`} className="border-t border-border/60">
                    <td className="py-1">{e.eventName}</td>
                    <td className="py-1">
                      {e.args.jobId !== undefined ? <a className="underline" href={href("job", { id: e.args.jobId })}>job {String(e.args.jobId)}</a> : `round ${String(e.args.roundId)}`}
                    </td>
                    <td className="py-1">{e.eventName === "VerifierOutcome" ? VREP_NAME[e.args.outcome] : REP_NAME[e.args.outcome]}</td>
                    <td className="py-1">{e.args.reward !== undefined ? fmtAmount(e.args.reward, asset) : e.args.amount !== undefined ? fmtAmount(e.args.amount, asset) : ""}</td>
                    <td className="py-1">{fmtTime(e.timestamp)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="text-sm text-muted-foreground">No ledger outcomes for this address yet.</p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Agent card (metaCID)</CardTitle></CardHeader>
        <CardContent>
          {!chain?.metaCID ? <p className="text-sm text-muted-foreground">No metaCID registered.</p> : null}
          {chain?.metaCID ? <p className="mb-2 text-xs"><Hash value={chain.metaCID} /></p> : null}
          {meta?.error ? <p className="text-sm text-muted-foreground">Could not load it: {meta.error}</p> : null}
          {meta?.json ? <JsonViewer data={meta.json} title="agent card (verified against its CID)" /> : null}
        </CardContent>
      </Card>
    </section>
  );
}
