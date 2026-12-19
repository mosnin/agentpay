// Regenerates test/fixtures/recorded-events.json: a real event sequence from
// the scenario in lib/scenario.mjs, recorded on a throwaway local anvil.
// LOCAL ANVIL ONLY. Nothing is broadcast anywhere else.
//   node protocol/dapp/test/record-events.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startAnvil } from "../../test/lib/anvil.mjs";
import { ensureBuilt, loadAbis } from "../../test/lib/build.mjs";
import { serialize } from "../src/lib/cache.mjs";
import { loadEvents, runScenario } from "./lib/scenario.mjs";

const out = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/recorded-events.json");
ensureBuilt();
const abis = loadAbis();
const node = await startAnvil({});
try {
  const checkpoints = [];
  const ctx = await runScenario(node, abis, async (name, c) => {
    checkpoints.push({ name, now: c.now, blockNumber: c.blockNumber });
  });
  const events = await loadEvents(node.publicClient, ctx.network, abis);
  const fixture = {
    note: "Recorded on local anvil by protocol/dapp/test/record-events.mjs. UNAUDITED / TESTNET ONLY.",
    contracts: ctx.network.contracts,
    deploymentBlock: ctx.network.deploymentBlock,
    people: { buyer: ctx.people.buyer, provider: ctx.people.provider, stranger: ctx.people.stranger },
    K: ctx.K,
    checkpoints,
    events: events.map((e) => ({ ...e, address: undefined })),
  };
  fs.writeFileSync(out, `${JSON.stringify(JSON.parse(serialize(fixture)), null, 1)}\n`);
  console.log(`wrote ${path.relative(process.cwd(), out)} (${events.length} events, ${checkpoints.length} checkpoints)`);
} finally {
  await node.stop();
}
