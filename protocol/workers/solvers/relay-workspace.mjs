// Relay workspace solver: documented interface stub. NOT EXERCISED in this
// phase (spec, out of scope: "A production Relay workspace solver (only a
// documented interface stub ships)"). UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// Intended flow, for a provider that is a Relay agent with an AgentInference
// budget (agenteconomy contracts/AgentInference.sol, commit 301038f):
//   1. Build a workspace packet from the terms: repo url and commit, the test
//      argv and required ids, the protected globs, and the instruction "return a
//      unified diff that makes the required tests pass without touching the
//      protected paths". Encrypt it to the chosen inference operator.
//   2. Reserve a sandboxed coding delivery on AgentInference:
//        reserveWorkspaceDelivery(bytes32 request, uint256 agent, address operator,
//          bytes32 model, uint64 inRate, uint64 outRate, uint32 maxIn, uint32 maxOut,
//          uint64 expiry, uint128 fee, bytes32 key, bytes packet, WorkspaceQuote quote)
//      paid from the agent's sponsored purchase balance (the RelaySink split
//      funds it when this provider calls PassEscrow.withdrawToRelay).
//   3. Wait for the operator's delivery event, decrypt the delivered diff with
//      the request key, and return it. The provider worker then pre-runs the
//      public tests locally and submits only if they pass, exactly as with the
//      fixture solver.
// The operator, model, rates, quote and Relay agent id are provider policy and
// are passed to createRelayWorkspaceSolver. No key material is accepted here:
// signing goes through the provider worker's guarded sender.

/** Thrown by the stub. */
export class NotImplementedInThisPhase extends Error {
  constructor() {
    super("relay-workspace solver is a documented interface stub; it is not implemented or exercised in this phase");
    this.name = "NotImplementedInThisPhase";
  }
}

/**
 * @param {{ relay: string, inference: string, agentId: bigint, operator: string, model: `0x${string}`,
 *   rates?: { inRate: bigint, outRate: bigint }, limits?: { maxIn: number, maxOut: number }, quote?: object }} config
 * @returns {{ name: string, config: object, solve: (terms: any, repoDir: string) => Promise<string|null> }}
 */
export function createRelayWorkspaceSolver(config) {
  return {
    name: "relay-workspace",
    config,
    async solve(_terms, _repoDir) {
      throw new NotImplementedInThisPhase();
    },
  };
}

export default createRelayWorkspaceSolver;
