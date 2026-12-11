const path = require("path");
const { spawn } = require("child_process");
const env = require("../config/env");
const ApiError = require("../utils/ApiError");

const SOLVER_PATH = path.join(__dirname, "cpSatSolver.py");
// A buffer above the solver's own internal budget (cpSatSolver.py's
// MAX_SOLVE_SECONDS, default 30s, overridable via OPTIMIZER_MAX_SOLVE_SECONDS
// — read the same env var here so the two always move together), so the
// solver always gets to finish and report its own best-effort result
// before Node would ever kill it on a slow host.
const SOLVER_BUDGET_SECONDS = parseFloat(process.env.OPTIMIZER_MAX_SOLVE_SECONDS || "30");
const SPAWN_TIMEOUT_MS = (SOLVER_BUDGET_SECONDS + 10) * 1000;

// Thrown when the optimizer genuinely isn't available in this environment
// (python3/ortools missing, or an operator turned it off) — distinct from a
// real solve failure, so the caller can give the admin an actionable message
// instead of a generic error.
class OptimizerUnavailableError extends Error {}

// Runs the CP-SAT solver as a one-shot subprocess: writes `input` as JSON to
// its stdin, reads one JSON object back from stdout. Every other generation
// mode in this app has zero dependency on this function ever succeeding —
// a failure here only ever affects a caller that explicitly asked for
// useOptimizer: true.
function runOptimizer(input) {
  if (!env.optimizer.enabled) {
    return Promise.reject(new OptimizerUnavailableError(
      "The experimental optimizer is turned off in this environment (OPTIMIZER_ENABLED=false)."
    ));
  }

  return new Promise((resolve, reject) => {
    let proc;
    try {
      proc = spawn(env.optimizer.pythonBin, [SOLVER_PATH], { stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      reject(new OptimizerUnavailableError(`Could not start the optimizer process: ${err.message}`));
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      proc.kill("SIGKILL");
      reject(new OptimizerUnavailableError("The optimizer did not finish within the time budget."));
    }, SPAWN_TIMEOUT_MS);

    proc.stdout.on("data", chunk => { stdout += chunk; });
    proc.stderr.on("data", chunk => { stderr += chunk; });

    proc.on("error", err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // ENOENT is the expected shape of "python3 isn't installed here" — the
      // one failure mode every deployment without the optimizer set up will
      // hit, so it gets its own clear message rather than a raw stack trace.
      if (err.code === "ENOENT") {
        reject(new OptimizerUnavailableError(`Could not find the "${env.optimizer.pythonBin}" interpreter in this environment.`));
      } else {
        reject(new OptimizerUnavailableError(`Could not run the optimizer: ${err.message}`));
      }
    });

    proc.on("close", code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        let message = stderr.trim() || stdout.trim() || `exited with code ${code}`;
        try {
          const parsed = JSON.parse(stdout);
          if (parsed.error) message = parsed.error;
        } catch { /* stdout wasn't JSON — fall back to the raw message above */ }
        reject(new OptimizerUnavailableError(`Optimizer failed: ${message}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (err) {
        reject(new OptimizerUnavailableError(`Optimizer returned unreadable output: ${err.message}`));
      }
    });

    proc.stdin.on("error", () => { /* benign if the process already exited — "close" handles the real outcome */ });
    proc.stdin.write(JSON.stringify(input));
    proc.stdin.end();
  });
}

// Wraps OptimizerUnavailableError as a clean 503 the controller/route layer
// doesn't need to know anything special about — every other ApiError in
// this app already flows through the same errorHandler.js path.
function toApiError(err) {
  return err instanceof OptimizerUnavailableError ? new ApiError(503, err.message) : err;
}

module.exports = { runOptimizer, OptimizerUnavailableError, toApiError };
