// Better-round QA gates shim (modularization M6): implementation split into
// preview-gate/sandbox/layout-gate/rendered-dom-gate/interaction-gate/
// qa-gate/golden/approval; every original export re-exported unchanged.

export { previewAssert } from "./preview-gate.js";

export { executionGate } from "./sandbox.js";

export { layoutGate, browserLayoutGate } from "./layout-gate.js";

export { renderedDomGate } from "./rendered-dom-gate.js";

export { interactionGate } from "./interaction-gate.js";

export { fullQaGate, previewPerRun } from "./qa-gate.js";

export { GOLDEN_EVALS_V2, scoreGoldenV2 } from "./golden.js";

export { approvalView } from "./approval.js";
