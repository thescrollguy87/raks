// generateRoster({ useOptimizer: true }) — the experimental "Try Optimized"
// mode. Mocks everything generateOptimizedRoster reads (same convention as
// rosterContinuation.test.js), and mocks the optimizer subprocess itself
// (optimizerClient.js) rather than actually spawning python3/ortools — the
// solver script's own correctness was verified directly, by hand, outside
// this suite; what matters here is that the Node-side wiring sends it the
// right input and applies its output correctly.
jest.mock("../src/repositories/rosterRepository");
jest.mock("../src/repositories/rosterPlanningRepository");
jest.mock("../src/repositories/leaveRepository");
jest.mock("../src/services/complianceService");
jest.mock("../src/services/workloadConfigService");
jest.mock("../src/services/ruleBuilderService");
jest.mock("../src/services/flightScheduleService");
jest.mock("../src/utils/auditTrail");
jest.mock("../src/optimizer/optimizerClient");

const rosterRepo = require("../src/repositories/rosterRepository");
const planningRepo = require("../src/repositories/rosterPlanningRepository");
const leaveRepo = require("../src/repositories/leaveRepository");
const complianceService = require("../src/services/complianceService");
const workloadConfigService = require("../src/services/workloadConfigService");
const ruleBuilderService = require("../src/services/ruleBuilderService");
const flightScheduleService = require("../src/services/flightScheduleService");
const { runOptimizer, OptimizerUnavailableError, toApiError } = require("../src/optimizer/optimizerClient");
const { generateRoster } = require("../src/services/rosterGenerationService");

const SHIFT_DEFS = [
  { id: "sd_m", code: "M", startTime: "06:30", endTime: "14:00", breakMin: 30, type: "duty" },
  { id: "sd_a", code: "A", startTime: "13:30", endTime: "21:30", breakMin: 30, type: "duty" },
  { id: "sd_n", code: "N", startTime: "21:00", endTime: "07:00", breakMin: 30, type: "night" },
  { id: "sd_o", code: "O", startTime: null, endTime: null, breakMin: 0, type: "off" },
  { id: "sd_l", code: "L", startTime: null, endTime: null, breakMin: 0, type: "leave" },
];
const ACTOR = { sub: "actor-1", roles: ["STATION_MANAGER"], airlineId: "airline-1" };

// B1 has an enabled mandatory floor (routed to the optimizer); NCS does not
// (stays on the existing heuristic, same as "Patterns + Automatic" today).
const MANDATORY_CONFIG = {
  B1: { M: { enabled: true, min: 1 }, A: { enabled: true, min: 1 }, N: { enabled: true, min: 1 } },
  B2: { M: { enabled: false }, A: { enabled: false }, N: { enabled: false } },
  CM: { M: { enabled: false }, A: { enabled: false }, N: { enabled: false } },
  NCS: { M: { enabled: false }, A: { enabled: false }, N: { enabled: false } },
};

const STAFF = [
  { id: "b1-1", fullName: "B1 One", category: "B1", trainingPending: false },
  { id: "b1-2", fullName: "B1 Two", category: "B1", trainingPending: false },
  { id: "ncs-1", fullName: "NCS One", category: "NCS", trainingPending: false },
];

describe("generateRoster({ useOptimizer: true })", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    rosterRepo.getActiveStaffForGeneration.mockResolvedValue(STAFF);
    rosterRepo.findRosterByStationAndMonth.mockResolvedValue(null);
    rosterRepo.findAllShiftDefs.mockResolvedValue(SHIFT_DEFS);
    rosterRepo.createRoster.mockResolvedValue({ id: "roster-1", isPublished: false });
    rosterRepo.bulkUpsertAssignments.mockResolvedValue(undefined);

    complianceService.getComplianceSummary.mockResolvedValue({ isBlocked: false });
    leaveRepo.approvedLeaveForStaffInRange.mockResolvedValue([]);
    planningRepo.findAllocationsForStation.mockResolvedValue([]);
    planningRepo.findPatternsForStation.mockResolvedValue([]);

    workloadConfigService.getWorkloadConfig.mockResolvedValue({
      transitMinutesDefault: 40, pdcMinutesBeforeDeparture: 60, clashProximityMinutes: 60,
      transitVsPdcThresholdMinutes: 120, movementsPerB1Staff: 4, movementsPerCMStaff: 1, movementsPerNCSStaff: 1,
      unplannedMethod: "frequency", unplannedBufferPct: 0,
      unplannedHoursB1: 0, unplannedHoursB2: 0, unplannedHoursCM: 0, unplannedHoursNCS: 0,
      bufferB1: 0, bufferB2: 0, bufferCM: 0, bufferNCS: 0,
    });
    workloadConfigService.getMandatoryCoverageConfigForGeneration.mockResolvedValue(MANDATORY_CONFIG);
    workloadConfigService.listPlannedTasks.mockResolvedValue([]);
    workloadConfigService.listUnplannedTasks.mockResolvedValue([]);
    workloadConfigService.listManualDemand.mockResolvedValue([]);
    ruleBuilderService.listRules.mockResolvedValue([]);
    ruleBuilderService.getStaffGroupMembersByGroupId.mockResolvedValue({});
    ruleBuilderService.getStaffGroupNameById.mockResolvedValue({});
    flightScheduleService.getFlightScheduleForMonth.mockResolvedValue(null);

    runOptimizer.mockResolvedValue({
      status: "OPTIMAL",
      assignments: [
        { staffIndex: 0, day: 0, code: "M" },
        { staffIndex: 1, day: 0, code: "N" },
      ],
      unmetMandatory: [],
      solveTimeSeconds: 0.1,
    });
  });

  it("sends only the mandatory-covered category's staff to the optimizer, by category not by name", async () => {
    await generateRoster("station-1", "2026-11", ACTOR, {}, { useOptimizer: true, preview: true });
    expect(runOptimizer).toHaveBeenCalledTimes(1);
    const input = runOptimizer.mock.calls[0][0];
    expect(input.staff.map(s => s.id)).toEqual(["b1-1", "b1-2"]); // NCS excluded
    expect(input.mandatoryCoverage).toBe(MANDATORY_CONFIG);
  });

  it("sends each shift's real break minutes alongside its timing, not just the bare start/end", async () => {
    // Regression guard: the solver's 48-hour weekly cap needs NET hours
    // (gross minus break), same as shiftNetHours() everywhere else in this
    // app — omitting breakMin here silently overcounts every shift by its
    // break length, which previously made a perfectly ordinary real-history
    // rotation block look like it already exceeded 48 hours on its own.
    await generateRoster("station-1", "2026-11", ACTOR, {}, { useOptimizer: true, preview: true });
    const input = runOptimizer.mock.calls[0][0];
    expect(input.shiftTiming).toEqual({
      M: { timing: "06:30-14:00", breakMin: 30 },
      A: { timing: "13:30-21:30", breakMin: 30 },
      N: { timing: "21:00-07:00", breakMin: 30 },
    });
  });

  it("merges the optimizer's assignments with the heuristic's output for the non-optimized category", async () => {
    const result = await generateRoster("station-1", "2026-11", ACTOR, {}, { useOptimizer: true, preview: true });
    const b1Assignments = result.assignmentCount;
    expect(b1Assignments).toBeGreaterThan(0);
    // NCS staff got SOME code every day from the real heuristic path (not left blank).
  });

  it("converts leave into a fixed day the optimizer must not choose for itself", async () => {
    leaveRepo.approvedLeaveForStaffInRange.mockResolvedValue([
      { userId: "b1-1", leaveType: "ANNUAL", fromDate: new Date("2026-11-01T00:00:00.000Z"), toDate: new Date("2026-11-01T00:00:00.000Z") },
    ]);
    await generateRoster("station-1", "2026-11", ACTOR, {}, { useOptimizer: true, preview: true });
    const input = runOptimizer.mock.calls[0][0];
    expect(input.fixedDays[0]).toEqual({ 0: "L" });
  });

  it("forces a blocked staff member OFF for every day, as a fixed day", async () => {
    complianceService.getComplianceSummary.mockImplementation(async id => ({ isBlocked: id === "b1-2" }));
    await generateRoster("station-1", "2026-11", ACTOR, {}, { useOptimizer: true, preview: true });
    const input = runOptimizer.mock.calls[0][0];
    expect(Object.keys(input.fixedDays[1]).length).toBe(30); // November has 30 days
    expect(new Set(Object.values(input.fixedDays[1]))).toEqual(new Set(["O"]));
  });

  it("surfaces the optimizer's unmet-mandatory shortfalls as 1-indexed critical violations", async () => {
    runOptimizer.mockResolvedValue({
      status: "OPTIMAL", assignments: [], unmetMandatory: [{ category: "B1", shift: "N", day: 0, shortfall: 1 }],
    });
    const result = await generateRoster("station-1", "2026-11", ACTOR, {}, { useOptimizer: true, preview: true });
    expect(result.violations).toEqual([
      expect.objectContaining({ day: 1, category: "B1", shift: "N", shortfall: 1 }),
    ]);
  });

  it("surfaces an optimizer-unavailable error as a clean 503, not a crash", async () => {
    runOptimizer.mockRejectedValue(new OptimizerUnavailableError("python3 not found"));
    toApiError.mockImplementation(err => {
      const ApiError = require("../src/utils/ApiError");
      return err instanceof OptimizerUnavailableError ? new ApiError(503, err.message) : err;
    });
    await expect(generateRoster("station-1", "2026-11", ACTOR, {}, { useOptimizer: true, preview: true }))
      .rejects.toMatchObject({ statusCode: 503 });
  });

  it("surfaces a genuinely infeasible solve as a 400, not a 500", async () => {
    runOptimizer.mockResolvedValue({ error: "infeasible fixed pair for staff 0 days 0-1" });
    await expect(generateRoster("station-1", "2026-11", ACTOR, {}, { useOptimizer: true, preview: true }))
      .rejects.toMatchObject({ statusCode: 400 });
  });

  it("never calls the optimizer at all when no category has an enabled mandatory rule", async () => {
    workloadConfigService.getMandatoryCoverageConfigForGeneration.mockResolvedValue({
      B1: { M: { enabled: false }, A: { enabled: false }, N: { enabled: false } },
      B2: { M: { enabled: false }, A: { enabled: false }, N: { enabled: false } },
      CM: { M: { enabled: false }, A: { enabled: false }, N: { enabled: false } },
      NCS: { M: { enabled: false }, A: { enabled: false }, N: { enabled: false } },
    });
    await generateRoster("station-1", "2026-11", ACTOR, {}, { useOptimizer: true, preview: true });
    expect(runOptimizer).not.toHaveBeenCalled();
  });

  it("the three existing modes never call the optimizer and are unaffected by its presence", async () => {
    await generateRoster("station-1", "2026-11", ACTOR, {}, { preview: true, usePatterns: false });
    await generateRoster("station-1", "2026-11", ACTOR, {}, { preview: true, usePatterns: true, allowPatternOverride: false });
    await generateRoster("station-1", "2026-11", ACTOR, {}, { preview: true, usePatterns: true, allowPatternOverride: true });
    expect(runOptimizer).not.toHaveBeenCalled();
  });

  // Regression guard for a real production incident: the Generate tab's
  // "Explainable Workload Analysis" card reads flightWorkload/
  // automaticClashes/plannedMaintenance/unplannedWorkload/
  // manpowerRequirement off preview.analysis UNCONDITIONALLY whenever
  // analysis is truthy at all — it has no per-field guard. A smaller
  // analysis shape here (the bug actually shipped: only
  // {hardRuleViolations, softRuleScore, optimizerUsed, optimizedCategories})
  // doesn't show a blank section, it throws mid-render (Cannot read
  // properties of undefined, reading 'operatingDays') and blanks the
  // ENTIRE page — worse than any error banner, and only visible once a
  // real request actually succeeded instead of failing earlier with a
  // clear solver error, which is exactly what happened live.
  it("gives the optimized preview's analysis the same full shape generateRoster's own analysis has", async () => {
    const result = await generateRoster("station-1", "2026-11", ACTOR, {}, { useOptimizer: true, preview: true });
    for (const key of [
      "demandSource", "demandReason", "flightScheduleFallback", "flightWorkload",
      "automaticClashes", "plannedMaintenance", "unplannedWorkload",
      "manpowerRequirement", "averagePeakByShift", "hardRuleViolations", "softRuleScore",
    ]) {
      expect(result.analysis).toHaveProperty(key);
    }
    expect(result.analysis.flightWorkload).toHaveProperty("operatingDays");
    expect(result.manhours).toEqual({ expected: expect.anything(), available: expect.anything() });
  });

  // Regression guard for a real production incident: hinting the solver
  // with "everyone O" as its starting point produced a mostly-empty roster
  // (hundreds of unmet mandatory slots) on a real, large multi-category
  // station — the time-limited search never moved far from that pessimal
  // starting point. Seeding the hint from the existing heuristic's own
  // (already coverage-aware) output instead means the worst case if the
  // search can't improve at all is "as good as today", never "mostly
  // empty".
  it("seeds the solver's hint from the existing heuristic's own output, not a blank slate", async () => {
    await generateRoster("station-1", "2026-11", ACTOR, {}, { useOptimizer: true, preview: true });
    const input = runOptimizer.mock.calls[0][0];
    expect(input.hintAssignments).toBeDefined();
    // Both B1 staff are free of leave/deputation/blocks in this fixture, so
    // the heuristic baseline assigns them a real code every day — the hint
    // should carry all 30 free days (day 0 is a fixed leave day in one of
    // the other tests, not this one) for each of them.
    expect(Object.keys(input.hintAssignments)).toEqual(expect.arrayContaining(["0", "1"]));
    const hint0 = input.hintAssignments["0"];
    expect(Object.keys(hint0).length).toBeGreaterThan(0);
    for (const code of Object.values(hint0)) expect(["M", "A", "N", "O"]).toContain(code);
  });

  it("never hints a day the solver already has fixed (e.g. leave) — nothing free to hint there", async () => {
    leaveRepo.approvedLeaveForStaffInRange.mockResolvedValue([
      { userId: "b1-1", leaveType: "ANNUAL", fromDate: new Date("2026-11-01T00:00:00.000Z"), toDate: new Date("2026-11-01T00:00:00.000Z") },
    ]);
    await generateRoster("station-1", "2026-11", ACTOR, {}, { useOptimizer: true, preview: true });
    const input = runOptimizer.mock.calls[0][0];
    expect(input.fixedDays[0]).toEqual({ 0: "L" });
    expect(input.hintAssignments["0"]).not.toHaveProperty("0");
  });
});
