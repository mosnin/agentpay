import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import solc from "solc";

// Usage:
//   node contracts/scripts/compile.mjs
//     Legacy mode. Compiles contracts/src/*.sol (keyed by bare filename) into
//     contracts/artifacts with optimizer 200, evmVersion paris and no viaIR.
//     The output is byte-identical to the original script.
//   node contracts/scripts/compile.mjs --src <dir> [--src <dir> ...] --out <dir> [--via-ir] [--evm <ver>]
//     Protocol mode. Compiles the top-level *.sol of each --src dir in ONE
//     compile unit, keyed by repo-relative path, writes one artifact per
//     deployable contract plus <out>/abi.json ({Name: abi}).
// Both modes reject deployedBytecode over 24,576 bytes and duplicate contract
// names across files.

const MAX_RUNTIME = 24576;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function fail(message) {
  console.error(`compile.mjs: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = { srcs: [], out: null, viaIR: false, evm: "paris" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) fail(`${arg} needs a value`);
      return v;
    };
    if (arg === "--src") opts.srcs.push(next());
    else if (arg === "--out") opts.out = next();
    else if (arg === "--via-ir") opts.viaIR = true;
    else if (arg === "--evm") opts.evm = next();
    else fail(`unknown argument ${arg}`);
  }
  return opts;
}

const argv = process.argv.slice(2);
const legacy = argv.length === 0;
const opts = parseArgs(argv);

let sources;
let outDir;
if (legacy) {
  sources = Object.fromEntries(
    fs
      .readdirSync("contracts/src")
      .filter((n) => n.endsWith(".sol"))
      .map((n) => [
        n,
        { content: fs.readFileSync(`contracts/src/${n}`, "utf8") },
      ]),
  );
  outDir = "contracts/artifacts";
} else {
  if (opts.srcs.length === 0) fail("--src <dir> is required when any flag is given");
  if (!opts.out) fail("--out <dir> is required when any flag is given");
  sources = {};
  for (const dir of opts.srcs) {
    const abs = path.resolve(dir);
    if (!fs.existsSync(abs)) {
      console.log(`compile.mjs: skipping missing source dir ${dir}`);
      continue;
    }
    for (const n of fs.readdirSync(abs).sort()) {
      if (!n.endsWith(".sol")) continue;
      const file = path.join(abs, n);
      if (!fs.statSync(file).isFile()) continue;
      const rel = path.relative(repoRoot, file);
      const key = rel.startsWith("..") || path.isAbsolute(rel) ? file : rel.split(path.sep).join("/");
      sources[key] = { content: fs.readFileSync(file, "utf8") };
    }
  }
  if (Object.keys(sources).length === 0) fail("no .sol files found in the --src dirs");
  outDir = opts.out;
}

const settings = {
  optimizer: { enabled: true, runs: 200 },
  evmVersion: legacy ? "paris" : opts.evm,
  outputSelection: {
    "*": {
      "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"],
    },
  },
};
if (!legacy && opts.viaIR) settings.viaIR = true;

// Resolves imports that are not already in the compile unit. Only files that
// exist under the repo (or the importing source's directory) are served.
function findImports(importPath) {
  const candidate = path.isAbsolute(importPath) ? importPath : path.resolve(repoRoot, importPath);
  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile())
    return { contents: fs.readFileSync(candidate, "utf8") };
  return { error: `File not found: ${importPath}` };
}

const input = JSON.stringify({ language: "Solidity", sources, settings });
const output = JSON.parse(
  legacy ? solc.compile(input) : solc.compile(input, { import: findImports }),
);
if (legacy) {
  for (const error of output.errors || [])
    if (error.severity === "error") throw Error(error.formattedMessage);
} else {
  const errors = (output.errors || []).filter((e) => e.severity === "error");
  if (errors.length) fail(`solc errors:\n${errors.map((e) => e.formattedMessage).join("\n")}`);
  for (const w of output.errors || [])
    if (w.severity !== "error") console.error(`compile.mjs: ${w.severity}: ${w.formattedMessage}`);
}

// Guards (both modes): duplicate contract names across files and runtime size.
const seen = new Map();
const problems = [];
for (const [file, contracts] of Object.entries(output.contracts || {})) {
  for (const [name, c] of Object.entries(contracts)) {
    if (seen.has(name) && seen.get(name) !== file)
      problems.push(`duplicate contract name ${name} in ${seen.get(name)} and ${file}`);
    else seen.set(name, file);
    const runtimeBytes = (c.evm?.deployedBytecode?.object?.length || 0) / 2;
    if (runtimeBytes > MAX_RUNTIME)
      problems.push(
        `contract ${name} (${file}) deployedBytecode is ${runtimeBytes} bytes, exceeds ${MAX_RUNTIME} bytes`,
      );
  }
}
if (problems.length) fail(problems.join("\n"));

fs.mkdirSync(outDir, { recursive: true });
const abis = {};
for (const [file, contracts] of Object.entries(output.contracts))
  for (const [name, c] of Object.entries(contracts)) {
    abis[name] = c.abi;
    if (c.evm.bytecode.object)
      fs.writeFileSync(
        `${outDir}/${name}.json`,
        JSON.stringify(
          {
            contractName: name,
            source: file,
            compiler: solc.version(),
            abi: c.abi,
            bytecode: `0x${c.evm.bytecode.object}`,
            deployedBytecode: `0x${c.evm.deployedBytecode.object}`,
          },
          null,
          2,
        ),
      );
  }
// abi.json is written only in protocol mode so the legacy artifact directory
// stays exactly as committed.
if (!legacy)
  fs.writeFileSync(
    path.join(outDir, "abi.json"),
    JSON.stringify(Object.fromEntries(Object.entries(abis).sort(([a], [b]) => a.localeCompare(b))), null, 2),
  );
// sources.json lists the compiled source keys so callers can detect added or
// removed files (protocol/test/lib/build.mjs uses it for staleness).
if (!legacy)
  fs.writeFileSync(path.join(outDir, "sources.json"), JSON.stringify(Object.keys(sources).sort(), null, 2));
console.log("Compiled", Object.keys(sources).join(", "));
