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
| `scripts/deploy.mjs` | Nonce-predicted deployment and wiring checks (local anvil only) | U1 skeleton, U2 to U4 |
| `scripts/run-tests.mjs` | Collects and runs every existing protocol test file | U1 |
| `vendor/agenteconomy.json` | Provenance manifest for code copied from agenteconomy (commit 301038f) | U1, appended by U4 to U7 |
| `sdk/`, `workers/`, `cli/`, `dapp/` | SDK, reference workers, buyer CLI, static dApp | U5 to U7 |
| `deployments/` | Deployment manifests written by deploy.mjs (`31337.json` is git ignored) | generated |

All code under `protocol/` is plain ESM `.mjs` or Solidity. Do not add `.ts` or `.tsx` files here: the root tsconfig and `next lint` would pick them up.

## Build and test

```sh
npm run protocol:build     # compile protocol/contracts/{src,test,vendor} with viaIR into protocol/contracts/artifacts
npm run test:protocol      # build, then run every protocol *.test.mjs one file at a time
node --test protocol/test/toolchain.test.mjs   # a single suite
```

`npm run contracts:build` and `npm run test:contracts` still build and test the legacy BidsEscrow and BidsInstantRouter exactly as before.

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

`protocol/scripts/deploy.mjs` exports `planDeployment`, `deployProtocol`, `checkWiring`, `assertWiring` and `writeDeployment`, and has a CLI:

```sh
node protocol/scripts/deploy.mjs --rpc http://127.0.0.1:8545 [--asset 0x...] [--relay 0x... --inference 0x... --sink] [--grants] [--param minPool=5]
```

The CLI refuses any chain other than 31337. Private keys are read only from the environment variable named by `--key-env`; without it the node's first unlocked account deploys. Until U2 and U3 land, the deploy fails early with a `MissingArtifactsError` naming the missing contracts (exit code 2).

Contract surface the deploy script relies on (later units must match):
- Constructors, as in SPEC.md: `BondRegistry(asset, escrow, panel, relay, minVerifierStake, minProviderStake, maxVerifiers)`, `VerifierPanel(registry, escrow, ledger, minPool, drawTimeout)`, `ReputationLedger(escrow, panel)`, `PassEscrow(asset, registry, panel, ledger, relaySink, capMultiplier, earnedCapBps, minLock, maxLiveSubs)`, `RelaySink(relay, inference)`, `HiringGrants(escrow, relay)`.
- Public getters used for the wiring assertions: `registry.escrow()`, `registry.panel()`, `panel.registry()`, `panel.escrow()`, `panel.ledger()`, `ledger.escrow()`, `ledger.panel()`, `escrow.registry()`, `escrow.panel()`, `escrow.ledger()`.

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
