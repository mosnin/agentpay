// Shared fixtures for the SDK tests. UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
export const NOW = 1_780_000_000; // fixed unix seconds for deterministic tests

/** A valid passpay.code-tests/v1 terms document. */
export function validTerms(patch = {}) {
  return {
    version: "passpay.code-tests/v1",
    kind: "code-tests",
    chainId: 31337,
    escrow: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
    asset: "0x0000000000000000000000000000000000000000",
    repo: { url: "https://example.invalid/sum-repo.git", commit: "a".repeat(40) },
    setup: [["npm", "ci", "--offline"]],
    test: { argv: ["node", "--test", "--test-reporter=tap"], requiredTests: ["sum adds"] },
    protectedGlobs: ["test/**", "package.json"],
    timeoutSec: 120,
    runs: 3,
    maxPatchBytes: 65536,
    reward: "1000000000000000000",
    verifierFee: "10000000000000000",
    claimBond: "50000000000000000",
    appealBond: "100000000000000000",
    testsBond: "0",
    deadline: NOW + 7 * 86400,
    windows: { commit: 600, reveal: 600, challenge: 3600, claim: 3600 },
    ...patch,
  };
}
