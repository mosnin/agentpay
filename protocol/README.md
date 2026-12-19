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
