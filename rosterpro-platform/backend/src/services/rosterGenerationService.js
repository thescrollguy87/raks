const rosterRepo = require("../repositories/rosterRepository");
const leaveRepo = require("../repositories/leaveRepository");
const planningRepo = require("../repositories/rosterPlanningRepository");
const complianceService = require("./complianceService");
const workloadConfigService = require("./workloadConfigService");
const ruleBuilderService = require("./ruleBuilderService");
const flightScheduleService = require("./flightScheduleService");
const rosterVersionService = require("./rosterVersionService");
const auditTrail = require("../utils/auditTrail");
const ApiError = require("../utils/ApiError");
const { buildRosterAssignments } = require("../utils/rosterGenerationAlgorithm");
const { parseCycle } = require("../utils/shiftPatternCycle");
const { computeFlightWorkloadSummary } = require("../utils/flightScheduleParser");
const {
  computeDailyShiftDemand, computeTaskMasterDemand, computeUnplannedWorkload,
  computeExplainableManpower, getManualDemandByDayShift, computeAveragePeakByShift,
  buildTransitWorkloadEvents, buildPDCWorkloadEvents, buildClashEvents,
  computeDailyPeaks, computeAutomaticClashes, computeExpectedManhours,
} = require("../utils/workloadEngine");
const { checkHardRuleCompliance, computeSoftRuleScore } = require("../utils/ruleEngine");
const { resolveAirlineId } = require("../utils/stationScope");
const { shiftNetHours } = require("../utils/shiftHours");
const { runOptimizer, toApiError } = require("../optimizer/optimizerClient");

// Resolves a "YYYY-MM-DD" option into a 1-indexed day-of-month, validating
// it actually falls within the month being generated — a fromDate/toDate
// from a different month would silently clip to day 1 or nDays otherwise,
// which is exactly the kind of mistake worth rejecting loudly rather than
// quietly doing something else than what was asked.
function dayOfMonthFromDate(monthKey, dateStr, label) {
  if (!dateStr.startsWith(monthKey)) {
    throw ApiError.badRequest(`${label} (${dateStr}) must fall within ${monthKey}`);
  }
  return Number(dateStr.slice(8, 10));
}

function daysInMonth(monthKey) {
  const [y, m] = monthKey.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}
function dateAt(monthKey, day) {
  const [y, m] = monthKey.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, day));
}
function yearMonth(monthKey) {
  const [y, m] = monthKey.split("-").map(Number);
  return { year: y, month: m };
}

// Builds the { userId: Map(day -> leaveType) } shape the pure algorithm
// expects, from the flat list of approved leave records the repo returns —
// this is deliberately the ONLY place date-range-to-day-set conversion
// happens, so the algorithm itself never has to know about actual calendar
// dates. A Map (not a plain Set of days) so the algorithm can tell WHICH
// leave type covers a given day — Training and Deputation resolve to their
// own shift code instead of the plain "L" every other leave type shares
// (see LEAVE_CODE_DEFAULTS/leaveCodeForType below); callers that only ever
// checked presence via `.has(day)` keep working unchanged, Map supports it
// identically to Set.
function buildLeaveByUserDay(leaves, monthKey, nDays) {
  const map = {};
  const monthStart = dateAt(monthKey, 1);
  const monthEnd = dateAt(monthKey, nDays);
  for (const l of leaves) {
    const from = l.fromDate < monthStart ? monthStart : l.fromDate;
    const to = l.toDate > monthEnd ? monthEnd : l.toDate;
    const days = map[l.userId] ??= new Map();
    for (let d = new Date(from); d <= to; d.setUTCDate(d.getUTCDate() + 1)) {
      days.set(d.getUTCDate(), l.leaveType);
    }
  }
  return map;
}

// Training and Deputation are approved Leave records like any other (same
// blocking-the-rotation behavior, same "deducted from available manpower"
// effect — nobody on an approved leave of ANY type is ever auto/manually
// assignable), but they're NOT "leave" in the ordinary sense: a dashboard's
// "on leave" headcount, a staff member's leave balance, and the roster grid
// itself all need to tell them apart from real leave (annual/sick/casual/
// etc). They get their own ShiftDefinition `type` (so every existing
// `type === "leave"` check elsewhere already excludes them for free) and
// their own code, bootstrapped automatically — see ensureLeaveShiftDefs
// below — the first time either is actually approved for an airline, so no
// manual Shift Definitions setup step is required.
const LEAVE_CODE_DEFAULTS = {
  TRAINING: { code: "TRG", name: "Training", type: "training", color: "#AB47BC", sortOrder: 85 },
  DEPUTATION: { code: "D", name: "Deputation", type: "deputation", color: "#FF8A65", sortOrder: 86 },
};
function leaveCodeForType(leaveType) { return LEAVE_CODE_DEFAULTS[leaveType]?.code || "L"; }

// Idempotent — ensureShiftDefExists never touches a row that's already
// there, so an admin who's since customized TRG/D's name or color keeps
// that customization. Mutates `shiftDefs` in place (pushing any newly
// created row) so every downstream lookup built from it — shiftDefsByCode,
// codeToId, shiftDefRowByCode — picks the new code up without a second
// round trip. Runs even on `preview: true`: the missing-shift-code check
// below runs unconditionally too (a preview is still a real computation of
// what WOULD be written), so without this a preview would 400 the very
// first time Training/Deputation leave is used, before Apply ever got the
// chance to create them.
async function ensureLeaveShiftDefs(airlineId, leaves, shiftDefs) {
  const existingCodes = new Set(shiftDefs.map(d => d.code));
  const neededTypes = [...new Set(leaves.map(l => l.leaveType))]
    .filter(t => LEAVE_CODE_DEFAULTS[t] && !existingCodes.has(LEAVE_CODE_DEFAULTS[t].code));
  for (const t of neededTypes) {
    const { code, ...defaults } = LEAVE_CODE_DEFAULTS[t];
    shiftDefs.push(await rosterRepo.ensureShiftDefExists(airlineId, code, defaults));
  }
}

function previousMonthKey(monthKey) {
  const [y, m] = monthKey.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

// Continues the rest-gap look-back across the month boundary using each
// staff member's REAL last 3 shift codes from the previous month's roster,
// rather than assuming everyone was OFF on day zero — e.g. someone who
// finished last month on Night gets a rest day next, not thrown straight
// back onto Morning. This reads the previous month's actual (possibly
// hand-edited or coverage-adjusted) assignments, not a theoretical replay,
// so it reflects what really happened. The base rotation phase itself
// (idx*2 in the pure algorithm) does NOT shift with this — only the
// rest-gap prev/prev2/prev3 look-back for days 1-3 of the new month does.
async function buildContinuationTails(stationId, monthKey, staff) {
  const prevKey = previousMonthKey(monthKey);
  const prevRoster = await rosterRepo.findRosterByStationAndMonth(stationId, prevKey);
  if (!prevRoster) {
    throw ApiError.badRequest(`No roster exists for ${prevKey} to continue from — generate that month first, or turn off "continue from previous."`);
  }
  const grid = await rosterRepo.getRosterGrid(stationId, prevRoster.id);
  const byUserId = new Map(grid.map(u => [u.id, u.shiftAssignments]));
  return Object.fromEntries(staff.map(s => {
    const assignments = [...(byUserId.get(s.id) || [])].sort((a, b) => b.shiftDate - a.shiftDate);
    // A staff member with no record at all in last month's roster (just
    // joined) gets null throughout, not "O" — resyncCycleStart in the
    // algorithm reads a null tail[0] as "nothing real to resync the
    // rotation/pattern phase from" and leaves them on the normal day-anchor
    // formula, same as before this file started tracking per-user cycle
    // continuity. Someone who DOES have a record just missing a day or two
    // of the tail (e.g. joined mid previous-month) still defaults those
    // gaps to "O", exactly as before.
    //
    // 10 days, not 3: resyncCycleStart only ever needs tail[0..2] for its
    // OWN rest-gap/illegal-transition checks, but it also uses however much
    // of this array is given to disambiguate which position in a repeated-
    // code run (e.g. a hand-authored "6 General shifts then 1 OFF" pattern)
    // a staff member's real history actually puts them at. 3 days can't
    // tell apart 5 of the 6 positions in a 6-long run; confirmed directly:
    // a Station Incharge on exactly that pattern crossed the month boundary
    // and came back as a fresh 4-day run instead of immediately resting,
    // because only 2 of his real 6 consecutive days were ever visible to
    // check against. 10 (confirmed directly as the requested lookback)
    // comfortably covers the longest run this app's own duty-time rule
    // allows (6 consecutive working days) with room to spare for
    // violatesCrossMonthDutyCap's own backward scan too.
    const hasRecord = assignments.length > 0;
    const tail = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(i => assignments[i]?.shiftDef?.code ?? (hasRecord ? "O" : null));
    return [s.id, tail];
  }));
}

// Partial-month regeneration: everything OUTSIDE [fromDay, toDay] must be
// preserved exactly as it already is on the roster, never recomputed — see
// buildRosterAssignments' own regenFromDay/regenToDay/lockedCodesByUserDay
// doc comment for how the algorithm itself uses this. Reads the CURRENT
// month's own existing grid (not the previous month — this is a mid-month
// correction, not a cross-month continuation), defaulting a day with no
// real assignment at all to "O" (a day no one was ever rostered for reads
// the same as an explicit day off everywhere else in this app).
async function buildLockedCodesByUserDay(stationId, existingRoster, staff, monthKey, nDays, fromDay, toDay) {
  const grid = await rosterRepo.getRosterGrid(stationId, existingRoster.id);
  const byUserId = new Map(grid.map(u => [u.id, u.shiftAssignments]));
  const monthStart = dateAt(monthKey, 1);
  return Object.fromEntries(staff.map(s => {
    const byIso = new Map((byUserId.get(s.id) || []).map(sa => [
      Math.round((new Date(sa.shiftDate).getTime() - monthStart.getTime()) / 86400000) + 1,
      sa.shiftDef.code,
    ]));
    const locked = {};
    for (let d = 1; d <= nDays; d++) {
      if (d >= fromDay && d <= toDay) continue; // inside the window — not locked, left for the algorithm to compute
      locked[d] = byIso.get(d) ?? "O";
    }
    return [s.id, locked];
  }));
}

// Builds the { userId: { codes, offset } } shape buildRosterAssignments'
// pattern mode expects, from each staff member's Staff Allocation row (a
// staff member with no row, or patternId left null/MANUAL, is simply absent
// here and falls back to the default rotation) — mirrors reference-ui's
// `usePatterns` branch reading PATTERNS/ALLOCATIONS. Every key present in
// the returned map is, by definition, a staff member on an approved (not
// MANUAL) pattern — exactly the LMPM-lock population the generator must
// never pull off their pattern's OFF day, even under coverage pressure.
async function buildPatternByUser(stationId, staff, airlineId) {
  const [allocations, patterns] = await Promise.all([
    planningRepo.findAllocationsForStation(stationId),
    planningRepo.findPatternsForStation(stationId),
  ]);
  const patternById = new Map(patterns.map(p => [p.id, p]));
  const allocByUserId = new Map(allocations.map(a => [a.userId, a]));
  const staffIds = new Set(staff.map(s => s.id));
  const knownCodes = (await rosterRepo.findAllShiftDefs(airlineId)).map(d => d.code);

  const result = {};
  for (const userId of staffIds) {
    const alloc = allocByUserId.get(userId);
    if (!alloc || !alloc.patternId) continue;
    const pattern = patternById.get(alloc.patternId);
    if (!pattern) continue;
    result[userId] = { codes: parseCycle(pattern.cycle, knownCodes), offset: alloc.cycleStartDay || 0 };
  }
  return result;
}

// ruleEngine.js's checkers (checkHardRuleCompliance, computeSoftRuleScore)
// expect shiftDefsByCode as { code: { type, start, end, breakMin } } — a
// different shape from rosterGenerationAlgorithm.js's own shiftType(),
// which expects { code: typeString } directly. Covers every code (not
// just M/A/N) since a staff member's shifts can include pattern codes
// (G, G1, ...), O, and L, all of which these checkers read. Exported so the
// Roster Assistant's compliance-check tool can call the exact same real
// checkHardRuleCompliance() this file uses, instead of reimplementing it.
function buildRuleShiftDefsByCode(allShiftDefs) {
  const ruleShiftDefsByCode = {};
  allShiftDefs.forEach(d => {
    ruleShiftDefsByCode[d.code] = { type: d.type, start: d.startTime, end: d.endTime, breakMin: d.breakMin };
  });
  return ruleShiftDefsByCode;
}

// Gathers everything the Workload Config / Rule Builder / Flight Schedule
// tabs feed into generation: the Mandatory Minimum Coverage grid, the
// enabled night_only/no_night hard rules (for proactive enforcement) plus
// the full rule set (for the post-generation compliance/score panels), the
// real flight-schedule-driven advisory demand for this exact month (falling
// back cleanly to flat base coverage + Manual Demand when nothing has been
// imported for it), and the Staff Group lookups rules scoped by group need.
async function buildWorkloadContext(stationId, monthKey, mandatoryCoverageConfigOverride, aogBuffer = 0, airlineId) {
  const { year, month } = yearMonth(monthKey);
  const nDays = daysInMonth(monthKey);

  const [config, mandatoryCoverageConfig, rules, staffGroupMembersByGroupId, staffGroupNameById,
    plannedTasks, unplannedTasks, manualDemandEntries, importedFlightSchedule, allShiftDefs, station] = await Promise.all([
    workloadConfigService.getWorkloadConfig(stationId),
    mandatoryCoverageConfigOverride || workloadConfigService.getMandatoryCoverageConfigForGeneration(stationId),
    ruleBuilderService.listRules(stationId),
    ruleBuilderService.getStaffGroupMembersByGroupId(stationId),
    ruleBuilderService.getStaffGroupNameById(stationId),
    workloadConfigService.listPlannedTasks(stationId),
    workloadConfigService.listUnplannedTasks(stationId),
    workloadConfigService.listManualDemand(stationId, monthKey),
    flightScheduleService.getFlightScheduleForMonth(stationId, year, month),
    rosterRepo.findAllShiftDefs(airlineId),
    rosterRepo.findStationById(stationId),
  ]);

  // No flight schedule imported for THIS exact month — fall back to the
  // most recent PREVIOUS month's import instead of flat base-coverage-only
  // demand. Each record's own effectiveDate/discontinueDate were scoped to
  // the month it was originally imported for, so handing them to
  // expandOperatingDates as-is against the TARGET month would find zero
  // matching days; re-anchoring them to span the whole target month lets
  // the SAME days-of-week pattern recur onto the new month's real
  // calendar, same convention (LOCAL Date construction) expandOperatingDates
  // itself uses internally, so this doesn't depend on server timezone any
  // more than the rest of that pipeline does.
  let flightSchedule = importedFlightSchedule;
  let flightScheduleFallback = null;
  if (!flightSchedule) {
    const prevKey = previousMonthKey(monthKey);
    const { year: prevYear, month: prevMonth } = yearMonth(prevKey);
    const prevSchedule = await flightScheduleService.getFlightScheduleForMonth(stationId, prevYear, prevMonth);
    if (prevSchedule) {
      const targetMonthStart = new Date(year, month - 1, 1);
      const targetMonthEnd = new Date(year, month, 0);
      const reanchor = rec => ({ ...rec, effectiveDate: targetMonthStart, discontinueDate: targetMonthEnd });
      flightSchedule = {
        turnRecords: prevSchedule.turnRecords.map(reanchor),
        charterRecords: prevSchedule.charterRecords.map(reanchor),
      };
      flightScheduleFallback = { used: true, fromMonthKey: prevKey };
    }
  }

  const shiftDefsFull = {};
  ["M", "A", "N"].forEach(code => {
    const def = allShiftDefs.find(d => d.code === code);
    if (def) shiftDefsFull[code] = { start: def.startTime, end: def.endTime, type: def.type };
  });

  const ruleShiftDefsByCode = buildRuleShiftDefsByCode(allShiftDefs);

  const baseCoverage = {};
  ["M", "A", "N"].forEach(sh => {
    const cfg = mandatoryCoverageConfig?.B1?.[sh];
    baseCoverage[sh] = cfg?.enabled ? Math.max(1, +cfg.min || 1) : 0;
  });
  // NCS's own Mandatory Minimum Coverage floor — previously read and
  // enforced by buildRosterAssignments's separate hard-fill loop but never
  // passed into computeDailyShiftDemand, so a station that set e.g. a
  // Night floor of 4 for NCS would see that floor correctly guaranteed in
  // the actually-generated roster, but Category Requirement / Real
  // Requirement's PRE-generation display would still show whatever the
  // pure concurrency/clash math alone produced (often much lower) —
  // display and generation silently disagreeing. Folded in the same way
  // B1's floor already is, so NCS's displayed number can no longer be
  // lower than what generation actually guarantees.
  const baseCoverageNCS = {};
  ["M", "A", "N"].forEach(sh => {
    const cfg = mandatoryCoverageConfig?.NCS?.[sh];
    baseCoverageNCS[sh] = cfg?.enabled ? Math.max(1, +cfg.min || 1) : 0;
  });
  // CM's own Mandatory Minimum Coverage floor — same gap as NCS's above had:
  // CM's demand was previously ONLY ever "whatever peak concurrency is left
  // after B1's floor capacity" (see workloadEngine's B1/CM pooling), so a
  // station that set e.g. a Night floor of 2 for CM directly (distinct from
  // the concurrency-driven pooling with B1) would see it silently ignored
  // whenever there was little or no flight-driven concurrency at that
  // shift — Category Requirement would show less than the configured
  // minimum. Folded in the same way NCS's floor now is.
  const baseCoverageCM = {};
  ["M", "A", "N"].forEach(sh => {
    const cfg = mandatoryCoverageConfig?.CM?.[sh];
    baseCoverageCM[sh] = cfg?.enabled ? Math.max(1, +cfg.min || 1) : 0;
  });
  // AOG Buffer (a Generate-tab, per-run planning input — not a stored
  // config value) represents N DAYS of extra required man-hours added to
  // this month's TOTAL requirement — confirmed directly with the user:
  // NOT a daily or per-shift number on its own, and NOT B1-only (an AOG
  // can strike any category, any shift). "N days" is read as N x 24h of
  // round-the-clock extra coverage for the month, converted to a per-shift
  // headcount using the exact same averaging Task Master demand already
  // uses below (monthly hours ÷ days in month ÷ 8h-per-shift), and applied
  // identically across all four categories (B1/B2/CM/NCS) rather than
  // folded only into B1's buffer the way a single flat number previously
  // was. Stays purely additive on top of everything else, same as the
  // station's own configured Per-Shift Unplanned Buffer, since it
  // represents a genuinely separate, situational safety margin rather than
  // another estimate of the baseline workload.
  const HOURS_PER_SHIFT = 8; // matches computeExplainableManpower's own assumption
  const aogPerShift = Math.round(((+aogBuffer || 0) * 24) / nDays / HOURS_PER_SHIFT);
  const perShiftBuffer = {
    B1: (config.bufferB1 || 0) + aogPerShift, B2: (config.bufferB2 || 0) + aogPerShift,
    CM: (config.bufferCM || 0) + aogPerShift, NCS: (config.bufferNCS || 0) + aogPerShift,
  };

  const flightSummary = flightSchedule
    ? computeFlightWorkloadSummary(flightSchedule.turnRecords, flightSchedule.charterRecords, year, month)
    : { totalMovements: 0, operatingDays: 0, daysInMonth: nDays };
  const plannedDemand = computeTaskMasterDemand(plannedTasks, nDays, flightSummary.operatingDays);
  const unplannedDemand = computeUnplannedWorkload(unplannedTasks, config, plannedDemand.byCategory);

  // Planned Maintenance Tasks (Task Master — Weekly Check, Service Check,
  // Wheel Change, Brake Change, layover coverage, etc.) and Unplanned
  // Workload were previously computed ONLY for the Workload Summary /
  // Explainable Manpower display panels further below — never actually
  // folded into the per-day/per-shift target buildRosterAssignments fills
  // against, so a station could configure real recurring task-master
  // workload, see it reflected in "how many people we need" on screen, and
  // still have Auto Generate roster as if none of it existed. Each task's
  // monthly total hours are spread evenly across the month's days — the
  // same averaging computeExplainableManpower already uses for its own
  // numbers below, so display and generation agree — and passed into
  // computeDailyShiftDemand, which takes the MAX of this and the Mandatory
  // Minimum floor (never sums them — real feedback was explicit that the
  // floor is meant to already represent "enough for a typical shift
  // including our normal recurring workload," not a separate number to
  // stack on top of), exactly like flight concurrency already does for
  // NCS/CM. B2 (which has no entry in computeDailyShiftDemand's output at
  // all) is folded in the same max-not-sum way where advisoryDemand.B2 is
  // built below.
  const taskMasterByShiftCategory = { M: {}, A: {}, N: {} };
  ["M", "A", "N"].forEach(sh => {
    ["B1", "B2", "CM", "NCS"].forEach(cat => {
      const plannedPerDay = (plannedDemand.byShiftCategory[sh][cat] || 0) / nDays / HOURS_PER_SHIFT;
      const unplannedPerDay = (unplannedDemand.byShiftCategory[sh][cat] || 0) / nDays / HOURS_PER_SHIFT;
      taskMasterByShiftCategory[sh][cat] = Math.round(plannedPerDay + unplannedPerDay);
    });
  });

  const demandResult = computeDailyShiftDemand({
    year, month, homeStation: station?.iataCode, baseCoverage, ncsBaseCoverage: baseCoverageNCS, cmBaseCoverage: baseCoverageCM,
    flightSchedule: flightSchedule ? { turnRecords: flightSchedule.turnRecords, charterRecords: flightSchedule.charterRecords } : null,
    config, manualDemandEntries, shiftDefs: shiftDefsFull, perShiftBuffer, taskMasterByShiftCategory,
  });
  if (flightScheduleFallback) {
    demandResult.reason = `No flight schedule imported for ${monthKey} — using ${flightScheduleFallback.fromMonthKey}'s imported flight schedule as a fallback estimate (same days-of-week pattern, re-applied to ${monthKey}'s actual calendar). ${demandResult.reason}`;
  }

  // B2 has no flight-schedule-driven peak-concurrency demand (deliberately —
  // there's no B2-specific movement ratio the way B1/CM/NCS have), but it
  // DOES still get its own Mandatory Minimum Coverage floor plus the
  // station's configured Per-Shift Unplanned Buffer (bufferB2) — previously
  // missing entirely, which left bufferB2 with nowhere to apply.
  const baseCoverageB2 = {};
  ["M", "A", "N"].forEach(sh => {
    const cfg = mandatoryCoverageConfig?.B2?.[sh];
    baseCoverageB2[sh] = cfg?.enabled ? Math.max(1, +cfg.min || 1) : 0;
  });
  const manualByDayShift = getManualDemandByDayShift(manualDemandEntries, year, month, shiftDefsFull);
  const advisoryDemand = {};
  for (let d = 1; d <= nDays; d++) {
    advisoryDemand[d] = {};
    ["M", "A", "N"].forEach(sh => {
      advisoryDemand[d][sh] = {
        B1: demandResult.demand[d][sh].B1,
        CM: demandResult.demand[d][sh].CM,
        NCS: demandResult.demand[d][sh].NCS,
        B2: Math.max(baseCoverageB2[sh], taskMasterByShiftCategory[sh].B2) + (perShiftBuffer.B2 || 0) + (manualByDayShift[d]?.[sh]?.B2 || 0),
      };
    });
  }

  const nightRestrictionRules = rules.filter(r => r.enabled && r.type === "hard" && (r.conditionType === "night_only" || r.conditionType === "no_night"));

  const explainableManpower = computeExplainableManpower(flightSummary, plannedDemand, unplannedDemand, nDays);
  const averagePeakByShift = computeAveragePeakByShift(demandResult.demand, nDays);

  // Automatic clash detection + real Transit/PDC occurrence counts — only
  // meaningful once a flight schedule actually exists for this month;
  // otherwise there are no departure times to derive any of this from.
  let automaticClashes = { clashDays: [], peakSimultaneous: 0, peakDate: null, peakFlights: [] };
  let transitOccurrences = 0, pdcOccurrences = 0, peakSimultaneousTransit = 0, peakSimultaneousTransitDate = null;
  if (flightSchedule) {
    const homeStation = station?.iataCode;
    const transitEvents = buildTransitWorkloadEvents(flightSchedule.turnRecords, year, month, homeStation, config);
    const pdcEvents = buildPDCWorkloadEvents(flightSchedule.turnRecords, flightSchedule.charterRecords, year, month, homeStation, config);
    const clashEvents = buildClashEvents(flightSchedule.turnRecords, flightSchedule.charterRecords, year, month, homeStation, config);
    transitOccurrences = transitEvents.length;
    pdcOccurrences = pdcEvents.length;
    const transitPeaks = computeDailyPeaks(transitEvents);
    peakSimultaneousTransit = transitPeaks.monthPeak;
    peakSimultaneousTransitDate = transitPeaks.monthPeakDay?.date || null;
    automaticClashes = computeAutomaticClashes(clashEvents);
  }

  const manualAdditionalDemand = { B1: 0, B2: 0, CM: 0, NCS: 0 };
  manualDemandEntries.forEach(m => {
    manualAdditionalDemand.B1 += (+m.reqB1 || 0);
    manualAdditionalDemand.B2 += (+m.reqB2 || 0);
    manualAdditionalDemand.CM += (+m.reqCM || 0);
    manualAdditionalDemand.NCS += (+m.reqNCS || 0);
  });

  // Expected man-hours — the same real demand (advisoryDemand) that drives
  // generation, expressed in HOURS instead of headcount, so it's directly
  // comparable to a real roster's actual scheduled duty hours. Duration per
  // shift family comes straight from the station's own M/A/N Shift
  // Definition rows (not a flat assumed 8h), including the real breakMin
  // and the same midnight-wrap handling every other net-hours calculation
  // in this app uses.
  const shiftHoursByFamily = {};
  ["M", "A", "N"].forEach(sh => {
    const def = allShiftDefs.find(d => d.code === sh);
    shiftHoursByFamily[sh] = def ? shiftNetHours(def) : 0;
  });
  const expectedManhours = computeExpectedManhours(advisoryDemand, nDays, shiftHoursByFamily);

  return {
    mandatoryCoverageConfig, nightRestrictionRules, allRules: rules,
    staffGroupMembersByGroupId, staffGroupNameById,
    advisoryDemand, demandSource: demandResult.source, demandReason: demandResult.reason, demandExplain: demandResult.explain,
    explainableManpower, plannedDemand, unplannedDemand, flightSummary, averagePeakByShift,
    automaticClashes, transitOccurrences, pdcOccurrences, peakSimultaneousTransit, peakSimultaneousTransitDate,
    manualAdditionalDemand, config, ruleShiftDefsByCode, aogPerShift, flightScheduleFallback,
    expectedManhours, shiftHoursByFamily,
  };
}

function buildStaffWithShifts(staff, assignments, nDays) {
  const codesByUser = {};
  for (const a of assignments) { (codesByUser[a.userId] ??= new Array(nDays))[a.day - 1] = a.code; }
  return staff.map(s => ({ id: s.id, category: s.category, shifts: codesByUser[s.id] || [] }));
}

// `preview: true` computes the exact same plan (staffing, blocking, leave,
// violations) without writing anything — the "review before you commit"
// step. Calling generateRoster again with preview left off (or false)
// re-runs the identical pure computation and this time persists it; the
// algorithm is deterministic for the same inputs, so there's no separate
// "apply this exact previewed plan" path to keep in sync — a second call is
// the apply.
async function generateRoster(stationId, monthKey, actor, req, options = {}) {
  // EXPERIMENTAL: routed to a completely separate function, never mixed into
  // the logic below — every one of the three existing modes (off/strict/
  // hybrid) is reached through this same entry point unchanged, exactly as
  // before this option existed, for every caller that doesn't pass it.
  if (options.useOptimizer) return generateOptimizedRoster(stationId, monthKey, actor, req, options);

  const { preview = false, continueFromPrevious = false, usePatterns = false, allowPatternOverride = false, applyLeave = true, aogBuffer = 0, fromDate, toDate } = options;
  const staff = await rosterRepo.getActiveStaffForGeneration(stationId);
  if (staff.length === 0) throw ApiError.badRequest("No active staff at this station to generate a roster for");

  // Looked up once and reused by both branches below — the preview needs it
  // to tell the caller whether Apply is about to replace something (matching
  // reference-ui's applyAutoRoster(), which only prompts "this will REPLACE
  // it" when a roster for the month already exists, not on every apply), and
  // the apply branch needs the same row to write into.
  let existingRoster = await rosterRepo.findRosterByStationAndMonth(stationId, monthKey);

  const nDays = daysInMonth(monthKey);

  // Partial-month regeneration: when a mid-month duty/leave/deputation
  // change only affects part of the month, fromDate/toDate narrow Apply
  // to that window — everything outside it (already-published, hand-
  // edited, or simply not meant to change) is left exactly as it is on the
  // roster today. Defaulting to the full month keeps every existing caller
  // (which never sends these) byte-for-byte unchanged.
  const regenFromDay = fromDate ? dayOfMonthFromDate(monthKey, fromDate, "fromDate") : 1;
  const regenToDay = toDate ? dayOfMonthFromDate(monthKey, toDate, "toDate") : nDays;
  if (regenFromDay > regenToDay) throw ApiError.badRequest("fromDate must be on or before toDate");
  const isWindowed = regenFromDay > 1 || regenToDay < nDays;
  if (isWindowed && !existingRoster) {
    throw ApiError.badRequest(`Cannot regenerate just part of ${monthKey} — no roster exists for it yet. Generate the full month first.`);
  }

  const monthStart = dateAt(monthKey, 1);
  const monthEnd = dateAt(monthKey, nDays);
  const airlineId = await resolveAirlineId(actor, stationId);

  const [leaves, complianceSummaries, shiftDefs, tailByUser, patternByUser, workloadContext, lockedCodesByUserDay] = await Promise.all([
    leaveRepo.approvedLeaveForStaffInRange(staff.map(s => s.id), monthStart, monthEnd),
    Promise.all(staff.map(s => complianceService.getComplianceSummary(s.id))),
    rosterRepo.findAllShiftDefs(airlineId),
    continueFromPrevious ? buildContinuationTails(stationId, monthKey, staff) : Promise.resolve(undefined),
    usePatterns ? buildPatternByUser(stationId, staff, airlineId) : Promise.resolve(undefined),
    buildWorkloadContext(stationId, monthKey, undefined, aogBuffer, airlineId),
    isWindowed ? buildLockedCodesByUserDay(stationId, existingRoster, staff, monthKey, nDays, regenFromDay, regenToDay) : Promise.resolve(undefined),
  ]);

  if (applyLeave && leaves.length) await ensureLeaveShiftDefs(airlineId, leaves, shiftDefs);

  const blockedUserIds = staff.filter((s, i) => complianceSummaries[i].isBlocked).map(s => s.id);
  const trainingPendingUserIds = staff.filter(s => s.trainingPending).map(s => s.id);
  const leaveByUserDay = applyLeave ? buildLeaveByUserDay(leaves, monthKey, nDays) : {};
  const shiftDefsByCode = Object.fromEntries(shiftDefs.map(d => [d.code, d.type]));
  const shiftHoursByCode = Object.fromEntries(shiftDefs.map(d => [d.code, shiftNetHours(d)]));
  // Every staff member with a real (non-MANUAL) pattern assignment is locked
  // to it — never pulled onto a shift on their pattern's OFF day, even to
  // patch a coverage gap. usePatterns=false means nobody is in this set,
  // matching the pre-pattern-mode behavior exactly.
  const lmpmLockedUserIds = usePatterns ? Object.keys(patternByUser || {}) : [];

  const { assignments, violations, advisoryGaps, flexiAssignments } = buildRosterAssignments({
    staff, nDays, leaveByUserDay, blockedUserIds, tailByUser, patternByUser, shiftDefsByCode, shiftHoursByCode,
    // Real per-code start/end times, for the generic MIN_REST_HOURS check —
    // already computed for the post-generation compliance report, reused
    // here so the SAME 11-hour minimum rest is now actually enforced
    // during generation instead of only ever reported afterward.
    shiftTimesByCode: workloadContext.ruleShiftDefsByCode,
    mandatoryCoverageConfig: workloadContext.mandatoryCoverageConfig,
    lmpmLockedUserIds, trainingPendingUserIds,
    // Ordinary coverage shortfalls are resolved by SAME-DAY REDISTRIBUTION
    // (moving a staff member who's already working a different shift that
    // day, and sits above THAT shift's own mandatory floor, onto the
    // short-staffed one) — this always runs, regardless of usePatterns, and
    // never touches anyone's scheduled OFF day. "Patterns + Automatic" only
    // controls the rarer fallback beyond that: when redistribution finds
    // nobody, an unlocked staff member's OFF day can be pulled as a genuine
    // exigency ("flexi") fill rather than leaving the gap unstaffed — a
    // pattern-locked staff member's OFF day is still never touched even
    // then. Off by default so existing stations that treat patterns as an
    // inviolable promise to staff see no change unless they opt in.
    allowPatternOverrideForCoverage: usePatterns && allowPatternOverride,
    nightRestrictionRules: workloadContext.nightRestrictionRules,
    staffGroupMembersByGroupId: workloadContext.staffGroupMembersByGroupId,
    advisoryDemand: workloadContext.advisoryDemand,
    // A rotation is a PERPETUAL cycle — it should never reset to the same
    // phase just because a new month started. Anchoring the flat ROTATION
    // and every named Staff Allocation pattern to real days-since-epoch (of
    // this month's day 1) instead of the day-of-month keeps the cycle
    // advancing seamlessly across every month boundary, unconditionally
    // (not gated behind continueFromPrevious, which is specifically about
    // the separate rest-gap look-back — a rotation's own phase was never
    // meant to be a per-month reset in the first place).
    absoluteDayAnchor: Math.round(monthStart.getTime() / 86400000),
    regenFromDay, regenToDay, lockedCodesByUserDay,
  });

  // Resolve shift codes (M/A/N/O/L) to real ShiftDefinition ids — if any of
  // these seed codes are missing at this station's shift-definition set,
  // fail loudly rather than silently generating a broken roster.
  const codeToId = Object.fromEntries(shiftDefs.map(d => [d.code, d.id]));
  const missingCodes = [...new Set(assignments.map(a => a.code))].filter(c => !codeToId[c]);
  if (missingCodes.length) {
    throw ApiError.badRequest(`Cannot generate: shift code(s) not defined: ${missingCodes.join(", ")}. Seed the M/A/N/O/L/TRG/D shift definitions first.`);
  }

  // Manpower plan: how many of each category are on duty per shift, summed
  // across the month — the "review this before committing" number a
  // manager actually wants, distinct from the per-day violations list.
  const manpowerByShift = { M: {}, A: {}, N: {} };
  for (const a of assignments) {
    if (a.code !== "M" && a.code !== "A" && a.code !== "N") continue;
    const cat = staff.find(s => s.id === a.userId)?.category || "NCS";
    manpowerByShift[a.code][cat] = (manpowerByShift[a.code][cat] || 0) + 1;
  }

  // Available man-hours — real duty hours this JUST-GENERATED schedule
  // actually puts on the roster, per category, directly comparable to
  // workloadContext.expectedManhours (the same month's real demand in
  // hours). Only "duty"/"night" type codes count — an O/L/G-type code
  // never contributes real coverage hours even if it happens to carry
  // leftover start/end times on its own Shift Definition row. B1/B2/CM/NCS
  // only, matching expectedManhours — STO sits outside this app's whole
  // mandatory-coverage/workload-demand system, so there's no "expected"
  // figure to compare an STO total against.
  const shiftDefRowByCode = Object.fromEntries(shiftDefs.map(d => [d.code, d]));
  const AVAILABLE_CATS = ["B1", "B2", "CM", "NCS"];
  const availableManhours = { total: 0, byCategory: { B1: 0, B2: 0, CM: 0, NCS: 0 } };
  for (const a of assignments) {
    const def = shiftDefRowByCode[a.code];
    if (!def || (def.type !== "duty" && def.type !== "night")) continue;
    const cat = staff.find(s => s.id === a.userId)?.category;
    if (!AVAILABLE_CATS.includes(cat)) continue;
    const hrs = shiftNetHours(def);
    availableManhours.byCategory[cat] += hrs;
    availableManhours.total += hrs;
  }
  const round1 = n => Math.round(n * 10) / 10;
  availableManhours.total = round1(availableManhours.total);
  AVAILABLE_CATS.forEach(cat => { availableManhours.byCategory[cat] = round1(availableManhours.byCategory[cat]); });
  const manhours = { expected: workloadContext.expectedManhours, available: availableManhours };

  // Explainable Workload Analysis + Soft Rule Optimization Score panels —
  // read-only analysis of the just-computed plan, shown on the Generate tab
  // whether or not it's actually persisted yet.
  const staffWithShifts = buildStaffWithShifts(staff, assignments, nDays);
  const isPatternLocked = s => lmpmLockedUserIds.includes(s.id);
  // NOTE: ruleEngine.js's checkers need the OBJECT-shaped
  // ruleShiftDefsByCode ({code: {type, start, end}}), not the flat-string
  // shiftDefsByCode buildRosterAssignments uses above — passing the wrong
  // one here previously made every isNight()/netHrs() lookup silently
  // resolve to nothing, so max_consecutive_nights, rest_after_night,
  // min_rest_hours, forced_off_after_nights, max_weekly/monthly_hours,
  // night_only, and no_night never fired (or, for night_only, fired on the
  // wrong shifts), and the two soft-rule scores always came back null.
  const hardRuleViolations = checkHardRuleCompliance(
    workloadContext.allRules, staffWithShifts, nDays, workloadContext.ruleShiftDefsByCode,
    workloadContext.staffGroupMembersByGroupId, workloadContext.staffGroupNameById,
  );
  const softRuleScore = computeSoftRuleScore(
    workloadContext.allRules, staffWithShifts, nDays, usePatterns, isPatternLocked, workloadContext.ruleShiftDefsByCode,
    workloadContext.staffGroupMembersByGroupId, workloadContext.staffGroupNameById,
  );
  const fs = workloadContext.flightSummary;
  const avgDailyTransit = fs.operatingDays ? Math.round((workloadContext.transitOccurrences / fs.operatingDays) * 10) / 10 : 0;
  const analysis = {
    demandSource: workloadContext.demandSource, demandReason: workloadContext.demandReason,
    flightScheduleFallback: workloadContext.flightScheduleFallback,
    flightWorkload: {
      operatingDays: fs.operatingDays || 0, daysInMonth: fs.daysInMonth || nDays,
      totalMovements: fs.totalMovements || 0, avgDailyMovements: fs.avgDailyMovements || 0,
      transitOccurrences: workloadContext.transitOccurrences, avgDailyTransit,
      peakSimultaneousTransit: workloadContext.peakSimultaneousTransit, peakSimultaneousTransitDate: workloadContext.peakSimultaneousTransitDate,
      pdcOccurrences: workloadContext.pdcOccurrences,
      peakDepartureClash: workloadContext.automaticClashes.peakSimultaneous, peakDepartureClashDate: workloadContext.automaticClashes.peakDate,
      manualAdditionalDemand: workloadContext.manualAdditionalDemand,
    },
    automaticClashes: workloadContext.automaticClashes,
    plannedMaintenance: {
      expectedManpowerHours: workloadContext.plannedDemand.totalHours,
      byCategory: workloadContext.plannedDemand.byCategory, byShift: workloadContext.plannedDemand.byShift,
      taskBreakdown: workloadContext.plannedDemand.taskBreakdown,
    },
    unplannedWorkload: { ...workloadContext.unplannedDemand, bufferPct: workloadContext.config.unplannedBufferPct },
    manpowerRequirement: workloadContext.explainableManpower,
    averagePeakByShift: workloadContext.averagePeakByShift,
    hardRuleViolations, softRuleScore,
  };

  if (preview) {
    return {
      preview: true, staffCount: staff.length, blockedCount: blockedUserIds.length,
      assignmentCount: assignments.filter(a => a.day >= regenFromDay && a.day <= regenToDay).length,
      violations, advisoryGaps, flexiAssignments, manpowerByShift, analysis, manhours,
      existingRosterExists: !!existingRoster,
      regenWindow: isWindowed ? { fromDay: regenFromDay, toDay: regenToDay } : null,
    };
  }

  // Reuses the exact same roster-lookup path manual edits go through
  // (rosterService.upsertShift), so a generated roster and a hand-edited
  // one are indistinguishable in structure — same rosterId, same
  // shiftAssignment rows, same audit trail conventions.
  let roster = existingRoster;
  if (!roster) roster = await rosterRepo.createRoster(stationId, monthKey, actor.sub);
  if (roster.isPublished) throw ApiError.forbidden("Roster is published — unpublish before regenerating");

  // Checkpoint whatever the roster held before the generated plan overwrites
  // it — only meaningful when regenerating an existing roster that may
  // already have real (hand-edited or previously generated) shifts on it.
  if (existingRoster) {
    await rosterVersionService.createVersion(roster.id, "Before auto-generated roster applied", actor, req);
  }

  // `assignments` already spans the whole month (days outside the window
  // carry their real, untouched code — see buildLockedCodesByUserDay/
  // buildRosterAssignments) — only persist the days actually regenerated,
  // so a windowed Apply never bumps version/updatedAt on shifts nobody
  // asked to touch.
  const rows = assignments
    .filter(a => a.day >= regenFromDay && a.day <= regenToDay)
    .map(a => ({
      rosterId: roster.id, userId: a.userId, shiftDate: dateAt(monthKey, a.day),
      shiftDefId: codeToId[a.code], note: null, actorId: actor.sub,
    }));
  await rosterRepo.bulkUpsertAssignments(rows);

  await auditTrail.logActivity(
    "Roster generated",
    `${stationId} — ${monthKey}${isWindowed ? ` (days ${regenFromDay}-${regenToDay} only)` : ""}: ${staff.length} staff, ${blockedUserIds.length} blocked, ${violations.length} critical gap(s), ${advisoryGaps.length} advisory gap(s), ${flexiAssignments.length} flexi exigency fill(s)`,
    stationId, actor, req
  );

  return {
    roster, staffCount: staff.length, blockedCount: blockedUserIds.length,
    assignmentCount: rows.length, violations, advisoryGaps, flexiAssignments, manpowerByShift, analysis, manhours,
    regenWindow: isWindowed ? { fromDay: regenFromDay, toDay: regenToDay } : null,
  };
}

// EXPERIMENTAL "Try Optimized" mode — see src/optimizer/cpSatSolver.py's own
// header comment for the full scope and what it deliberately does NOT
// model yet. Shape of what this does differently from generateRoster
// above:
//
//   1. Any category with at least one ENABLED Mandatory Minimum Coverage
//      rule (normally B1/B2 — read from the station's real, admin-
//      configured WorkloadConfig, never hardcoded) is handed to a CP-SAT
//      solver (optimizerClient.js) that searches for an arrangement
//      closing every mandatory gap at once, instead of the existing
//      algorithm's same-day-redistribution-then-flexi-pull sequence.
//   2. Every OTHER category (no mandatory floor configured) is generated
//      by calling buildRosterAssignments EXACTLY as "Patterns + Automatic"
//      does today — same function, same rules, completely unaffected by
//      whatever the solver decided for the other categories.
//   3. The two results are merged into one `assignments` array and written
//      through the exact same roster/version/audit path generateRoster
//      uses, so a generated-by-optimizer roster is indistinguishable in
//      structure from any other — same rosterId, same ShiftAssignment
//      rows, same audit trail conventions.
//
// Deliberately a SEPARATE function rather than a refactor of generateRoster
// above — a few dozen lines of overlap (manpower tally, write, version,
// audit, response shape) are duplicated on purpose, so this experimental
// path can never regress the three existing, already-relied-on modes by
// sharing code with them. If this mode is ever removed, deleting this
// function and its `useOptimizer` branch above restores generateRoster to
// exactly what it was before.
async function generateOptimizedRoster(stationId, monthKey, actor, req, options = {}) {
  const { preview = false, continueFromPrevious = false, applyLeave = true, aogBuffer = 0 } = options;
  const staff = await rosterRepo.getActiveStaffForGeneration(stationId);
  if (staff.length === 0) throw ApiError.badRequest("No active staff at this station to generate a roster for");

  let existingRoster = await rosterRepo.findRosterByStationAndMonth(stationId, monthKey);
  const nDays = daysInMonth(monthKey);
  const monthStart = dateAt(monthKey, 1);
  const monthEnd = dateAt(monthKey, nDays);
  const airlineId = await resolveAirlineId(actor, stationId);

  const [leaves, complianceSummaries, shiftDefs, tailByUser, workloadContext] = await Promise.all([
    leaveRepo.approvedLeaveForStaffInRange(staff.map(s => s.id), monthStart, monthEnd),
    Promise.all(staff.map(s => complianceService.getComplianceSummary(s.id))),
    rosterRepo.findAllShiftDefs(airlineId),
    continueFromPrevious ? buildContinuationTails(stationId, monthKey, staff) : Promise.resolve(undefined),
    buildWorkloadContext(stationId, monthKey, undefined, aogBuffer, airlineId),
  ]);

  if (applyLeave && leaves.length) await ensureLeaveShiftDefs(airlineId, leaves, shiftDefs);

  const blockedUserIds = staff.filter((s, i) => complianceSummaries[i].isBlocked).map(s => s.id);
  const trainingPendingUserIds = staff.filter(s => s.trainingPending).map(s => s.id);
  const blockedUserIdSet = new Set(blockedUserIds);
  const trainingPendingUserIdSet = new Set(trainingPendingUserIds);
  const leaveByUserDay = applyLeave ? buildLeaveByUserDay(leaves, monthKey, nDays) : {};

  const mandatoryCoverageConfig = workloadContext.mandatoryCoverageConfig;
  const optimizedCategories = new Set(
    Object.entries(mandatoryCoverageConfig || {})
      .filter(([, byShift]) => Object.values(byShift).some(cfg => cfg?.enabled))
      .map(([cat]) => cat)
  );
  const optimizedStaff = staff.filter(s => optimizedCategories.has(s.category));
  const restStaff = staff.filter(s => !optimizedCategories.has(s.category));

  // A single shared baseline covering EVERY staff member, via the exact
  // same battle-tested heuristic "Patterns + Automatic" already uses —
  // this serves two purposes at once: it's the FINAL result for restStaff
  // (unchanged from before), and it's the SOLVER'S starting hint for
  // optimizedStaff (see cpSatSolver.py's own comment on why "everyone O"
  // alone produced a mostly-empty roster at real production scale — a
  // large, multi-category model may not have time to move far from
  // wherever the search starts). Built from the FULL staff list, not just
  // optimizedStaff: passing a staff subset missing a whole category makes
  // buildRosterAssignments see "need N of this category, 0 in the list I
  // was given" and report a spurious 100%-missing violation for a category
  // this call was never responsible for — the same bug the OLD restStaff-
  // only call had to filter mandatoryCoverageConfig to avoid, now avoided
  // by simply always including everyone instead.
  // patternByUser only ever covers restStaff — optimizedStaff are
  // deliberately never pattern-locked, even in this baseline, matching
  // "ignores named Staff Allocation patterns" everywhere else this mode is
  // documented. Confirmed this doesn't change restStaff's OWN output versus
  // the old restStaff-only call: the heuristic's rotation/night-only
  // placement only ever depends on each category's OWN staff's relative
  // order (never cross-category, never raw array position), and that
  // relative order is identical whether optimizedStaff are also present in
  // the list or not.
  const patternByUser = await buildPatternByUser(stationId, restStaff, airlineId);
  const shiftDefsByCode = Object.fromEntries(shiftDefs.map(d => [d.code, d.type]));
  const shiftHoursByCode = Object.fromEntries(shiftDefs.map(d => [d.code, shiftNetHours(d)]));
  const lmpmLockedUserIds = Object.keys(patternByUser || {});
  const baseline = buildRosterAssignments({
    staff, nDays, leaveByUserDay, blockedUserIds, tailByUser, patternByUser,
    shiftDefsByCode, shiftHoursByCode, shiftTimesByCode: workloadContext.ruleShiftDefsByCode,
    mandatoryCoverageConfig, lmpmLockedUserIds, trainingPendingUserIds,
    allowPatternOverrideForCoverage: true,
    nightRestrictionRules: workloadContext.nightRestrictionRules,
    staffGroupMembersByGroupId: workloadContext.staffGroupMembersByGroupId,
    advisoryDemand: workloadContext.advisoryDemand,
    absoluteDayAnchor: Math.round(monthStart.getTime() / 86400000),
    regenFromDay: 1, regenToDay: nDays, lockedCodesByUserDay: undefined,
  });
  const baselineByUserDay = {}; // userId -> {day0: code}
  baseline.assignments.forEach(a => { (baselineByUserDay[a.userId] ??= {})[a.day - 1] = a.code; });

  let optimizedAssignments = [];
  let unmetMandatory = [];

  if (optimizedStaff.length) {
    // breakMin travels alongside the raw start/end times — the solver
    // needs the real clock times for rest-gap purposes (a break happens
    // WITHIN a shift, it doesn't move when the person actually clocks in/
    // out) but must subtract it when turning a shift into NET working
    // hours for the 48-hour cap, exactly like shiftNetHours() does
    // everywhere else in this app. Omitting it here would silently use
    // GROSS hours for that cap instead, overcounting by however long the
    // break is on every single shift.
    const shiftTiming = {};
    ["M", "A", "N"].forEach(code => {
      const def = shiftDefs.find(d => d.code === code);
      if (def) shiftTiming[code] = { timing: `${def.startTime}-${def.endTime}`, breakMin: def.breakMin || 0 };
    });
    const missingTiming = ["M", "A", "N"].filter(c => !shiftTiming[c]);
    if (missingTiming.length) {
      throw ApiError.badRequest(`Cannot run the optimizer: shift code(s) not defined: ${missingTiming.join(", ")}.`);
    }

    // fixedDays[i][day] (0-indexed day) is every day the solver must NOT
    // choose for itself — real leave/deputation (resolved to its own code,
    // same as leaveCodeForType elsewhere), or a full-month block for anyone
    // blocked by an expired compliance record or unpatterned
    // trainingPending, mirroring buildRosterAssignments' own Step 2 exactly.
    const fixedDays = {};
    optimizedStaff.forEach((s, i) => {
      const dayMap = {};
      if (blockedUserIdSet.has(s.id) || trainingPendingUserIdSet.has(s.id)) {
        for (let d = 0; d < nDays; d++) dayMap[d] = "O";
      } else {
        const leaveDays = leaveByUserDay[s.id];
        if (leaveDays) for (const [day, leaveType] of leaveDays) dayMap[day - 1] = leaveCodeForType(leaveType);
      }
      if (Object.keys(dayMap).length) fixedDays[i] = dayMap;
    });

    const tailPayload = {};
    if (continueFromPrevious && tailByUser) {
      optimizedStaff.forEach((s, i) => {
        const tail = tailByUser[s.id];
        if (tail) tailPayload[i] = tail;
      });
    }

    // The baseline's own codes for each optimized staff member, on every
    // day the solver is actually free to decide for itself — a fixed day
    // has no free variable to hint at all, so there's nothing useful to
    // send for it.
    const hintAssignments = {};
    optimizedStaff.forEach((s, i) => {
      const dayCodes = baselineByUserDay[s.id];
      if (!dayCodes) return;
      const fixedDayMap = fixedDays[i] || {};
      const hintMap = {};
      for (const [dayIdx, code] of Object.entries(dayCodes)) {
        if (!(dayIdx in fixedDayMap)) hintMap[dayIdx] = code;
      }
      if (Object.keys(hintMap).length) hintAssignments[i] = hintMap;
    });

    let solverResult;
    try {
      solverResult = await runOptimizer({
        nDays,
        staff: optimizedStaff.map(s => ({ id: s.id, category: s.category })),
        shiftTiming,
        mandatoryCoverage: mandatoryCoverageConfig,
        fixedDays,
        tailByUser: Object.keys(tailPayload).length ? tailPayload : undefined,
        hintAssignments: Object.keys(hintAssignments).length ? hintAssignments : undefined,
      });
    } catch (err) {
      throw toApiError(err);
    }
    if (solverResult.error) {
      // The message itself already says plainly whether this is a PROVEN
      // impossibility or just "ran out of time, try again" — see
      // cpSatSolver.py's own status handling, which never conflates the two.
      throw ApiError.badRequest(`Optimizer for ${monthKey}: ${solverResult.error}`);
    }

    optimizedAssignments = solverResult.assignments.map(a => ({
      userId: optimizedStaff[a.staffIndex].id, day: a.day + 1, code: a.code,
    }));
    // Re-attach the real leave/deputation/blocked days the solver was never
    // asked to decide, so every optimized-category staff member has a code
    // for every single day — same as the heuristic's own output always has.
    optimizedStaff.forEach((s, i) => {
      const dayMap = fixedDays[i];
      if (!dayMap) return;
      for (const [dayIdx, code] of Object.entries(dayMap)) {
        optimizedAssignments.push({ userId: s.id, day: Number(dayIdx) + 1, code });
      }
    });

    unmetMandatory = (solverResult.unmetMandatory || []).map(u => ({
      day: u.day + 1, shift: u.shift, category: u.category, shortfall: u.shortfall,
      issue: `${u.shortfall} ${u.category} short to cover ${u.shift} on day ${u.day + 1} (optimizer best-effort result)`,
    }));
  }

  // Everyone else (no Mandatory Minimum Coverage rule enabled for their
  // category) keeps today's best existing behavior — simply the shared
  // baseline's own output for just these staff/categories, never touched
  // by whatever the solver decided for optimizedStaff. Byte-for-byte what
  // a dedicated restStaff-only call would have produced (see the baseline's
  // own construction above for why combining the calls doesn't change
  // this).
  const restStaffIdSet = new Set(restStaff.map(s => s.id));
  const restAssignments = baseline.assignments.filter(a => restStaffIdSet.has(a.userId));
  const restViolations = baseline.violations.filter(v => !optimizedCategories.has(v.category));
  const restAdvisoryGaps = baseline.advisoryGaps.filter(g => !optimizedCategories.has(g.category));
  const restFlexi = baseline.flexiAssignments.filter(f => !optimizedCategories.has(f.category));

  const assignments = [...optimizedAssignments, ...restAssignments];
  const violations = [...unmetMandatory, ...restViolations];
  const advisoryGaps = restAdvisoryGaps;
  const flexiAssignments = restFlexi;

  const codeToId = Object.fromEntries(shiftDefs.map(d => [d.code, d.id]));
  const missingCodes = [...new Set(assignments.map(a => a.code))].filter(c => !codeToId[c]);
  if (missingCodes.length) {
    throw ApiError.badRequest(`Cannot generate: shift code(s) not defined: ${missingCodes.join(", ")}. Seed the M/A/N/O/L/TRG/D shift definitions first.`);
  }

  const manpowerByShift = { M: {}, A: {}, N: {} };
  for (const a of assignments) {
    if (a.code !== "M" && a.code !== "A" && a.code !== "N") continue;
    const cat = staff.find(s => s.id === a.userId)?.category || "NCS";
    manpowerByShift[a.code][cat] = (manpowerByShift[a.code][cat] || 0) + 1;
  }

  // Same post-generation compliance/score panels every other mode shows —
  // the optimizer doesn't respect named patterns at all, so nobody is
  // "pattern locked" here (isPatternLocked always false), same as what
  // "off" (Auto-distribute) mode already passes today.
  const staffWithShifts = buildStaffWithShifts(staff, assignments, nDays);
  const hardRuleViolations = checkHardRuleCompliance(
    workloadContext.allRules, staffWithShifts, nDays, workloadContext.ruleShiftDefsByCode,
    workloadContext.staffGroupMembersByGroupId, workloadContext.staffGroupNameById,
  );
  const softRuleScore = computeSoftRuleScore(
    workloadContext.allRules, staffWithShifts, nDays, false, () => false, workloadContext.ruleShiftDefsByCode,
    workloadContext.staffGroupMembersByGroupId, workloadContext.staffGroupNameById,
  );
  // Same Man-Hours computation generateRoster does above (ManhoursCard
  // itself already no-ops on a missing manhours prop, so this wasn't a
  // crash risk like analysis was — just a silently blank card otherwise).
  const shiftDefRowByCodeOpt = Object.fromEntries(shiftDefs.map(d => [d.code, d]));
  const AVAILABLE_CATS_OPT = ["B1", "B2", "CM", "NCS"];
  const availableManhoursOpt = { total: 0, byCategory: { B1: 0, B2: 0, CM: 0, NCS: 0 } };
  for (const a of assignments) {
    const def = shiftDefRowByCodeOpt[a.code];
    if (!def || (def.type !== "duty" && def.type !== "night")) continue;
    const cat = staff.find(s => s.id === a.userId)?.category;
    if (!AVAILABLE_CATS_OPT.includes(cat)) continue;
    const hrs = shiftNetHours(def);
    availableManhoursOpt.byCategory[cat] += hrs;
    availableManhoursOpt.total += hrs;
  }
  const round1Opt = n => Math.round(n * 10) / 10;
  availableManhoursOpt.total = round1Opt(availableManhoursOpt.total);
  AVAILABLE_CATS_OPT.forEach(cat => { availableManhoursOpt.byCategory[cat] = round1Opt(availableManhoursOpt.byCategory[cat]); });
  const manhours = { expected: workloadContext.expectedManhours, available: availableManhoursOpt };
  // Same full shape generateRoster's own analysis object has (see its
  // construction above) — the Generate tab's "Explainable Workload
  // Analysis" card reads flightWorkload/automaticClashes/etc. off
  // preview.analysis UNCONDITIONALLY whenever it's truthy at all, so a
  // smaller shape here doesn't quietly show a blank section — it throws
  // (Cannot read properties of undefined) partway through React's render
  // and blanks the ENTIRE page, which is worse than any error banner.
  // Confirmed to be exactly this: the first time a real request actually
  // got far enough to succeed (rather than failing earlier with a clear
  // solver error), this crash is what the user hit.
  const fsOpt = workloadContext.flightSummary;
  const avgDailyTransitOpt = fsOpt.operatingDays ? Math.round((workloadContext.transitOccurrences / fsOpt.operatingDays) * 10) / 10 : 0;
  const analysis = {
    demandSource: workloadContext.demandSource, demandReason: workloadContext.demandReason,
    flightScheduleFallback: workloadContext.flightScheduleFallback,
    flightWorkload: {
      operatingDays: fsOpt.operatingDays || 0, daysInMonth: fsOpt.daysInMonth || nDays,
      totalMovements: fsOpt.totalMovements || 0, avgDailyMovements: fsOpt.avgDailyMovements || 0,
      transitOccurrences: workloadContext.transitOccurrences, avgDailyTransit: avgDailyTransitOpt,
      peakSimultaneousTransit: workloadContext.peakSimultaneousTransit, peakSimultaneousTransitDate: workloadContext.peakSimultaneousTransitDate,
      pdcOccurrences: workloadContext.pdcOccurrences,
      peakDepartureClash: workloadContext.automaticClashes.peakSimultaneous, peakDepartureClashDate: workloadContext.automaticClashes.peakDate,
      manualAdditionalDemand: workloadContext.manualAdditionalDemand,
    },
    automaticClashes: workloadContext.automaticClashes,
    plannedMaintenance: {
      expectedManpowerHours: workloadContext.plannedDemand.totalHours,
      byCategory: workloadContext.plannedDemand.byCategory, byShift: workloadContext.plannedDemand.byShift,
      taskBreakdown: workloadContext.plannedDemand.taskBreakdown,
    },
    unplannedWorkload: { ...workloadContext.unplannedDemand, bufferPct: workloadContext.config.unplannedBufferPct },
    manpowerRequirement: workloadContext.explainableManpower,
    averagePeakByShift: workloadContext.averagePeakByShift,
    hardRuleViolations, softRuleScore,
    optimizerUsed: true, optimizedCategories: [...optimizedCategories],
  };

  if (preview) {
    return {
      preview: true, staffCount: staff.length, blockedCount: blockedUserIds.length,
      assignmentCount: assignments.length,
      violations, advisoryGaps, flexiAssignments, manpowerByShift, analysis, manhours,
      existingRosterExists: !!existingRoster,
      regenWindow: null,
    };
  }

  let roster = existingRoster;
  if (!roster) roster = await rosterRepo.createRoster(stationId, monthKey, actor.sub);
  if (roster.isPublished) throw ApiError.forbidden("Roster is published — unpublish before regenerating");

  if (existingRoster) {
    await rosterVersionService.createVersion(roster.id, "Before optimizer-generated roster applied", actor, req);
  }

  const rows = assignments.map(a => ({
    rosterId: roster.id, userId: a.userId, shiftDate: dateAt(monthKey, a.day),
    shiftDefId: codeToId[a.code], note: null, actorId: actor.sub,
  }));
  await rosterRepo.bulkUpsertAssignments(rows);

  await auditTrail.logActivity(
    "Roster generated (experimental optimizer)",
    `${stationId} — ${monthKey}: ${staff.length} staff, ${blockedUserIds.length} blocked, ${violations.length} critical gap(s) (optimized categories: ${[...optimizedCategories].join(", ") || "none"})`,
    stationId, actor, req
  );

  return {
    roster, staffCount: staff.length, blockedCount: blockedUserIds.length,
    assignmentCount: rows.length, violations, advisoryGaps, flexiAssignments, manpowerByShift, analysis, manhours,
    regenWindow: null,
  };
}

module.exports = {
  generateRoster, buildLeaveByUserDay, leaveCodeForType, dayOfMonthFromDate, buildLockedCodesByUserDay,
  // Exported additionally for the Roster Assistant chat tools (see
  // chatToolsService.js) to compose real, already-correct demand/rule
  // logic instead of re-deriving any of it — the CRITICAL architectural
  // rule for that feature is that no roster math ever happens outside
  // these already-tested functions.
  buildWorkloadContext, buildStaffWithShifts, buildRuleShiftDefsByCode, daysInMonth, dateAt, yearMonth,
};
