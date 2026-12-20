// #/settings Network profile, replaceable RPC endpoints and IPFS gateways, the
// Kubo RPC URL for pinning, and an imported deployment. Stored in localStorage,
// or in page memory only on a shared gateway origin.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
import { useState } from "react";
import { useApp } from "../app.jsx";
import { checkEndpoint, checkKuboApi, readGate, writeGate } from "../lib/network.mjs";
import { DEFAULT_SETTINGS, importDeployment, setOverride, urlList } from "../lib/settings.mjs";
import { clearCache } from "../lib/cache.mjs";
import { Button } from "../ui/Button.jsx";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/Card.jsx";
import { JsonViewer } from "../ui/JsonViewer.jsx";

export function Settings() {
  const { file, profile, settings, setSettings, refresh, sharedOrigin } = useApp();
  const o = settings.overrides?.[profile?.name] ?? {};
  const [rpc, setRpc] = useState(o.rpc ?? "");
  const [backups, setBackups] = useState((o.rpcBackups ?? []).join("\n"));
  const [gateways, setGateways] = useState((o.ipfsGateways ?? []).join("\n"));
  const [kubo, setKubo] = useState(o.kuboApi ?? "");
  const [dep, setDep] = useState("");
  const [msg, setMsg] = useState("");
  if (!file || !profile) return <p className="text-sm text-muted-foreground">Loading network.json</p>;

  const bad = [
    ...[rpc, ...urlList(backups), ...urlList(gateways)].filter(Boolean).map((u) => [u, checkEndpoint(u)]),
    ...(kubo.trim() ? [[kubo, checkKuboApi(kubo)]] : []),
  ].filter(([, r]) => !r.ok);
  function save() {
    setSettings(setOverride(settings, profile.name, { rpc: rpc.trim(), rpcBackups: urlList(backups), ipfsGateways: urlList(gateways), kuboApi: kubo.trim() }));
    setMsg(sharedOrigin ? "Saved for this page only: this is a shared gateway origin, so nothing is stored." : "Saved in this browser.");
  }
  function doImport() {
    try {
      setSettings(importDeployment(settings, dep));
      setMsg("Deployment imported.");
    } catch (e) {
      setMsg(String(e.message ?? e));
    }
  }

  return (
    <section className="grid max-w-3xl gap-6">
      <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
      <Card>
        <CardHeader><CardTitle>Network profile</CardTitle></CardHeader>
        <CardContent className="grid gap-3 text-sm">
          <select className="field" value={profile.name} onChange={(e) => setSettings({ ...settings, profile: e.target.value })}>
            {Object.entries(file.profiles).map(([k, p]) => (
              <option key={k} value={k}>{p.label ?? k} (chain {p.chainId}{p.deployed ? "" : ", not deployed"})</option>
            ))}
          </select>
          <p className="text-xs text-muted-foreground">Reads: {readGate(profile).ok ? "on" : readGate(profile).reason}. Writes: {writeGate(profile).ok ? "on" : writeGate(profile).reason}.</p>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Endpoints for {profile.label ?? profile.name}</CardTitle>
          <p className="text-xs text-muted-foreground">
            Replace any endpoint with your own. RPCs are only used after they prove they serve the pinned deployment (chain id, deployment block
            hash, code hashes). HTTPS only, or plain HTTP on a loopback address. Empty fields use network.json.
          </p>
        </CardHeader>
        <CardContent className="grid gap-3 text-sm">
          <label><span className="label">RPC (network.json: {profile.rpc})</span><input className="field font-mono" value={rpc} onChange={(e) => setRpc(e.target.value)} /></label>
          <label><span className="label">Backup RPCs (one per line)</span><textarea className="field font-mono" rows={2} value={backups} onChange={(e) => setBackups(e.target.value)} /></label>
          <label><span className="label">IPFS gateways, path style (one per line)</span><textarea className="field font-mono" rows={2} value={gateways} onChange={(e) => setGateways(e.target.value)} /></label>
          <label>
            <span className="label">Kubo RPC base URL for pinning (path must end in api/v0; optional)</span>
            <input className="field font-mono" value={kubo} onChange={(e) => setKubo(e.target.value)} />
          </label>
          {bad.length ? <ul className="text-xs text-destructive">{bad.map(([u, r]) => <li key={u}>{u}: {r.reason}</li>)}</ul> : null}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={bad.length > 0} onClick={save}>Save</Button>
            <Button size="sm" variant="outline" onClick={() => { setSettings({ ...DEFAULT_SETTINGS }); setMsg("Reset to network.json."); }}>Reset all</Button>
            <Button size="sm" variant="outline" onClick={async () => { await clearCache(); setMsg("Event cache cleared."); refresh(); }}>Clear event cache</Button>
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Import a deployment</CardTitle>
          <p className="text-xs text-muted-foreground">Paste protocol/deployments/31337.json (deploy.mjs output) to point the anvil profile at a fresh local deployment.</p>
        </CardHeader>
        <CardContent className="grid gap-3">
          <textarea className="field font-mono" rows={4} value={dep} onChange={(e) => setDep(e.target.value)} />
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={!dep.trim()} onClick={doImport}>Import</Button>
            {settings.deployment ? <Button size="sm" variant="outline" onClick={() => setSettings({ ...settings, deployment: null })}>Forget imported deployment</Button> : null}
          </div>
        </CardContent>
      </Card>
      {msg ? <p className="text-sm text-muted-foreground">{msg}</p> : null}
      <JsonViewer data={profile} title="effective profile" />
    </section>
  );
}
