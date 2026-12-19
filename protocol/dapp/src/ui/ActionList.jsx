// Renders the action table from chain.mjs jobActions. Permissionless actions
// show for everyone; disabled ones say why and when they open.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
import { useState } from "react";
import { bytesToHex, isHex } from "viem";
import { useApp } from "../app.jsx";
import { sealTo } from "../../../sdk/seal.mjs";
import { cidFromDigest } from "../../../sdk/cid.mjs";
import { envelopePayload, parseSecret } from "../lib/hidden.mjs";
import { errorText } from "../lib/wallet.mjs";
import { fmtAmount } from "../lib/format.mjs";
import { Button } from "./Button.jsx";
import { DeadlineBadge } from "./DeadlineBadge.jsx";

const ZERO = `0x${"0".repeat(64)}`;

async function encKeysOf(read, members) {
  const keys = [];
  for (const m of members) {
    const k = await read("registry", "encKey", [m]);
    if (!k || k === ZERO) throw new Error(`member ${m} has no registered encryption key`);
    keys.push(k);
  }
  return keys;
}

function ActionRow({ a, job, onLocal }) {
  const { write, read, wgate, data, profile, account } = useApp();
  const [status, setStatus] = useState("");
  const [err, setErr] = useState("");
  const [patchKey, setPatchKey] = useState("");
  const [secretText, setSecretText] = useState("");
  const now = data.head?.timestamp ?? 0;
  const state = data.state;
  const local = a.target === "local";
  const canWrite = local || (wgate.ok && account);

  async function run() {
    setErr("");
    setStatus("");
    try {
      if (local) {
        await onLocal?.(a);
        return;
      }
      let args = a.args;
      if (a.needs === "patchKey") {
        if (!isHex(patchKey) || patchKey.length !== 66) throw new Error("Enter the 32 byte patch key K as 0x hex");
        if (a.fn === "claim") args = [...a.args, patchKey];
        if (a.fn === "sealKey") {
          const sub = state.subs[a.subId];
          const roundId = a.args[1] === 1 ? sub.round1 : sub.round2;
          const members = state.rounds[roundId].members;
          setStatus("Sealing K to each member");
          const keys = await encKeysOf(read, members);
          args = [...a.args, keys.map((k) => bytesToHex(sealTo(k, patchKey)))];
        }
      }
      if (a.needs === "testsSecret") {
        const secret = parseSecret(secretText, job.hiddenTestsHash);
        if (a.fn === "shareTests") {
          const members = state.rounds[String(a.args[0])].members;
          setStatus("Sealing the bundle key to each member");
          const keys = await encKeysOf(read, members);
          const payload = envelopePayload(secret);
          args = [...a.args, keys.map((k) => bytesToHex(sealTo(k, payload)))];
        }
        if (a.fn === "revealHiddenTests") args = [...a.args, secret.salt, secret.bundleSha256, cidFromDigest(secret.bundleSha256)];
      }
      await write({ role: a.target, fn: a.fn, args, value: a.value, approve: a.value, onStatus: setStatus });
    } catch (e) {
      setErr(errorText(e));
    }
  }

  return (
    <li className="flex flex-col gap-2 border-b border-border/60 py-3 last:border-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">{a.label}</span>
        <span className="text-xs text-muted-foreground">{a.who === "anyone" ? "anyone" : `${a.who} only`}</span>
        {a.value ? <span className="text-xs tabular-nums text-muted-foreground">pays {fmtAmount(a.value, profile.asset)}</span> : null}
        {!a.enabled && a.opensAt ? <DeadlineBadge at={a.opensAt} now={now} label="opens" /> : null}
        {a.enabled && a.closesAt ? <DeadlineBadge at={a.closesAt} now={now} label="closes" /> : null}
        {local || wgate.ok ? (
          <Button size="sm" variant={a.enabled ? "default" : "outline"} className="ml-auto" disabled={!a.enabled || !canWrite} onClick={run}>
            {local ? "Run locally" : "Send"}
          </Button>
        ) : null}
      </div>
      {a.reason ? <p className="text-xs text-muted-foreground">{a.reason}</p> : null}
      {a.enabled && a.needs === "patchKey" ? (
        <input className="field font-mono" placeholder="patch key K (0x, 32 bytes, from your provider journal)" value={patchKey} onChange={(e) => setPatchKey(e.target.value.trim())} />
      ) : null}
      {a.enabled && a.needs === "testsSecret" ? (
        <label className="text-xs text-muted-foreground">
          Hidden tests secret file (stays in this browser)
          <input type="file" accept="application/json" className="mt-1 block text-xs" onChange={async (e) => setSecretText(await e.target.files?.[0]?.text())} />
        </label>
      ) : null}
      {!local && !wgate.ok ? <p className="text-xs text-muted-foreground">{wgate.reason}</p> : null}
      {!local && wgate.ok && !account ? <p className="text-xs text-muted-foreground">Connect a wallet to send.</p> : null}
      {status ? <p className="text-xs text-muted-foreground">{status}</p> : null}
      {err ? <p className="text-xs text-destructive">{err}</p> : null}
    </li>
  );
}

export function ActionList({ actions, job, onLocal }) {
  if (!actions.length) return <p className="text-sm text-muted-foreground">No action is open on this job right now.</p>;
  return (
    <ul>
      {actions.map((a) => (
        <ActionRow key={a.key} a={a} job={job} onLocal={onLocal} />
      ))}
    </ul>
  );
}
