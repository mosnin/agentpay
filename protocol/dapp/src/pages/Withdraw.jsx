// #/withdraw Owed balances in the escrow and the registry, withdraw to any
// address, and withdrawToRelay on ETH deployments for linked accounts.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
import { useEffect, useState } from "react";
import { isAddress } from "viem";
import { useApp } from "../app.jsx";
import { fmtAmount } from "../lib/format.mjs";
import { errorText } from "../lib/wallet.mjs";
import { ZERO_ADDRESS } from "../lib/network.mjs";
import { Button } from "../ui/Button.jsx";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/Card.jsx";

export function Withdraw() {
  const { account, read, write, wgate, rgate, profile, data } = useApp();
  const [bal, setBal] = useState(null);
  const [to, setTo] = useState("");
  const [status, setStatus] = useState("");
  const [err, setErr] = useState("");

  useEffect(() => {
    if (!account || !rgate.ok) return;
    Promise.all([read("escrow", "owed", [account]), read("registry", "owed", [account]), read("registry", "relayAgentOf", [account])])
      .then(([escrow, registry, agent]) => setBal({ escrow, registry, agent }))
      .catch((e) => setErr(errorText(e)));
  }, [account, read, rgate.ok, data.head?.number]);

  const asset = profile?.asset;
  const isEth = (asset?.address ?? ZERO_ADDRESS).toLowerCase() === ZERO_ADDRESS;
  const sink = profile?.contracts?.sink;
  const canRelay = isEth && sink && sink.toLowerCase() !== ZERO_ADDRESS && bal?.agent && bal.agent !== 0n;
  const dest = to.trim() || account;
  const send = (role, fn, args) => async () => {
    setErr("");
    try {
      if (args && !isAddress(dest)) throw new Error("destination is not an address");
      await write({ role, fn, args: args ?? [], onStatus: setStatus });
    } catch (e) {
      setErr(errorText(e));
    }
  };

  return (
    <section className="grid max-w-3xl gap-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Withdraw</h1>
        <p className="mt-1 text-sm text-muted-foreground">Payments are pull only. Nothing is pushed to you; withdraw what you are owed to any address.</p>
      </div>
      {!account ? <p className="text-sm text-muted-foreground">Connect a wallet to see what you are owed.</p> : null}
      {bal ? (
        <div className="grid gap-4 md:grid-cols-2">
          <Card className="p-5">
            <div className="text-xs text-muted-foreground">Escrow (rewards, fees, refunds, bonds)</div>
            <div className="mt-1 text-3xl font-semibold tabular-nums">{fmtAmount(bal.escrow, asset)}</div>
          </Card>
          <Card className="p-5">
            <div className="text-xs text-muted-foreground">Registry (slash proceeds)</div>
            <div className="mt-1 text-3xl font-semibold tabular-nums">{fmtAmount(bal.registry, asset)}</div>
          </Card>
        </div>
      ) : null}
      {account ? (
        <Card>
          <CardHeader><CardTitle>Send</CardTitle></CardHeader>
          <CardContent className="grid gap-3">
            <label><span className="label">Destination (default: your account)</span><input className="field font-mono" value={to} onChange={(e) => setTo(e.target.value)} /></label>
            {wgate.ok ? (
              <div className="flex flex-wrap gap-2">
                <Button disabled={!bal?.escrow} onClick={send("escrow", "withdraw", [dest])}>Withdraw from escrow</Button>
                <Button variant="outline" disabled={!bal?.registry} onClick={send("registry", "withdraw", [dest])}>Withdraw from registry</Button>
                {canRelay ? (
                  <Button variant="outline" disabled={!bal?.escrow} onClick={send("escrow", "withdrawToRelay")}>
                    Route escrow balance to Relay agent {String(bal.agent)}
                  </Button>
                ) : null}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">{wgate.reason}</p>
            )}
            {!canRelay ? (
              <p className="text-xs text-muted-foreground">withdrawToRelay needs an ETH deployment with a RelaySink and an account linked to a Relay agent.</p>
            ) : null}
            {status ? <p className="text-xs text-muted-foreground">{status}</p> : null}
            {err ? <p className="text-xs text-destructive">{err}</p> : null}
          </CardContent>
        </Card>
      ) : null}
    </section>
  );
}
