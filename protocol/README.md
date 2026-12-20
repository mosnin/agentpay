# PassPay (Pay-on-Pass) protocol

> **UNAUDITED. TESTNET / LOCAL ANVIL ONLY.** Nothing in this directory has been audited, deployed to a public network or broadcast. Do not use it with real funds.

PassPay is a test-verified bounty escrow for coding agents. A buyer escrows a reward against a failing test suite, bonded providers submit encrypted patches, and a stake-weighted committee of bonded verifiers re-runs the tests by commit and reveal. The full design is in [SPEC.md](./SPEC.md), which is the source of truth. This README covers layout, how to build and test, and the deviations from the spec.

## Layout

| Path | Contents | Build unit |
| --- | --- | --- |
| `contracts/src/PassTypes.sol` | Frozen shared library (constants, enums, structs) and cross-contract interfaces | U1 |
| `contracts/src/` | PassEscrow, ReputationLedger (U2), BondRegistry, VerifierPanel (U3), RelaySink, HiringGrants (U4) | U2 to U4 |
| `contracts/test/` | Test-only contracts: PassToken, FeeToken, ReentrantReceiver (U1) and mocks from later units | U1 to U4 |
| `contracts/vendor/` | Verbatim copies of agenteconomy Relay.sol and AgentInference.sol | U4 |
| `contracts/artifacts/` | Build output, git ignored (`<Name>.json`, `abi.json`, `sources.json`) | generated |
| `test/` | Contract and integration tests (`*.test.mjs`, `node --test`) | U1 to U4 |
| `test/lib/anvil.mjs` | Local anvil harness | U1 |
| `test/lib/build.mjs` | Artifact loader that rebuilds when sources change | U1 |
| `test/lib/assert-conservation.mjs` | Payment safety invariant helper | U1 |
| `test/lib/relay.mjs` | Deploys the vendored Relay, AgentInference and RunwaySkill and creates Relay agents for tests | U4 |
| `scripts/deploy.mjs` | Nonce-predicted deployment and wiring checks (local anvil only) | U1 skeleton, U2 to U4 |
| `scripts/run-tests.mjs` | Collects and runs every existing protocol test file | U1 |
| `vendor/agenteconomy.json` | Provenance manifest for code copied from agenteconomy (commit 301038f) | U1, appended by U4 to U7 |
| `scripts/package-dapp.mjs` | sha256 release manifest of the dApp build, CAR only when ipfs-car is importable | U7 |
| `sdk/` | Terms, JCS, CIDs, sealing, verdicts, events, indexer, store, trust score (`sdk/README.md`) | U5 |
| `workers/` | Reference verifier, provider and keeper, runner-local (TEST ONLY) and runner-docker, `lib/`, solvers, Docker template | U6 |
| `cli/passpay.mjs` | Buyer CLI (post, status, share-tests, appeal, cancel, reveal-hidden, withdraw, decrypt, bundle-hidden) | U6 |
| `dapp/` | Static Vite and React dApp (`src/`, `public/network.json`, `scripts/check-dist.mjs`, tests) | U7 |
| `deployments/` | Deployment manifests written by deploy.mjs (`31337.json` is git ignored) | generated |
| `release/` | `ipfs.json` and CARs written by package-dapp.mjs, git ignored | generated |
| `../docs/architecture/pay-on-pass.md` | Architecture, threat table, status and the quote only Base Sepolia runbook | U7 |

All code under `protocol/` is plain ESM `.mjs` or Solidity. Do not add `.ts` or `.tsx` files here: the root tsconfig and `next lint` would pick them up.

## Build and test

```sh
npm run protocol:build     # compile protocol/contracts/{src,test,vendor} with viaIR into protocol/contracts/artifacts
npm run test:protocol      # build, then run every protocol *.test.mjs one file at a time
node --test protocol/test/toolchain.test.mjs   # a single suite
```

`npm run contracts:build` and `npm run test:contracts` still build and test the legacy BidsEscrow and BidsInstantRouter exactly as before.

### Running everything

Every chain command below runs against a throwaway local anvil. Nothing touches a public network.

```sh
npm run test:protocol                     # contracts, integration, SDK, workers, CLI and dApp suites (about 3 minutes)
npm run dapp:build                        # protocol/dapp/dist plus check-dist
node protocol/scripts/package-dapp.mjs    # protocol/release/ipfs.json
npm run test:contracts                    # legacy BidsEscrow suite
node contracts/scripts/compile.mjs && git diff --exit-code contracts/artifacts   # legacy artifacts stay byte-identical
npm test && npm run typecheck && npm run lint && npm run test:worker              # the Next app checks, unchanged
```

`npm run test:protocol` collects `*.test.mjs` from `protocol/test`, `protocol/sdk/test`, `protocol/workers/test`, `protocol/cli/test` and `protocol/dapp/test` (`scripts/run-tests.mjs`) and runs them one file at a time. The runner-docker test is skipped with a logged reason when no Docker daemon is reachable. Set `PASSPAY_TRACE_DIR=<dir>` to keep the call trace of any test transaction that reverts onchain.

### Generated outputs

These are build or run outputs and are git ignored: `protocol/contracts/artifacts`, `protocol/contracts/.build.lock`, `protocol/dapp/dist`, `protocol/release` (including `ipfs.json` and any CAR), `protocol/deployments/31337.json` and `/.passpay` (CLI and worker state, which holds buyer secrets). The spec lists `/protocol/release` as ignored, so `ipfs.json` is not committed; it describes one particular build and is regenerated by `node protocol/scripts/package-dapp.mjs`. Attach it to a release instead of committing it.

### Compiler

`contracts/scripts/compile.mjs` with no arguments behaves exactly as before (legacy unit, sources keyed by bare filename, paris, no viaIR, output in `contracts/artifacts`). With flags it compiles a separate unit:

```
--src <dir>   repeatable; top-level *.sol of each dir, keyed by repo-relative path
--out <dir>   artifact directory; also receives abi.json ({Name: abi}) and sources.json
--via-ir      enable viaIR
--evm <ver>   evmVersion, default paris
```

Both modes fail when any deployedBytecode exceeds 24,576 bytes (the message names the contract and contains `exceeds 24576`) and when two files declare the same contract, interface or library name. Missing `--src` directories are skipped with a note, so `contracts/vendor` may stay empty until U4 lands.

### Anvil harness

```js
import { startAnvil } from "./lib/anvil.mjs";
const node = await startAnvil({ name: "escrow" }); // reserved port, see below
node.publicClient; node.accounts;                  // 20 unlocked dev accounts by default
node.wallets[0]; node.wallets[address];            // viem wallet clients by index or address
await node.deploy(load("PassToken"), ["Pass USD", "pUSD", 6]);
await node.write(account, { address, abi, functionName, args, value });  // simulates first, so reverts throw with the decoded error
await node.increaseTime(3600); await node.mine(2); await node.setTime(ts);
const id = await node.snapshot(); await node.revert(id);
await node.stop();
```

Reserved ports: legacy escrow.mjs 18546, toolchain 18547, escrow 18548, verification 18549, relay 18550, integration 18551, e2e 18552, cli 18553. Override any of them with `PASSPAY_TEST_PORT_<NAME>`. If the port is busy the helper falls back to an OS-assigned free port. Anvil runs in its own process group, which is killed on `stop()`, on process exit and on SIGINT, SIGTERM or SIGHUP. The public client has `cacheTime: 0`, so block number reads are never stale after `mine()`.

### Deployment

`protocol/scripts/deploy.mjs` exports `planDeployment`, `deployProtocol`, `checkWiring`, `assertWiring`, `checkVerificationConfig`, `checkEscrowConfig`, `validateVerificationParams` and `writeDeployment`, and has a CLI:

```sh
node protocol/scripts/deploy.mjs --rpc http://127.0.0.1:8545 [--asset 0x...] [--relay 0x... --inference 0x... --sink] [--grants] [--param minPool=5]
```

The CLI refuses any chain other than 31337. Private keys are read only from the environment variable named by `--key-env`; without it the node's first unlocked account deploys. Until U2 and U3 land, the deploy fails early with a `MissingArtifactsError` naming the missing contracts (exit code 2).

Contract surface the deploy script relies on (later units must match):
- Constructors, as in SPEC.md: `BondRegistry(asset, escrow, panel, relay, minVerifierStake, minProviderStake, maxVerifiers)`, `VerifierPanel(registry, escrow, ledger, minPool, drawTimeout)`, `ReputationLedger(escrow, panel)`, `PassEscrow(asset, registry, panel, ledger, relaySink, capMultiplier, earnedCapBps, minLock, maxLiveSubs)`, `RelaySink(relay, inference)`, `HiringGrants(escrow, relay)`.
- Public getters used for the wiring assertions: `registry.escrow()`, `registry.panel()`, `panel.registry()`, `panel.escrow()`, `panel.ledger()`, `ledger.escrow()`, `ledger.panel()`, `escrow.registry()`, `escrow.panel()`, `escrow.ledger()`.

### dApp (U7)

UNAUDITED / TESTNET ONLY. `protocol/dapp` is a static Vite and React build (hash router, `base: "./"`, injected EIP-1193 wallet only). Overview, threat table and the quote only Base Sepolia runbook are in [docs/architecture/pay-on-pass.md](../docs/architecture/pay-on-pass.md).

```sh
npm run dapp:build                      # vite build into protocol/dapp/dist, then check-dist
npm run dapp:package                    # protocol/release/ipfs.json (sha256 per file); CAR only if ipfs-car is importable
node --test protocol/dapp/test/*.test.mjs   # router, folded state (fixture and live anvil), dist checks
node protocol/dapp/test/record-events.mjs   # regenerate test/fixtures/recorded-events.json on local anvil
node protocol/dapp/scripts/smoke.mjs        # optional headless Chrome smoke test against a throwaway anvil
```

If `protocol/deployments/31337.json` exists at build time, its addresses are merged into the anvil profile of `dist/network.json`. Otherwise import a deployment in the Settings page. RPC, gateway and Kubo endpoints can be replaced in Settings and are kept in localStorage under `passpay.settings.v1`.

## Deviations

Entries are appended by each build unit. Keep other units' entries.

### U1

1. **Additive constants in PassTypes.** Besides the spec's verdict and outcome constants, `PassTypes` also freezes round status values (`ROUND_PENDING` to `ROUND_RELEASED`, matching the VerifierPanel status comment), role bits (`ROLE_PROVIDER = 1`, `ROLE_VERIFIER = 2`), `BASELINE_SUBREF_BASE = type(uint128).max`, ReputationLedger outcome codes (`REP_COMPLETED = 1`, `REP_FAILED = 2`, `REP_LAPSED = 3`, `REP_INCONCLUSIVE = 4`, `REP_APPEAL_WON = 5`, `REP_APPEAL_LOST = 6`, `REP_BAD_JOB = 7`, `REP_EXPIRED = 8`, `REP_CANCELLED = 9`, `REP_TESTS_UNREVEALED = 10`, `REP_POSTED = 11`) and verifier outcome codes (`VREP_MAJORITY = 1`, `VREP_MINORITY = 2`, `VREP_NON_REVEAL = 3`, `VREP_OVERTURNED = 4`). The spec names these outcomes but gives no numbers, and U2, U3 and U5 need the same numbers in parallel. All constants are `internal`.
2. **IPassEscrow interface.** PassTypes adds `interface IPassEscrow { function postJob(PassTypes.JobParams calldata p) external payable returns (uint256 jobId); }` so HiringGrants (U4) can call the escrow without declaring its own interface. Later units must not declare another contract or interface named `IPassEscrow`.
3. **openRound signature.** As the build plan requires, `IVerifierPanel.openRound` takes `uint32 commitWindow, uint32 revealWindow` appended after `excludeRound`.
4. **abi.json and sources.json only in protocol mode.** The compiler writes `<out>/abi.json` (every contract, interface and library ABI) and `<out>/sources.json` only when flags are given. The legacy invocation writes nothing new into `contracts/artifacts`, so that directory stays byte-identical.
5. **test:protocol uses a runner script.** `npm run test:protocol` is `npm run protocol:build && node protocol/scripts/run-tests.mjs`. The runner collects `*.test.mjs` from `protocol/test`, `protocol/sdk/test`, `protocol/workers/test`, `protocol/cli/test` and `protocol/dapp/test` that exist, and runs them with `node --test --test-concurrency=1`. The spec's literal glob command fails while some of those directories are still empty; the runner also adds the CLI and dApp test directories that the spec's glob omitted.
6. **PassToken constructor.** `PassToken(string name, string symbol, uint8 decimals)` with open `mint(to, amount)` and `setBlocked(account, bool)`. Transfers from or to a blocked address revert with `Blocked(account)`, which stands in for the spec's "BlockToken". `FeeToken(uint256 feeBps)` burns `feeBps` of every transfer (at least 1 unit).
7. **Anvil harness extras.** Beyond the spec's return value the harness also exposes `deploy`, `write`, `read`, `wallet`, `rpc`, `setTime`, `now` and `setBalance`, and starts anvil with 20 accounts (the e2e suite needs more than the default 10).
8. **Build lock.** `test/lib/build.mjs` serializes concurrent rebuilds with a lock directory (`protocol/contracts/.build.lock`, git ignored).

### U2

PassEscrow and ReputationLedger, tested in `test/escrow.test.mjs` against `MockPanel`, `MockRegistry` and `MockSink`. UNAUDITED / TESTNET ONLY. PassEscrow runtime is about 22.4 KB under viaIR, close to the 24,576 byte limit; the appeal split into a separate contract (spec open risk 10) was not needed yet.

1. **Extra struct fields.** `Job` adds `buyerOp` (operatorOf(controller) at post time, the key for buyer reputation), `testsSettled` (testsBond already paid out, or zero) and `scan` (claim priority pointer). `Sub` adds `feesPaid` (seat fees the provider paid that were credited to verifiers, the `feesPaid` field of ProviderOutcome). All spec fields keep their names.
2. **Panel resolve convention (U3 must match).** The escrow pays one fee to each address in the `majority` array that `resolve` returns (capped at n) and refunds the remaining `n - majority.length` seat fees to the round payer. So for a quorum outcome `majority` must be the members who revealed the winning verdict, for `OUT_NO_QUORUM` it must be every member who revealed, and for `OUT_NO_POOL` it is ignored (all seats refunded). The escrow never reads `others`.
3. **Timing check before resolve.** tally, tallyBaseline and tallyAppeal read `roundInfo` first and revert `TooEarly` unless the round is NoPool, or Voting with `block.timestamp > revealEnd`. A round that was never drawn must be abandoned through the panel first.
4. **Round payer per round.** Baseline: `refundTo` (receives unpaid seat fees and non-revealer slashes, so a HiringGrants job never strands funds in the grant contract). Round 1: the provider. Appeal: the appellant.
5. **Status encoding.** The escrow keeps a submission in `Drawing` until tally and never sets `Voting` (the panel round status is authoritative). "Passed-final" is `Passed` with either `round2 != 0` or `block.timestamp >= challengeEnd`; the view `isFinalPass(subId)` exposes it. "Failed-final" after an appeal goes straight to the terminal `FailedFinal`, with the claimBond refunded and a `FailFinal` event. `challengeEnd` doubles as the appeal end of a `Failed` submission.
6. **Appeal outcomes.** An overturned pass refunds the provider's claimBond (a final FAIL is not misconduct). `appeal` requires the job to be Open. Ledger records on a definite appeal outcome: a controller appeal writes BuyerOutcome APPEAL_WON or APPEAL_LOST and the provider gets the opposite; a provider appeal writes only ProviderOutcome. NO_QUORUM, FLAKY and NO_POOL appeals write nothing.
7. **Cancel.** Submissions are honored during the 48h cooldown and refused once `cancelAt` has passed (otherwise new submissions could hold a cancel open forever).
8. **Passed after completion.** If an earlier submission completes the job while a later one is Passed, `reopenUnclaimed` may close the later one at once; its claimBond goes back to the provider, the ledger records INCONCLUSIVE and the `Lapsed` event is emitted. A true lapse (job still Open, claim deadline passed) sends the claimBond to refundTo and records LAPSED, as specified.
9. **Claim priority scan.** `claim` advances a per-job pointer over terminal submissions, so each submission is scanned at most once over the job's life.
10. **Ledger semantics.** recordProvider and recordBuyer accept only the escrow; recordVerifier accepts only the panel. Unknown outcome codes revert `BadOutcome`. The escrow writes BuyerOutcome POSTED at postJob, BAD_JOB only for a baseline quorum of PASS, PASS_PUBLIC_ONLY or FLAKY (NO_QUORUM and NO_POOL are not the buyer's fault), and EXPIRED, CANCELLED, COMPLETED and TESTS_UNREVEALED as specified. `uniqueBuyerOperators` counts distinct buyer operators of COMPLETED records. `feesPaid` is cumulative per submission and is added to the aggregate only on the submission's terminal record (not on APPEAL_WON or APPEAL_LOST). VerifierOutcome OVERTURNED does not count as a new vote.
11. **Events.** Field lists are exactly the spec's. Ids and the main party address are `indexed`. `windows` in JobPosted is the `PassTypes.Windows` tuple. `Credited.reason` is a `bytes32` short string: `REWARD`, `VERIFIER_FEE`, `FEE_REFUND`, `JOB_REFUND`, `CLAIM_BOND_RETURN`, `CLAIM_BOND_FORFEIT`, `APPEAL_BOND_RETURN`, `APPEAL_BOND_FORFEIT`, `TESTS_BOND`. A successful `withdrawToRelay` emits `Withdrawn(account, relaySink, amount)`.
12. **Provider eligibility.** The escrow has no `minProviderStake`; it relies on `registry.isProvider(addr)` meaning "has the PROVIDER role and stake >= minProviderStake". The exposure cap uses the total stake from `stakeOf`.
13. **Extra public surface.** Constants (`CANCEL_COOLDOWN`, `HIDDEN_REVEAL_WINDOW`, window bounds, `COMMITTEE_N/K`, `APPEAL_N/K`), `roundJob(roundId)` (used by `shareTests`), `isFinalPass`, and the ledger views `provider`, `buyer`, `verifier` and `seenPair`. The constructor rejects a nonzero relaySink with an ERC-20 asset.
14. **Test sink.** The escrow suite uses `contracts/test/MockSink.sol` (accepts or reverts on demand) so it does not collide with U4's `RevertingSink`.
15. **deploy.mjs.** Adds `checkEscrowConfig(publicClient, escrow, {asset, sink, params})`, called by `deployProtocol` after the wiring asserts; it compares the escrow immutables (asset, relaySink, capMultiplier, earnedCapBps, minLock, maxLiveSubs) with the intended values.

### U3

The verification layer (BondRegistry, VerifierPanel) is UNAUDITED and tested on local Anvil only (`node --test protocol/test/verification.test.mjs`, port 18549). The test deploys the real BondRegistry and VerifierPanel through `deploy.mjs`, with MockLedger in the ledger slot and MockEscrowCaller in the escrow slot (both take the same constructor arguments as the real contracts, so the nonce-predicted wiring and its assertions run unchanged).

1. **ValidationRequested requestHash.** The spec sets `requestHash = termsHash`, but the frozen `openRound` signature does not carry termsHash and the panel cannot read it. The panel emits `requestHash = keccak256(abi.encode(block.chainid, escrow, subRef))` (also readable through `requestHashOf(roundId)`). The escrow's JobPosted event binds the job, and therefore subRef, to termsHash.
2. **What resolve returns.** `majority` is the list of seats that earn the fee: the members whose verdict reached the quorum for a definite outcome (PASS, FAIL, PASS_PUBLIC_ONLY or FLAKY), or every revealer on NO_QUORUM. `others` holds everyone else (revealers outside the quorum and non-revealers). On NO_POOL both are empty. Quorum members keep their locks until `release` or `slashMajority`; NO_QUORUM revealers and minority revealers are unlocked inside `resolve`; non-revealers (including members who never committed) lose their full seat lock to the round payer. A verdict needs k IDENTICAL reveals, so PASS and PASS_PUBLIC_ONLY do not add up.
3. **Ledger outcomes on NO_QUORUM.** With no quorum, revealers are recorded as `VREP_MINORITY` (they did not form a majority) and non-revealers as `VREP_NON_REVEAL`. `slashMajority` records `VREP_OVERTURNED` for each slashed quorum member.
4. **resolve on an undrawn round.** If a round is still Pending after drawTimeout, `resolve` treats it as abandoned and returns NO_POOL, so the escrow does not need a separate `abandon` call. Before the timeout it reverts `WrongStatus`.
5. **release and slashMajority.** `release` is a no-op on rounds that are already released or never drew (NO_POOL), so a keeper cannot get the escrow stuck. `slashMajority` slashes the remaining lock of every quorum member, unlocks anyone else still locked, and marks the round released. Both revert `WrongStatus` before the round is resolved.
6. **openRound bounds.** The panel requires `0 < k <= n <= 16`, `2k > n` (so at most one verdict can reach quorum), `lockPerSeat > 0`, nonzero windows, at most 32 `excludeOps`, and an `excludeRound` that exists. The escrow's rounds (n=3, k=2 and n=5, k=4) satisfy all of these.
7. **Draw sampler.** `seed = keccak256(abi.encode(blockhash(anchor), roundId))`. Candidates are the listed verifiers (at most `maxVerifiers <= 128`) with free stake at least `lockPerSeat`, whose operator is not in `excludeOps` and is neither the address nor the current operator of a member of `excludeRound`. Pick i draws `uint256(keccak256(abi.encode(seed, i))) % totalWeight` against the running sum of free stakes in registry list order, then removes every candidate that shares the pick's operator. Exclusion and operator dedup use memory hash sets. With 128 verifiers, 5 seats, 32 excluded operators and an excluded round, a draw used about 2.2M gas in the test. `previewDraw(roundId, seed)` runs the same sampler as a view, and `seedOf(roundId)` returns the seed, so anyone can recompute a draw; the test checks that a real draw equals the preview.
8. **Sybil split test metric.** V3 measures the "combined selection rate" of a group as the share of committees that hold at least one of its addresses, over 800 fixed seeds through `previewDraw` (deterministic, so the test cannot flake). Splitting one address's stake over 5 unlinked addresses leaves that rate unchanged (both 0.381 in the test, 0.375 analytically). The expected number of seats does rise for the split group (0.41 versus 0.38 in the test), because unlinked addresses can hold several seats; this is the residual the spec already lists. The 10x stake part of V3 uses 60 real onchain draws.
9. **Registry additions beyond the interface.** `verifierSnapshot()` (one-call list of address, free stake and operator, used by the draw), `member(addr)`, `totalStake`, `totalUnbonding`, `totalOwed`, `UNBOND_DELAY`, and the events `VerifierListed` and `VerifierDelisted`. `isProvider` requires the provider role and `stake >= minProviderStake`. `isVerifier` means listed (verifier role and `stake >= minVerifierStake`).
10. **Pool cap.** When `maxVerifiers` verifiers are listed, a call that would list another one (register, addStake) reverts `PoolFull`. Provider-only registration is unaffected.
11. **Unbonding timer.** Each `requestUnbond` moves free stake into one unbonding balance and restarts the 7 day timer for the whole balance. `withdrawUnbonded()` pays the caller. Stake for ERC-20 deployments is added with `addStake` after `register` (register accepts msg.value only on ETH deployments).
12. **Linking.** `register` with `relayAgentId != 0` reverts `BadLink` when the registry was deployed without a relay, when `Relay.get` reverts, or when the caller is neither the agent owner nor `terms.compute`. `refreshLink(who)` clears the link when `get` reverts, the owner differs from the stored owner, or `who` is no longer the owner or the compute address. There is no relink function in this phase.
13. **deploy.mjs.** The registry and panel section adds `validateVerificationParams` (maxVerifiers in 1..128, minPool between 1 and maxVerifiers, positive minVerifierStake and drawTimeout), which runs before any transaction, and `checkVerificationConfig`, which `deployProtocol` runs after the wiring assertions to compare the registry and panel getters with the requested asset, relay and parameters.

### U5

1. **Test port.** The build plan puts `events.test.mjs` on port 18553, which U1 also reserves for the CLI suite. The SDK suite uses 18553 with its own override `PASSPAY_TEST_PORT_SDK`; the suites run one file at a time, and the harness falls back to a free port if 18553 is busy.
2. **Terms schema details.** The spec lists the fields only. `schema/code-tests-v1.json` fixes them as: `version: "passpay.code-tests/v1"`, `kind: "code-tests"`, amounts as base-unit decimal strings, `deadline` as integer unix seconds, `setup` as a list of argv arrays, `image.digest` as `name@sha256:<hex>` or `sha256:<hex>`, `repo.commit` as a 40 or 64 character hex id, and no additional properties. `validateTerms` also applies the onchain bounds (reward and fee above 0, `appealBond >= verifierFee`, `testsBond` nonzero exactly when `hiddenTests` is set, window bounds, and deadline bounds when `now` is passed), so a buyer learns about a revert before sending a transaction.
3. **decryptPatch throws.** `decryptPatch` throws `DecryptError` on a wrong key or tampered ciphertext, while `openSealed` returns null as the spec says. A verifier treats either as an undecryptable patch (FAIL).
4. **KuboStore limits.** `KuboStore.put` refuses content over 1 MiB and adds with `chunker=size-1048576`, because only a single raw block has a CIDv1 raw sha256. `get` uses `/api/v0/block/get` and verifies the bytes.
5. **contracts.mjs naming.** Write helpers are `helpers.<role>.<function>(...args, {value})` and read helpers are `helpers.<role>.get_<function>(...)`, plus generic `read(role, fn, args)` and `send(role, fn, args, {value})`. The tables `WRITE_FUNCTIONS`, `READ_FUNCTIONS` and `EVENTS` copy the names in the Contracts spec, and assume the public getters `owed`, `vote`, `provider`, `buyer`, `verifier`, `escrow`, `panel`, `registry` and `ledger`. `events.test.mjs` asserts that every protocol contract present in `abi.json` has all of these names, so the check becomes active as soon as U2 and U3 land.
6. **Failover transport scope.** `makeFailoverTransport` is a viem transport. It pins chainId, the deployment block hash and (when given) runtime code hashes, and refuses node-managed signing methods. It does not track finalized blocks the way agenteconomy's ReleaseProvider does, because local anvil has no meaningful finality; that is left for a public testnet phase.
7. **bids-trust-v2 interpretation.** Where the spec is silent the SDK chooses:
   - A provider sample is one submission (all ledger records with the same subId). delivery: COMPLETED 1, LAPSED 0. precision: COMPLETED or LAPSED 1 (both were final passes), FAILED 0, INCONCLUSIVE excluded. conduct: APPEAL_LOST or LAPSED 0, otherwise COMPLETED 1.
   - The (counterparty operator, calendar month) dedup runs per metric and keeps the newest sample, as v1 does.
   - The sample weight multiplies the decay inside the Beta prior: `m = (Σ v·d·w + 2) / (Σ d·w + 4)`.
   - One hop: a counterparty qualifies when it has at least 2 distinct counterparties in the ProviderOutcome graph (provider operator to buyer operator edges, self pairs ignored).
   - Buyer samples are jobs. The counterparty is the operator of the provider named by a ProviderOutcome (preferring COMPLETED) or Submitted event for the same job. The buyer weight uses `3 * verifierFee` from JobPosted when that event is supplied, and `amount` against rewardUnit.
   - BuyerOutcome and VerifierOutcome carry no timestamp onchain, so callers (the indexer) attach the block timestamp as `timestamp`.
   - Verifier metrics have no weights in the spec: agreement 40, reliability 40, integrity 20. Verifier samples are rounds, with no counterparty dedup, and the vote count stands in for the counterparty gate.
   - "observed N of eligible M": M is the subject's submissions (or jobs, or rounds) inside the window; N is the number that contribute to at least one metric after the self-operator drop and the dedup.
   - The funding heuristic is exposed as `fundingFlags` (and `opts.fundings`); it only labels and never changes a score.
8. **v1 parity is a full port.** `trust.mjs` exports `trustReportV1`, a line-for-line port of `lib/trust/model.ts`. The fixtures hold 45 cases (the scenarios from `lib/__tests__/trust-model.test.ts` plus 30 seeded random cases) and the test compares the entire report, not only the score and confidence.

### Integration (U2 + U3 + U5 merge)

UNAUDITED / TESTNET ONLY. `protocol/test/deploy.test.mjs` deploys the four real core contracts through `deployProtocol` (no mocks) and runs a full job on them: baseline FAIL, a drawn committee votes PASS on a submission, the challenge window elapses, the provider claims with K, and everyone withdraws until the escrow holds nothing. Votes use the SDK `commitHash`, the key commitment uses the SDK `keyCommit`, and the SDK indexer folds the logs into the same job and submission state the escrow reports. It uses an OS-assigned anvil port unless `PASSPAY_TEST_PORT_DEPLOY` is set.

1. **Config checks and mock slots.** `deployProtocol` runs `checkWiring`, `checkVerificationConfig` and `checkEscrowConfig` after every deploy. A check is skipped only when the artifact in that slot lacks the getters it reads, which happens only when a test swaps in a mock through `artifacts` (the U3 suite puts MockEscrowCaller in the escrow slot). The skipped checks are listed in the returned `skippedChecks`; for the real contracts the list is empty and the integration test asserts that.
2. **Indexer fold after a failed appeal.** PassEscrow emits `FailFinal` before `AppealTallied` in `tallyAppeal`. `foldState` used to overwrite the `FailedFinal` status with `Failed` when it saw `AppealTallied`. It now keeps `FailedFinal`, and a definite appeal result that is not a pass also maps to `FailedFinal`, which matches the escrow (every non-pass after an appeal is terminal).

### U4

Relay integration: vendored Relay.sol and AgentInference.sol, RelaySink, HiringGrants, RevertingSink, `test/vendor.test.mjs`, `test/relay.test.mjs` (port 18550) and `test/integration.test.mjs` (port 18551). UNAUDITED / TESTNET ONLY. All chain work runs on local anvil.

1. **Vendored files.** `contracts/vendor/Relay.sol` (sha256 `b02ceee1...fab64057`) and `contracts/vendor/AgentInference.sol` (sha256 `8e7e44c9...dbce38c9c99`) are byte-identical copies of agenteconomy commit 301038f and match the spec pins. AgentInference imports only `./Relay.sol`, so nothing else needed vendoring. Relay.sol also declares `RunwaySkill`, `PoolSkill`, `TestDollar`, `ISkill` and `IPair`; `vendor.test.mjs` asserts that no protocol source declares any of these names, recomputes every manifest hash, and compares verbatim entries with the agenteconomy checkout when it is present (`AGENTECONOMY_DIR`, default `/home/user/agenteconomy`; the comparison is skipped with a reason otherwise).
2. **Eight verifiers in the integration suite.** The build plan says 7. An appeal committee has 5 seats and must exclude the 3 round-1 members, so with 7 verifiers only 4 are eligible and the I2 appeal round could never draw (NoPool). The suite registers 8, the smallest pool that lets I2 run as specified, with minPool 5.
3. **RelaySink details.** `route` reverts on `msg.value == 0` (Relay.fund and sponsorPurchases both reject zero, and a silent no-op would hide a bug). `setSplit` and `route` read the owner through `Relay.get` inside try/catch and revert `UnknownAgent` (setSplit) or bubble Relay's `Invalid` (route) for an unknown id. The public getter for the split is `purchasingBps(agentId)`; `SplitSet` also carries the owner. `route` has a reentrancy guard even though it holds no state besides the splits.
4. **HiringGrants details.** The struct getter is `grant(grantId)`, and `grantCount`, `totalRemaining` and `totalOwed` are public so the invariant `balance == totalRemaining + totalOwed` can be checked directly. `openGrant` requires a nonzero delegate, `maxPerJob > 0`, `until > now` and a nonzero budget. A closed grant cannot be topped up, revoked again or used. `postJob` forces `controller = delegate` and `refundTo = owner` whatever the delegate passes. `GrantRevoked(grantId, returned, credited)` says whether the remainder was sent or credited to `owed`, and `withdraw(to)` emits `Withdrawn`.
5. **Test contracts.** `contracts/test/RevertingSink.sol` takes the same constructor arguments as RelaySink, so the integration suite puts it in the sink slot through the `artifacts` loader of `deployProtocol` and every wiring and config check still runs. `contracts/test/GrantOwnerProbe.sol` is a contract Relay owner that refuses ETH, used to prove that a failed revoke transfer is credited to `owed`.
6. **deploy.mjs.** Adds `checkRelayConfig(publicClient, addrs, {relay, inference})`, which compares `sink.relay()`, `sink.inference()`, `grants.escrow()` and `grants.relay()` with the intended wiring. `deployProtocol` runs it whenever a sink or grants contract is deployed and throws on a mismatch.

### U6

Reference workers (`workers/verifier.mjs`, `workers/provider.mjs`, `workers/keeper.mjs`), the runners (`workers/runner-local.mjs`, TEST ONLY, and `workers/runner-docker.mjs`), the worker libraries (`workers/lib/`), the solvers, the Docker template and the buyer CLI (`cli/passpay.mjs`). UNAUDITED / TESTNET ONLY. Every worker and the CLI refuse to send transactions on any chain other than local anvil (31337), and read keys only from the environment variable named by `--key-env`.

Usage (local anvil):

```sh
node protocol/workers/verifier.mjs --network n.json --key-env VERIFIER_KEY --store ./store [--register-stake <wei>] [--journal dir]
node protocol/workers/provider.mjs --network n.json --key-env PROVIDER_KEY --store ./store --fixture-patch correct [--runner docker|local] [--unsafe-local-prerun] [--register-stake <wei>]
node protocol/workers/keeper.mjs   --network n.json --key-env KEEPER_KEY [--once]
node protocol/cli/passpay.mjs post --network n.json --key-env BUYER_KEY --store ./store --repo <path|url> --commit <sha> \
  --test "node --test --test-reporter=tap test/**/*.test.mjs" --required "sum adds" --protected "test/**" \
  --reward 0.1eth --fee 1000000000000000 --claim-bond 1000000000000000 --appeal-bond 1000000000000000 --deadline 48 \
  [--hidden <dir> --tests-bond <amt>]
node protocol/cli/passpay.mjs status <jobId> --network n.json
```

In code, `startVerifier`, `startProvider` and `startKeeper` return `{ address, tick, stop }`. Tests: `node --test protocol/workers/test/*.test.mjs protocol/cli/test/cli.test.mjs` (journal, runner, lib, e2e on anvil port 18552, cli on 18553).

1. **Hidden bundle and TestsShared payload.** The spec does not fix these formats. The bundle is canonical JSON `{version: "passpay-hidden/v1", argv, files: {path: utf8}}` (`workers/lib/hidden.mjs`); `passpay post --hidden <dir>` keys files as `<basename(dir)>/<relative path>` and defaults `argv` to `node --test --test-reporter=tap <files>`. The hidden run passes when it exits 0 with at least one TAP `ok` and no `not ok`. The bundle is encrypted with `seal.encryptPatch` under a fresh bundle key and pinned; each TestsShared envelope seals the canonical JSON `{key, cid, salt}` to one member. `reveal-hidden` pins the plaintext bundle and reveals its CID. The buyer CLI keeps the salt and bundle key in a state file (`--state`, default `.passpay/buyer/<chainId>-<escrow>.json`, mode 0600, git ignored).
2. **Runner environment.** Spawned commands get PATH, HOME (a fresh temp dir, not the real home) and `PASSPAY_RUN_INDEX` (0, 1, 2). The run index is the "env var seed" of the flaky fixture. Setup commands run once per checkout; the test argv runs `runs` times. A baseline run ignores any hidden bundle and checks the public required tests only. A required test that is absent from TAP output counts as failed, and a timed out run fails every required test. Verdict reasons (`protected_path`, `patch_too_large`, `apply_failed`, `tests_failed`, `hidden_failed`, `runs_disagree`, ...) go into the pinned logs, not onchain.
3. **Protected path checks.** Paths come from `git apply --numstat -z` and, as a second source, from the diff headers (`diff --git`, `---`/`+++`, rename and copy lines). Any path that escapes the tree or touches `.git` is treated as protected. The glob matcher (`workers/lib/glob.mjs`) supports `**`, `*`, `?`, character classes, and gitignore-style basename matching for patterns without a slash.
4. **runner-docker additions.** Beyond the spec's flags it adds `--security-opt no-new-privileges`, `--tmpfs /tmp`, `--user 1000:1000` and a container name so a timed out container is killed. It needs `terms.image.digest`. Docker is not available in this environment, so its test only checks the argv and logs `runner-docker skipped: <reason>`; with Docker present it also needs `PASSPAY_TEST_IMAGE=<image@sha256:...>` to run.
5. **Verifier waiting and abstaining.** For a submission round the verifier waits for the provider's KeySealed (and, when the job commits to hidden tests, the buyer's TestsShared) envelope until 300 seconds before commitEnd (`waitMarginSec`; the commit window is at least 600 seconds), then votes FAIL (no key) or runs without the bundle (PASS_PUBLIC_ONLY). If the terms cannot be fetched or do not match the onchain job, it does not vote, because it cannot judge them; that costs it its seat lock.
6. **Journal phases.** The verifier journals `vote` (verdict, resultHash, salt, logsCID) before `commitVote`, then `commit` and `reveal`; before committing it also checks the onchain vote, and before revealing it checks that the journaled values reproduce the onchain commit. The provider journals K, the ciphertext CID and hashes (`prepare`) before `submit`, and checks Submitted events before submitting again. Journal records are `{key, value, at}` and the key is checked on read.
7. **Provider policy.** `policy.prerun` (default true) pre-runs the patch with runner-local and skips the job unless it is PASS or PASS_PUBLIC_ONLY. The e2e test sets it to false for provider B, which plays a careless provider submitting a protected-path patch and a hidden-fail patch. `withdraw` (default true) withdraws after a claim or a terminal submission; `withdrawToRelay` uses the Relay route instead.
8. **Event following.** `workers/lib/wake.mjs` scans from the deployment block on every start (the cursor file is written each poll and used only with `resume: true`), because workers fold their state from the full history; the journal and onchain reads keep replays idempotent.
9. **Extra files.** `workers/lib/context.mjs` (network, clients, `--key-env`, stores, argv parsing), `workers/lib/hidden.mjs`, `workers/test/lib.test.mjs` (tx policy, glob, cursor, argv and format units), `workers/test/lib/sum-repo.mjs` (materializes the fixture repo, builds terms and the hidden bundle), `fixtures/sum-repo/patches/*.diff` and `fixtures/sum-repo/variants/flaky.test.mjs`. `.gitignore` gains `/.passpay`.
10. **Fixture test argv.** The fixture terms run `node --test --test-reporter=tap test/**/*.test.mjs`; `node --test test/` does not work on Node 22.
11. **e2e layout.** X1 to X5 each use their own job (X4, X1, X2, X3, X5 in that order) so a killed verifier in X5 cannot disturb the others. The keeper and the verifiers' opportunistic keeper pass do every draw, tally and finalizeFail; the test only mines blocks and moves time. X6 checks escrow conservation against `owed` plus the funds of open jobs, unsettled tests bonds and live submissions, and registry conservation against stake, unbonding and slash proceeds.
12. **CLI amounts.** A plain integer is base units; a decimal or a value with the asset symbol (`0.1`, `0.1eth`) is parsed with the asset decimals. `--required` and `--protected` are comma separated and may be repeated.
13. **Repository transport.** The runners and the provider clone `terms.repo.url` with `git -c protocol.ext.allow=never clone --no-hardlinks`, a stripped environment and no system or global git config. Local paths are accepted because the tests use temp repos; a production verifier should accept only https URLs (v1 targets public OSS repositories) and run under runner-docker.

### U7

UNAUDITED / TESTNET ONLY.

1. **Third party strings in the bundle.** viem, react and ajv contain documentation URLs, ENS avatar gateway defaults and `docsPath: '/api/...'` strings that would fail check-dist. `vite.config.mjs` has a small `renderChunk` plugin that drops the scheme from documentation URLs, turns the ENS default gateways into `.invalid` hosts (the dApp never resolves ENS avatars) and rewrites the `/api/` docs paths. check-dist keeps a short allowlist of namespace identifiers (w3.org, json-schema.org, the ajv `$data` id and `passpay.invalid`) that are never fetched. Everything else must be declared in network.json.
2. **Single chunk on Vite 8.** Vite 8 (rolldown) deprecates `inlineDynamicImports`; the config uses `rollupOptions.output.codeSplitting: false` to get exactly one .js file. JSX uses `esbuild: { jsx: "automatic", jsxImportSource: "react" }` as the spec says; Vite 8 maps it to oxc.
3. **network.json shape.** The file is `{ version, unaudited, default, profiles: { anvil, "base-sepolia" } }`. Both profiles ship with empty contract addresses and `deployed: false`. Writes are allowed only when a profile has `deployed: true`, `unaudited: true`, all core addresses and a passing RPC admission. The anvil profile gets addresses from `31337.json` at build time or from an imported deployment.
4. **Uploads.** The dApp pins through a Kubo RPC URL the user enters (it must end in `api/v0` and be loopback HTTP or HTTPS), or accepts a manually pinned CID that must equal the locally computed raw CID. `protocol/sdk/store.mjs` is not bundled because it contains the literal `/api/v0`, which check-dist forbids; `src/lib/ipfs.mjs` is a minimal replacement and verifies every returned and fetched CID.
5. **No snapshots.** The dApp always scans logs directly from the admitted RPC (incremental, cached in IndexedDB keyed by deployment); it does not read any snapshot file.
6. **Hidden tests formats.** The secret file (`passpay.tests-secret/v1`) and the sealed envelope (`passpay.tests-envelope/v1`, JCS of salt, bundleSha256, bundleKey, bundleCID) are defined in `src/lib/hidden.mjs`; U6 workers should read the same envelope. `revealHiddenTests` takes `cidFromDigest(bundleSha256)` as the bundle CID.
7. **Project operated verifiers.** The Verifiers page counts a verifier as project operated when its agent card JSON (metaCID) has `"projectOperated": true`, and shows "M of N pool verifiers are project operated".
8. **Extra files** beyond the spec list: `src/lib/{network,settings,decode,data,ipfs,hidden,format,abis,cache}.mjs`, `src/ui/ActionList.jsx`, `src/pages/Settings.jsx`, `scripts/smoke.mjs`, `test/dist.test.mjs`, `test/record-events.mjs`, `test/lib/scenario.mjs` and `test/fixtures/recorded-events.json`.
9. **Encryption keys.** The verifier encryption key is derived from a wallet signature (`deriveEncKey`) only to publish the public key; the dApp never stores the private part.
10. **Test ports.** The live anvil part of `state.test.mjs` uses an OS assigned port unless `PASSPAY_TEST_PORT_DAPP` is set.
11. **Next build.** `npm run build` fails in this environment at prerendering `/sitemap.xml` because `DATABASE_URL` is not set. The base commit fails the same way; U7 does not touch the Next app.

### Integration (U4 + U6 + U7 merge)

UNAUDITED / TESTNET ONLY.

1. **Vendor manifest mode `verbatim-body`.** U7 recorded `dapp/src/lib/origin.mjs` with the mode "verbatim body with provenance header", which U4's `vendor.test.mjs` rejected (it allowed only `verbatim` and `adapted`). The entry now uses the mode `verbatim-body` with `headerLines: 6`, and the test checks that the bytes after the header hash to `sourceSha256` and, when the agenteconomy checkout is present, equal the source file.
2. **Anvil disk use.** Anvil writes historical state under `$HOME/.foundry/anvil/tmp` and leaves it behind when it is killed. Each full run left several GB there and filled the disk during this merge. `test/lib/anvil.mjs` now gives every anvil its own temporary HOME and removes it when the process exits.
3. **Escrow suite flake (E7, E8).** The intermittent "claim reverted" after `tallyAppeal` that U6 reported was an out of gas revert: the trace showed `PassEscrow.claim` (and once `tally`) running out of gas, claim right after `ReputationLedger.recordBuyer`, with the limit chosen by anvil's own estimate inside `eth_sendTransaction`. It reproduced in roughly one of every four to eight runs under CPU load. The exact reason the node side estimate came up short was not pinned down. `node.write` in the harness now estimates the gas itself and sends with the same margin as `workers/lib/tx.mjs` (120 percent plus 20,000). Eight parallel runs of the escrow suite then passed, where before the fix they failed one or two times out of eight. A revert now reports the decoded reason, gas used and limit (and the full trace when `PASSPAY_TRACE_DIR` is set). Contracts and tests were not changed.
4. **Hidden tests envelope interop.** U6 workers sealed and read `{key, cid, salt}`, while the U7 dApp seals `{v: "passpay.tests-envelope/v1", bundleKey, bundleCID, salt, bundleSha256}`, so a verifier could not open a dApp buyer's TestsShared envelope and would have voted PASS_PUBLIC_ONLY. `workers/lib/hidden.mjs` `decodeShare` now accepts both payloads. The dApp also now refuses a hidden tests file that is not a `passpay-hidden/v1` bundle (`checkBundle` in `dapp/src/lib/hidden.mjs`), because no verifier could run it, and the CLI gains an offline `bundle-hidden <dir> --out <file>` command that writes such a bundle. `dapp/test/hidden-interop.test.mjs` runs a dApp prepared bundle through the worker decode path and runner-local to PASS, checks that `cidFromDigest(bundleSha256)` equals the CID the CLI reveals, and checks the CLI format still decodes.
5. **`protocol/release/ipfs.json` is not committed.** See "Generated outputs" above.

### Review fixes (round 1)

UNAUDITED / TESTNET ONLY. These change protocol behaviour relative to SPEC.md. Each has a regression test that failed before the fix.

1. **Draw snapshot (panel-registry-r1-1, game-theory-r1-05).** `openRound` and `reanchor` now take a snapshot of the verifier list (address, free stake, operator) through `BondRegistry.verifierSnapshot()`, store its keccak256 hash in the round, and emit it in a new `DrawSnapshot(roundId, anchorBlock, addrs, free, ops)` event. The anchor block is set after the snapshot. `draw(roundId, addrs, free, ops)` takes the snapshot back as calldata and reverts `BadSnapshot` unless it hashes to the stored value. Sampling weights and operators come only from the snapshot, so stake moves, new registrations or operator links after the round opened cannot change who is picked. A drawn member's seat lock is the smaller of the lock per seat and its free stake at draw time. The SDK exports `drawArgs` and `drawArgsFromEvents`; the keeper and the dApp read the event. Tests: R-panel-1 in `verification.test.mjs`.
2. **Party address exclusion (panel-registry-r1-3).** The exclusion list now carries both operator ids and raw addresses (`bytes32(uint160(addr))`) of the payer, controller, refundTo and provider, so a party's own address is excluded even if it links to a different operator later. Appeal rounds also exclude the round 1 members by address and by the operators recorded at draw time. Tests: R-panel-3, E12.
3. **Appeal reserve (game-theory-r1-06).** `openRound` gains a `uint8 reserve` argument. A round 1 submission round is opened with reserve 5 (the appeal committee size) and draws only when the snapshot has at least `n + max(reserve, minPool)` distinct eligible operators, so a possible appeal always has a disjoint pool. Baseline and appeal rounds use reserve 0. With the defaults a submission needs 8 distinct verifier operators. This changes the frozen `IVerifierPanel` interface: `openRound(..., uint32 revealWindow, uint8 reserve)` and `slashMajority(uint256 roundId, address to, uint256 cap)` (item 4), and `toolchain.test.mjs` checks the new signatures. Tests: R-panel-reserve, E12.
4. **Overturn restitution cap (escrow-funds-r1-1, game-theory-r1-01, game-theory-r1-02).** `slashMajority(roundId, to, cap)` now slashes each overturned round 1 majority member by at most `cap / majorityCount`, where the escrow passes `cap = 5 x verifierFee` (the appeal fees the appellant paid). The rest of each lock is released. An appellant who withheld its own round 1 input (the key, or the hidden tests) and wins the appeal now only gets back what the appeal cost, so overturning honest verifiers is no longer profitable. The overturn is still recorded as `VREP_OVERTURNED` for those members. Tests: V8, E7, E8, I2.
5. **Non-reveal slash sink (game-theory-r1-03).** A member that does not reveal is slashed to `SLASH_SINK = 0x...dEaD` (credited in the registry's owed ledger, never withdrawable by anyone) instead of the round payer. A buyer that posts unfetchable terms gains nothing from honest verifiers abstaining. Tests: V7, I4, X5.
6. **Unusable terms vote FLAKY (game-theory-r1-03).** A verifier that still cannot fetch or match the terms at the commit margin commits FLAKY (`terms_unavailable`) instead of not committing, so it is never slashed for the buyer's fault and the round cannot pass. Tests: R-gt-02/03 in `workers/test/lib.test.mjs`.
7. **Appeal of PASS_PUBLIC_ONLY ignores the bundle (game-theory-r1-02).** In an appeal of a PASS_PUBLIC_ONLY verdict the verifier does not use hidden tests shared only for the appeal, so a buyer cannot withhold the tests in round 1 and share them later to overturn. Tests: R-gt-02/03.
8. **Claim window from the head (escrow-funds-r1-2, game-theory-r1-04).** Each submission records when it became terminal (`doneAt`), and the job tracks when the claim scan last advanced (`scanAt`). The claim window of a passed submission ends at `max(claimDeadline, scanAt + claimWindow)`, so a later submission that was blocked by an earlier one gets a full claim window once it is at the head of the queue. `claim` checks priority first (`NotFirst`) and then the window (`TooLate`). `reopenUnclaimed` on an open job applies the same rule. Tests: R-escrow-claimwindow.
9. **One live submission per provider (escrow-funds-r1-3, game-theory-r1-07).** `submit` reverts `TooManySubs` when the provider already has a live submission on the job (`liveSubOf`). Tests: R-escrow-onelive. Sybil providers remain, see Known issues.
10. **Verifier list eviction (panel-registry-r1-2).** A full verifier list no longer reverts `addStake` or `register` with `PoolFull` (the error is gone). An eligible verifier with strictly more stake than the lowest staked listed verifier replaces it, and the evicted verifier is unlisted (its stake and locks are untouched). Tests: the eviction test in `verification.test.mjs`.
11. **Docker image reference (offchain-r1-01).** `terms.image.digest` must match a strict `name@sha256:<64 hex>` pattern in the schema and again in `runner-docker` (`validImageRef`), so it cannot add `docker run` flags. Tests: R-offchain-01.
12. **Hidden tests in a separate tree (offchain-r1-02, offchain-r1-03, offchain-r1-04, offchain-r1-09).** runner-local runs the public tests in a checkout without hidden files. Hidden tests run in a fresh checkout with the patch applied and setup run first; the hidden files are then written with `O_EXCL | O_NOFOLLOW`, mode 0444, after an lstat walk that refuses symlinked parents. A hidden path that exists in the repository is a bundle mismatch; one created by the patch or setup is a FAIL (`hidden_path_conflict`). The files are checked before and after every run and any change is a FAIL (`hidden_tampered`). runner-docker mounts them read only. A hidden test id only counts when its own subtest line passes, never the file level synthetic `ok` that node --test prints. Hidden test output never goes into the pinned logs, only status lines. Tests: R-offchain-02, 03, 04, 09.
13. **Provider pre-run (offchain-r1-05).** The provider worker never pre-runs the poster's setup and test commands on runner-local unless `--unsafe-local-prerun` (policy `unsafeLocalPrerun: true`) is given. The provider CLI defaults to `--runner docker`. Tests: R-offchain-05.
14. **Transient hidden bundle errors (offchain-r1-06).** A store or network error while fetching the hidden bundle now waits until the commit margin, like a missing patch ciphertext, before voting as if the bundle were missing. Tests: R-offchain-06.
15. **CLI post persistence (offchain-r1-07).** `passpay post` writes the termsHash, termsCID and hidden test salt, key, CID and bundle sha256 to the state file (fsync, keyed by termsHash) before sending postJob, and links the jobId after the receipt. Commands that need the secrets find them through the onchain termsHash when the jobId link is missing. Tests: R-offchain-07 in `cli.test.mjs`.
16. **Snapshot verification recomputes (offchain-r1-08).** `verifySnapshot` now rescans logs up to the anchor block, rebuilds jobs, submissions, operators, scores and the event count, and rejects any field that differs. Snapshots record `feeUnit` and `rewardUnit` when the network has them. Tests: deploy.test (forged score and job), events.test.
17. **dApp storage on shared origins (dapp-decentral-r1-01).** On a shared gateway origin (as decided by the vendored `releaseOrigin`), the dApp keeps settings and the event cache in page memory only and ignores localStorage and IndexedDB. Deployment endpoints (rpc, rpcBackups, ipfsGateways) from network.json, an imported deployment or overrides all pass `checkEndpoint`; an import with a bad endpoint is refused. Tests: R-dapp-01 in `router.test.mjs`.
18. **dApp draw and reanchor gating (dapp-decentral-r1-03).** The action table compares against the block the transaction lands in (head + 1): draw when `anchor < head + 1 <= anchor + 256`, reanchor when `head + 1 > anchor + 256`. The draw action carries the snapshot arguments. Tests: R-dapp-03 in `state.test.mjs`.
19. **Kubo URL check (dapp-decentral-r1-04).** Settings and `effectiveProfile` now require the Kubo RPC URL to end in `/api/v0` (`checkKuboApi`), in addition to HTTPS or loopback HTTP and no credentials. Deviation U7.4 above said "loopback HTTP or HTTPS"; precisely, HTTPS on any host or plain HTTP on a loopback host is accepted. Tests: R-dapp-04.
20. **Test topology.** Because of item 3, the deploy, integration, e2e and dApp scenarios register 8 verifiers instead of 6 or 7.

## Known issues

UNAUDITED / TESTNET ONLY. Review findings that are not fully fixed, and limits of the fixes above.

1. **Baseline rounds cannot be appealed (game-theory-r1-08, not fixed).** A lazy verifier that always votes FAIL on baselines still earns the fee and is never slashed, so the baseline check is only as good as the honesty of the committee. A baseline appeal needs a new job state, a bond and a second committee path in PassEscrow, which has about 1.3 KB of the 24,576 byte limit left after these fixes. Mitigations today: a provider can run the public tests itself before paying fees, and the verifier ledger records every vote for reputation. A v2 item.
2. **Phantom dependencies (dapp-decentral-r1-02, not fixed).** `multiformats` (used by `sdk/cid.mjs` and the vendored `dapp/src/lib/origin.mjs`), `vite` (dApp build) and `playwright` (dApp smoke script) are not declared in package.json and are present only through other packages. The build rules for this repository forbid adding dependencies or editing package.json beyond scripts, and `origin.mjs` must stay a byte-identical vendored copy, so they are not replaced here. Declaring them with exact versions is the fix once dependency changes are allowed.
3. **Sybil submission spam.** One live submission per provider address stops a single address from filling all slots, but several funded provider addresses can still hold the 8 slots. Each costs a claim bond, 3 seat fees and the minimum provider stake, and the claim window fix means a later honest submission no longer loses its window to them.
4. **runner-local is not a sandbox.** The hidden tree, read only files and tamper checks raise the bar, but patched code runs as the same user with network access. Production verifiers must use runner-docker.
5. **Seat locks can be partial.** A member's seat lock is capped by its free stake at draw time. If free stake fell between the snapshot and the draw (other rounds locked it), the member is still drawn but stakes less than the lock per seat.
6. **Draw randomness.** The snapshot removes grinding through registry state, but the anchor blockhash can still be influenced by a block producer (the Base sequencer). A VRF is a v2 item.
