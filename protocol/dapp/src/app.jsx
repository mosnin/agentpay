// App shell: network profile, read client, event state, wallet, routing.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { href, parseHash } from "./router.mjs";
import { effectiveProfile, parseNetworkFile, readGate, writeGate } from "./lib/network.mjs";
import { isSharedOrigin, loadSettings, saveSettings, settingsStorage } from "./lib/settings.mjs";
import { setCachePersistence } from "./lib/cache.mjs";
import { loadState, readClient } from "./lib/data.mjs";
import { ROLE_ABI } from "./lib/abis.mjs";
import { connect as connectWallet, ensureAllowance, errorText, injected, sendWrite, valueFor, walletOriginCheck } from "./lib/wallet.mjs";
import { short } from "./lib/format.mjs";
import { UnauditedBanner } from "./ui/UnauditedBanner.jsx";
import { Button } from "./ui/Button.jsx";
import { cn } from "./ui/cn.mjs";
import { Jobs } from "./pages/Jobs.jsx";
import { PostJob } from "./pages/PostJob.jsx";
import { Job } from "./pages/Job.jsx";
import { Agent } from "./pages/Agent.jsx";
import { Verifiers } from "./pages/Verifiers.jsx";
import { Withdraw } from "./pages/Withdraw.jsx";
import { Settings } from "./pages/Settings.jsx";

// On a shared gateway origin other pages can write this origin's storage, so
// settings and the event cache live in page memory only (rescans every load).
const SHARED_ORIGIN = isSharedOrigin(window.location);
setCachePersistence(!SHARED_ORIGIN);
const STORAGE = settingsStorage(window.location, window.localStorage);

const AppCtx = createContext(null);
export const useApp = () => useContext(AppCtx);

function useRoute() {
  const [route, setRoute] = useState(() => parseHash(window.location.hash));
  useEffect(() => {
    const on = () => setRoute(parseHash(window.location.hash));
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return route;
}

const NAV = [
  ["jobs", "Jobs"],
  ["post", "Post bounty"],
  ["verifiers", "Verifiers"],
  ["withdraw", "Withdraw"],
  ["settings", "Settings"],
];

export function App() {
  const route = useRoute();
  const [file, setFile] = useState(null);
  const [fileError, setFileError] = useState("");
  const [settings, setSettingsState] = useState(() => loadSettings(STORAGE));
  const [data, setData] = useState({ state: null, head: null, error: "", loading: false, progress: "" });
  const [account, setAccount] = useState("");
  const [walletError, setWalletError] = useState("");
  const busy = useRef(false);

  useEffect(() => {
    fetch("./network.json", { credentials: "omit", cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`network.json: HTTP ${r.status}`))))
      .then((j) => setFile(parseNetworkFile(j)))
      .catch((e) => setFileError(String(e.message ?? e)));
  }, []);

  const setSettings = useCallback((s) => {
    setSettingsState(s);
    saveSettings(STORAGE, s);
  }, []);

  const profile = useMemo(() => (file ? effectiveProfile(file, settings) : null), [file, settings]);
  const rgate = profile ? readGate(profile) : { ok: false, reason: fileError || "loading network.json" };
  const wgate = profile ? writeGate(profile) : rgate;
  const client = useMemo(() => (profile && readGate(profile).ok ? readClient(profile) : null), [profile]);

  const refresh = useCallback(async () => {
    if (!client || busy.current) return;
    busy.current = true;
    setData((d) => ({ ...d, loading: true }));
    try {
      const r = await loadState(profile, client, { onProgress: (p) => setData((d) => ({ ...d, progress: p })) });
      setData({ ...r, error: "", loading: false, progress: "" });
    } catch (e) {
      setData((d) => ({ ...d, error: errorText(e), loading: false }));
    } finally {
      busy.current = false;
    }
  }, [client, profile]);

  useEffect(() => {
    setData({ state: null, head: null, error: "", loading: false, progress: "" });
    if (!client) return undefined;
    refresh();
    const t = setInterval(refresh, 6000);
    return () => clearInterval(t);
  }, [client, refresh]);

  useEffect(() => {
    const eth = injected();
    if (!eth?.on) return undefined;
    const on = (accs) => setAccount(accs?.[0] ?? "");
    eth.on("accountsChanged", on);
    return () => eth.removeListener?.("accountsChanged", on);
  }, []);

  const connect = useCallback(async () => {
    setWalletError("");
    const o = walletOriginCheck();
    if (!o.ok) {
      if (o.switchTo) {
        window.location.assign(o.switchTo);
        return;
      }
      setWalletError(o.reason);
      return;
    }
    try {
      setAccount(await connectWallet());
    } catch (e) {
      setWalletError(errorText(e));
    }
  }, []);

  /** Send one write to a protocol contract, approving ERC-20 first when needed. */
  const write = useCallback(
    async ({ role, fn, args = [], value = 0n, approve = 0n, onStatus }) => {
      if (!wgate.ok) throw new Error(wgate.reason);
      if (!account) throw new Error("Connect a wallet first");
      const address = profile.contracts[role];
      if (approve) await ensureAllowance({ profile, publicClient: client, account, spender: address, amount: approve, onStatus });
      const receipt = await sendWrite({
        profile, publicClient: client, account, address, abi: ROLE_ABI[role], functionName: fn, args,
        value: valueFor(profile, value), onStatus,
      });
      refresh();
      return receipt;
    },
    [account, client, profile, refresh, wgate.ok, wgate.reason],
  );

  const read = useCallback(
    (role, fn, args = []) => client.readContract({ address: profile.contracts[role], abi: ROLE_ABI[role], functionName: fn, args }),
    [client, profile],
  );

  const ctx = { route, file, profile, settings, setSettings, sharedOrigin: SHARED_ORIGIN, rgate, wgate, client, data, refresh, account, connect, write, read };
  const page = (() => {
    switch (route.name) {
      case "jobs":
        return <Jobs />;
      case "post":
        return <PostJob />;
      case "job":
        return <Job id={route.params.id} />;
      case "agent":
        return <Agent address={route.params.address} />;
      case "verifiers":
        return <Verifiers />;
      case "withdraw":
        return <Withdraw />;
      case "settings":
        return <Settings />;
      default:
        return <p className="text-sm text-muted-foreground">No such page. <a className="underline" href={href("jobs")}>Back to jobs</a>.</p>;
    }
  })();

  return (
    <AppCtx.Provider value={ctx}>
      <UnauditedBanner profile={profile} />
      <header className="glass-strong sticky top-0 z-10 border-x-0 border-t-0">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-4 px-4 py-3">
          <a href={href("jobs")} className="text-sm font-semibold tracking-tight">
            Bids <span className="text-muted-foreground">Pay-on-Pass</span>
          </a>
          <nav className="flex flex-wrap gap-1 text-sm">
            {NAV.map(([name, label]) => (
              <a
                key={name}
                href={href(name)}
                className={cn(
                  "rounded-full px-3 py-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
                  route.name === name && "bg-accent text-foreground",
                )}
              >
                {label}
              </a>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-3 text-xs text-muted-foreground">
            {profile ? (
              <span className="tabular-nums">
                {profile.label ?? profile.name} · chain {profile.chainId}
                {data.head ? ` · block ${data.head.number}` : ""}
              </span>
            ) : null}
            {account ? (
              <a href={href("agent", { address: account })} className="hash">{short(account)}</a>
            ) : (
              <Button size="sm" variant="outline" onClick={connect}>Connect wallet</Button>
            )}
          </div>
        </div>
        {walletError ? <p className="mx-auto max-w-6xl px-4 pb-2 text-xs text-destructive">{walletError}</p> : null}
      </header>
      <main className="mx-auto max-w-6xl px-4 py-8">
        {!rgate.ok && route.name !== "settings" ? (
          <p className="mb-6 rounded-lg border border-border/60 bg-muted/30 p-4 text-sm text-muted-foreground">
            Reads are off: {rgate.reason}. Run <code className="hash">node protocol/scripts/deploy.mjs</code> against a local anvil and
            rebuild, or import the deployment JSON in <a className="underline" href={href("settings")}>Settings</a>.
          </p>
        ) : null}
        {data.error ? <p className="mb-6 rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">{data.error}</p> : null}
        {page}
      </main>
      <footer className="mx-auto max-w-6xl px-4 pb-10 text-xs text-muted-foreground">
        Static build, no servers. Reads go only to the RPC endpoints and IPFS gateways in network.json or in your Settings. UNAUDITED.
      </footer>
    </AppCtx.Provider>
  );
}
