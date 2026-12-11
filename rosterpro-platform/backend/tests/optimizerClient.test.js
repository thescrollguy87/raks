jest.mock("child_process");
jest.mock("../src/config/env", () => ({
  optimizer: { enabled: true, pythonBin: "python3" },
}));

const { EventEmitter } = require("events");
const { spawn } = require("child_process");
const env = require("../src/config/env");
const { runOptimizer, OptimizerUnavailableError, toApiError } = require("../src/optimizer/optimizerClient");

function fakeProcess() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = { write: jest.fn(), end: jest.fn(), on: jest.fn() };
  proc.kill = jest.fn();
  return proc;
}

describe("optimizerClient.runOptimizer", () => {
  beforeEach(() => jest.clearAllMocks());

  it("resolves with the parsed JSON on a clean exit", async () => {
    const proc = fakeProcess();
    spawn.mockReturnValue(proc);
    const promise = runOptimizer({ nDays: 5 });
    proc.stdout.emit("data", Buffer.from(JSON.stringify({ status: "OPTIMAL", assignments: [] })));
    proc.emit("close", 0);
    await expect(promise).resolves.toEqual({ status: "OPTIMAL", assignments: [] });
    expect(proc.stdin.write).toHaveBeenCalledWith(JSON.stringify({ nDays: 5 }));
  });

  it("rejects with OptimizerUnavailableError when the interpreter isn't found (ENOENT)", async () => {
    const proc = fakeProcess();
    spawn.mockReturnValue(proc);
    const promise = runOptimizer({ nDays: 5 });
    const err = new Error("spawn python3 ENOENT");
    err.code = "ENOENT";
    proc.emit("error", err);
    await expect(promise).rejects.toBeInstanceOf(OptimizerUnavailableError);
  });

  it("rejects with the solver's own error message on a non-zero exit with a JSON error body", async () => {
    const proc = fakeProcess();
    spawn.mockReturnValue(proc);
    const promise = runOptimizer({ nDays: 5 });
    proc.stdout.emit("data", Buffer.from(JSON.stringify({ error: "infeasible fixed pair for staff 0" })));
    proc.emit("close", 1);
    await expect(promise).rejects.toMatchObject({ message: expect.stringContaining("infeasible fixed pair") });
  });

  it("rejects with unreadable-output error when stdout isn't valid JSON", async () => {
    const proc = fakeProcess();
    spawn.mockReturnValue(proc);
    const promise = runOptimizer({ nDays: 5 });
    proc.stdout.emit("data", Buffer.from("not json"));
    proc.emit("close", 0);
    await expect(promise).rejects.toBeInstanceOf(OptimizerUnavailableError);
  });

  it("never spawns anything when the optimizer is disabled", async () => {
    env.optimizer.enabled = false;
    await expect(runOptimizer({ nDays: 5 })).rejects.toBeInstanceOf(OptimizerUnavailableError);
    expect(spawn).not.toHaveBeenCalled();
    env.optimizer.enabled = true;
  });
});

describe("optimizerClient.toApiError", () => {
  it("maps OptimizerUnavailableError to a 503 ApiError", () => {
    const apiErr = toApiError(new OptimizerUnavailableError("no python here"));
    expect(apiErr.statusCode).toBe(503);
    expect(apiErr.message).toBe("no python here");
  });

  it("passes any other error through unchanged", () => {
    const other = new Error("something else");
    expect(toApiError(other)).toBe(other);
  });
});
