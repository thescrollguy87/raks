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
// A hard ceiling on the subprocess's own virtual memory, via the shell's
// `ulimit -v` (KB), NOT a Node-level safeguard — every other generation
// mode, and the rest of this app, must never be at risk from a real,
// larger-than-anything-tested roster pushing CP-SAT's memory use high
// enough to trigger the KERNEL's own OOM killer, which picks a victim
// process by its own heuristic and could just as easily take down the
// main Node server instead of this one subprocess. Capping this process's
// own address space makes ITS allocation fail on its own, inside its own
// process only, the moment it crosses the line — a clean, contained
// failure instead of an unpredictable one.
// 1024 (not a round guess): measured directly against a problem larger
// than any real month seen so far (20 staff, 31 days, full tail history,
// two mandatory-coverage categories) — the solver aborted below ~768MB
// and ran fine at 1024MB, so this keeps real margin above the measured
// floor. ulimit -v caps address space, not resident memory, so this is
// not the same as reserving 1GB of physical RAM.
const MAX_MEMORY_MB = parseInt(process.env.OPTIMIZER_MAX_MEMORY_MB || "1024", 10);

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
      // Routed through a shell specifically to run `ulimit -v` in the same
      // shell process before exec'ing into python — ulimit is a shell
      // builtin, not a separate program, and `exec` replaces the shell
      // with python rather than leaving it as an extra wrapper process, so
      // the limit applies to the real solver process (and its own
      // allocations) directly, with nothing extra left running.
      // env.optimizer.pythonBin and SOLVER_PATH are both server-configured
      // (an env var and a fixed path under this file), never user input.
      const cmd = `ulimit -v ${MAX_MEMORY_MB * 1024} 2>/dev/null; exec "${env.optimizer.pythonBin}" "${SOLVER_PATH}"`;
      proc = spawn("/bin/sh", ["-c", cmd], { stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      reject(new OptimizerUnavailableError(`Could not start the optimizer process: ${err.message}`));
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    const startedAt = Date.now();
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      proc.kill("SIGKILL");
      // Self-diagnosing on purpose: round-tripping a screenshot of the
      // frontend's generic error, then a screenshot of Render's log tab,
      // takes real back-and-forth — put the facts that actually
      // distinguish "genuinely still computing" from "hung before
      // producing anything" directly in the one message the whole chain
      // (errorHandler.js's logger.error, and the UI banner) ends up
      // showing, as a plain-English sentence the user can read as-is or
      // paste back verbatim rather than a raw log dump.
      const elapsedS = ((Date.now() - startedAt) / 1000).toFixed(1);
      const stdoutNote = stdout.trim()
        ? ` ${stdout.length} byte(s) of output had already arrived (${JSON.stringify(stdout.slice(0, 200))}...) — it was mid-write, not hung.`
        : " no output had arrived at all yet — it never even got as far as printing a result, not just a slow solve.";
      // cpSatSolver.py logs its own phase timings (stdin read, model build,
      // solver.Solve() return) to stderr unconditionally — these are
      // exactly what tells apart "stuck reading input", "stuck building a
      // large model" and "solver.Solve() itself not respecting its own
      // deadline", none of which "no output had arrived" alone can
      // distinguish. Surfaced directly here so the frontend banner itself
      // carries the answer, no server log access needed.
      const stderrNote = stderr.trim() ? ` Solver's own progress log:\n${stderr.trim().slice(-1000)}` : "";
      reject(new OptimizerUnavailableError(
        `The optimizer did not finish within the time budget (killed after ${elapsedS}s wall-clock, ` +
        `budget was ${SOLVER_BUDGET_SECONDS}s + 10s buffer, OPTIMIZER_SEARCH_WORKERS=${process.env.OPTIMIZER_SEARCH_WORKERS || "0 (default)"}` +
        `, OPTIMIZER_MAX_MEMORY_MB=${MAX_MEMORY_MB}).${stdoutNote}${stderrNote}`
      ));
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

    proc.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) {
        // code is null whenever a signal killed the process (the shell
        // wrapper's own exit code never surfaces here) — so tell this
        // apart from an ordinary non-zero exit rather than falling
        // through to the generic "exited with code null" below.
        // Both SIGKILL (our own timeout above, or a hard ulimit -v
        // breach) and SIGABRT (measured directly: glibc's own allocator
        // aborts with "cannot allocate memory for thread-local data"
        // once the ulimit is hit, rather than letting Python raise a
        // catchable MemoryError) are real signatures of hitting the
        // memory ceiling, not just SIGKILL alone.
        const memNote = (signal === "SIGKILL" || signal === "SIGABRT")
          ? ` (likely hit its ${MAX_MEMORY_MB}MB memory limit — raise OPTIMIZER_MAX_MEMORY_MB if this roster is genuinely larger than that, e.g. a big station or a long tail history)`
          : "";
        reject(new OptimizerUnavailableError(`Optimizer process was killed by signal ${signal}${memNote}.`));
        return;
      }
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
        const parsed = JSON.parse(stdout);
        // Quiet, opt-in only (OPTIMIZER_DEBUG_LOG unset → zero cost, zero
        // output) — the status/solveTimeSeconds/unmet-count that actually
        // matter for diagnosing a bad-quality (not failed) solve never
        // reach the UI at all today, and re-adding ad hoc logging each time
        // has already cost real back-and-forth more than once.
        if (process.env.OPTIMIZER_DEBUG_LOG) {
          console.error("[optimizer]", JSON.stringify({
            status: parsed.status, solveTimeSeconds: parsed.solveTimeSeconds,
            unmetCount: (parsed.unmetMandatory || []).length,
          }));
        }
        resolve(parsed);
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
