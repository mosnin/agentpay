// #/post Terms builder: validates with sdk/terms, shows the canonical JSON and
// termsHash, pins through a Kubo URL or lets the buyer pin it themselves, then
// sends postJob with the exact value. UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
import { useEffect, useMemo, useState } from "react";
import { useApp } from "../app.jsx";
import { href } from "../router.mjs";
import { postJobValue, termsBytes, termsHash, toJobParams, TERMS_KIND, TERMS_VERSION, validateTerms } from "../../../sdk/terms.mjs";
import { rawCid } from "../../../sdk/cid.mjs";
import { fmtAmount, parseAmount } from "../lib/format.mjs";
import { checkBundle, prepareHidden, secretFile } from "../lib/hidden.mjs";
import { download, kuboPut } from "../lib/ipfs.mjs";
import { errorText } from "../lib/wallet.mjs";
import { ZERO_ADDRESS } from "../lib/network.mjs";
import { Button } from "../ui/Button.jsx";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/Card.jsx";
import { Hash } from "../ui/CopyButton.jsx";
import { JsonViewer } from "../ui/JsonViewer.jsx";

const lines = (t) => String(t ?? "").split("\n").map((x) => x.trim()).filter(Boolean);
const argv = (t) => String(t ?? "").trim().split(/\s+/).filter(Boolean);

const INITIAL = {
  repoUrl: "",
  commit: "",
  setup: "npm ci",
  testArgv: "node --test --test-reporter=tap",
  required: "",
  protectedGlobs: "test/**\npackage.json",
  timeoutSec: "60",
  maxPatchBytes: "200000",
  image: "",
  reward: "0.1",
  fee: "0.001",
  claimBond: "0.001",
  appealBond: "0.001",
  testsBond: "0",
  commitW: "600",
  revealW: "600",
  challengeW: "3600",
  claimW: "3600",
  deadlineHours: "72",
  controller: "",
  refundTo: "",
};

function Field({ label, children, hint }) {
  return (
    <label className="block">
      <span className="label">{label}</span>
      {children}
      {hint ? <span className="mt-1 block text-[11px] text-muted-foreground">{hint}</span> : null}
    </label>
  );
}

export function PostJob() {
  const { profile, data, account, write, wgate } = useApp();
  const [f, setF] = useState(INITIAL);
  const [hidden, setHidden] = useState(null);
  const [cidInput, setCidInput] = useState("");
  const [pinned, setPinned] = useState("");
  const [status, setStatus] = useState("");
  const [err, setErr] = useState("");
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const now = data.head?.timestamp ?? Math.floor(Date.now() / 1000);
  const dec = profile?.asset?.decimals ?? 18;
  // The deadline is absolute once computed, so the terms (and their CID) do not
  // change every time a new block arrives.
  const [deadlineAt, setDeadlineAt] = useState(0);
  useEffect(() => {
    if (!deadlineAt && data.head) setDeadlineAt(data.head.timestamp + Math.round(Number(f.deadlineHours) * 3600));
  }, [data.head, deadlineAt, f.deadlineHours]);
  const onHours = (e) => {
    setF({ ...f, deadlineHours: e.target.value });
    setDeadlineAt(Number(now) + Math.round(Number(e.target.value) * 3600));
  };

  const built = useMemo(() => {
    if (!profile) return { errors: ["network.json not loaded"] };
    try {
      const amt = (x) => parseAmount(x || "0", dec).toString();
      const t = {
        version: TERMS_VERSION,
        kind: TERMS_KIND,
        chainId: Number(profile.chainId),
        escrow: profile.contracts.escrow || "",
        asset: profile.asset?.address ?? ZERO_ADDRESS,
        repo: { url: f.repoUrl.trim(), commit: f.commit.trim().toLowerCase() },
        setup: lines(f.setup).map(argv),
        test: { argv: argv(f.testArgv), requiredTests: lines(f.required) },
        protectedGlobs: lines(f.protectedGlobs),
        timeoutSec: Number(f.timeoutSec),
        runs: 3,
        maxPatchBytes: Number(f.maxPatchBytes),
        reward: amt(f.reward),
        verifierFee: amt(f.fee),
        claimBond: amt(f.claimBond),
        appealBond: amt(f.appealBond),
        testsBond: hidden ? amt(f.testsBond) : "0",
        deadline: deadlineAt || Number(now) + Math.round(Number(f.deadlineHours) * 3600),
        windows: { commit: Number(f.commitW), reveal: Number(f.revealW), challenge: Number(f.challengeW), claim: Number(f.claimW) },
      };
      if (f.image.trim()) t.image = { digest: f.image.trim() };
      if (hidden) t.hiddenTests = { hash: hidden.hiddenTestsHash };
      const v = validateTerms(t, { now });
      if (!v.valid) return { terms: t, errors: v.errors };
      const bytes = termsBytes(t);
      return { terms: t, errors: [], bytes, hash: termsHash(t), cid: rawCid(bytes), value: postJobValue(t) };
    } catch (e) {
      return { errors: [String(e.message ?? e)] };
    }
  }, [f, hidden, profile, dec, now, deadlineAt]);

  async function onHiddenFile(e) {
    const file = e.target.files?.[0];
    if (!file) return setHidden(null);
    const bytes = new Uint8Array(await file.arrayBuffer());
    try {
      checkBundle(bytes);
    } catch (x) {
      setHidden(null);
      e.target.value = "";
      return setErr(`${x.message}. Build one with \`node protocol/cli/passpay.mjs bundle-hidden <dir> --out bundle.json\`.`);
    }
    setErr("");
    setHidden({ name: file.name, ...prepareHidden(bytes) });
    if (f.testsBond === "0") setF((x) => ({ ...x, testsBond: x.fee }));
  }

  async function pinKubo() {
    setErr("");
    try {
      setStatus("Pinning the terms on your Kubo node");
      setPinned(await kuboPut(profile.kuboApi, built.bytes));
      if (hidden) {
        setStatus("Pinning the encrypted hidden bundle");
        await kuboPut(profile.kuboApi, hidden.ciphertext);
      }
      setStatus("Pinned");
    } catch (e) {
      setErr(errorText(e));
    }
  }

  function useManualCid() {
    setErr("");
    if (cidInput.trim() !== built.cid) return setErr(`That CID is not the CID of these exact bytes. Expected ${built.cid}.`);
    setPinned(built.cid);
  }

  async function post() {
    setErr("");
    try {
      const params = toJobParams(built.terms, { controller: f.controller.trim() || account, refundTo: f.refundTo.trim() || undefined, termsCID: pinned });
      await write({ role: "escrow", fn: "postJob", args: [params], value: built.value, approve: built.value, onStatus: setStatus });
      setStatus("Posted. The job appears in the feed once the next scan sees JobPosted.");
    } catch (e) {
      setErr(errorText(e));
    }
  }

  const ready = built.errors?.length === 0;
  return (
    <section className="grid gap-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Post a bounty</h1>
        <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
          Tests are the contract. A pass means the required tests pass 3 times with the patch applied, nothing about code quality. The baseline
          round must see the tests FAIL before anyone can submit. UNAUDITED, TESTNET ONLY.
        </p>
      </div>
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader><CardTitle>Terms</CardTitle></CardHeader>
          <CardContent className="grid gap-3">
            <Field label="Repository URL"><input className="field" value={f.repoUrl} onChange={set("repoUrl")} /></Field>
            <Field label="Commit (40 or 64 hex)"><input className="field font-mono" value={f.commit} onChange={set("commit")} /></Field>
            <Field label="Setup commands (one per line, split on spaces, no shell)"><textarea className="field font-mono" rows={2} value={f.setup} onChange={set("setup")} /></Field>
            <Field label="Test command (argv, split on spaces)"><input className="field font-mono" value={f.testArgv} onChange={set("testArgv")} /></Field>
            <Field label="Required test ids (one per line)"><textarea className="field font-mono" rows={3} value={f.required} onChange={set("required")} /></Field>
            <Field label="Protected globs (one per line)"><textarea className="field font-mono" rows={2} value={f.protectedGlobs} onChange={set("protectedGlobs")} /></Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Timeout (s)"><input className="field" value={f.timeoutSec} onChange={set("timeoutSec")} /></Field>
              <Field label="Max patch bytes"><input className="field" value={f.maxPatchBytes} onChange={set("maxPatchBytes")} /></Field>
            </div>
            <Field label="Image digest (optional, name@sha256:...)"><input className="field font-mono" value={f.image} onChange={set("image")} /></Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label={`Reward (${profile?.asset?.symbol ?? ""})`}><input className="field" value={f.reward} onChange={set("reward")} /></Field>
              <Field label="Verifier fee per seat"><input className="field" value={f.fee} onChange={set("fee")} /></Field>
              <Field label="Claim bond"><input className="field" value={f.claimBond} onChange={set("claimBond")} /></Field>
              <Field label="Appeal bond (at least the fee)"><input className="field" value={f.appealBond} onChange={set("appealBond")} /></Field>
            </div>
            <div className="grid grid-cols-4 gap-3">
              <Field label="Commit (s)"><input className="field" value={f.commitW} onChange={set("commitW")} /></Field>
              <Field label="Reveal (s)"><input className="field" value={f.revealW} onChange={set("revealW")} /></Field>
              <Field label="Challenge (s)"><input className="field" value={f.challengeW} onChange={set("challengeW")} /></Field>
              <Field label="Claim (s)"><input className="field" value={f.claimW} onChange={set("claimW")} /></Field>
            </div>
            <Field label="Deadline (hours from the latest block)"><input className="field" value={f.deadlineHours} onChange={onHours} /></Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Controller (default: you)"><input className="field font-mono" value={f.controller} onChange={set("controller")} /></Field>
              <Field label="Refunds to (default: controller)"><input className="field font-mono" value={f.refundTo} onChange={set("refundTo")} /></Field>
            </div>
            <Field
              label="Hidden tests bundle (optional)"
              hint="Committed as keccak256(abi.encode(salt, sha256(bundle))). Every drawn committee sees it, so leakage grows with each submission. You must reveal it within 3 days of completion, or of expiry or cancellation after any failed submission, or forfeit the tests bond. UNAUDITED v1 limit: hidden tests run in the same process as the patch; the runner freezes node:assert and node:test, but a hostile patch can still forge test output, so do not rely on hidden tests alone against an adversarial provider."
            >
              <input type="file" className="block text-xs" onChange={onHiddenFile} />
            </Field>
            {hidden ? (
              <div className="grid gap-2 rounded-lg border border-border/60 p-3 text-xs">
                <Field label="Tests bond"><input className="field" value={f.testsBond} onChange={set("testsBond")} /></Field>
                <span>hiddenTestsHash <Hash value={hidden.hiddenTestsHash} /></span>
                <span>encrypted bundle CID <Hash value={hidden.bundleCID} /></span>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" onClick={() => download("hidden-tests-secret.json", new TextEncoder().encode(JSON.stringify(secretFile(hidden, { file: hidden.name }), null, 2)), "application/json")}>
                    Download secret file (keep private)
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => download(`${hidden.bundleCID}.bin`, hidden.ciphertext)}>Download encrypted bundle</Button>
                </div>
              </div>
            ) : null}
          </CardContent>
        </Card>
        <div className="grid content-start gap-6">
          <Card>
            <CardHeader><CardTitle>Canonical terms</CardTitle></CardHeader>
            <CardContent className="grid gap-3 text-sm">
              {built.errors?.length ? (
                <ul className="list-disc pl-5 text-xs text-destructive">
                  {built.errors.map((e) => <li key={e}>{e}</li>)}
                </ul>
              ) : (
                <>
                  <span>termsHash <Hash value={built.hash} /></span>
                  <span>CID of these bytes <Hash value={built.cid} /></span>
                  <span className="tabular-nums">postJob value: {fmtAmount(built.value, profile.asset)} (reward + tests bond + 3 seat fees)</span>
                  <JsonViewer data={new TextDecoder().decode(built.bytes)} title="RFC 8785 JCS" />
                </>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle>Pin, then post</CardTitle></CardHeader>
            <CardContent className="grid gap-3 text-sm">
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" disabled={!ready || !profile?.kuboApi} onClick={pinKubo}>Pin on my Kubo node</Button>
                <Button size="sm" variant="outline" disabled={!ready} onClick={() => download("terms.json", built.bytes, "application/json")}>Download terms JSON</Button>
              </div>
              {!profile?.kuboApi ? (
                <p className="text-xs text-muted-foreground">No Kubo RPC URL set. Add one in <a className="underline" href={href("settings")}>Settings</a>, or download the terms, pin them yourself and paste the CID.</p>
              ) : null}
              <div className="flex gap-2">
                <input className="field font-mono" placeholder="CID you pinned" value={cidInput} onChange={(e) => setCidInput(e.target.value)} />
                <Button size="sm" variant="outline" disabled={!ready} onClick={useManualCid}>Use</Button>
              </div>
              {pinned ? <span className="text-xs">termsCID <Hash value={pinned} /></span> : null}
              {wgate.ok ? (
                <Button disabled={!ready || !pinned || !account} onClick={post}>Post bounty</Button>
              ) : (
                <p className="text-xs text-muted-foreground">{wgate.reason}</p>
              )}
              {status ? <p className="text-xs text-muted-foreground">{status}</p> : null}
              {err ? <p className="text-xs text-destructive">{err}</p> : null}
            </CardContent>
          </Card>
        </div>
      </div>
    </section>
  );
}
