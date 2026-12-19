// #/verifiers Verifier pool: eligible pool versus minPool, project-operated
// disclosure (from agent card metadata), stake distribution, and register,
// stake and unbond actions. UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
import { useEffect, useState } from "react";
import { useApp } from "../app.jsx";
import { href } from "../router.mjs";
import { poolSummary } from "../lib/chain.mjs";
import { fmtAmount, fmtTime, parseAmount, short } from "../lib/format.mjs";
import { gatewayGet } from "../lib/ipfs.mjs";
import { errorText, signMessageFn } from "../lib/wallet.mjs";
import { ZERO_ADDRESS } from "../lib/network.mjs";
import { deriveEncKey } from "../../../sdk/seal.mjs";
import { Button } from "../ui/Button.jsx";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/Card.jsx";
import { Hash } from "../ui/CopyButton.jsx";

/** An agent card marks a project-run verifier with {"projectOperated": true}. */
export const PROJECT_FLAG = "projectOperated";

function useTx() {
  const [status, setStatus] = useState("");
  const [err, setErr] = useState("");
  const run = async (fn) => {
    setErr("");
    setStatus("");
    try {
      await fn(setStatus);
    } catch (e) {
      setErr(errorText(e));
    }
  };
  return { status, err, run };
}

function Manage() {
  const { profile, account, write, wgate, read, data } = useApp();
  const [roles, setRoles] = useState({ provider: false, verifier: true });
  const [encKey, setEncKey] = useState("");
  const [metaCID, setMetaCID] = useState("");
  const [agentId, setAgentId] = useState("0");
  const [stake, setStake] = useState("1");
  const [unbond, setUnbond] = useState("");
  const [me, setMe] = useState(null);
  const tx = useTx();
  const asset = profile.asset;
  const isEth = (asset?.address ?? ZERO_ADDRESS).toLowerCase() === ZERO_ADDRESS;

  useEffect(() => {
    if (!account) return;
    read("registry", "member", [account]).then(setMe, () => setMe(null));
  }, [account, read, data.head?.number]);

  if (!wgate.ok) return <p className="text-sm text-muted-foreground">{wgate.reason}</p>;
  if (!account) return <p className="text-sm text-muted-foreground">Connect a wallet to register or manage stake.</p>;
  const registered = me && Number(me[0]) !== 0;
  const amt = (x) => parseAmount(x, asset.decimals);

  return (
    <div className="grid gap-4 text-sm">
      {registered ? (
        <p className="text-xs text-muted-foreground tabular-nums">
          Registered. Stake {fmtAmount(me[5], asset)}, locked {fmtAmount(me[6], asset)}, unbonding {fmtAmount(me[7], asset)}
          {me[8] ? `, ready ${fmtTime(me[8])}` : ""}.
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" onClick={() => tx.run(async () => setEncKey((await deriveEncKey(signMessageFn(profile, account))).encKey))}>
          Derive encryption key from a wallet signature
        </Button>
        {encKey ? <Hash value={encKey} /> : null}
      </div>
      <p className="text-xs text-muted-foreground">
        The X25519 key comes from your signature over a fixed message, so nothing is stored. Only the public half goes onchain.
      </p>
      {!registered ? (
        <div className="grid gap-3">
          <div className="flex gap-4">
            {["provider", "verifier"].map((r) => (
              <label key={r} className="flex items-center gap-2">
                <input type="checkbox" checked={roles[r]} onChange={(e) => setRoles({ ...roles, [r]: e.target.checked })} /> {r}
              </label>
            ))}
          </div>
          <label><span className="label">Agent card CID (optional)</span><input className="field font-mono" value={metaCID} onChange={(e) => setMetaCID(e.target.value.trim())} /></label>
          <label><span className="label">Relay agent id (0 for none; you must own it or be its compute)</span><input className="field" value={agentId} onChange={(e) => setAgentId(e.target.value.trim())} /></label>
          <label><span className="label">Stake ({asset.symbol})</span><input className="field" value={stake} onChange={(e) => setStake(e.target.value)} /></label>
          <Button
            disabled={!encKey}
            onClick={() =>
              tx.run(async (onStatus) => {
                const r = (roles.provider ? 1 : 0) | (roles.verifier ? 2 : 0);
                if (!r) throw new Error("pick at least one role");
                const value = amt(stake);
                await write({ role: "registry", fn: "register", args: [r, encKey, metaCID, BigInt(agentId || "0")], value: isEth ? value : 0n, onStatus });
                if (!isEth && value) await write({ role: "registry", fn: "addStake", args: [value], approve: value, onStatus });
              })
            }
          >
            Register
          </Button>
        </div>
      ) : (
        <div className="grid gap-3">
          <div className="flex gap-2">
            <input className="field" value={stake} onChange={(e) => setStake(e.target.value)} />
            <Button size="sm" onClick={() => tx.run((onStatus) => write({ role: "registry", fn: "addStake", args: [amt(stake)], value: amt(stake), approve: amt(stake), onStatus }))}>
              Add stake
            </Button>
          </div>
          <div className="flex gap-2">
            <input className="field" placeholder="amount to unbond" value={unbond} onChange={(e) => setUnbond(e.target.value)} />
            <Button size="sm" variant="outline" onClick={() => tx.run((onStatus) => write({ role: "registry", fn: "requestUnbond", args: [amt(unbond)], onStatus }))}>
              Request unbond (7 days)
            </Button>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => tx.run((onStatus) => write({ role: "registry", fn: "withdrawUnbonded", onStatus }))}>Withdraw unbonded</Button>
            <Button size="sm" variant="outline" disabled={!encKey} onClick={() => tx.run((onStatus) => write({ role: "registry", fn: "setKey", args: [encKey], onStatus }))}>Set encryption key</Button>
            <Button size="sm" variant="outline" disabled={!metaCID} onClick={() => tx.run((onStatus) => write({ role: "registry", fn: "setMeta", args: [metaCID], onStatus }))}>Set agent card</Button>
          </div>
          <label><span className="label">Agent card CID</span><input className="field font-mono" value={metaCID} onChange={(e) => setMetaCID(e.target.value.trim())} /></label>
        </div>
      )}
      {tx.status ? <p className="text-xs text-muted-foreground">{tx.status}</p> : null}
      {tx.err ? <p className="text-xs text-destructive">{tx.err}</p> : null}
    </div>
  );
}

export function Verifiers() {
  const { data, profile, read, rgate } = useApp();
  const [cfg, setCfg] = useState(null);
  const [project, setProject] = useState({ checked: 0, set: new Set(), unknown: 0 });

  useEffect(() => {
    if (!rgate.ok) return;
    Promise.all([read("panel", "minPool"), read("registry", "minVerifierStake"), read("registry", "maxVerifiers")])
      .then(([minPool, minStake, max]) => setCfg({ minPool: Number(minPool), minStake, max: Number(max) }))
      .catch(() => setCfg(null));
  }, [read, rgate.ok]);

  const listed = Object.values(data.state?.members ?? {}).filter((m) => m.listed);
  const cids = listed.map((m) => `${m.address}:${m.metaCID}`).join(",");
  useEffect(() => {
    let live = true;
    (async () => {
      const set = new Set();
      let unknown = 0;
      for (const m of listed) {
        if (!m.metaCID) continue;
        try {
          const card = JSON.parse(new TextDecoder().decode(await gatewayGet(profile.ipfsGateways, m.metaCID)));
          if (card?.[PROJECT_FLAG] === true) set.add(m.address.toLowerCase());
        } catch {
          unknown++;
        }
      }
      if (live) setProject({ checked: listed.length, set, unknown });
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cids, profile]);

  const pool = data.state ? poolSummary(data.state, { minPool: cfg?.minPool ?? 0, projectOperated: project.set }) : null;
  const asset = profile?.asset;
  return (
    <section className="grid gap-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Verifier pool</h1>
        <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
          Committees are drawn by stake from bonded verifiers, one seat per operator. Draws need at least minPool distinct eligible operators.
        </p>
      </div>
      {pool ? (
        <div className="grid gap-4 md:grid-cols-3">
          <Card className="p-5">
            <div className="text-xs text-muted-foreground">Eligible operators versus minPool</div>
            <div className="mt-1 text-3xl font-semibold tabular-nums">{pool.distinctOperators} / {cfg?.minPool ?? "?"}</div>
            <div className="text-xs text-muted-foreground">{pool.meetsMinPool ? "draws can proceed" : "draws resolve as NO_POOL until more operators join"}</div>
          </Card>
          <Card className="p-5">
            <div className="text-xs text-muted-foreground">Project operated</div>
            <div className="mt-1 text-3xl font-semibold tabular-nums">{pool.projectOperated} of {pool.count}</div>
            <div className="text-xs text-muted-foreground">
              pool verifiers are project operated (from agent cards{project.unknown ? `, ${project.unknown} card(s) unreadable` : ""}). Independence is low while this is high.
            </div>
          </Card>
          <Card className="p-5">
            <div className="text-xs text-muted-foreground">Total listed stake</div>
            <div className="mt-1 text-3xl font-semibold tabular-nums">{fmtAmount(pool.totalStake, asset)}</div>
            <div className="text-xs text-muted-foreground tabular-nums">min stake {cfg ? fmtAmount(cfg.minStake, asset) : "?"}, cap {cfg?.max ?? "?"} verifiers</div>
          </Card>
        </div>
      ) : null}
      <div className="grid gap-6 lg:grid-cols-[1fr_380px]">
        <Card>
          <CardHeader><CardTitle>Stake distribution</CardTitle></CardHeader>
          <CardContent>
            {pool?.verifiers.length ? (
              <ul className="grid gap-2">
                {pool.verifiers.map((m) => {
                  const pct = pool.totalStake ? Number((m.stake * 10000n) / pool.totalStake) / 100 : 0;
                  return (
                    <li key={m.address} className="grid gap-1">
                      <div className="flex justify-between text-xs tabular-nums">
                        <a className="hash" href={href("agent", { address: m.address })}>{short(m.address)}</a>
                        <span>{fmtAmount(m.stake, asset)} · {pct}%{project.set.has(m.address.toLowerCase()) ? " · project" : ""}</span>
                      </div>
                      <div className="h-1.5 rounded-full bg-muted">
                        <div className="h-1.5 rounded-full bg-chart-5" style={{ width: `${Math.max(pct, 1)}%` }} />
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">No listed verifiers yet.</p>
            )}
          </CardContent>
        </Card>
        <Card className="self-start">
          <CardHeader><CardTitle>Register and stake</CardTitle></CardHeader>
          <CardContent>{profile ? <Manage /> : null}</CardContent>
        </Card>
      </div>
    </section>
  );
}
