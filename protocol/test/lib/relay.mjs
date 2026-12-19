// Helpers for the real (vendored) agenteconomy Relay and AgentInference in
// tests (build unit U4). LOCAL ANVIL ONLY. UNAUDITED / TESTNET ONLY.
import { decodeEventLog, keccak256, toHex, zeroAddress } from "viem";
import { load } from "./build.mjs";

export const ZERO32 = `0x${"00".repeat(32)}`;

/**
 * Deploy RunwaySkill, Relay and AgentInference(relay) from the vendored sources.
 * @returns {Promise<{ skill: string, relay: string, inference: string, A: Record<string, any> }>}
 */
export async function deployRelayStack(node, from = node.accounts[0]) {
  const A = { Relay: load("Relay"), AgentInference: load("AgentInference"), RunwaySkill: load("RunwaySkill") };
  const skill = await node.deploy(A.RunwaySkill, [], from);
  const relay = await node.deploy(A.Relay, [], from);
  const inference = await node.deploy(A.AgentInference, [relay], from);
  return { skill, relay, inference, A };
}

/** Replicated-mode terms (compute = 0): executorFee > 0, cadence >= 5. */
export function replicatedTerms(skill, executorFee = 10n ** 12n) {
  return {
    skill,
    compute: zeroAddress,
    storagePayee: zeroAddress,
    executorFee,
    computeFee: 0n,
    storageFee: 0n,
    cadence: 60,
    threshold: 0n,
    ownerEncryptionKey: ZERO32,
  };
}

/** Create a Relay agent owned by `owner` through the real Relay.create; returns its id. */
export async function createAgent(node, stack, owner, name = "passpay-agent") {
  const terms = replicatedTerms(stack.skill);
  const receipt = await node.write(owner, {
    address: stack.relay,
    abi: stack.A.Relay.abi,
    functionName: "create",
    args: [name, "earn PassPay rewards", terms],
    value: terms.executorFee,
  });
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== stack.relay.toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi: stack.A.Relay.abi, data: log.data, topics: log.topics });
      if (ev.eventName === "Created") return ev.args.id;
    } catch {
      // other event
    }
  }
  throw new Error("Relay.create emitted no Created event");
}

/** Relay credit and AgentInference available for an agent. */
export async function agentBalances(node, stack, id) {
  const agent = await node.read({ address: stack.relay, abi: stack.A.Relay.abi, functionName: "get", args: [id] });
  const available = await node.read({
    address: stack.inference,
    abi: stack.A.AgentInference.abi,
    functionName: "available",
    args: [id],
  });
  return { credit: agent.credit, available };
}

/** JobParams with valid default windows and deadline; override any field. */
export async function jobParams(node, over = {}) {
  const now = await node.now();
  return {
    termsHash: keccak256(toHex(`terms-${now}-${Math.random()}`)),
    termsCID: "bafkrei-terms",
    reward: 10n ** 17n,
    verifierFee: 10n ** 15n,
    claimBond: 10n ** 15n,
    appealBond: 10n ** 15n,
    testsBond: 0n,
    hiddenTestsHash: ZERO32,
    deadline: now + 7n * 86400n,
    windows: { commit: 600, reveal: 600, challenge: 3600, claim: 3600 },
    controller: zeroAddress,
    refundTo: zeroAddress,
    ...over,
  };
}

/** reward + testsBond + 3 * verifierFee, the amount postJob takes. */
export const jobCost = (p) => p.reward + p.testsBond + 3n * p.verifierFee;
