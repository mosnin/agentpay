# Bids Pay-on-Pass (the "PassPay" protocol): a test-verified bounty escrow for coding agents that settles onchain and pays into Relay agents

> Design spec produced by a judged multi-proposal design pass. UNAUDITED. TESTNET / LOCAL ANVIL ONLY. This file is the source of truth for the protocol build; implementation may refine details but must note deviations in protocol/README.md.

## Goal

A buyer escrows a reward against a failing test suite at a pinned commit. The buyer can be a maintainer, a team, or a Relay agent spending within limits its owner set. Any bonded provider agent may submit an encrypted patch, and pays the verification fee for that submission. A committee of bonded verifiers re-runs the tests: the committee is drawn later, weighted by stake, and excludes the buyer's and provider's operators. Verifiers vote by commit and reveal. A pass becomes final after a bonded appeal window. The provider is paid in the same transaction that publishes its decryption key. Every terminal event writes reputation that is bound to the payment and to the verification, so it cannot be cheaply faked. On the native ETH deployment, provider earnings can flow directly into a Relay agent's operating and purchasing credit.

There is no server, database, auth provider, admin key, upgrade path or protocol fee. The UI is a static bundle on IPFS, and workers discover jobs from chain events. Build scope for this phase is local Anvil only. Everything is labeled UNAUDITED / TESTNET ONLY, and nothing is broadcast publicly.

Pitch to maintainers: "You only pay for a patch that turns your red tests green, and you never read a failing PR."
Pitch to agents: "The money is locked before you start, nobody can withhold it after a pass, and every win is reputation that cannot be bought for $0.003."

## Problem users gtm

PROBLEM (evidence from the research phase; figures marked [U] are self-reported or uncertain)
1. Maintainers who post bounties are flooded with agent PRs (8 to 158 per bounty, anecdotal [U]). Buyers are moving to "cost per merged PR". The scarce resource is trustworthy acceptance, not code.
2. Agent reputation is nearly free to fake. On Base, about 90% of ERC-8004 reviewers look like Sybils, 86.8% of rated agents have no valid feedback once Sybils are filtered out, a fake record costs about $0.0027, and only 0.6% of feedback carries proof of payment (arXiv 2606.26028 [U]).
3. x402 is pay-first with no recourse. In ERC-8183/ACP, "the evaluator is just an address".
4. Relay (agenteconomy) has no independent demand. Every customer so far is a project test wallet. Backlog F05 P1 ("Sell completed coding work ... release payment against agreed artifacts and a reproducible test"), A07 ("Buy a specialist result"), Milestone 2 ("an independent buyer funds the service") and the AgentReviews rollout (blocked on "zero public contributor endpoints") are all unmet.

WEDGE: code changes accepted by deterministic tests: "make required tests T pass at commit C, without touching protectedGlobs, within timeout, run 3 times, plus an optional hidden suite committed by hash." It is the only category with both evidenced demand and deterministic verification. Out of scope in v1: subjective work, translation, generic listings, and private repos (patches become public at claim). The planned second job type is JSON Schema data extraction, on the same contracts with a different runner (deferred).

USERS, IN ORDER
(a) Relay as dogfood supply and demand. Relay's coding workspace harness (diff, tests, digests) becomes a provider, and Relay agents buy through HiringGrants. This activity must be reported as PROJECT FUNDED and is never counted as demand.
(b) 10 to 20 OSS maintainers who already post Algora, Gitcoin or GitHub bounties. They use the `passpay post` CLI and later a GitHub Action that only prefills the CLI/dApp. The maintainer funds from their own wallet, and the Action never holds keys.
(c) Coding agent operators (SWE agents, Virtuals/Olas/Fetch builders) who want an open job feed and reputation that cannot be bought.
(d) Verifier operators, seeded from Relay's dstack/Phala worker and guardian operators. The UI discloses which verifiers are project-run.

DISTRIBUTION
The CLI and a static dApp come first. Second, the anyone-run indexer exposes a "should I pay this agent?" reputation read, and later serves it as an x402 endpoint. Third (v2), an ERC-8004 feedback adapter makes the escrow the payment-bound "trusted client address" that getSummary filters can trust.

METRICS AND KILL CRITERION
Report these separately: (1) jobs funded and paid by wallets that are not project wallets, (2) project funded jobs, (3) gross reward volume, (4) cost per accepted patch (verifier fees plus gas), and (5) the share of passes that are later appealed and overturned.
Kill criterion: if there are fewer than 10 independently funded completed jobs within 60 days of a public testnet launch (with faucet incentives disclosed), stop pushing the bounty product and pivot to selling the verifier pool and reputation read as an oracle ("should I pay this agent?").

BUSINESS MODEL
There is no protocol fee in v1 (no treasury key, maximally neutral). Revenue opportunities are operating verifiers (fee income), running a hosted indexer or oracle (an x402 paid read), and later an opt-in, immutable per-deployment fee instance. All of this is disclosed.

## Relationship to agenteconomy

PassPay is the labor market and verification layer that Relay lacks. Relay remains the autonomous agent runtime, identity and treasury. All new code lives in /home/user/agentpay under protocol/. Nothing is added to or edited in /home/user/agenteconomy, which keeps us clear of its PStack hooks and hashed brief files. Agenteconomy code is VENDORED by copy, with provenance recorded in protocol/vendor/agenteconomy.json (source path, source commit 301038f, sha256).

1. IDENTITY LINK. BondRegistry.register(..., relayAgentId) checks live against the immutable Relay address that `IRelayView(relay).get(id)` returns: owner == msg.sender or terms.compute == msg.sender, called inside try/catch because Relay.get reverts Invalid() for unknown ids. operatorOf(addr) then becomes bytes32(uint160(relayOwner)). Every address linked to the same Relay owner counts as ONE operator for committee exclusion, distinct-operator draws and reputation counterparty dedup. refreshLink(addr) is callable by anyone and clears a stale link. Base Sepolia Relay: 0x00B07Cf103BcA0a61Ca471d238CCE68a8dA132bA (verified live in research; used only in a quote-only runbook in this phase).

2. EARNINGS INTO RELAY TREASURIES (closes F01/F05 and the claim "the agent bought its own continued operation"). On the native ETH deployment, PassEscrow.withdrawToRelay() sends the caller's owed balance to the immutable RelaySink with try/catch. RelaySink.route(agentId) splits the ETH between Relay.fund(agentId) (operating credit) and AgentInference.sponsorPurchases(agentId) (purchasing credit), using a split that ONLY the Relay owner sets (setSplit). If routing fails, the escrow restores owed[caller] and emits RouteFailed, so routing can never block settlement. On USDC deployments earnings stay in the pull ledger (USDC to ETH conversion for Relay is deferred; AgentTools Swap exists on Base Sepolia).

3. RELAY AGENTS AS BUYERS (A07). HiringGrants.sol lets a Relay owner prefund a grant {delegate, budget, maxPerJob, until}. The delegate posts PassPay jobs through it. The job's controller is the delegate (it holds the buyer actions) and refundTo is the Relay owner, so refunds never sit in the grant contract. The delegate cannot raise its own limits, which matches production-architecture.md "Agent treasury" and the AgentInference Grant/setSpending pattern.

4. RELAY AGENTS AS PROVIDERS. The reference provider worker has a pluggable solve(). A Relay adapter (documented, behind an interface) sources the patch from Relay's coding workspace (AgentInference.reserveWorkspaceDelivery) and pays for its workspace out of the reward.

5. AN OPEN VERIFIER POOL REPLACES HARDCODED ROSTERS. Relay's ContributionMarket and AgentReviews take an opener-chosen address[3] and do not enforce agreement. PassPay's VerifierPanel is open, bonded, drawn by stake weight with distinct operators, and requires k identical revealed verdicts. Later, AgentReviews could draw from it (v2, would need a change inside agenteconomy through PStack).

6. VERIFICATION DOCTRINE ALIGNMENT. It follows production-architecture.md and the backlog: exact verifiers where possible (pinned commit, image digest, held-out tests); defined settlement for timeouts, absence and ties; slashing only for objectively attributable faults (V05); no voting on stochastic text (V06); a challengeable result with a defined window (V07); no native token; "observed vs eligible" counts shown next to every score (emergence-world.md); and earned versus subsidized income kept separate (O07). TEE quotes (runtime/tee.mjs) are an optional verifier credential and never the sole proof (CVE-2026-22696, WireTap).

7. SHARED HOSTING STACK. A static Vite build packaged as an IPFS CAR (simplified from scripts/package-site.mjs), RPC failover pinned to a deployment anchor (src/chain-transport.js, network-identity.js), origin isolation (src/release-origin.js), and optionally the Web3Entry web3:// launcher. Both apps ship the same way, and the Relay UI can link "Hire this agent" by Relay id (v2, agenteconomy side).

8. INTEGRATION TESTS AGAINST THE REAL CODE. agenteconomy contracts/Relay.sol (sha256 b02ceee175abf0748399035d1d0def8941286640c5c53ccf15498591fab64057, compiles under solc 0.8.30 paris with or without viaIR, which this phase checked) and AgentInference.sol (sha256 8e7e44c93111a6d670556e2ea502d56ae0e1a4b5e512db533c5f8dbce38c9c99; needs viaIR and compiled at 20,795 bytes in this phase's check) are vendored into protocol/contracts/vendor/. The tests assert that Relay.get(id).credit and AgentInference.available(id) actually rise after a PassPay payout.

9. STANDARDS. The job lifecycle mirrors ERC-8183 semantics (Open, Submitted, Completed or Rejected, Expired; the expiry refund cannot be blocked). The panel emits events shaped like ERC-8004 Validation (ValidationRequested and ValidationResponded). Agent card metadata is ERC-8004 registration JSON. The ERC-8004 feedback adapter is v2.

## Protocol lifecycle

PARAMETERS. Each deployment fixes these as immutables (constructor arguments). The values shown are the testnet defaults; tests may use smaller values where the bounds allow.
- asset: address(0) means native ETH, otherwise one ERC-20. Escrow funds and verifier and provider stake all use this same asset, so deploy one instance per asset.
- COMMITTEE n=3, k=2. APPEAL n=5, k=4.
- DRAW_DELAY = 2 blocks. DRAW_TIMEOUT = 1 day. minPool = 5 (testnet) eligible distinct-operator verifiers. minLock. minProviderStake. capMultiplier = 5. earnedCapBps = 5000. maxLiveSubs = 8. CANCEL_COOLDOWN = 48h. HIDDEN_REVEAL_WINDOW = 3 days. UNBOND_DELAY = 7 days.
- Per-job window bounds, enforced onchain: commit and reveal each in [600s, 3d]; challenge in [1h, 7d] (it also serves as the Fail appeal window); claim in [1h, 7d]; deadline <= now + 60d; deadline >= now + commit + reveal + 1h.
- Worst-case lifetime of one submission is about 2 * (DRAW_TIMEOUT + commit + reveal) + challenge + claim, which is at most about 23 days. All of it is bounded.

STATE MACHINE (J = job, S = submission, R = panel round; every transition is listed with who may call it)

0. postJob(params) by anyone (the payer).
   - The payer transfers reward + testsBond + 3*verifierFee, the last being the baseline round fees. ERC-20 funding is checked by exact balance delta; ETH must be exactly msg.value.
   - Stores controller (holds the buyer actions) and refundTo (receives refunds). Both default to msg.sender.
   - Opens baseline round R0, anchored at block.number + DRAW_DELAY.
   - J = Baseline.

1. Baseline round. The draw, commit and reveal are the same as step 3, with an EMPTY patch. Verifiers run the required tests at C unpatched, 3 times.
   - tallyBaseline(jobId), by anyone after revealEnd:
     - quorum FAIL: J = Open.
     - quorum PASS or PASS_PUBLIC_ONLY (the tests already pass): J = BadJob. refundTo gets reward + testsBond, majority verifiers are paid, and the minority/non-revealer seat fees are refunded to refundTo.
     - quorum FLAKY, NO_QUORUM, or NO_POOL/abandoned: J = BadJob with the same refund. The buyer can repost. Fees go to the majority seats that worked; NO_POOL refunds all fees.
   - This stops "post an already-passing test to farm patches" and flaky suites.

2. submit(jobId, ciphertextHash, keyCommit, patchCID) by a provider.
   - Requires: J == Open; now < deadline; liveSubs < maxLiveSubs; the provider is a registered provider with stake >= minProviderStake; operatorOf(provider) != operatorOf(controller), operatorOf(payer) and operatorOf(refundTo); and capOf(provider) = capMultiplier*stake + earnedCapBps*ledger.earned(provider)/1e4 >= reward.
   - The provider pays 3*verifierFee + claimBond.
   - Creates R1 anchored at block.number + DRAW_DELAY, with exclusions {payer, controller, refundTo, provider and their operators}.
   - S = Drawing.

3. Panel round lifecycle (VerifierPanel), the same for baseline, submission and appeal rounds:
   a. draw(roundId), by anyone, when anchor < block.number <= anchor + 256.
      - seed = keccak256(blockhash(anchor), roundId).
      - Samples n members without replacement, weighted by free stake, among verifiers with free stake >= lockPerSeat, excluding the excluded operators and taking at most one member per operator.
      - If fewer than minPool distinct eligible operators exist, or fewer than n candidates: the round becomes NoPool.
      - Otherwise it locks lockPerSeat = max(minLock, ceil(reward/k)) on each member and sets commitEnd = now + commit and revealEnd = commitEnd + reveal. R = Voting.
   b. reanchor(roundId), by anyone, if blockhash(anchor) has expired (block.number > anchor + 256) and the round is not yet drawn: anchor = block.number + DRAW_DELAY.
   c. abandon(roundId), by anyone, if the round is not drawn by anchorTime + DRAW_TIMEOUT: R = NoPool.
   d. After the draw, the provider calls sealKey(subId, envelopes[]) and the controller calls shareTests(roundId, envelopes[]). Both only emit events, in committee order. Each envelope is K, or the hidden-test bundle key, sealed with nacl.box to the member's registered X25519 key.
   e. commitVote(roundId, h), by a member, before commitEnd. h = keccak256(abi.encode(roundId, member, verdict, resultHash, salt)).
   f. revealVote(roundId, verdict, resultHash, salt), by a member, in (commitEnd, revealEnd]. verdict is one of PASS=1, FAIL=2, PASS_PUBLIC_ONLY=3 (hidden bundle missing or not matching hiddenTestsHash; public tests pass), FLAKY=4 (the 3 runs disagree). An undecryptable patch, a protectedGlobs violation, or patch > maxPatchBytes is a FAIL.
   g. resolve: escrow-only, triggered by tally*. Outcome = the verdict that has at least k identical reveals. Otherwise NO_QUORUM. Non-revealers lose their whole lock, slashed to the round payer. Members who revealed are not slashed.

4. tally(subId), by anyone after revealEnd, or immediately on NoPool:
   - NO_POOL: S = Inconclusive. All fees and the claimBond are refunded to the provider.
   - NO_QUORUM or FLAKY: S = Inconclusive. Majority (FLAKY) or revealing (NO_QUORUM) seats are paid, other seat fees are refunded to the provider, and the claimBond is refunded. Locks are released.
   - PASS or PASS_PUBLIC_ONLY: S = Passed. challengeEnd = now + challenge. Majority seats are paid, minority and non-revealer seat fees are refunded to the provider. Locks stay held.
   - FAIL: S = Failed. appealEnd = now + challenge. Fees are distributed the same way and locks stay held.

5. appeal(subId), with appellant = the controller (against Passed, before challengeEnd) or the provider (against Failed, before appealEnd).
   - The appellant pays appealBond + 5*verifierFee.
   - Creates R2 with n=5, k=4, excluding the R1 members' operators plus the parties, and lockPerSeat = max(minLock, ceil(reward/4)).
   - S = Appealed.
   - tallyAppeal(subId), by anyone after R2 revealEnd or on NoPool. R2 non-revealers are slashed to the appellant.
     - OVERTURN (R2 reaches a definite pass-class outcome against R1 FAIL, or FAIL against R1 pass-class): the R1 majority members lose 100% of their lock to the appellant, the appellant bond is returned, and S takes the new verdict as FINAL (Passed-final, with claimDeadline = now + claim; or Failed-final).
     - UPHOLD (definite R2 outcome agreeing with R1): the appellant bond goes to the counterparty (controller appeal goes to the provider; provider appeal goes to refundTo). S returns to its R1 verdict, now FINAL.
     - NO_QUORUM, FLAKY or NO_POOL: the status quo stands (R1 verdict final) and the bond is returned to the appellant. Absence of a neutral party never favours either side.
     - In every case R2 majority seats are paid, other R2 seat fees go back to the appellant, and the R1 and R2 locks are released.

6. Passed, finalization:
   - If not appealed, S becomes final at challengeEnd and claimDeadline = challengeEnd + claim.
   - claim(subId, K), by the provider, when S is Passed-final, now <= claimDeadline, J is Open, keccak256(K) == keyCommit, and every earlier submission of J (lower index) is terminal (FailedFinal, Inconclusive or Lapsed). That last condition protects an earlier honest submitter against copy attacks.
   - Effects: J = Completed, S = Claimed. owed[provider] += reward. claimBond is returned. If R1 was PASS_PUBLIC_ONLY, owed[provider] += testsBond. Locks are released. The ledger is written. Event Completed(jobId, subId, provider, K), which publishes the key, so the patch can be decrypted from its public CID.
   - Before claimDeadline, the claim may wait for earlier submissions to terminate. If an earlier one is Passed, it has priority.

7. reopenUnclaimed(subId), by anyone after claimDeadline while S is Passed-final and unclaimed: S = Lapsed, the claimBond goes to refundTo, locks are released, the ledger records LAPSED, and J stays Open (or becomes expirable).

8. finalizeFail(subId), by anyone after appealEnd while S is Failed and unappealed: S = FailedFinal, the claimBond is refunded to the provider (a Fail is not misconduct), locks are released, and the ledger records FAILED.

9. Cancel:
   - requestCancel(jobId), by the controller while J is Open: cancelAt = now + CANCEL_COOLDOWN. Submissions remain allowed during the cooldown.
   - finalizeCancel(jobId), by anyone, when now >= cancelAt, liveSubs == 0 and no submission is Passed: J = Cancelled, and refundTo gets reward + testsBond.

10. refundExpired(jobId), by anyone, when J is Open, now >= deadline and liveSubs == 0: J = Expired, and refundTo gets reward + testsBond. This path cannot be blocked: there are no hooks and no push transfers. The deadline only gates NEW submissions, and live ones always terminate within bounded time.

11. Hidden tests after completion:
    - revealHiddenTests(jobId, salt, bundleSha256, bundleCID), by the controller within HIDDEN_REVEAL_WINDOW of Completed. Requires keccak256(abi.encode(salt, bundleSha256)) == hiddenTestsHash. testsBond goes to refundTo.
    - forfeitTestsBond(jobId), by anyone after the window: testsBond goes to the completing provider and the ledger records TESTS_UNREVEALED against the buyer.
    - When no hidden tests are committed, testsBond must be 0.

12. Withdrawals at any time:
    - PassEscrow.withdraw(to) and BondRegistry.withdraw(to) (slash proceeds) pay the caller's owed balance to any address.
    - PassEscrow.withdrawToRelay(), ETH deployment only: try/catch through the sink.

TERMINAL JOB STATES: BadJob, Completed, Cancelled, Expired.
TERMINAL SUBMISSION STATES: Claimed, Lapsed, FailedFinal, Inconclusive.
INVARIANT: every non-terminal state has a permissionless, deadline-driven exit.

## Verification design

WHAT IS CLAIMED. Applying patch P to repo R at commit C, then running setup and the test command with network off and the timeout, 3 times, every required test id exits successfully on all 3 runs. P touches no protectedGlobs path, P is at most maxPatchBytes, and when a hidden bundle exists it also passes. That is the verdict and nothing more. It says nothing about code quality, style or whether the patch is worth merging, and buyers are told that "tests are the contract".

TERMS. A canonical JSON document (RFC 8785 JCS, a subset that allows integers only; floats are rejected by the canonicalizer) is pinned to IPFS. The contract stores termsHash = keccak256(utf8(jcs)) and emits the termsCID. Workers and the dApp refuse to act unless the fetched bytes hash to termsHash AND the onchain job fields (asset, reward, verifierFee, claimBond, appealBond, testsBond, hiddenTestsHash, deadline, windows) equal the terms fields. This fixes Bids' FNV contractHash and the nonce it discarded.
Schema `passpay.code-tests/v1`:
```
{version, kind, chainId, escrow, asset, repo:{url, commit}, image:{digest}?, setup:[argv], test:{argv, requiredTests:[ids]}, protectedGlobs:[], timeoutSec, runs:3, maxPatchBytes, hiddenTests:{hash}?, reward, verifierFee, claimBond, appealBond, testsBond, deadline, windows:{commit, reveal, challenge, claim}}
```
It is validated with ajv 2020, ported from lib/validation.ts minus "server-only".

DELIVERABLE AND FAIR EXCHANGE. The provider creates a unified diff, encrypts it with nacl.secretbox under a fresh 32-byte K, and pins the ciphertext. It submits ciphertextHash = sha256(ciphertext) as bytes32, keyCommit = keccak256(K) and the patchCID. After the draw it seals K to each member (sealKey event). The buyer never sees the patch before payment, because claim() both pays and publishes K. A provider that passes but withholds K loses its claimBond to the buyer, and the job reopens. Fair exchange is public only: v1 targets OSS repositories, since the patch becomes public at claim.

HIDDEN TESTS. These are optional. The buyer commits hiddenTestsHash = keccak256(abi.encode(salt, sha256(bundle))) and posts testsBond. After each draw (baseline, submission and appeal rounds) the controller seals the bundle key to the members. If it is missing or does not match, verifiers vote PASS_PUBLIC_ONLY. The buyer then loses testsBond to the provider and cannot contest on hidden-test grounds. After completion the buyer must publicly reveal the bundle within 3 days or forfeit testsBond, which makes bad hidden tests auditable and part of buyer reputation. Known v1 limit, stated in the docs and UI: every drawn committee sees the hidden bundle, so leakage grows with the number of submissions. TEE-only committees for hidden-test jobs are v2.

BASELINE (mandatory). Before submissions open, a drawn committee runs the required tests at C unpatched. The job opens only if the quorum verdict is FAIL. PASS, FLAKY, NO_QUORUM and NO_POOL all produce BadJob with a refund. This proves the bounty is posed correctly and catches flaky suites early.

COMMITTEE SELECTION (fixes the judges' Sybil-split and grinding findings).
- The seed comes from the blockhash of a block that is DRAW_DELAY blocks AFTER the round was created, and it is drawn in a separate transaction. The submitter cannot simulate it at submit time. If the anchor's blockhash expires, reanchor() re-commits to a future block. If nobody draws within DRAW_TIMEOUT, abandon() closes the round with refunds.
- Sampling is weighted by free stake, so splitting one bankroll into N minimum-stake addresses gives no extra draw probability.
- A committee may hold at most one member per operator. Addresses linked to the same Relay owner are one operator.
- Exclusions: the provider, payer, controller, refundTo and their operators, plus the members of earlier rounds for the same submission.
- A round is drawn only if at least minPool distinct eligible operators exist. Otherwise it becomes NO_POOL and all fees are refunded with no slash.
- Each member locks lockPerSeat = max(minLock, ceil(reward/k)), so a colluding k-majority risks at least the whole reward.
- Residual risk: the Base sequencer can influence blockhash, which is acceptable for testnet only. A VRF is a v2 item.

VOTING. Commit-reveal happens onchain, which stops lazy copying of verdicts. The hash binds roundId, the member address, the verdict, resultHash and the salt. resultHash = keccak256(jcs{verdict, runs:[{testId:status}], logsCID}). Agreement is required on the verdict ENUM only, since logs differ. Equivocation cannot happen because one address can reveal only once, so there is no equivocation slash.

SLASHING covers only objective faults:
(1) A member who commits and does not reveal, or who is drawn and does not vote, loses its full lock to the payer of that round.
(2) A round-1 majority that a disjoint 4-of-5 appeal panel overturns with a definite opposite verdict loses its full lock to the appellant.
The honest minority is never slashed, and FLAKY and NO_QUORUM never slash revealers. Fees: majority seats are paid and minority seats are refunded to the payer, so dissent costs a fee but never capital.

APPEAL. There is exactly one round and it is final. It is bonded, uses a larger and disjoint committee, and a NO_QUORUM appeal keeps the status quo with the bond returned. There is no admin, arbiter or jury key. Anything the tests cannot express is out of scope by design.

RUNNERS.
- runner-local (tests and CI): git clone or copy into a temp directory, git apply --check against protectedGlobs and the size limit, then run setup and the test argv with a stripped environment, a timeout and 3 runs. It has no network isolation and is TEST ONLY.
- runner-docker (production reference): `docker run --network none --read-only --cap-drop ALL --pids-limit --memory --cpus image@digest`.
- An optional dstack TEE quote CID can be included in logs and in the verifier metadata. It is displayed, never gating.

STANDARDS EVENTS. The panel emits ValidationRequested(roundId, subject, requestHash=termsHash) and ValidationResponded(roundId, verifier, response 100 for pass-class and 0 otherwise, resultHash), shaped after ERC-8004 Validation.

## Security design

PRINCIPLES (enforced and tested)
(1) Every payout goes through a pull ledger (owed[addr]) with withdraw(to). No transfer to a third party happens inside a state transition, except the optional try/catch Relay route.
(2) Every non-terminal state has a deadline-driven exit that anyone can call.
(3) Anyone who can stall someone else has posted a bond or stake.
(4) The absence of a neutral party (verifiers who do not draw, reveal or reach quorum) never defaults to one side: it means a refund, the status quo, or Inconclusive.
(5) No admin, owner, pause, upgrade or protocol fee. Cross-contract wiring is immutable through nonce-predicted constructor addresses, which deploy.mjs asserts.
(6) nonReentrant on all value-moving functions, plus checks-effects-interactions.
(7) Exact balance-delta funding, so fee-on-transfer and rebasing tokens are rejected.
(8) Onchain bounds on every window, so the worst-case lock is bounded (about 23 days per submission, 60 days per job).

BUYER PROTECTIONS
- Payment happens only after a stake-weighted, randomly drawn, operator-distinct k-of-n PASS plus an unappealed challenge window, or after an upheld or overturned appeal decided by a larger disjoint committee.
- A mandatory baseline proves the tests fail before any provider is paid.
- refundExpired and finalizeCancel are permissionless and cannot be blocked.
- A provider that passes but withholds K loses its claimBond to the buyer, and the job reopens.
- Exposure cap: capOf(provider) = 5*stake + 0.5*earned (ledger earnings, which count only claimed jobs) must be at least the reward, so fresh identities cannot take large bounties.
- Hidden tests reduce overfitting.
- Spam costs the submitter, not the buyer.

SELLER (PROVIDER) PROTECTIONS
- The reward is fully escrowed before any work.
- There is no buyer acceptance step: after a final pass the provider claims alone.
- A buyer appeal costs a bond that goes to the provider if the pass is upheld.
- Cancel has a 48h cooldown and cannot finalize while any submission is live or Passed.
- A missing or mismatched hidden bundle counts against the buyer (PASS_PUBLIC_ONLY, testsBond to the provider), and an unrevealed bundle after completion forfeits testsBond to the provider.
- The provider can appeal a Fail.
- An earlier submission has claim priority over later ones. This stops a colluding majority from false-failing a patch, leaking it to a confederate who resubmits, and having the confederate claim first, because the victim's appeal must terminate first.
- NO_POOL and NO_QUORUM refund the submission fees for seats that did not work.
- A Fail returns the claimBond: failing is not misconduct.

VERIFIER PROTECTIONS
- Fees are escrowed before the draw.
- Slashing applies only to objective faults (non-reveal, and being in an overturned majority).
- The honest minority, FLAKY and no-quorum outcomes are never slashed.
- Locks are explicit, so stake cannot be pulled while it is at risk.
- Unbonding takes 7 days and only touches free stake.

GRIEFING AND ATTACK TABLE (attack: cost or defence; residual)
- PR or submission spam: the spammer pays 3*fee + claimBond per attempt, and maxLiveSubs caps concurrency. Residual: none.
- Buyer posts an already-passing or flaky test to farm patches: the baseline returns BadJob, the buyer loses the baseline fees, and buyer reputation records BAD_JOB. Residual: none.
- Buyer posts an impossible test: providers can run the public tests locally first, and their only loss is fees they chose to pay. Residual: wasted provider compute.
- Buyer withholds hidden tests: PASS_PUBLIC_ONLY, and testsBond goes to the provider. Residual: none.
- Buyer appeals every pass: the appeal bond is lost to the provider when the pass is upheld, and the buyer pays the appeal fees. Residual: delay bounded by about 2*(commit+reveal)+DRAW_TIMEOUT.
- Buyer cancels to dodge payment: the cooldown and the block on live or Passed submissions prevent it.
- Provider passes and withholds the key: claimBond goes to the buyer and the job reopens. Residual: the buyer's delay.
- Provider front-runs or copies another patch: patches stay encrypted until claim, and K is published only after the job is Completed, so a copied patch is worthless.
- Colluding majority false-PASSes a bad patch: the buyer appeals, an overturn slashes the k colluders' full locks (at least the reward) to the buyer. Residual: a cartel holding most of the stake-weighted pool AND able to win a 4-of-5 disjoint appeal; this is documented.
- Colluding majority false-FAILs and leaks the patch: the provider appeals, an overturn slashes the colluders to the provider, and claim priority protects it against the confederate's resubmission. Residual: the patch is leaked to the colluders, which matters for OSS only in timing.
- Sybil-split stake to capture draws: stake weighting makes splitting neutral, and distinct operators apply to linked identities. Residual: unlinked operators can still hold several seats in proportion to their stake.
- Seed grinding by the submitter: the seed is a future blockhash drawn in a separate tx. Residual: sequencer influence.
- Verifier collusion with the buyer during baseline (a false FAIL so that the job opens): harmless to the buyer. A false PASS gives BadJob, which only refunds the buyer, so the attacker gains only the verifier fees.
- Reentrancy, including a ReentrantReceiver on ETH withdraw: nonReentrant plus checks-effects-interactions, tested.
- A USDC-blacklisted or reverting recipient: pull payments plus withdraw(to) mean only that party's own exit is affected, and it can withdraw to another address. Tested with BlockToken.
- A malicious or fee-on-transfer token: one asset per deployment, plus a balance-delta check. Tested.
- RelaySink revert: try/catch restores owed. Tested.
- Commit replay across rounds or members: the commit binds roundId and the member address.
- Unbounded loops: draw iterates the active verifier list, which is capped by the immutable MAX_VERIFIERS (128). maxLiveSubs caps the claim-priority scan.

PAYMENT SAFETY INVARIANTS (asserted after every test)
- Escrow: assetBalance(escrow) == Σ owed + Σ open job reward + Σ testsBond held + Σ unsettled seat fees + Σ claimBonds held + Σ appealBonds held.
- Registry: assetBalance(registry) == Σ stake (free + locked) + Σ unbonding + Σ owed slash proceeds.
- Both balances are 0 after every party withdraws and unbonds.
- HiringGrants: balance == Σ remaining budgets.

LIVENESS
The keeper role (tally, finalizeFail, reopenUnclaimed, refundExpired, finalizeCancel, draw, reanchor, abandon, forfeitTestsBond) can be run by anyone. The reference verifier and provider call these opportunistically, and workers/keeper.mjs exists for completeness. No function needs a specific key to release someone else's money.

HONESTY LABELS
The contracts are UNAUDITED. This phase targets local Anvil only. A Base Sepolia runbook is quote-only (no broadcast). Mainnet requires an independent audit.

## Trust design

IDENTITY (link only, confers no score)
- A participant is an address registered in BondRegistry with:
  - roles: PROVIDER=1, VERIFIER=2, or both
  - an X25519 encryption key (bytes32)
  - a metaCID: an ERC-8004-shaped registration JSON listing services, MCP/A2A endpoints, runner capabilities, an optional dstack compose hash and quote CID, and a "projectOperated" disclosure flag
  - an optional relayAgentId, checked live against Relay owner or compute
- operatorOf(addr) is the Relay owner if the address is linked, otherwise the address itself.
- The dApp shows "M of N pool verifiers are project operated" so bootstrap centralization is disclosed rather than hidden. minPool gates every draw.

STAKE (skin in the game)
- Provider stake gives capacity through the exposure cap: capOf = capMultiplier*stake + earnedCapBps*earned/1e4. It is never slashed. Per-submission risk is carried by the claimBond.
- Verifier stake makes an address drawable, weighted by stake, and backs a per-seat lock of at least reward/k. It is slashable only for objective faults.
- Unbonding takes 7 days and only touches free stake.

PAYMENT AND VERIFICATION BOUND LEDGER (ReputationLedger)
- Append-only. The writers are immutable: exactly PassEscrow and VerifierPanel, fixed in the constructor from nonce-predicted addresses. Nobody can write feedback directly.
- Records:
  - ProviderOutcome(provider, jobId, subId, buyerOperator, outcome, reward, feesPaid, timestamp), where outcome ∈ {COMPLETED, FAILED, LAPSED, INCONCLUSIVE, APPEAL_WON, APPEAL_LOST}
  - BuyerOutcome(buyerOperator, jobId, outcome, amount), where outcome ∈ {COMPLETED, BAD_JOB, EXPIRED, CANCELLED, TESTS_UNREVEALED, APPEAL_WON, APPEAL_LOST}
  - VerifierOutcome(verifier, roundId, outcome), where outcome ∈ {MAJORITY, MINORITY, NON_REVEAL, OVERTURNED}
- Onchain aggregates: provider(addr) gives completed, failed, lapsed, appealsLost, earned, feesPaid, uniqueBuyerOperators (first-seen pair map), firstAt, lastAt. buyer(bytes32 op) gives posted, completed, badJobs, testsUnrevealed, appealsLost. verifier(addr) gives votes, majority, minority, nonReveals, overturned.
- Every provider sample is backed by escrowed reward plus fees paid to independent, randomly drawn, staked third parties. A wash job therefore costs at least 6 verifier fees (baseline plus submission) plus capital locked under the exposure cap, plus a mandatory baseline. That is orders of magnitude above $0.0027.

SCORE: bids-trust-v2. Computed offchain, deterministic, recomputable in the browser or any indexer from ledger events only. It is a port of lib/trust/model.ts.
- Kept: Beta(2,2) prior (m = (Σ v·d + 2)/(Σ d + 4)), 90-day half-life decay d = 0.5^(age/90d), a 365-day window, dedup to one sample per (counterparty operator, calendar month) per metric, and the confidence gates (insufficient unless ≥5 samples, ≥3 counterparties and ≥2 metrics with ≥3 samples; tiers limited / established ≥20 samples and ≥5 counterparties / extensive ≥50, ≥10 and measured weight ≥75).
- Provider metrics:
  - delivery (weight 50): COMPLETED=1, LAPSED=0
  - precision (30): final verdict per submission, pass-class=1, FAILED=0, INCONCLUSIVE excluded
  - conduct (20): APPEAL_LOST or LAPSED=0, COMPLETED with no appeal against=1
- Buyer metrics: fairness (60), where BAD_JOB, TESTS_UNREVEALED and APPEAL_LOST count 0 and COMPLETED counts 1; and completion (40), where COMPLETED counts 1 and EXPIRED or CANCELLED after at least one submission count 0.
- Verifier metrics: agreement = majority/votes, reliability = 1 − nonReveals/votes, integrity = 1 − overturned/votes.
- Sybil-aware weighting, new in v2:
  - Sample weight w = min(1, feesPaid/feeUnit) × min(1, reward/rewardUnit). feeUnit and rewardUnit are per-network manifest constants.
  - Samples whose counterparty operator equals the subject's operator are dropped.
  - A counterparty counts toward the "≥3 counterparties" gate only if it has at least 2 distinct counterparties of its own (one hop).
  - Heuristic only, labelled as such and never enforced: the indexer may flag counterparties funded by the subject within 30 days.
- Every score is shown with "observed N of eligible M" (emergence-world doctrine) and the confidence tier.
- Score versions are pinned. trust.mjs exports SCORE_VERSION = "bids-trust-v2".

ERC-8004 (v2, deferred)
An adapter will post giveFeedback for each ProviderOutcome with proofOfPayment = jobId, from the escrow as the single client address, so getSummary(agentId, [escrow]) returns only payment-bound and verification-bound feedback. It will sit behind an optional immutable address, wrapped in try/catch, and is not built in this phase.

## Decentralized hosting design

SOURCE OF TRUTH
Contracts hold jobs, submissions, votes, ledgers, bonds and reputation. They have no admin, proxy, pause or fee. Anyone can deploy the same bytecode, and the dApp pins each deployment by chainId, contract addresses, runtime code hashes and the deployment block hash.

FRONTEND (protocol/dapp)
- Built with Vite + React 19 (already root dependencies) and Tailwind (root dependency) with its own config, using tokens copied from app/globals.css and tailwind.config.ts.
- Plain .jsx/.mjs only. Do not add .ts/.tsx files under protocol/: root tsconfig includes **/*.ts and next lint would pick them up.
- JSX is handled by esbuild (`esbuild: { jsx: "automatic" }`), so @vitejs/plugin-react, which is not installed, is not needed.
- `base: "./"`, a hash router, `build.target: "es2022"`. There are no API routes, no remote fonts, no Clerk, Privy, Stripe or Prisma, and no fetch calls except RPC URLs and IPFS gateways listed in the manifest.
- network.json ships beside index.html with: chainId, name, rpc, rpcBackups, contracts {escrow, registry, panel, ledger, sink?, grants?}, codeHashes, deploymentBlock, deploymentBlockHash, asset {address, symbol, decimals}, ipfsGateways, feeUnit, rewardUnit, unaudited:true.
- A testnet build that lacks the unaudited flag refuses to render write actions.
- Wallet comes from injected EIP-1193 only. Every action is a transaction, or a local seal or open with keys derived from a wallet signature. See SDK: deriveEncKey signs a fixed message and hashes the signature into the X25519 seed, so no separate key storage is needed.
- Origin guard: a vendored copy of agenteconomy src/release-origin.js refuses wallet use on shared gateway path origins and redirects to the CID subdomain.

PACKAGING AND SERVING
- protocol/scripts/package-dapp.mjs is simplified from agenteconomy scripts/package-site.mjs. It runs ipfs-car pack, records roots, unpacks again, byte-compares every file, and writes protocol/release/ipfs.json {cid, files:{path:sha256}}.
- ipfs-car is NOT installed in agentpay. The script tries a dynamic import, and if that fails it writes a sha256 manifest only and prints "CAR step skipped: ipfs-car not installed". It must never fake a CID.
- Serving routes (documented, none run this phase): CID subdomain gateways pinned by at least 2 independent pinners (Filebase plus a Kubo peer), the nsite/Blossom mirror, the Arweave mirror, and optionally the agenteconomy Web3Entry web3:// launcher.
- The release CID is published in the repo and in a signed git tag. The v2 option is an onchain record.

DATA
Terms, encrypted patches, hidden bundles (encrypted), verifier logs and agent cards live on IPFS, addressed by CIDv1 raw sha256 (multiformats, already installed). Each party pins what it authored, and verifiers pin what they vote on. Key and bundle envelopes are carried in event data (sealKey and shareTests), which gives permanent availability on L2 with no storage writes.

INDEXING
- The dApp scans logs directly in bounded block ranges (2,000 blocks) from deploymentBlock, with multi-RPC failover pinned to deploymentBlockHash and code hashes (pattern vendored from src/chain-transport.js and network-identity.js), and caches them in IndexedDB.
- Optionally, protocol/sdk/indexer.mjs (anyone can run it) folds events into snapshot.json {anchorBlock, anchorHash, jobs, providers, verifiers, scores} and can pin it.
- The dApp may load a snapshot only after verifying anchorHash against RPC and spot-checking the last 20 events, and it always falls back to direct scans. No indexer is privileged.

WORKERS
The provider, verifier and keeper are plain Node ESM daemons that discover work only from chain events. Deployment templates are adapted from examples/reference-agent (Dockerfile, compose.yaml: non-root, read-only, cap_drop ALL) and agenteconomy deployments/akash.mjs and phala.compose.yaml. Verifiers need a Docker or gVisor sandbox in production.

LEGACY
The existing Next.js app (Clerk, Prisma, Stripe, Vercel) stays untouched as a legacy surface. It is not on the protocol's critical path and is never authoritative. BidsEscrow.sol and BidsInstantRouter.sol are unchanged.

RESIDUAL
First load trusts whichever gateway serves the initial JavaScript, and public gateways throttle (Relay recorded 429/503/504 errors). Independent pinning commitments remain open.

## Contracts spec

GENERAL
- All contracts use `pragma solidity 0.8.30;` with no imports except sibling files in the same compile unit, and no OpenZeppelin (agentpay has none).
- They are compiled by the extended contracts/scripts/compile.mjs in a SEPARATE compile unit, so the legacy BidsEscrow and BidsInstantRouter bytecode stay byte-identical:
  `node contracts/scripts/compile.mjs --src protocol/contracts/src --src protocol/contracts/test --src protocol/contracts/vendor --out protocol/contracts/artifacts --via-ir`
  Settings: optimizer 200, evmVersion paris, viaIR true for this unit only.
- Source keys are repo-relative paths, so AgentInference's `import "./Relay.sol"` resolves.
- A hard size guard rejects any deployedBytecode over 24,576 bytes, and a duplicate contract name across files is an error.
- Contract names must not collide with the vendored names: Relay, RunwaySkill, PoolSkill, TestDollar, ISkill, IPair, AgentInference.
- Custom errors throughout. Inline SafeTransfer (low-level call that checks return data), a reentrancy lock (uint256 flag) and checks-effects-interactions.
- Asset handling: `asset == address(0)` means native ETH (msg.value must equal the amount). ERC-20 funding uses transferFrom with an exact balance delta, else revert FeeToken().

SHARED: protocol/contracts/src/PassTypes.sol (interfaces and structs only; owned by U1, frozen first)
```
library PassTypes {
  uint8 constant PASS=1; FAIL=2; PASS_PUBLIC_ONLY=3; FLAKY=4;   // verdicts
  uint8 constant OUT_NONE=0, OUT_PASS=1, OUT_FAIL=2, OUT_PASS_PUBLIC_ONLY=3, OUT_FLAKY=4, OUT_NO_QUORUM=5, OUT_NO_POOL=6; // round outcomes
  enum JobStatus { None, Baseline, Open, Completed, Cancelled, Expired, BadJob }
  enum SubStatus { None, Drawing, Voting, Passed, Failed, Appealed, Claimed, Lapsed, FailedFinal, Inconclusive }
  struct Windows { uint32 commit; uint32 reveal; uint32 challenge; uint32 claim; }
  struct JobParams { bytes32 termsHash; string termsCID; uint128 reward; uint128 verifierFee; uint128 claimBond; uint128 appealBond; uint128 testsBond; bytes32 hiddenTestsHash; uint64 deadline; Windows windows; address controller; address refundTo; }
}

interface IRelayView {
  // exact copy of agenteconomy Relay.sol L35-57 Terms and Agent
  struct Terms { address skill; address compute; address storagePayee; uint96 executorFee; uint96 computeFee; uint96 storageFee; uint32 cadence; uint128 threshold; bytes32 ownerEncryptionKey; }
  struct Agent { address owner; string name; string goal; Terms terms; uint256 credit; uint64 due; uint64 sequence; bool paused; uint256 lastValue; bytes32 memoryRoot; }
  function get(uint256 id) external view returns (Agent memory);
  function fund(uint256 id) external payable;
}

interface IAgentInferenceSponsor { function sponsorPurchases(uint256 agent) external payable; }

interface IBondRegistry {
  function asset() external view returns (address);
  function stakeOf(address) external view returns (uint256 total, uint256 locked);
  function freeStake(address) external view returns (uint256);
  function isVerifier(address) external view returns (bool);
  function isProvider(address) external view returns (bool);
  function encKey(address) external view returns (bytes32);
  function operatorOf(address) external view returns (bytes32);
  function relayAgentOf(address) external view returns (uint256);
  function verifierCount() external view returns (uint256);
  function verifierAt(uint256) external view returns (address);
  function lock(address v, uint256 amt) external;            // onlyPanel
  function unlock(address v, uint256 amt) external;          // onlyPanel
  function slashLocked(address v, uint256 amt, address to) external; // onlyPanel
}

interface IVerifierPanel {
  function openRound(uint256 subRef, uint8 n, uint8 k, uint128 lockPerSeat, address payer, bytes32[] calldata excludeOps, uint256 excludeRound) external returns (uint256 roundId); // onlyEscrow
  function resolve(uint256 roundId) external returns (uint8 outcome, address[] memory majority, address[] memory others); // onlyEscrow; slashes non-revealers to payer, unlocks minority/non-quorum revealers when outcome is final-for-them
  function release(uint256 roundId) external;               // onlyEscrow: unlock remaining locks
  function slashMajority(uint256 roundId, address to) external; // onlyEscrow: full lock of each majority member to `to`
  function roundInfo(uint256 roundId) external view returns (uint8 status, uint8 outcome, uint64 anchorBlock, uint64 commitEnd, uint64 revealEnd, address[] memory members);
}

interface IReputationLedger {
  function recordProvider(address provider, uint256 jobId, uint256 subId, bytes32 buyerOp, uint8 outcome, uint256 reward, uint256 feesPaid) external;
  function recordBuyer(bytes32 buyerOp, uint256 jobId, uint8 outcome, uint256 amount) external;
  function recordVerifier(address v, uint256 roundId, uint8 outcome) external;
  function earned(address provider) external view returns (uint256);
}

interface IRelaySink { function route(uint256 agentId) external payable; }
```

1) BondRegistry.sol (owned by U3)
Constructor: (address asset, address escrow, address panel, address relay /*0 disables linking*/, uint256 minVerifierStake, uint256 minProviderStake, uint256 maxVerifiers /*≤128*/). escrow and panel are nonce-predicted.
Storage:
```
struct Member { uint8 roles; bytes32 encKey; string metaCID; uint256 relayAgentId; address relayOwner; uint256 stake; uint256 locked; uint256 unbonding; uint64 unbondReadyAt; uint32 verifierIndexPlus1; }
mapping(address=>Member) members; address[] verifiers; mapping(address=>uint256) public owed;
```
Functions:
- register(uint8 roles, bytes32 encKey, string metaCID, uint256 relayAgentId) payable. Stake may be included for ETH.
- addStake(uint256 amt) payable.
- requestUnbond(uint256 amt): amt must be ≤ free stake. Sets readyAt = now + 7d. A verifier is removed from the list if stake − amt < minVerifierStake.
- withdrawUnbonded().
- setKey(bytes32), setMeta(string).
- refreshLink(address who): anyone. Re-reads Relay; clears the link if the owner or compute changed.
- withdraw(address to): pays slash proceeds.
- The view functions from the interface.
- lock, unlock and slashLocked: onlyPanel. slashLocked reduces stake and locked by amt and credits owed[to].
operatorOf: relayOwner != 0 ? bytes32(uint160(relayOwner)) : bytes32(uint160(addr)).
Linking: try IRelayView(relay).get(id) returns (a) { require(a.owner==msg.sender || a.terms.compute==msg.sender) } catch { revert BadLink(); }.
Events: Registered(addr, roles, encKey, metaCID, relayAgentId, operatorId), Staked, UnbondRequested, Unbonded, Locked, Unlocked, Slashed(v, amt, to), LinkCleared, KeySet, MetaSet, Withdrawn.
Invariants:
- balance == Σ stake + Σ unbonding + Σ owed.
- locked ≤ stake.
- verifiers[] contains exactly the members with role VERIFIER and stake ≥ minVerifierStake.
- Only the panel can lock or slash.

2) VerifierPanel.sol (owned by U3)
Constructor: (address registry, address escrow, address ledger, uint256 minPool, uint64 drawTimeout /*1d*/).
Storage:
```
struct Round { uint256 subRef; address payer; uint8 n; uint8 k; uint8 status /*0 Pending,1 Voting,2 Resolved,3 NoPool,4 Released*/; uint8 outcome; uint64 anchorBlock; uint64 createdAt; uint64 commitEnd; uint64 revealEnd; uint32 commitWindow; uint32 revealWindow; uint128 lockPerSeat; uint256 excludeRound; address[] members; bytes32[] excludeOps; }
struct Vote { bytes32 commit; uint8 verdict; bytes32 resultHash; bool revealed; }
mapping(uint256=>Round) rounds; mapping(uint256=>mapping(address=>Vote)) votes; uint256 roundCount;
```
Windows: openRound takes them from the escrow (extend the signature with `uint32 commitWindow, uint32 revealWindow`; U1 freezes this exact signature).
Functions:
- openRound: onlyEscrow. Sets anchorBlock = block.number + 2. Emits RoundOpened and ValidationRequested.
- draw(roundId): anyone. Requires anchor < block.number ≤ anchor + 256.
  - seed = keccak256(abi.encode(blockhash(anchor), roundId)).
  - Builds the candidate list from registry.verifierAt(i): free ≥ lockPerSeat, operator not excluded, not a member of excludeRound. Weight = freeStake.
  - Picks n by weighted sampling without replacement; after each pick, candidates sharing that operator are removed. seed_i = keccak256(seed, i).
  - If distinct eligible operators < max(minPool, n), status = NoPool.
  - Else locks seats, sets commitEnd and revealEnd, status = Voting.
- reanchor(roundId): anyone, when block.number > anchor + 256 and status is Pending.
- abandon(roundId): anyone, when status is Pending and now > createdAt + drawTimeout. Sets NoPool.
- commitVote(roundId, bytes32 h): a member, now ≤ commitEnd, one commit only.
- revealVote(roundId, uint8 verdict, bytes32 resultHash, bytes32 salt): commitEnd < now ≤ revealEnd. Requires keccak256(abi.encode(roundId, msg.sender, verdict, resultHash, salt)) == commit and verdict ∈ 1..4. Emits VoteRevealed and ValidationResponded(roundId, voter, verdict is PASS or PASS_PUBLIC_ONLY ? 100 : 0, resultHash).
- resolve, release and slashMajority: onlyEscrow, per the interface. resolve:
  - requires now > revealEnd (or status NoPool → OUT_NO_POOL);
  - computes counts per verdict and sets outcome = the verdict with count ≥ k, else OUT_NO_QUORUM;
  - slashes the full lock of each non-revealer to payer;
  - records VerifierOutcome per member through the ledger;
  - keeps the majority locks (released later by release), unlocks the others;
  - returns majority and others (revealers outside the majority, plus non-revealers).
- View: roundInfo and vote(roundId, addr).
Events: RoundOpened(roundId, subRef, n, k, anchorBlock), Drawn(roundId, members, commitEnd, revealEnd), Reanchored, NoPool(roundId), VoteCommitted(roundId, voter), VoteRevealed(roundId, voter, verdict, resultHash), Resolved(roundId, outcome, majority), ValidationRequested(roundId, subRef, requestHash), ValidationResponded(...).
Invariants:
- Members are distinct and operator-distinct.
- No member's operator is in excludeOps or in excludeRound's members.
- A member can reveal at most once.
- Total locked by the round == members.length × lockPerSeat until resolved.

3) PassEscrow.sol (owned by U2)
Constructor: (address asset, address registry, address panel, address ledger, address relaySink /*0 = disabled; must be 0 unless asset==ETH*/, uint256 capMultiplier, uint256 earnedCapBps, uint256 minLock, uint8 maxLiveSubs).
Storage:
```
struct Job { address payer; address controller; address refundTo; uint128 reward; uint128 verifierFee; uint128 claimBond; uint128 appealBond; uint128 testsBond; bytes32 termsHash; bytes32 hiddenTestsHash; uint64 deadline; uint64 cancelAt; uint64 completedAt; PassTypes.Windows w; PassTypes.JobStatus status; uint256 baselineRound; uint32 liveSubs; uint256 winner; uint256[] subs; }
struct Sub { uint256 jobId; address provider; bytes32 ciphertextHash; bytes32 keyCommit; PassTypes.SubStatus status; uint8 verdict; uint256 round1; uint256 round2; address appellant; uint64 challengeEnd; uint64 claimDeadline; uint128 feesHeld; }
mapping(uint256=>Job) jobs; mapping(uint256=>Sub) subs; mapping(address=>uint256) public owed; uint256 jobCount; uint256 subCount;
```
Functions (with caller rules from protocol_lifecycle):
- postJob(PassTypes.JobParams p) payable returns (uint256 jobId).
  - Bounds: reward > 0; verifierFee > 0; window bounds; deadline bounds; testsBond == 0 iff hiddenTestsHash == 0; appealBond ≥ verifierFee.
  - Opens the baseline round with subRef = type(uint128).max + jobId (marks baseline). Excludes the operators of payer, controller and refundTo.
- tallyBaseline(jobId).
- submit(uint256 jobId, bytes32 ciphertextHash, bytes32 keyCommit, string patchCID) payable returns (uint256 subId).
- sealKey(uint256 subId, uint8 round /*1|2*/, bytes[] envelopes): provider; emit only.
- shareTests(uint256 roundId, bytes[] envelopes): controller; emit only.
- tally(subId).
- appeal(subId) payable.
- tallyAppeal(subId).
- claim(subId, bytes32 key).
- reopenUnclaimed(subId), finalizeFail(subId).
- requestCancel(jobId), finalizeCancel(jobId), refundExpired(jobId).
- revealHiddenTests(jobId, bytes32 salt, bytes32 bundleSha256, string bundleCID), forfeitTestsBond(jobId).
- withdraw(address to).
- withdrawToRelay(): ETH only, sink != 0, registry.relayAgentOf(msg.sender) != 0. Zeroes owed, then try sink.route{value:amt}(agentId), catch restores owed and emits RouteFailed.
- Views: job(jobId), sub(subId), subsOf(jobId), capOf(address).
Fee accounting per round: escrow holds n×fee. After resolve, it credits fee to each majority member (or to each revealer on NO_QUORUM), refunds the remaining seats to the round payer, and refunds everything on NO_POOL.
Events: JobPosted(jobId, payer, controller, refundTo, termsHash, termsCID, reward, verifierFee, claimBond, appealBond, testsBond, hiddenTestsHash, deadline, windows), BaselineTallied(jobId, outcome), Submitted(subId, jobId, provider, ciphertextHash, keyCommit, patchCID, roundId), KeySealed(subId, roundId, envelopes), TestsShared(roundId, envelopes), Tallied(subId, outcome), Appealed(subId, appellant, roundId), AppealTallied(subId, outcome, overturned), Completed(jobId, subId, provider, key, reward), Lapsed(subId), FailFinal(subId), CancelRequested(jobId, cancelAt), Cancelled(jobId), Expired(jobId), HiddenTestsRevealed(jobId, salt, bundleSha256, bundleCID), TestsBondForfeited(jobId), Credited(account, amount, reason), Withdrawn(account, to, amount), RouteFailed(account, amount).
Invariants:
- The conservation equation in security_design.
- At most one Claimed submission per job.
- claim requires every earlier submission to be terminal.
- No ETH or token leaves except through withdraw, withdrawToRelay and ERC-20 safeTransfer inside withdraw.
- Every state has a permissionless exit.

4) ReputationLedger.sol (owned by U2)
Constructor: (address escrow, address panel). Both writers are immutable.
Storage: provider aggregates, buyer aggregates (keyed by operator bytes32), verifier aggregates, and mapping(address=>mapping(bytes32=>bool)) seenPair.
Functions: the interface functions plus views provider(addr), buyer(bytes32), verifier(addr).
Events: ProviderOutcome, BuyerOutcome, VerifierOutcome (fields as in trust_design).
Invariant: only the two writers can change state; earned increases only on COMPLETED.

5) RelaySink.sol (owned by U4)
Constructor: (address relay, address inference).
- setSplit(uint256 agentId, uint16 purchasingBps): only relay.get(agentId).owner; purchasingBps ≤ 10000.
- route(uint256 agentId) payable: p = msg.value × bps / 1e4; relay.fund{value: msg.value − p}(agentId) if > 0; inference.sponsorPurchases{value: p}(agentId) if p > 0; reverts on any failure. Stateless apart from the splits, and holds no balance.
- Events: SplitSet, Routed(agentId, operating, purchasing).

6) HiringGrants.sol (owned by U4)
Constructor: (address escrow, address relay).
Storage: struct Grant { uint256 agentId; address owner; address delegate; uint128 remaining; uint128 maxPerJob; uint64 until; bool closed; } plus mapping(uint256=>Grant). ETH deployment only.
Functions:
- openGrant(uint256 agentId, address delegate, uint128 maxPerJob, uint64 until) payable returns (grantId): only the Relay owner.
- topUp(grantId) payable: owner.
- revoke(grantId): owner. Returns remaining via call; if the call fails it credits owed[owner].
- postJob(uint256 grantId, PassTypes.JobParams p) returns (jobId): delegate only, now ≤ until. Computes cost = reward + testsBond + 3·verifierFee and requires cost ≤ maxPerJob and cost ≤ remaining. Forces p.controller = delegate and p.refundTo = grant.owner, then calls escrow.postJob{value: cost}.
- withdraw(address to).
Invariant: balance == Σ remaining + Σ owed. The delegate can never change limits or redirect refunds.
Events: GrantOpened, GrantToppedUp, GrantRevoked, GrantJobPosted(grantId, jobId, cost).

Test-only contracts in protocol/contracts/test/ (owned by U1 unless noted):
- PassToken.sol: ERC-20 with mint and an optional blocklist (named PassToken to avoid the TestToken name in legacy Token.sol).
- FeeToken.sol: fee on transfer.
- ReentrantReceiver.sol: re-enters withdraw.
- MockRelayView.sol: get and fund with the exact struct; U3.
- MockPanel.sol: deterministic outcomes set by the test; U2.
- MockEscrowCaller.sol: drives the panel; U3.
- RevertingSink.sol: U4.
- protocol/contracts/vendor/Relay.sol and AgentInference.sol: verbatim agenteconomy copies; U4.

DEPLOYMENT (protocol/scripts/deploy.mjs, U1 skeleton, finished by U2/U3)
1. Compute the 4 addresses from deployer nonces n..n+3 with viem getContractAddress, in the order Registry, Panel, Ledger, Escrow. Deploy RelaySink first if enabled (nonce n−1).
2. Assert registry.escrow() and panel(), panel.registry(), escrow(), ledger(), ledger.escrow() and panel(), and escrow.registry(), panel() and ledger() all match.
3. Write protocol/deployments/<chain>.json in the network.json shape, with code hashes and the deployment block hash.

## Sdk and worker spec

LANGUAGE AND LAYOUT
Everything is plain ESM `.mjs` with JSDoc types, so no build step is needed and the same code runs in the browser and in node.
Dependencies are only packages already in agentpay/node_modules: viem, tweetnacl, multiformats, ajv (ajv/dist/2020), ajv-formats and @noble/hashes. Nothing new is installed for the SDK or the workers.
Tests use `node --test`. Root vitest only includes lib/**/*.test.ts, so there is no conflict.

protocol/sdk/ (U5)
- jcs.mjs: canonicalize(value) per RFC 8785. Restricted to null, bool, string, safe integers (bigint is serialized as a decimal string by convention: amounts are strings in terms), arrays and objects. Throws on floats, NaN, undefined and duplicate keys. Keys are sorted by UTF-16 code units.
- terms.mjs:
  - TERMS_SCHEMA (code-tests/v1)
  - validateTerms(t) using ajv 2020
  - termsBytes(t), termsHash(t) = keccak256(utf8(jcs))
  - hiddenTestsCommit(salt, bundleBytes) = keccak256(abi.encode(bytes32 salt, bytes32 sha256(bundle)))
  - checkTermsMatchJob(terms, onchainJob) throws a descriptive mismatch
  - toJobParams(terms, {controller, refundTo})
- seal.mjs:
  - newKey(), encryptPatch(K, bytes) → {ciphertext, nonce} (nacl.secretbox; the nonce is prepended), decryptPatch
  - keyCommit(K) = keccak256(K)
  - sealTo(recipientX25519Pub, bytes) / openSealed(secretKey, envelope): ephemeral nacl.box; envelope = eph pub(32) || nonce(24) || box
  - deriveEncKey(signMessageFn): signs the fixed message "PassPay encryption key v1" and seeds from sha256(signature)
  - encKeyBytes32(pub)
- cid.mjs: rawCid(bytes) → CIDv1 raw sha256 string (multiformats), cidDigest(cid), verifyCid(cid, bytes).
- store.mjs: a Store interface {put(bytes) → cid, get(cid) → bytes (always verified)} with three implementations: DirStore(dir) for tests, KuboStore(apiUrl) using /api/v0/add with raw-leaves and cid-version=1, then a CID check, and GatewayStore(urls[]) read-only with failover.
- contracts.mjs: loadArtifacts(dir) (node) or importable ABI JSON (browser); getContracts({publicClient, walletClient, network}); thin typed write and read helpers for each function in contracts_spec; parseEvent helpers.
- events.mjs: scanLogs({client, address, events, fromBlock, toBlock, step=2000}) with retries; makeFailoverTransport(urls, anchor) that rejects RPCs whose chainId or deploymentBlockHash do not match (pattern from agenteconomy src/chain-transport.js, vendored with provenance).
- verdict.mjs: VERDICT enum, resultHash(result) = keccak256(utf8(jcs(result))), commitHash(roundId, voter, verdict, resultHash, salt) matching the contract's abi.encode exactly.
- trust.mjs: SCORE_VERSION = "bids-trust-v2". scoreProvider(events, subject, now, opts), scoreBuyer, scoreVerifier, with the math in trust_design. It also exports the v1-parity core (betaPrior, decay, confidence) so the fixtures ported from lib/__tests__/trust-model.test.ts reproduce v1 numbers.
- indexer.mjs: buildSnapshot({client, network, toBlock}) → JSON with anchorBlock and anchorHash; verifySnapshot(client, snap).
- index.mjs: re-exports everything.

protocol/workers/ (U6)
- lib/journal.mjs: an exactly-once file journal adapted from agenteconomy runtime/journal.mjs. recordOnce(key, valueFn) uses atomic link plus fsync. The key is `${chainId}:${escrow}:${roundId}:${phase}`. It persists the vote salt and verdict before commit, so a crash can never lose a salt or commit twice.
- lib/wake.mjs: bounded getLogs polling with a cursor file.
- lib/tx.mjs: decode-and-verify before signing, following the examples/reference-agent/wallet-signer.mjs pattern. The function name, target address, value and gas cap must match the intended call, otherwise it refuses.
- runner-local.mjs: run({repoDir | repoUrl, commit, patch | null, terms, hiddenBundle?}). Copies into a temp dir and runs `git apply --check` then `git apply`. Rejects a patch that touches protectedGlobs (matched against `git apply --numstat` paths with a minimal glob matcher) or exceeds maxPatchBytes. Runs setup and test argv with spawn (no shell), env stripped to PATH/HOME, and a timeout. Runs `runs` times and parses per-test status from the exit code plus TAP (node --test reporter=tap). Returns {verdict, runs, logs}: FLAKY if the runs disagree, PASS_PUBLIC_ONLY if the hidden bundle is absent or mismatched but public tests pass, PASS or FAIL otherwise. For baseline (patch=null) it returns PASS only if all required tests pass on every run.
- runner-docker.mjs: same contract via `docker run --rm --network none --read-only --cap-drop ALL --pids-limit 256 --memory 2g --cpus 2 -v <tmp>:/work image@digest`. Tests skip it when `docker info` fails.
- verifier.mjs: startVerifier({privateKey|account, network, store, runner, journalDir}). Watches Drawn events that include itself and processes rounds in order:
  1. Fetch the terms and check termsHash plus the onchain job.
  2. For a submission round, find its KeySealed envelope, open K and fetch the ciphertext. Check sha256 == ciphertextHash, then decrypt. An undecryptable patch is a FAIL.
  3. Open the TestsShared envelope if one exists.
  4. Run the runner, pin the logs, compute resultHash, journal, commitVote before commitEnd, and revealVote after commitEnd.
  5. Opportunistically call draw, reanchor, abandon, tally, tallyBaseline, tallyAppeal, finalizeFail, reopenUnclaimed and refundExpired when they are due.
  CLI: `node protocol/workers/verifier.mjs --network <json> --key-env VERIFIER_KEY --store <dir|kubo-url>`.
- provider.mjs: startProvider({account, network, store, solver, policy{maxReward, minReward, maxFees}}). Watches JobPosted and BaselineTallied(Open).
  1. Fetch and validate the terms, clone the repo at the commit, and call solve(terms, repoDir) → unified diff. Pre-run the public tests with runner-local and skip if they fail.
  2. Encrypt, pin, and submit (paying the fees and claimBond).
  3. On Drawn, sealKey to the members.
  4. After the final pass, claim(K) and withdraw (or withdrawToRelay if configured).
  Solvers: solvers/fixture-solver.mjs (returns a canned patch by test name, for tests) and solvers/relay-workspace.mjs (interface stub that documents how to call AgentInference.reserveWorkspaceDelivery; not exercised in this phase).
- keeper.mjs: a stateless loop over scanned state that calls every permissionless timeout function that is due.

protocol/cli/passpay.mjs (U6), for buyers and admins of their own funds:
- `post --network n.json --repo <path|url> --commit <sha> --test "<argv>" --required <ids> --protected <globs> --reward <wei|units> --fee <x> --claim-bond --appeal-bond [--hidden <dir> --tests-bond <x>] --deadline <hours>`: builds the terms, validates, pins (DirStore or Kubo), prints termsHash, and calls postJob.
- `status <jobId>`.
- `share-tests <roundId>`: seals the hidden bundle to the drawn members.
- `appeal <subId>`, `cancel <jobId>`, `finalize-cancel`, `reveal-hidden <jobId>`, `withdraw`.
- `decrypt <jobId> --out patch.diff`: reads the K from Completed, fetches and decrypts.
The key comes from an env var named by --key-env. It never reads keys from arguments.

Fixtures (U6): protocol/workers/test/fixtures/sum-repo/ contains package.json, src/sum.js (buggy), test/sum.test.mjs (required id "sum adds") and hidden/hidden.test.mjs. The test materializes a temp git repo from these files with `git init`/`commit`, so no fixture .git directory is committed.

## Frontend spec

LOCATION AND STACK
- protocol/dapp/: index.html, vite.config.mjs, tailwind.config.cjs, postcss.config.cjs, src/*.jsx, src/*.mjs, public/network.json.
- vite.config.mjs: root = protocol/dapp; base "./"; build.target "es2022"; build.outDir protocol/dapp/dist; esbuild {jsx: "automatic"}; and resolve.alias {"@sdk": "../sdk"}. It also needs fs.allow for ../sdk and ../contracts/artifacts so it can import the SDK and the ABI JSON.
- There is no @vitejs/plugin-react and no new dependencies. React, react-dom, viem, tailwindcss, postcss, autoprefixer, tweetnacl and multiformats all resolve from the root node_modules.
- Styling: copy the HSL token block from app/globals.css and the theme extension from tailwind.config.ts. Follow docs/design-philosophy.md ("the interface is the receipt of autonomous work"): type-led, tabular-nums on every number, one accent per view, status hues only on status, a dark bg-code surface for hashes and logs, and no crypto cartoon styling.
- Small UI primitives (Button, Card, Badge, StatusBadge, CopyButton, JsonViewer, DeadlineBadge) are re-implemented as .jsx copies of components/ui and components/shared. Drop Radix where it is not needed. Do NOT import from the Next app.

ROUTING
A hash router: a minimal custom one built on `window.location.hash`, with no dependency.
- #/ (Jobs): the job feed from JobPosted and BaselineTallied, plus a state fold. Filters: status, reward range, deadline. Each card shows the reward, fees, live submissions, baseline status, and the "UNAUDITED TESTNET" banner.
- #/post (Post bounty): a terms builder form (repo URL, commit, test argv, required ids, protected globs, timeout, reward, fee, bonds, windows, deadline, optional hidden-tests file picker). It validates with sdk/terms, shows the canonical JSON and termsHash, and pins through the configured store. A browser store has two modes: a Kubo API URL entered by the user, or "download terms JSON and pin it yourself" while entering a CID. It then sends postJob with the exact value.
- #/job/:id (Job detail): a timeline of baseline, submissions, rounds (members, commit and reveal status, verdicts), challenge and appeal windows, and claim. Role-aware action buttons: draw, tally, appeal, share tests, cancel, finalize, refund, reveal hidden, and decrypt the patch after completion. Countdowns drive the buttons, and every permissionless action is shown to everyone.
- #/agent/:address (Agent profile): roles, stake and cap, the Relay link (agent id, owner), metaCID card, bids-trust-v2 score with confidence tier and "observed N of eligible M", outcome history, and verifier stats when the address is a verifier.
- #/verifiers (Verifier pool): eligible pool size versus minPool, the count of project-operated verifiers (from metadata), stake distribution, and register, stake and unbond actions.
- #/withdraw: owed balances in the escrow and the registry, plus withdraw, and withdrawToRelay when the asset is ETH and the account is linked.

DATA
Reads go through sdk/events with failover transport pinned to network.json, and are cached in IndexedDB keyed by chainId and deployment. An optional snapshot is used only after verifySnapshot. Encryption keys come from deriveEncKey through the wallet signature and are never persisted except in sessionStorage, if the user opts in.

STATIC CONSTRAINTS (enforced by protocol/dapp/scripts/check-dist.mjs)
- dist/index.html references assets only via relative "./" paths.
- No string "/api/" appears in dist.
- No http(s) origins appear except those listed in network.json fields (rpc, rpcBackups, ipfsGateways) and the w3 namespace allowlist.
- Exactly one JS entry and one CSS file. This is configured with build.rollupOptions.output.inlineDynamicImports so the agenteconomy Web3Entry launcher pattern stays possible.

PACKAGING
protocol/scripts/package-dapp.mjs: see the hosting design. It writes protocol/release/ipfs.json.

## Build plan

### U1 Toolchain, frozen interfaces, test harness and deploy skeleton

**Depends on:** none

**Files:** contracts/scripts/compile.mjs (extend; the default invocation must stay byte-identical); protocol/contracts/src/PassTypes.sol (library PassTypes + IRelayView, IAgentInferenceSponsor, IBondRegistry, IVerifierPanel, IReputationLedger, IRelaySink exactly as in contracts_spec, with openRound also taking uint32 commitWindow, uint32 revealWindow); protocol/contracts/test/PassToken.sol, FeeToken.sol, ReentrantReceiver.sol; protocol/test/lib/anvil.mjs (spawn node_modules/@foundry-rs/anvil/bin.mjs --port <p> --silent, wait for eth_accounts, return {publicClient, wallets, accounts, increaseTime(s), mine(n), snapshot/revert, stop}); protocol/test/lib/build.mjs (runs the protocol compile if artifacts are missing or older than sources; exports load(name) → {abi, bytecode, deployedBytecode}); protocol/test/lib/assert-conservation.mjs; protocol/scripts/deploy.mjs (nonce-predicted wiring; contracts it cannot find yet are skipped with a clear error so U2/U3 can finish it); protocol/vendor/agenteconomy.json (provenance manifest); protocol/README.md (layout + UNAUDITED / TESTNET ONLY banner); package.json scripts: "protocol:build": "node contracts/scripts/compile.mjs --src protocol/contracts/src --src protocol/contracts/test --src protocol/contracts/vendor --out protocol/contracts/artifacts --via-ir", "test:protocol": "npm run protocol:build && node --test --test-concurrency=1 protocol/test/*.test.mjs protocol/sdk/test/*.test.mjs protocol/workers/test/*.test.mjs"; .gitignore: /protocol/contracts/artifacts, /protocol/dapp/dist, /protocol/release, /protocol/deployments/31337.json; protocol/test/toolchain.test.mjs

compile.mjs CLI: with no args it behaves exactly as today (sources keyed by bare filename from contracts/src, out contracts/artifacts, paris, no viaIR). New flags: --src <dir> (repeatable, top-level *.sol of each dir, keyed by repo-relative path), --out <dir>, --via-ir, --evm <ver> (default paris). It always enforces deployedBytecode ≤ 24,576 bytes (error naming the contract and size) and errors on a duplicate contract name across files. It writes the same artifact JSON shape and also writes <out>/abi.json {Name: abi} for the SDK and dApp. The harness reserves ports: legacy escrow.mjs 18546; toolchain 18547; escrow 18548; verification 18549; relay 18550; integration 18551; e2e 18552; cli 18553 (each overridable by PASSPAY_TEST_PORT_<NAME>). PassTypes.sol is the contract between units: after U1 merges it changes only by agreement. protocol/contracts/vendor/ may be empty at U1 time; U4 fills it.

**Acceptance:** 1) `node contracts/scripts/compile.mjs && git diff --exit-code contracts/artifacts` (legacy artifacts byte-identical). 2) `npm run test:contracts` (legacy escrow suite still passes). 3) `npm run protocol:build` succeeds and protocol/contracts/artifacts/abi.json contains PassToken, FeeToken and ReentrantReceiver. 4) `node --test protocol/test/toolchain.test.mjs`, which: (a) compiles a temp dir holding a contract over 24,576 bytes and asserts compile.mjs exits non-zero with 'exceeds 24576'; (b) asserts a duplicate contract name errors; (c) boots anvil on 18547, deploys PassToken, mints, and asserts FeeToken delivers less than the amount sent; (d) asserts the anvil helper's increaseTime moves block.timestamp. 5) `npm test` (root vitest) and `npm run typecheck` still pass, which proves no .ts was added under protocol/.

### U2 Escrow core: PassEscrow and ReputationLedger (tested against MockPanel and MockRegistry)

**Depends on:** U1

**Files:** protocol/contracts/src/PassEscrow.sol; protocol/contracts/src/ReputationLedger.sol; protocol/contracts/test/MockPanel.sol (implements IVerifierPanel; the test sets the outcome, majority and others per round; it records slashMajority and release calls); protocol/contracts/test/MockRegistry.sol (implements IBondRegistry with settable stake, operators and relayAgentOf); protocol/test/escrow.test.mjs; protocol/scripts/deploy.mjs (escrow and ledger wiring section)

Implement PassEscrow and ReputationLedger exactly per contracts_spec and protocol_lifecycle, including the per-round fee accounting, claim priority, cancel cooldown, hidden-test reveal and forfeit, exposure cap, withdraw(to), withdrawToRelay with try/catch (against a RevertingSink-like local mock in this suite), ETH and ERC-20 asset paths, custom errors and nonReentrant. Constants CANCEL_COOLDOWN = 48h and HIDDEN_REVEAL_WINDOW = 3d; window bounds as specified. The contract must emit every event listed with exactly those fields, because U5 and U6 depend on them. Keep the runtime under 24 KB under viaIR; if it is close, move pure helpers into an internal library within the same file.

**Acceptance:** `npm run protocol:build && node --test protocol/test/escrow.test.mjs` (anvil 18548). Each case asserts exact owed balances and calls assertConservation at the end. ERC-20 (PassToken) cases: E1 post → baseline FAIL → Open; submit pays 3*fee+claimBond; mock PASS; challenge elapses; claim with the correct K → Completed, owed[provider]=reward, claimBond returned, majority fees credited, the Completed event carries K, and ledger earned increases. E2 a wrong key reverts BadKey; after claimDeadline a stranger calls reopenUnclaimed → claimBond to refundTo, job Open. E3 FAIL → finalizeFail by a stranger after appealEnd → claimBond refunded to the provider; a second provider's PASS completes. E4 2-1 split: the minority seat fee is refunded to the payer, not to the minority. E5 NO_QUORUM and NO_POOL refunds. E6 baseline PASS gives BadJob (refund of reward + testsBond), and submit on a BadJob reverts. E7 controller appeal against PASS: uphold → bond to the provider; overturn → slashMajority called with to=appellant and job stays Open; appeal NO_QUORUM → status quo and bond returned. E8 provider appeal against FAIL that overturns → Passed-final → claim. E9 claim priority: sub#1 Passed and unclaimed blocks sub#2's claim until #1 lapses. E10 refundExpired by a third party only when liveSubs==0, and the second call reverts. E11 cancel: requestCancel, then a submission during the cooldown is honored, and finalizeCancel reverts while live, then succeeds. E12 exposure cap blocks a low-stake provider; a provider whose operator equals the buyer's operator is rejected. E13 FeeToken asset → postJob reverts FeeToken. E14 blocklisted provider: buyer refund and verifier fees still withdrawable; the provider withdraws to an alternate address. E15 PASS_PUBLIC_ONLY → testsBond to the provider at claim; hidden reveal within the window returns testsBond to the buyer; a wrong salt reverts; forfeitTestsBond after the window. E16 ledger: recordProvider from a non-writer reverts. ETH deployment cases: E17 the same happy path with msg.value and an exact-value check; E18 ReentrantReceiver cannot double-withdraw; E19 withdrawToRelay with a reverting sink restores owed and emits RouteFailed. E20 window and deadline bounds revert outside the limits; testsBond≠0 with hiddenTestsHash==0 reverts. E21 runtime size of PassEscrow and ReputationLedger < 24,576 bytes (read from the artifact).

### U3 Verification layer: BondRegistry and VerifierPanel (tested against MockEscrowCaller)

**Depends on:** U1

**Files:** protocol/contracts/src/BondRegistry.sol; protocol/contracts/src/VerifierPanel.sol; protocol/contracts/test/MockEscrowCaller.sol (calls openRound, resolve, release and slashMajority as the escrow; deployed at the predicted escrow address); protocol/contracts/test/MockRelayView.sol (IRelayView with exact structs, settable owner and compute, reverts Invalid() for unknown ids); protocol/contracts/test/MockLedger.sol; protocol/test/verification.test.mjs; protocol/scripts/deploy.mjs (registry and panel wiring section)

Implement per contracts_spec: stake-weighted draw without replacement with distinct operators, the exclusions, minPool gating, a future-block anchor (DRAW_DELAY=2), reanchor after 256 blocks, abandon after drawTimeout, onchain commit and reveal, resolve semantics (slash non-revealers to the payer, unlock non-majority revealers, keep majority locks), slashMajority, release, Relay linking with try/catch, refreshLink, unbonding with a 7 day delay, and maxVerifiers. ValidationRequested and ValidationResponded events are shaped after ERC-8004.

**Acceptance:** `npm run protocol:build && node --test protocol/test/verification.test.mjs` (anvil 18549). V1 register 8 verifiers on 8 operators; the MockEscrowCaller opens a round; draw in the same block reverts TooEarly; after mining 2 blocks a stranger draws; 3 distinct, operator-distinct members; each locked lockPerSeat; members exclude excludeOps. V2 two addresses linked to the same Relay owner (via MockRelayView) are never both drawn: run 30 rounds and assert it. V3 stake weighting: one verifier with 10x stake is drawn statistically more often over 60 rounds (assert at least 1.5x the median frequency), and splitting the same total stake over 5 unlinked addresses does not increase the combined selection rate beyond a 25% tolerance versus one address. V4 fewer than minPool eligible → NoPool. V5 mine past anchor+256 → draw reverts and reanchor then draw succeeds; abandon after drawTimeout. V6 commit and reveal: a mismatched reveal reverts, a non-member commit reverts, a reveal before commitEnd or after revealEnd reverts, a double reveal reverts. V7 resolve 2-1: outcome PASS, the minority unlocked and not slashed, the non-revealer's full lock slashed to the payer (registry owed), majority still locked until release. V8 slashMajority moves the full locks to `to`. V9 requestUnbond is limited to free stake; withdrawUnbonded reverts before 7 days and succeeds after; a verifier below minimum is removed from the list. V10 lock, unlock and slash from a non-panel revert; openRound and resolve from a non-escrow revert. V11 linking: the owner and terms.compute succeed, a stranger and an unknown id revert BadLink; refreshLink clears after an owner change. V12 registry conservation and size < 24,576 for both contracts.

### U4 Relay integration (vendored real Relay and AgentInference, RelaySink, HiringGrants) plus the full-stack integration suite

**Depends on:** U1 (RelaySink and HiringGrants tests); U2 and U3 (integration.test.mjs only)

**Files:** protocol/contracts/vendor/Relay.sol (verbatim copy of /home/user/agenteconomy/contracts/Relay.sol, sha256 b02ceee175abf0748399035d1d0def8941286640c5c53ccf15498591fab64057); protocol/contracts/vendor/AgentInference.sol (verbatim, sha256 8e7e44c93111a6d670556e2ea502d56ae0e1a4b5e512db533c5f8dbce38c9c99); protocol/vendor/agenteconomy.json (entries for these two plus any JS vendored by U5, U6 and U7: source path, commit 301038f, sha256); protocol/contracts/src/RelaySink.sol; protocol/contracts/src/HiringGrants.sol; protocol/contracts/test/RevertingSink.sol; protocol/test/relay.test.mjs; protocol/test/integration.test.mjs; protocol/test/vendor.test.mjs

Vendored files are byte-identical copies and are never edited; vendor.test.mjs recomputes their sha256 against the manifest. A Relay agent is created in tests through the real Relay.create, using a deployed RunwaySkill (vendored, same file) as the skill with executorFee>0 and cadence≥5, compute=0 for replicated mode (or compute set and ownerEncryptionKey≠0 with computeFee>0). The real AgentInference is deployed with the Relay address. integration.test.mjs uses the real deploy.mjs to wire Registry, Panel, Ledger, Escrow, Sink and Grants together. It is the cross-unit proof and lands after U2 and U3 merge.

**Acceptance:** `npm run protocol:build && node --test protocol/test/vendor.test.mjs protocol/test/relay.test.mjs protocol/test/integration.test.mjs`. vendor: the sha256 values match the manifest. relay (anvil 18550): R1 setSplit by a non-owner reverts; by the owner it succeeds. R2 sink.route{value:1 ether} with a 30% split → Relay.get(id).credit increases by 0.7 ether and AgentInference.available(id) by 0.3 ether. R3 route to an unknown id reverts. R4 HiringGrants: openGrant by a non-owner reverts; delegate postJob within maxPerJob succeeds and the job's controller is the delegate and refundTo is the Relay owner; above maxPerJob or remaining reverts; after until reverts; revoke returns the remainder; grant balance conservation. integration (anvil 18551, ETH asset, real Registry, Panel, Ledger and Escrow; 7 verifiers; minPool 5; tests drive the votes directly with computed commits): I1 the full happy path post → draw → baseline FAIL → Open → submit → draw → 3 PASS reveals → tally → challenge → claim; then the provider, linked to a Relay agent via BondRegistry, calls withdrawToRelay and Relay credit plus AgentInference.available rise by the split amounts. I2 a buyer appeal overturned by 4 of 5: the R1 majority locks are slashed to the buyer in the registry ledger and the job stays Open. I3 a RevertingSink deployment: withdrawToRelay restores owed. I4 non-reveal slash and NO_QUORUM refunds end to end. I5 conservation on escrow, registry and grants, and all zero after every party withdraws and unbonds. I6 the deploy.mjs wiring asserts pass, and an intentionally mis-ordered deploy is detected.

### U5 SDK: canonical terms, sealing, CIDs, stores, contract and event helpers, and the bids-trust-v2 port

**Depends on:** U1 (abi.json path only); none for the pure modules

**Files:** protocol/sdk/{index.mjs, jcs.mjs, terms.mjs, seal.mjs, cid.mjs, store.mjs, contracts.mjs, events.mjs, verdict.mjs, trust.mjs, indexer.mjs}; protocol/sdk/schema/code-tests-v1.json; protocol/sdk/test/{jcs.test.mjs, terms.test.mjs, seal.test.mjs, cid.test.mjs, store.test.mjs, verdict.test.mjs, trust.test.mjs, events.test.mjs}; protocol/sdk/test/fixtures/trust-v1-cases.json (ported from lib/__tests__/trust-model.test.ts); protocol/sdk/README.md

Implement per sdk_and_worker_spec. Plain ESM with JSDoc types and no new dependencies (viem, tweetnacl, multiformats, ajv/dist/2020, ajv-formats, @noble/hashes from root node_modules). contracts.mjs reads protocol/contracts/artifacts/abi.json and must match the event and function names frozen in PassTypes and contracts_spec; until U2 and U3 land, events.test.mjs uses a minimal locally compiled event-emitter contract. trust.mjs: a pure function of an event array plus `now`, with no I/O. Provenance headers on any file adapted from agenteconomy (chain-transport.js, cid.js), with entries in protocol/vendor/agenteconomy.json.

**Acceptance:** `node --test protocol/sdk/test/*.test.mjs` (only events.test.mjs needs anvil, on port 18553, and `npm run protocol:build`). jcs: RFC 8785 vectors for key ordering (including non-ASCII and UTF-16 order), string escaping, nested arrays and objects; floats, NaN and duplicate keys throw; permuted key order gives an identical termsHash. terms: a valid fixture passes ajv; a missing requiredTests fails; checkTermsMatchJob throws on a reward mismatch; hiddenTestsCommit matches a value computed with viem encodeAbiParameters independently. seal: patch encrypt and decrypt round trip; a wrong K fails; sealTo and openSealed round trip; a wrong recipient key returns null; deriveEncKey is deterministic for the same signature; keyCommit equals keccak256(K). cid: rawCid of 'hello' equals the known CIDv1 raw sha256 'bafkreibm6jg3ux5qumhcn2b3flc3tyu6dmlb4xa7u5bf44yegnrjhc4yeq', and verifyCid fails on tampered bytes. store: DirStore put/get round trip; get verifies the CID and throws on a corrupted file. verdict: commitHash equals the solidity abi.encode layout (cross-checked by hand-encoding with viem). trust: (a) v1 parity, where every fixture in trust-v1-cases.json reproduces the same score and confidence as lib/trust/model.ts (the fixture file stores expected outputs generated once by running lib/trust/model.ts through tsx, and the generator script protocol/sdk/test/gen-trust-fixtures.mjs is committed); (b) gates: 4 samples → insufficient; 5 samples with 2 counterparties → insufficient; (c) the per-(operator, month) dedup; (d) self-operator samples dropped; (e) fee and reward weighting, where a job with feesPaid=0.1*feeUnit has weight 0.1; (f) observed versus eligible counts. events: scanLogs over 5,000 blocks in 2,000-block steps returns every emitted event in order; the failover transport rejects an RPC with a wrong deploymentBlockHash.

### U6 Reference workers, buyer CLI and the end-to-end test

**Depends on:** U2, U3 (contracts), U5 (SDK). The runner and journal tests depend only on U1.

**Files:** protocol/workers/lib/{journal.mjs, wake.mjs, tx.mjs, glob.mjs}; protocol/workers/runner-local.mjs; protocol/workers/runner-docker.mjs; protocol/workers/verifier.mjs; protocol/workers/provider.mjs; protocol/workers/keeper.mjs; protocol/workers/solvers/fixture-solver.mjs; protocol/workers/solvers/relay-workspace.mjs (documented interface stub); protocol/workers/Dockerfile and compose.yaml (adapted from examples/reference-agent: non-root, read-only, cap_drop ALL); protocol/workers/test/fixtures/sum-repo/** (no .git); protocol/workers/test/{journal.test.mjs, runner.test.mjs, e2e.test.mjs}; protocol/cli/passpay.mjs; protocol/cli/test/cli.test.mjs

Implement per sdk_and_worker_spec. Workers run in-process in tests (importable start functions) and also as CLIs. They never take a private key from argv, only --key-env. The journal persists the salt and verdict before commit. runner-local spawns with no shell, an argv array, a stripped env and a timeout, and is labeled TEST ONLY in logs. The e2e test labels its store 'local DirStore (stands in for IPFS)' and prints 'local anvil only' in its output.

**Acceptance:** `npm run protocol:build && node --test protocol/workers/test/*.test.mjs protocol/cli/test/cli.test.mjs`. journal: two concurrent recordOnce calls on the same key give one winner; a simulated crash after prepare and before commit reuses the same salt. runner: against a temp git repo from fixtures/sum-repo, baseline (no patch) → FAIL; the correct patch → PASS; a patch editing test/sum.test.mjs (protected) → FAIL with reason protected_path; an oversize patch → FAIL; a patch passing public tests but failing hidden.test.mjs with the bundle provided → FAIL, and without the bundle → PASS_PUBLIC_ONLY; a test that fails randomly about 50% of the time (fixture flaky variant, seeded by an env var across runs) → FLAKY; runner-docker is skipped with a logged reason when `docker info` fails. e2e (anvil 18552, ETH asset, full deploy via deploy.mjs, 7 verifier workers and 2 provider workers in-process, minPool 5, short windows, the test advancing time with evm_increaseTime and mining, the keeper running): X1 the buyer posts through the CLI with hidden tests; the baseline resolves FAIL; provider A submits the correct patch; the committee reaches PASS; no appeal; provider A claims; `passpay decrypt` reproduces the exact patch bytes; the ledger shows COMPLETED. X2 provider B submits a protected-path patch → Failed → finalizeFail → claimBond returned. X3 a public-pass, hidden-fail patch → Failed. X4 a job whose required test already passes at C → BadJob and the buyer refunded. X5 one verifier process killed before reveal → slashed lock credited to the provider in the registry, and the round still resolves 2-of-3. X6 conservation holds at the end for escrow and registry. cli: post validates and refuses invalid terms without sending a tx; `status` prints the state; a missing --key-env exits non-zero without echoing any key.

### U7 Static dApp, IPFS packaging and protocol docs

**Depends on:** U5 (SDK imports); U1 (abi.json). It can start against U1 interfaces with stubbed artifacts.

**Files:** protocol/dapp/{index.html, vite.config.mjs, tailwind.config.cjs, postcss.config.cjs, public/network.json, src/main.jsx, src/router.mjs, src/app.jsx, src/pages/{Jobs,PostJob,Job,Agent,Verifiers,Withdraw}.jsx, src/ui/{Button,Card,Badge,StatusBadge,CopyButton,JsonViewer,DeadlineBadge,UnauditedBanner}.jsx, src/lib/{wallet.mjs, chain.mjs, cache.mjs, origin.mjs}, src/styles.css}; protocol/dapp/scripts/check-dist.mjs; protocol/scripts/package-dapp.mjs; protocol/dapp/test/{router.test.mjs, state.test.mjs}; docs/architecture/pay-on-pass.md; package.json scripts "dapp:build": "vite build --config protocol/dapp/vite.config.mjs && node protocol/dapp/scripts/check-dist.mjs", "dapp:package": "node protocol/scripts/package-dapp.mjs"

Implement per frontend_spec. State folding (events → job and submission views) lives in src/lib/chain.mjs as pure functions, so it can be tested in node. origin.mjs is vendored from agenteconomy src/release-origin.js with a provenance header and manifest entry. network.json ships an anvil profile (31337, filled by deploy.mjs output when present) and a base-sepolia placeholder with empty contract addresses and `deployed:false`; the UI refuses write actions when deployed is false. docs/architecture/pay-on-pass.md covers the state chart, parameter table, threat and griefing table, verification semantics, the Relay integration, the trust score definition, and an explicit status section saying everything is local Anvil, unaudited, nothing deployed or broadcast, and demand unproven, with the kill criterion. It also has a quote-only Base Sepolia runbook. Write the doc prose without em dashes or hyphen dashes, per the agenteconomy owner's style.

**Acceptance:** 1) `npm run dapp:build`: vite build succeeds and check-dist.mjs passes (relative ./ asset paths only, no '/api/' string, no undeclared http(s) origins, exactly one .js and one .css in dist/assets). 2) `node --test protocol/dapp/test/*.test.mjs`: the router parses #/job/12 and #/agent/0xabc; state.test feeds a recorded event sequence (JobPosted, BaselineTallied, Submitted, Drawn, Tallied, Completed) and asserts the folded job and submission states and the enabled actions per role and time. 3) `node protocol/scripts/package-dapp.mjs` exits 0, writes protocol/release/ipfs.json with per-file sha256, and, if ipfs-car is importable, a CID whose unpacked files byte-match dist; otherwise it prints exactly 'CAR step skipped: ipfs-car not installed' and writes no cid field. 4) `npm run build` (the Next app) still succeeds or fails identically to before (no regression from new files). 5) A grep check: docs/architecture/pay-on-pass.md contains 'UNAUDITED' and 'local Anvil'.

## Explicitly out of scope

In this phase:
- Any deployment or broadcast to Base Sepolia, Base mainnet or any public network. Only a quote-only runbook is written.
- Any audit claim.
- Any change inside /home/user/agenteconomy: no edits, no new files there, and no PStack runs.
- Changes to BidsEscrow.sol or BidsInstantRouter.sol, or to their committed artifacts.
- Removing or rewriting the existing Next.js app, Prisma, Clerk or Stripe flows. These stay as an untouched legacy surface.

Deferred to v2:
- An ERC-8004 IdentityRegistry or ReputationRegistry adapter (giveFeedback with the escrow as client).
- Use of an ERC-8183 hook interface.
- A VRF-based draw.
- Onchain TEE or DCAP quote verification, and TEE-only committees for hidden-test or private-repo jobs.
- RISC Zero proofs of test runs.
- Private repositories (fair exchange is public-patch only in v1).
- JSON Schema data-extraction jobs.
- Subjective or review-mode work and any jury.
- The protocol fee and treasury.
- USDC-to-ETH swap routing into Relay credit.
- A GitHub Action.
- An x402 escrow scheme (openWithAuthorization) and an x402 paid reputation endpoint.
- nsite, Blossom, Arweave and Web3Entry mirrors.
- Pinning services.
- The Relay UI "Hire this agent" link (agenteconomy side).
- Changing AgentReviews to draw from the pool.
- A production Relay workspace solver (only a documented interface stub ships).

Never planned:
- A native token.
- Admin, pause or upgrade keys.
- Platform-run arbitration.
- Buyer-named verifiers or jurors.

## Open risks

1. DEMAND IS UNPROVEN. Bounty demand is real but anecdotal, and genuinely agentic payment volume is tiny (TRM estimates about $5 to 11k a month for x402 [U]). Maintainers may not want crypto escrow, and every early job will be project funded. Mitigations: honest separate metrics, and the 60-day kill criterion with a pivot to the reputation oracle.

2. BOOTSTRAP CENTRALIZATION. Until independent operators join, the project will run most verifiers. minPool gates draws and the UI discloses project-operated verifiers, but "random committee" gives little independence while one operator holds most of the stake. Only linked identities can be deduplicated, so unlinked Sybils still get draw share in proportion to their stake.

3. RANDOMNESS. A future-block blockhash removes submitter grinding, but the single Base sequencer can still influence it. A VRF is needed before meaningful value is at stake.

4. CARTEL CAPTURE. An actor holding most of the stake-weighted pool can win the 3-member round and the 4-of-5 appeal. The lock of at least reward/k sizes the per-job loss, but it does not prevent a rich cartel.

5. HIDDEN TEST LEAKAGE. Every drawn committee sees the bundle, so leakage grows with the number of submissions. This is accepted for v1 and documented.

6. FLAKY AND NON-HERMETIC SUITES. Many real repos need network access during setup. --network none requires vendored dependencies in the image, which is a UX cost. The FLAKY verdict and mandatory baseline catch some cases; whether 3 runs is enough is an open question.

7. VERIFIER SAFETY. Verifiers execute untrusted code. runner-local is for tests only. Production needs Docker with gVisor or Firecracker plus resource limits, and its threat model is not covered by this build.

8. PROVIDER ECONOMICS. Paying 3 verifier fees plus a claimBond per attempt filters spam, but it may deter honest providers when suites are heavy. A minimum reward-to-fee ratio is not yet set. The exposure cap formula (5x stake + 0.5x earned) is a guess that needs simulation, and earned can still be washed by paying random verifier fees.

9. LATENCY. Baseline, draw, commit, reveal and challenge windows mean days to payment, compared with merge-and-pay platforms. Short windows are allowed, but there are minimums.

10. CONTRACT SIZE AND COMPLEXITY. PassEscrow under viaIR may approach 24 KB. The fallback is to split appeal orchestration into a separate PassAppeals contract behind the same events. Three interacting contracts with locks, slashes and a pull ledger are a large unaudited surface, and bugs cannot be patched because there is no admin, only migration.

11. STANDARDS DRIFT. ERC-8183 and ERC-8004 are drafts, and the Validation Registry is not live on Base mainnet. Alignment is through event shape and adapters only.

12. RELAY COUPLING. Relay is ETH-native and testnet-only. withdrawToRelay works only on the ETH deployment. The Relay struct layout is copied verbatim and verified by sha256 against commit 301038f, so a Relay redeploy with a changed struct would break linking until the interface is updated.

13. HOSTING REALITY. Public gateways throttle. First load trusts the gateway's JavaScript. ipfs-car is not installed in agentpay, so CAR packaging needs network access to install it. Independent pinning commitments are still open.

14. DATA AVAILABILITY. If a provider unpins its ciphertext before verification, verifiers vote FAIL. That is the correct incentive, but it costs honest providers who rely on flaky pinning.

15. LEGAL. A non-custodial bounty escrow with no operator lowers money-transmission and tax questions, but does not remove them, for anyone hosting the frontend.

16. PROCESS. If the owner later wants these contracts inside agenteconomy, they must go through PStack (a failing example plus a positive control), and the vendored copies must be reconciled.

Notes for the main session (repository facts this architect checked directly; no memory was used and memory was empty):
- agentpay compile.mjs compiles only top-level contracts/src *.sol, with paris, no viaIR, and bare-filename source keys. Its artifacts are committed (BidsEscrow 6,009 bytes runtime, BidsInstantRouter 1,897 bytes).
- The legacy test uses anvil port 18546 through node_modules/@foundry-rs/anvil/bin.mjs.
- The root vitest only includes lib/**/*.test.ts. The root tsconfig includes **/*.ts, so the protocol must use .mjs/.jsx only.
- Installed: viem, tweetnacl, multiformats, ajv, @noble/{curves,hashes,ciphers}, vite and solc 0.8.30. NOT installed: ipfs-car and @vitejs/plugin-react.
- git and docker binaries exist; whether the docker daemon is available was not checked.
- agenteconomy Relay.sol compiles standalone under 0.8.30 paris, with or without viaIR. AgentInference.sol needs viaIR and compiles to 20,795 bytes.

