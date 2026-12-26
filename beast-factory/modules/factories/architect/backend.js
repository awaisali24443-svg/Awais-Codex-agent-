// Architect Factory — factory backend. Shared runtime does the work; execution is
// injected by the composition root. No sibling factory imports, ever.
import FACTORY from "./data.js";
import { createFactoryBackend } from "../_runtime.js";
export { FACTORY };
const backend = createFactoryBackend(FACTORY);
export const { selectSkills, resolveModel, buildContextPack, buildPrompt, run } = backend;
export default backend;
