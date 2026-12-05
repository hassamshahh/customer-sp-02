// `npm run check:boundary` — in a client repo, fail if anything outside client/, .env*,
// .engine-version or README.md differs from the engine release in .engine-version. In the engine
// repo itself it passes. See "Engine vs client repo" in CLAUDE.md.
import { checkBoundary } from "../src/setup/boundary.ts";

const result = checkBoundary(process.cwd());
const failed = result.kind === "violations" || result.kind === "error";
(failed ? console.error : console.log)(result.message);
process.exit(failed ? 1 : 0);
