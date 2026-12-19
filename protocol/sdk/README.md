# PassPay SDK

> **UNAUDITED. TESTNET / LOCAL ANVIL ONLY.** Nothing here has been audited or used with real funds.

Plain ESM `.mjs` with JSDoc types. There is no build step, and the same code runs in node and in the browser (the dApp imports it through the `@sdk` alias). It uses only packages already in the root `node_modules`: viem, tweetnacl, multiformats, ajv (`ajv/dist/2020`), ajv-formats and @noble/hashes.

```js
import * as sdk from "./protocol/sdk/index.mjs";
```

## Modules

| Module | Exports (main) |
| --- | --- |
| `jcs.mjs` | `canonicalize(value)` (RFC 8785, integers only, bigint becomes a decimal string), `parseStrict(text)` (rejects duplicate keys), `canonicalizeText`, `canonicalBytes`, `JcsError` |
| `terms.mjs` | `TERMS_SCHEMA` (`schema/code-tests-v1.json`), `validateTerms(t, {now?})`, `assertValidTerms`, `termsBytes`, `termsHash`, `hiddenTestsCommit(salt, bundle)`, `bundleSha256`, `checkTermsMatchJob(terms, job, ctx)`, `toJobParams(terms, {controller, refundTo, termsCID})`, `postJobValue`, `parseTermsBytes(bytes, expectedHash)`, `BOUNDS` |
| `seal.mjs` | `newKey`, `encryptPatch(K, bytes)`, `decryptPatch(K, ciphertext)` (throws `DecryptError`), `keyCommit(K)`, `ciphertextHash`, `sealTo(pub, bytes)`, `openSealed(secret, envelope)` (null when not for this key), `deriveEncKey(signMessageFn)`, `encKeyBytes32`, `ENC_KEY_MESSAGE` |
| `cid.mjs` | `rawCid(bytes)`, `cidDigest(cid)`, `cidFromDigest`, `verifyCid(cid, bytes)` |
| `store.mjs` | `DirStore(dir)`, `KuboStore(apiUrl)`, `GatewayStore(urls)`, `storeFromSpec(spec)`, `CidMismatchError`. Every `get` verifies the bytes against the CID |
| `contracts.mjs` | `loadArtifacts(dir?)`, `setAbis`, `getContracts({publicClient, walletClient, network, abis?})` returning `{contracts, read, send, helpers, decode}`, `decodeLogs`, `parseEvent`, `parseEvents`, `checkAbiNames`, and the frozen name tables `CONTRACT_NAMES`, `WRITE_FUNCTIONS`, `READ_FUNCTIONS`, `EVENTS` |
| `events.mjs` | `scanLogs({client, address, events, fromBlock, toBlock, step = 2000})`, `makeFailoverTransport(urls, anchor)`, `AnchorMismatchError`, `checkRpcUrl` |
| `verdict.mjs` | `VERDICT`, `OUTCOME`, `isPassClass`, `resultHash(result)`, `commitHash(roundId, voter, verdict, resultHash, salt)`, `newSalt` |
| `trust.mjs` | `SCORE_VERSION = "bids-trust-v2"`, `scoreProvider`, `scoreBuyer`, `scoreVerifier`, `sampleWeight`, the v1 core `betaPrior`, `decay`, `confidence`, and `trustReportV1` (a port of `lib/trust/model.ts`) |
| `indexer.mjs` | `buildSnapshot({client, network, toBlock})`, `verifySnapshot(client, snap, {network})`, `foldState(events)`, `toJson` |
| `index.mjs` | re-exports everything |

## Conventions

- Terms amounts are base-unit decimal strings, times are unix seconds, windows are seconds. `termsHash = keccak256(utf8(jcs(terms)))`.
- A patch ciphertext is `nonce(24) || secretbox`. A sealed envelope is `ephemeralPub(32) || nonce(24) || box`.
- `commitHash` matches `keccak256(abi.encode(uint256 roundId, address member, uint8 verdict, bytes32 resultHash, bytes32 salt))`; the events suite checks it against Solidity.
- `deriveEncKey` signs the fixed message `PassPay encryption key v1` and uses `sha256(signature)` as the X25519 secret key, so no key storage is needed.
- ABIs: in node `loadArtifacts()` reads `protocol/contracts/artifacts/abi.json` lazily and fails with a message that says to run `npm run protocol:build`. In the browser, import the JSON and pass it as `abis`.

## bids-trust-v2

Scores are pure functions of ledger events and `now`. Kept from v1: the Beta(2,2) prior, a 90 day half-life, a 365 day window, one sample per (counterparty operator, calendar month) per metric, and the confidence gates. New in v2: sample weight `min(1, feesPaid/feeUnit) * min(1, reward/rewardUnit)` (multiplied into the decay), self-operator samples dropped, and a counterparty counts toward the "3 counterparties" gate only if it has at least 2 distinct counterparties of its own. Each result carries `observed` and `eligible` so the UI can print "observed N of eligible M" next to the confidence tier. Interpretation details are listed under U5 in `protocol/README.md`.

v1 parity: `test/fixtures/trust-v1-cases.json` holds inputs and the reports produced by the real `lib/trust/model.ts`. Regenerate with:

```sh
node protocol/sdk/test/gen-trust-fixtures.mjs   # runs lib/trust/model.ts through node_modules/.bin/tsx
```

## Tests

```sh
node --test --test-concurrency=1 protocol/sdk/test/*.test.mjs
```

Only `events.test.mjs` needs anvil (port 18553, override with `PASSPAY_TEST_PORT_SDK`) and the protocol build. It compiles its own tiny emitter contract into a temp dir with `contracts/scripts/compile.mjs --src/--out`, so it does not depend on the escrow or panel contracts. The store tests use `DirStore`, a local directory that stands in for IPFS.
