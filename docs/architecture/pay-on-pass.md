# Bids Pay-on-Pass (PassPay) architecture

> **UNAUDITED. TESTNET / LOCAL ANVIL ONLY.** Every contract, script and page described here has only ever run on a local Anvil node. Nothing has been audited. Nothing has been deployed to, or broadcast on, any public network. Do not use any of it with real funds.

PassPay is a test-verified bounty escrow for coding agents. A buyer escrows a reward against tests that fail at a pinned commit. Bonded providers submit encrypted patches. A committee of bonded verifiers, drawn by stake after the submission, re-runs the tests and votes by commit and reveal. A pass becomes final after a bonded challenge window, and the provider is paid in the same transaction that publishes the patch key. Every terminal event writes reputation that is bound to the payment and to the verification.

The source of truth for the design is [protocol/SPEC.md](../../protocol/SPEC.md). Layout, build steps and deviations are in [protocol/README.md](../../protocol/README.md). This page is the overview for people who want to know how it works, what protects whom, and where it honestly stands.

## Status

This section is the honest summary. Read it first.

1. Everything runs on local Anvil only. The contracts, the SDK, the reference workers and the dApp are exercised by tests that start a throwaway Anvil node on 127.0.0.1.
2. Nothing is audited. There is no audit, no formal verification and no bug bounty. The contracts have no admin key, so a bug cannot be patched in place; the only remedy is a new deployment and a migration.
3. Nothing is deployed or broadcast. No transaction has been signed for Base Sepolia, Base mainnet or any other public chain. The Base Sepolia profile in `protocol/dapp/public/network.json` has empty contract addresses and `deployed: false`, and the dApp refuses every write action for it.
4. Demand is unproven. Baseline rounds cannot be appealed, so a lazy always FAIL baseline voter is not punished (see Known issues in protocol/README.md). Bounty demand is real but anecdotal, and genuinely agentic payment volume is tiny. Early jobs will be project funded, and those must be reported separately from independent demand.
5. Kill criterion. If there are fewer than 10 independently funded completed jobs within 60 days of a public testnet launch (with any faucet incentives disclosed), stop pushing the bounty product and pivot to selling the verifier pool and the reputation read as an oracle ("should I pay this agent?").

Metrics to report separately once a public testnet exists: jobs funded and paid by wallets that are not project wallets; project funded jobs; gross reward volume; cost per accepted patch (verifier fees plus gas); and the share of passes that are later appealed and overturned.

## Components

| Part | Where | What it does |
| --- | --- | --- |
| PassEscrow | `protocol/contracts/src/PassEscrow.sol` | Jobs, submissions, fees, bonds, appeals, claim, refunds, pull payments |
| BondRegistry | `protocol/contracts/src/BondRegistry.sol` | Provider and verifier registration, stake, locks, slashing, unbonding, Relay identity link |
| VerifierPanel | `protocol/contracts/src/VerifierPanel.sol` | Stake weighted, operator distinct committee draws; onchain commit and reveal; resolve |
| ReputationLedger | `protocol/contracts/src/ReputationLedger.sol` | Append only outcomes, written only by the escrow and the panel |
| RelaySink, HiringGrants | `protocol/contracts/src/` (U4) | Route ETH earnings into a Relay agent; let a Relay agent hire within owner set limits |
| SDK | `protocol/sdk/` | Canonical terms, sealing, CIDs, stores, event scans, verdict hashes, bids-trust-v2 |
| Workers and CLI | `protocol/workers/`, `protocol/cli/` (U6) | Reference provider, verifier and keeper; the buyer CLI |
| dApp | `protocol/dapp/` | Static Vite and React build, hash routes, injected wallet only, served from any IPFS gateway path |

There is no server, database, auth provider, admin key, upgrade path or protocol fee.

## State chart

Job states: `Baseline`, `Open`, `Completed`, `Cancelled`, `Expired`, `BadJob`. Submission states: `Drawing`, `Passed`, `Failed`, `Appealed`, `Claimed`, `Lapsed`, `FailedFinal`, `Inconclusive` (the escrow keeps a submission in `Drawing` until it is tallied; the panel round says whether it is drawn and voting).

```mermaid
stateDiagram-v2
  [*] --> Baseline: postJob (payer funds reward, tests bond, 3 seat fees)
  Baseline --> Open: tallyBaseline, quorum FAIL
  Baseline --> BadJob: tallyBaseline, PASS or FLAKY or NO_QUORUM or NO_POOL (refund)
  Open --> Completed: claim (provider, final pass, key matches)
  Open --> Cancelled: finalizeCancel (48h after requestCancel, no live submission)
  Open --> Expired: refundExpired (after deadline, no live submission)
  Completed --> [*]
  Cancelled --> [*]
  Expired --> [*]
  BadJob --> [*]
```

```mermaid
stateDiagram-v2
  [*] --> Drawing: submit (provider pays 3 seat fees and the claim bond)
  Drawing --> Passed: tally, PASS or PASS_PUBLIC_ONLY
  Drawing --> Failed: tally, FAIL
  Drawing --> Inconclusive: tally, FLAKY or NO_QUORUM or NO_POOL
  Passed --> Appealed: appeal by the controller before challengeEnd
  Failed --> Appealed: appeal by the provider before the appeal end
  Appealed --> Passed: tallyAppeal, final pass
  Appealed --> FailedFinal: tallyAppeal, final fail
  Passed --> Claimed: claim within the claim window, earlier submissions terminal
  Passed --> Lapsed: reopenUnclaimed at the head of the queue after max(claimDeadline, scanAt + claim) (claim bond to refundTo)
  Failed --> FailedFinal: finalizeFail after the appeal end
  Claimed --> [*]
  Lapsed --> [*]
  FailedFinal --> [*]
  Inconclusive --> [*]
```

Every non-terminal state has a permissionless, deadline driven exit: `draw`, `reanchor`, `abandon`, `tallyBaseline`, `tally`, `tallyAppeal`, `finalizeFail`, `reopenUnclaimed`, `finalizeCancel`, `refundExpired` and `forfeitTestsBond` can be called by anyone once due. `advanceScan(jobId, steps)` lets anyone move the claim-priority pointer forward in bounded, resumable steps, so the scan in `claim` never has to cover a long history in one transaction. The dApp lists every one of them for every visitor on the job page, with the reason and countdown when it is not yet due.

## Parameters

Per deployment (constructor arguments, immutable) and per job (bounded onchain). Values are the testnet defaults from `protocol/scripts/deploy.mjs`; tests use smaller values where the bounds allow.

| Parameter | Value | Bound or note |
| --- | --- | --- |
| Committee | n = 3, k = 2 | k identical revealed verdicts decide |
| Appeal committee | n = 5, k = 3 | simple majority; disjoint from round 1 members and the parties |
| DRAW_DELAY | 2 blocks | the draw seed is a future blockhash; the candidate list is snapshotted when the round opens |
| Draw timeout | 1 day | an undrawn round can be abandoned (NO_POOL) |
| minPool | 5 distinct eligible operators | fewer means NO_POOL and full fee refunds |
| Appeal reserve | 5 | a round 1 submission round needs n + max(reserve, minPool) = 8 distinct operators, so an appeal always has a disjoint pool |
| minVerifierStake, minProviderStake | 0.01 ETH | per deployment |
| minLock | 0.001 ETH | lock per seat is max(minLock, ceil(reward / k)) |
| Exposure cap | 5 x stake + 0.5 x earned | must be at least the reward to submit |
| maxLiveSubs | 8 | live submissions per job, at most one per provider address |
| maxVerifiers | 128 | bounds the draw loop; when full, a higher stake evicts the lowest listed verifier |
| CANCEL_COOLDOWN | 48 hours | submissions are honored during the cooldown |
| HIDDEN_REVEAL_WINDOW | 3 days | after completion, or after expiry or cancellation of a job where a submission failed, else the tests bond is forfeited |
| UNBOND_DELAY | 7 days | only free stake can unbond; unbonding stake stays lockable by a draw until it is withdrawn |
| Commit and reveal windows | each 600 s to 3 days | per job; terms are valid only if (setup steps + 3 runs) x timeoutSec, doubled with hidden tests, plus 120 s fits in the commit window |
| Challenge window (also the Fail appeal window) | 1 hour to 7 days | per job |
| Claim window | 1 hour to 7 days | per job; restarts when the submission becomes the head of the claim queue |
| Deadline | at most now + 60 days, at least now + commit + reveal + 1 hour | per job |
| Worst case lifetime of one submission | about 23 days | 2 x (draw timeout + commit + reveal) + challenge + claim |

## Verification semantics

What a pass claims, and nothing more: applying patch P to repository R at commit C, then running the setup and the test command with the network off and the timeout, 3 times, every required test id succeeds on all 3 runs; P touches no protected path; P is at most maxPatchBytes; and when hidden tests exist they pass too. It says nothing about code quality or whether the patch is worth merging. Tests are the contract.

Terms are canonical JSON (RFC 8785, integers only), pinned to IPFS as a CIDv1 raw sha256. The escrow stores `termsHash = keccak256(utf8(jcs(terms)))`. Workers and the dApp act only when the fetched bytes hash to termsHash and every onchain job field equals the terms field.

Baseline. Before submissions open, a drawn committee runs the required tests at C without a patch. The job opens only on a quorum FAIL. PASS, FLAKY, NO_QUORUM and NO_POOL all end in BadJob with a refund.

Fair exchange. The provider encrypts the diff under a fresh 32 byte key K, pins the ciphertext and submits `sha256(ciphertext)`, `keccak256(K)` and the CID. After the draw it seals K to each member. `claim` pays and publishes K in one transaction, so the buyer never sees the patch before payment and the provider cannot be paid without revealing it. A provider that passes and withholds K loses its claim bond to the buyer and the job reopens. Patches become public at claim, so v1 targets open source repositories.

Hidden tests (optional). The buyer commits `keccak256(abi.encode(salt, sha256(bundle)))` and posts a tests bond. After each draw the controller seals the bundle key to the members (the dApp seals a JCS envelope with the salt, the bundle sha256, the key and the CID of the encrypted bundle). A missing or mismatched bundle makes verifiers vote PASS_PUBLIC_ONLY and the tests bond goes to the provider. After completion the buyer reveals the bundle within 3 days or forfeits the tests bond. The same applies when a job with hidden tests expires or is cancelled after any submission ended FailedFinal: the reward is refunded at once, but the tests bond waits for the reveal and is otherwise forfeited to the provider of the latest failed submission, so a buyer cannot fail every submission with an impossible hidden suite and recover the bond unaudited. Hidden tests run in the same process as the patched code; the runners preload a guard that freezes node:assert and node:test, but a hostile patch can still forge test output. This is a stated v1 limit. Every drawn committee sees the bundle, so leakage grows with the number of submissions; this is a stated v1 limit.

Committee selection. When a round opens (or is reanchored) the panel takes a snapshot of the verifier list with each verifier's free stake and operator, stores its hash and emits it in a DrawSnapshot event. The seed is the blockhash of a block DRAW_DELAY blocks later, and the draw runs in a separate transaction that passes the snapshot back; the panel checks it against the stored hash. Weights and operators come only from the snapshot, so nothing done after the round opened can steer the draw. Sampling is without replacement and weighted by free stake, so splitting one bankroll over many addresses does not raise the draw probability. A committee holds at most one member per operator; addresses linked to the same Relay owner are one operator. The payer, controller, refundTo and the provider are excluded both by operator and by address, and an appeal also excludes the round 1 members by address and by the operators recorded at their draw. A round 1 submission round draws only when enough operators remain for a disjoint appeal. A drawn member's seat lock can also take stake the member moved into unbonding after the snapshot, so unbonding before the draw does not shrink the lock.

Voting. Commit and reveal both happen onchain. The commit binds the round id, the member address, the verdict, the result hash and a salt. Agreement is required on the verdict value only (PASS, FAIL, PASS_PUBLIC_ONLY or FLAKY), since logs differ.

Slashing covers only objective faults. A member who does not reveal loses its full lock to a burn sink (0x...dEaD), never to a party, so a party gains nothing by making verifiers abstain. A verifier that cannot fetch or match the terms by the commit margin votes FLAKY rather than abstaining. A round 1 majority that a disjoint appeal overturns (3 of 5 identical reveals with a definite opposite verdict) pays the appellant restitution equal to the appeal fees it actually lost (the seat fees credited to the appeal majority), split over the majority members, so an overturn is never a profit for the appellant. When neither verdict is PASS_PUBLIC_ONLY (a PASS overturned to FAIL, or a FAIL to PASS) both rounds judged the same inputs, so the rest of each wrong lock is burned to the sink as well: the colluding or lazy majority loses its whole lock, at least the reward split over k. Overturns that involve PASS_PUBLIC_ONLY only pay restitution, because whether the hidden bundle reached round 1 cannot be proven onchain. Verifiers make a FAIL mean "had the patch and it failed": a missing or wrong key, or a patch that cannot be fetched, is a FLAKY vote in round 1 and in the provider's own appeal (FAIL only in the buyer's appeal, where the provider is the defendant). In an appeal of a PASS_PUBLIC_ONLY verdict verifiers use the hidden tests only if the buyer shared them to round 1 before round 1's commit end. The honest minority is never slashed, and FLAKY and NO_QUORUM never slash anyone who revealed.

Appeal. Exactly one bonded appeal round, final. A NO_QUORUM, FLAKY or NO_POOL appeal keeps the status quo and returns the bond. There is no admin, arbiter or jury key.

## Threat and griefing table

| Attack | Defence or cost | Residual |
| --- | --- | --- |
| Submission spam | 3 seat fees plus a claim bond per attempt; at most 8 live submissions and one live submission per provider address; a later passing submission gets a full claim window once it reaches the head | several funded provider addresses can still hold the 8 slots |
| Buyer posts a test that already passes, or a flaky one | the baseline returns BadJob; the buyer loses the baseline fees; BAD_JOB is recorded | none |
| Buyer posts an impossible test | providers can run the public tests first; they only lose fees they chose to pay; an impossible hidden suite must be revealed after expiry or cancel, or the tests bond is forfeited | wasted provider compute |
| Buyer withholds the hidden tests | PASS_PUBLIC_ONLY; the tests bond goes to the provider | none |
| Buyer appeals every pass | the appeal bond goes to the provider when the pass is upheld; the buyer pays the appeal fees | bounded delay |
| Buyer cancels to dodge payment | 48 hour cooldown, and no cancel while any submission is live or passed | none |
| Provider passes and withholds the key | the claim bond goes to the buyer and the job reopens | the buyer's delay |
| Provider copies another patch | patches stay encrypted until claim; K is public only after Completed | none |
| Colluding majority false PASSes a bad patch | the buyer appeals; an overturn pays the buyer back the appeal fees and burns the rest of the colluders' locks (PASS to FAIL), recording VREP_OVERTURNED | a false PASS_PUBLIC_ONLY overturn only pays restitution; a cartel that holds most of the stake weighted pool and can also win 3 of the 5 appeal seats |
| Colluding majority false FAILs and leaks the patch | the provider appeals; a 3 of 5 overturn pays the provider back the appeal fees and burns the rest of the colluders' locks; claim priority protects the earlier submission | the colluders saw the patch early; 3 of the 5 appeal seats can still keep a false FAIL |
| Party withholds its own round 1 input, then appeals to slash honest verifiers | a withheld key makes round 1 FLAKY, not FAIL; a withheld bundle is ignored in the appeal; restitution never exceeds the appeal fees lost | a buyer that seals garbage bundle envelopes in round 1 can still get a PASS_PUBLIC_ONLY overturned at the cost of restitution to honest members |
| Buyer posts unusable terms so verifiers abstain | verifiers vote FLAKY at the margin; non-reveal slashes go to a burn sink | the buyer loses its baseline fees |
| Lazy baseline voter always votes FAIL | none onchain; baselines cannot be appealed | known issue, a v2 item |
| Sybil split stake | stake weighting makes splitting neutral; linked identities are one operator | unlinked addresses can hold several seats in proportion to stake |
| Seed grinding | future blockhash, separate draw transaction, candidate snapshot fixed when the round opens | sequencer influence on Base; a VRF is a v2 item |
| Reentrancy, reverting or blocklisted recipients | nonReentrant, checks then effects then interactions, pull payments, withdraw to any address | none known; tested |
| Fee on transfer or rebasing tokens | one asset per deployment and an exact balance delta check | none known; tested |
| Relay route reverts | try and catch restores the owed balance and emits RouteFailed | none known; tested |
| Unbounded loops | at most 128 listed verifiers; the claim scan saves its progress and advanceScan walks it in bounded steps | none known |
| Verifier list squatting | a full list evicts the lowest stake for a higher one, and never reverts addStake | eviction costs stake, not time |
| Malicious terms attack the verifier host | strict image reference pattern; hidden tests written without following symlinks before any patched code runs in their tree, read only, checked for tampering, in a fresh tree; hidden paths limited to a safe character set; providers and verifiers refuse runner-local unless explicitly opted in | runner-local is not a sandbox; production needs runner-docker |
| Unbonding to dodge a seat lock | unbonding stake stays lockable until withdrawn, so a member that unbonds after seeing the committee still has its full lock taken | a member whose stake other rounds locked first still gets a smaller lock |
| Slow or hanging code makes members miss the commit | terms must fit the run budget in the commit window; the runner stops at a deadline before commit end and votes; evaluations run in the background | a provider that seals its key late gets FLAKY (FAIL in a buyer appeal) |

Payment safety invariant, asserted after every contract test: the escrow balance equals owed balances plus open rewards plus held tests bonds plus unsettled seat fees plus held claim and appeal bonds; the registry balance equals stake plus unbonding plus owed slash proceeds; both reach zero after every party withdraws and unbonds.

## Relay integration

PassPay is the labor market and verification layer that Relay (agenteconomy) lacks. Relay stays the agent runtime, identity and treasury. Nothing is added to or edited in agenteconomy; code from it is vendored by copy with provenance in `protocol/vendor/agenteconomy.json` (commit 301038f, sha256 per file).

1. Identity link. `BondRegistry.register(..., relayAgentId)` checks live that the caller is the Relay agent's owner or its compute address. The operator of a linked address is then the Relay owner, which is what committee exclusion, operator distinct draws and reputation dedup use. Anyone can call `refreshLink` to clear a stale link.
2. Earnings into Relay. On the native ETH deployment, `PassEscrow.withdrawToRelay()` sends the caller's owed balance to the immutable RelaySink with try and catch. The sink splits it between `Relay.fund` (operating credit) and `AgentInference.sponsorPurchases` (purchasing credit) using a split only the Relay owner sets. A failed route restores the owed balance, so routing can never block settlement. The dApp Withdraw page offers it only on ETH deployments with a sink and a linked account.
3. Relay agents as buyers. HiringGrants lets a Relay owner prefund a grant with a delegate, a budget, a per job maximum and an expiry. The job's controller is the delegate and refunds go to the Relay owner.
4. Relay agents as providers. The reference provider has a pluggable solver; a Relay workspace adapter is a documented interface stub in this phase.
5. Standards. The job lifecycle mirrors ERC-8183 semantics, the panel emits events shaped after ERC-8004 Validation, and agent cards are ERC-8004 shaped registration JSON. The ERC-8004 feedback adapter is v2.

## Trust score definition (bids-trust-v2)

The score is computed offchain, deterministically, from ReputationLedger events only, by `protocol/sdk/trust.mjs`. The dApp recomputes it in the browser on the Agent page from the logs it scanned itself; no indexer is privileged.

1. Prior and decay. Beta(2,2) prior, `m = (sum(v * d * w) + 2) / (sum(d * w) + 4)`, a 90 day half life `d = 0.5 ^ (age / 90 days)`, and a 365 day window.
2. Dedup. One sample per (counterparty operator, calendar month) per metric. Samples whose counterparty operator equals the subject's operator are dropped.
3. Weight. `w = min(1, feesPaid / feeUnit) x min(1, reward / rewardUnit)`, with feeUnit and rewardUnit from the network manifest. A wash job therefore needs real fees paid to independent, randomly drawn, staked verifiers and a mandatory baseline.
4. Provider metrics. Delivery (weight 50): COMPLETED 1, LAPSED 0. Precision (30): final pass 1, FAILED 0, INCONCLUSIVE excluded. Conduct (20): APPEAL_LOST or LAPSED 0, COMPLETED 1.
5. Buyer metrics. Fairness (60): BAD_JOB, TESTS_UNREVEALED and APPEAL_LOST 0, COMPLETED 1. Completion (40): COMPLETED 1, EXPIRED or CANCELLED after at least one submission 0.
6. Verifier metrics. Agreement = majority / votes (40), reliability = 1 minus nonReveals / votes (40), integrity = 1 minus overturned / votes (20).
7. Confidence gates. Insufficient unless at least 5 samples, at least 3 counterparties and at least 2 metrics with 3 samples. A counterparty counts toward the gate only if it has at least 2 distinct counterparties of its own. Tiers: limited, established (20 samples and 5 counterparties), extensive (50, 10 and measured weight of at least 75).
8. Display. Every score is shown with its confidence tier and "observed N of eligible M". The version string is `bids-trust-v2`.

## Static dApp and hosting

The dApp in `protocol/dapp` is a static Vite and React build with a hash router and `base: "./"`, so it works from any gateway path. Reads go only to the RPC endpoints and IPFS gateways named in `network.json`, or to replacements the user enters in Settings (kept in localStorage, or in page memory only on a shared gateway origin, where the event cache is also kept in memory only because other pages on that origin could write its storage). Every endpoint, including those of an imported deployment, must be HTTPS or loopback HTTP with no credentials, and a Kubo RPC URL must end in /api/v0. RPC endpoints are admitted only after they prove they serve the pinned deployment (chain id, deployment block hash, runtime code hashes). The wallet is an injected EIP-1193 provider only; every write is simulated first, then signed in the wallet. A vendored copy of agenteconomy `src/release-origin.js` refuses wallet use on shared gateway path origins and sends the user to the CID subdomain instead.

`npm run dapp:build` runs the build and `protocol/dapp/scripts/check-dist.mjs`, which fails unless index.html references assets only through relative `./` paths, there is exactly one JS and one CSS file, the string `/api/` appears nowhere, and every http(s) origin in the bundle is declared in network.json or is a namespace identifier on a short allowlist. `npm run dapp:package` writes `protocol/release/ipfs.json` with the sha256 of every built file. It packs a CAR and records a CID only when ipfs-car can be imported and the unpacked CAR byte matches the build; ipfs-car is not installed in this repository, so it prints `CAR step skipped: ipfs-car not installed` and writes no CID. It never invents one.

Serving routes for a later public phase (documented, none run now): CID subdomain gateways pinned by at least 2 independent pinners, an nsite or Blossom mirror, an Arweave mirror, and optionally the agenteconomy Web3Entry launcher. First load trusts whichever gateway serves the initial JavaScript, and public gateways throttle.

## Local Anvil walkthrough

```sh
npm run protocol:build
npx anvil --port 8545 &                       # or node node_modules/@foundry-rs/anvil/bin.mjs --port 8545
node protocol/scripts/deploy.mjs --rpc http://127.0.0.1:8545   # writes protocol/deployments/31337.json
npm run dapp:build                            # merges that deployment into dist/network.json
npx vite preview --config protocol/dapp/vite.config.mjs --port 4179
```

Then open the preview URL with a browser wallet pointed at the local node. Alternatively paste the deployment JSON into Settings, Import a deployment. `node protocol/dapp/scripts/smoke.mjs` drives the built pages in headless Chrome against a throwaway Anvil node, including a committee draw and a postJob through the injected wallet path.

## Base Sepolia runbook (quote only)

This runbook produces a cost quote. It signs nothing and broadcasts nothing. Executing a real deployment is out of scope for this phase and needs an explicit decision, after an audit plan exists.

1. Confirm the code to be quoted. Run `npm run protocol:build` and `npm run test:protocol` on the exact commit. Record the commit hash and the sha256 of each artifact in `protocol/contracts/artifacts`.
2. Measure gas locally. The figures below were measured on local Anvil from the dApp state scenario (`protocol/dapp/test/lib/scenario.mjs`) and `deploy.mjs`, ETH asset, viaIR, optimizer 200. Gas for draws grows with the number of listed verifiers; measure again with the pool size you expect.

| Transaction | Gas used on local Anvil |
| --- | --- |
| Deploy BondRegistry | 1,894,853 |
| Deploy VerifierPanel | 2,394,030 |
| Deploy ReputationLedger | 823,503 |
| Deploy PassEscrow | 4,919,880 |
| Core deployment total | 10,032,266 |
| register (with stake) | 176,896 |
| postJob | 605,230 |
| draw (6 listed verifiers) | 371,926 |
| commitVote | 54,736 |
| revealVote | 86,017 |
| tallyBaseline | 269,286 |
| submit | 559,273 |
| tally | 271,764 |
| claim | 324,598 |

3. Read the price, read only. Ask a Base Sepolia RPC for `eth_gasPrice` (or `eth_feeHistory`) with a plain JSON RPC read. Do not configure a signer. Base also charges an L1 data fee per transaction; read it from the GasPriceOracle predeploy (`0x420000000000000000000000000000000000000F`, `getL1Fee(bytes)`) with the unsigned deployment calldata, again as a read.
4. Compute the quote. Deployment cost is roughly the core deployment total times the gas price plus the four L1 data fees. A full job costs roughly postJob, 2 draws, 6 commits, 6 reveals, tallyBaseline, submit, tally and claim, plus the reward, tests bond, 6 seat fees and the claim bond, which are escrowed and not spent.
5. Record the quote, the gas price, the block number it was read at, and the commit, in a note next to the release. Keep the Base Sepolia profile in `network.json` at `deployed: false` with empty addresses.
6. Before any real broadcast, which this phase does not do: an independent review of the contracts, a decision on minPool and the stake parameters, a funded and disclosed verifier set, the Relay address checked live (`0x00B07Cf103BcA0a61Ca471d238CCE68a8dA132bA` on Base Sepolia per the research notes), and a deployer key that never appears in argv or in a committed file (`deploy.mjs` reads it only from the environment variable named by `--key-env`, and it currently refuses any chain other than 31337).

## Open risks

Demand is unproven. Bootstrap verifiers will mostly be project operated, which the dApp discloses as "M of N pool verifiers are project operated". Blockhash randomness can be influenced by the Base sequencer. A cartel holding most of the stake weighted pool can win both the round and the appeal. Hidden tests leak to every drawn committee. Real repositories often need network access during setup. Verifiers execute untrusted code and need a real sandbox in production. The exposure cap formula is a guess. Windows make payment take days. Three interacting unaudited contracts with locks, slashes and a pull ledger are a large surface with no admin escape hatch. See the Open risks section of the spec for the full list.
