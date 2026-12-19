// The four core ABIs, taken from protocol/contracts/artifacts/abi.json (a build
// output of `npm run protocol:build`). Named JSON imports keep only these four
// in the bundle. UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
import { BondRegistry, PassEscrow, ReputationLedger, VerifierPanel } from "../../../contracts/artifacts/abi.json";

export const ABIS = Object.freeze({ PassEscrow, BondRegistry, VerifierPanel, ReputationLedger });
export const ROLE_ABI = Object.freeze({ escrow: PassEscrow, registry: BondRegistry, panel: VerifierPanel, ledger: ReputationLedger });
