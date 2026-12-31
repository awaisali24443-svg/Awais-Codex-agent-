// Disposable child process for artifact-script QA gates. Spawned by
// vm-isolation.js with an empty environment, permission-model fs limits,
// a heap cap, and a wall-clock kill. Reads { artifacts, objective } JSON on
// stdin, runs exactly one gate, writes the result JSON on stdout.
// Never import this from the server process.

globalThis.__BEAST_GATE_CHILD__ = true;

// Browsers tolerate unhandled promise rejections from page scripts; in Node
// they crash the process. Swallow them here so a page with a stray rejected
// promise is judged on its rendering/interaction, not on a child crash.
process.on("unhandledRejection", () => {});

const GATES = {
  execution: ["./sandbox.js", "executionGate"],
  rendered: ["./rendered-dom-gate.js", "renderedDomGate"],
  interaction: ["./interaction-gate.js", "interactionGate"],
};

const gateName = process.argv[2];
const entry = GATES[gateName];
if (!entry) { process.stderr.write(`unknown gate: ${gateName}\n`); process.exit(2); }

let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) {
  input += chunk;
  if (input.length > 16_000_000) { process.stderr.write("payload too large\n"); process.exit(2); }
}
const payload = JSON.parse(input || "{}");
const mod = await import(entry[0]);
const result = mod[entry[1]](payload.artifacts || [], payload.objective || "");
process.stdout.write(JSON.stringify(result) + "\n");
