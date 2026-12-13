#!/usr/bin/env python3
"""Experimental roster optimizer for RosterPro's "Try Optimized" generation
mode (see rosterGenerationService.js's generateOptimizedRoster).

Scope, deliberately narrower than the main heuristic generator
(rosterGenerationAlgorithm.js) for this first version: solves ONLY the
categories that have at least one enabled Mandatory Minimum Coverage rule
(typically B1/B2) — the "non-negotiable floor" problem the station admin
reported the existing heuristic struggling to close cleanly. Everyone else
(CM/NCS/STO, or any category with no mandatory floor configured) is handled
by the existing heuristic as before; see generateOptimizedRoster's own
comment for how the two results get merged back into one roster.

Deliberately NOT modeled here (all handled only by the existing heuristic,
not this experimental mode):
  - Named Staff Allocation patterns / Cycle Start Day — every staff member
    passed to this solver is treated as fully flexible among M/A/N/O. If
    your B1/B2 team has hand-built patterns you want respected as a
    preference (not just a hard floor), this mode will not honour them.
  - Flight-schedule-driven advisory workload sizing for CM/NCS.
  - secondaryCategories dual-qualification credit.
  - "General"/admin-type shift codes (e.g. a Station I/C's mostly-General
    pattern) — this solver's domain for every included staff member is
    exactly {M, A, N, O} plus whatever real leave/deputation/blocked days
    are fixed inputs.

Hard rules enforced, matching rosterGenerationAlgorithm.js exactly (see that
file's own comments for the authoritative definitions this mirrors):
  - MIN_REST_HOURS = 11 between any two real working shifts, using each
    shift code's actual start/end time (not hardcoded to M/A/N only).
  - MAX_CONSECUTIVE_DUTY_DAYS = 6.
  - MAX_WEEKLY_HOURS = 48 in any rolling 7-day window.
  - Exactly 2 consecutive Night shifts forces the NEXT TWO days to be O
    (not just "no 3rd night in a row" — the real rule forces a full
    2-day rest, which this mirrors as two separate implications, same as
    rosterGenerationAlgorithm.js's own "after 2N -> OFF" / "2nd mandatory
    OFF day" pair of checks).
  - Mandatory Minimum Coverage (one slack variable per category/shift/day,
    heavily penalized in the objective — never a hard constraint, so a
    genuinely impossible day is reported as a best-effort shortfall
    instead of making the whole solve infeasible).

Input: a single JSON object on stdin (see parse_input below for the exact
shape rosterGenerationService.js sends). Output: a single JSON object on
stdout — {"status": "...", "assignments": [...], "unmetMandatory": [...],
"solveTimeSeconds": ...} — or a JSON {"error": "..."} with a non-zero exit
code if the input can't be solved at all (e.g. a contradiction in the fixed
leave data itself).
"""
import json
import os
import sys
import time

from ortools.sat.python import cp_model

def _log(msg):
    # Unconditional, cheap, stderr-only (never touches stdout's JSON) —
    # this exists specifically so a kill-by-timeout, which only ever
    # reported "no output had arrived yet" with no way to tell whether
    # that meant "stuck reading stdin", "stuck building a large model" or
    # "stuck inside solver.Solve() itself", now has that answer sitting in
    # the same stderr optimizerClient.js already captures — no extra round
    # trip needed to find out where the time actually went.
    print(f"[timing] {msg}", file=sys.stderr, flush=True)

CODES = ["M", "A", "N", "O"]
WORK_CODES = ("M", "A", "N")
MIN_REST_HOURS = 11.0
MAX_CONSECUTIVE_DUTY_DAYS = 6
MAX_WEEKLY_HOURS = 48.0
MAX_SOLVE_SECONDS = float(os.environ.get("OPTIMIZER_MAX_SOLVE_SECONDS", "30"))
# 0 tells CP-SAT to pick its own worker count from the host's real detected
# core count, which is the right default for an unknown deployment target —
# confirmed directly, by hand, NOT assumed: on this very model, 0 workers
# (auto) and 4 workers (this machine's real core count) both solved to
# OPTIMAL in ~0.2s, while a manually fixed 1 or 2 workers both got stuck at
# merely FEASIBLE for the entire time budget. CP-SAT's parallel search
# strategies are tuned as coordinated portfolios, not a simple "more
# threads, more speed" scale — picking an arbitrary fixed count can land in
# a worse spot than either "let it decide" or "match it to the real
# hardware" would. Override with OPTIMIZER_SEARCH_WORKERS only if you've
# measured a specific better value for your actual deployment target, not
# as a guess.
#
# That said, a shared/free-tier host can report a higher core count via
# os.cpu_count() than it's actually entitled to, and each worker reserves
# its own thread-local virtual address space regardless of real usage —
# confirmed directly against Render's free web-service plan: 0 (auto)
# aborted (SIGABRT, virtual-memory reservation, not real RAM — actual
# resident memory stayed under 200MB throughout). Pinning to 4 avoided
# that crash and solved fast in every local test, but confirmed directly
# on Render itself (twice, with this file's own phase-timing log as
# evidence) that solver.Solve() simply never returns at all within the
# full budget there — gets through model-building in under a second,
# then nothing, well past its own stated deadline. Never reproduced
# locally despite directly testing CPU oversubscription (1 real core via
# taskset, throttled via cgroup) — most likely CP-SAT's own deadline
# check gets starved under whatever Render's real CPU allocation is,
# well below the 4 cores available here. render.yaml now pins this back
# to 1: the only setting that has reliably respected its own deadline in
# every test here, and — now that the hint below is seeded from the
# existing heuristic's own output instead of "everyone O" — 1 worker
# performs within noise of 2 or 4 (confirmed directly, several runs, real
# hint, real 33-staff/4-category scale: all land in the same ~30-35
# unmet-slot range). The good hint does the heavy lifting now, not the
# thread count, so reliability can win without much of a quality cost.
# This code default stays 0 for environments without that quirk.
NUM_SEARCH_WORKERS = int(os.environ.get("OPTIMIZER_SEARCH_WORKERS", "0"))


def parse_hhmm_range(timing):
    s, e = timing.split("-")
    sh, sm = (int(x) for x in s.split(":"))
    eh, em = (int(x) for x in e.split(":"))
    start = sh * 60 + sm
    end = eh * 60 + em
    crosses = end <= start
    return start, end, crosses


def rest_gap_hours(prev_code, next_code, timing_by_code):
    if prev_code not in timing_by_code or next_code not in timing_by_code:
        return 999.0
    p_start, p_end, p_cross = parse_hhmm_range(timing_by_code[prev_code])
    n_start, n_end, n_cross = parse_hhmm_range(timing_by_code[next_code])
    prev_end_abs = p_end + (1440 if p_cross else 0)
    next_start_abs = n_start + 1440
    return (next_start_abs - prev_end_abs) / 60.0


def net_hours(code, timing_by_code, break_by_code):
    # NET hours, not gross clock-to-clock duration — matches
    # shiftNetHours() elsewhere in this app exactly (gross minutes minus
    # the shift definition's own breakMin), since this is what feeds the
    # 48-hour weekly cap. The rest-gap calculation above deliberately does
    # NOT use this — a mid-shift break doesn't move when someone actually
    # clocks in or out, so rest-gap math stays on the raw clock times.
    if code not in timing_by_code:
        return 0.0
    start, end, crosses = parse_hhmm_range(timing_by_code[code])
    gross_minutes = (end + 1440 - start) if crosses else (end - start)
    net_minutes = max(0, gross_minutes - break_by_code.get(code, 0))
    return net_minutes / 60.0


def solve(data):
    t_solve_start = time.time()
    n_days = data["nDays"]
    staff = data["staff"]  # [{id, category}]
    shift_timing = data["shiftTiming"]  # {"M": {"timing": "06:30-14:00", "breakMin": 30}, ...} — real start-end + break for M/A/N at this station
    mandatory = data["mandatoryCoverage"]  # {"B1": {"M": {"enabled": true, "min": 1}, ...}, ...}
    fixed_days = data.get("fixedDays", {})  # {"<userIdx>": {"<day0>": "L"}} — pre-resolved non-M/A/N/O codes (leave/deputation/blocked/trainingPending)
    tail_by_user = data.get("tailByUser", {})  # {"<userIdx>": ["M", "A", ...]} — real last up-to-3 days of the PREVIOUS month, most-recent first; only present when continueFromPrevious
    hint_assignments = data.get("hintAssignments", {})  # {"<userIdx>": {"<day0>": "M"}} — the existing heuristic's own output for this same staff/month, used as the search's starting point instead of "everyone O" (see the hint comment below for why)

    timing_by_code = {c: shift_timing[c]["timing"] for c in WORK_CODES if c in shift_timing}
    break_by_code = {c: shift_timing[c].get("breakMin", 0) for c in WORK_CODES if c in shift_timing}
    hours_by_code = {c: net_hours(c, timing_by_code, break_by_code) for c in timing_by_code}
    # Half-hour integer units, matching the experiment this is based on — CP-SAT needs integers.
    hours_units = {c: int(round(hours_by_code[c] * 2)) for c in hours_by_code}

    legal_pairs = set()
    for p in CODES:
        for q in CODES:
            if p == "O" or q == "O":
                legal_pairs.add((p, q))
                continue
            if rest_gap_hours(p, q, timing_by_code) >= MIN_REST_HOURS:
                legal_pairs.add((p, q))

    model = cp_model.CpModel()
    n = len(staff)

    x = {}  # x[(i, d, c)] only exists for free (non-fixed) (i, d)
    fixed = {}  # (i, d) -> code string, for every day that's NOT free
    for i in range(n):
        user_fixed = fixed_days.get(str(i), {})
        for d in range(n_days):
            code = user_fixed.get(str(d))
            if code is not None:
                fixed[(i, d)] = code
                continue
            for c in CODES:
                x[(i, d, c)] = model.NewBoolVar(f"x_{i}_{d}_{c}")
            model.AddExactlyOne(x[(i, d, c)] for c in CODES)

    def choice_var(i, d, c):
        """Returns 1/0 (python int) for a fixed day, or the BoolVar for a free day."""
        f = fixed.get((i, d))
        if f is not None:
            return 1 if f == c else 0
        return x[(i, d, c)]

    def working_expr(i, d):
        f = fixed.get((i, d))
        if f is not None:
            return 1 if f in WORK_CODES else 0
        return sum(x[(i, d, c)] for c in WORK_CODES)

    def hours_expr(i, d):
        f = fixed.get((i, d))
        if f is not None:
            return hours_units.get(f, 0)
        return sum(x[(i, d, c)] * hours_units.get(c, 0) for c in WORK_CODES)

    # --- Mandatory coverage: minimize unmet slots, never a hard constraint ---
    slack_vars = []
    slack_meta = []
    for cat, by_shift in mandatory.items():
        members = [i for i in range(n) if staff[i]["category"] == cat]
        if not members:
            continue
        for shift, cfg in by_shift.items():
            if not cfg.get("enabled") or shift not in WORK_CODES:
                continue
            min_count = max(1, int(cfg.get("min", 1)))
            for d in range(n_days):
                terms = [choice_var(i, d, shift) for i in members]
                int_terms = [t for t in terms if isinstance(t, int)]
                var_terms = [t for t in terms if not isinstance(t, int)]
                slack = model.NewIntVar(0, min_count, f"gap_{cat}_{shift}_{d}")
                model.Add(sum(var_terms) + sum(int_terms) + slack >= min_count)
                slack_vars.append(slack)
                slack_meta.append({"category": cat, "shift": shift, "day": d})

    # --- Rest gap between consecutive days (including a REAL previous-month tail, when given) ---
    for i in range(n):
        tail = tail_by_user.get(str(i))
        if tail:
            # tail[0] is the real previous month's LAST day; day 0 of this month follows it.
            prev_code = tail[0]
            if prev_code in WORK_CODES:
                for c in CODES:
                    if (prev_code, c) not in legal_pairs:
                        v = choice_var(i, 0, c)
                        if isinstance(v, int):
                            if v == 1:
                                raise ValueError(f"infeasible: tail forces illegal day-0 code for staff {i}")
                        else:
                            model.Add(v == 0)
        for d in range(n_days - 1):
            for pc in CODES:
                for nc in CODES:
                    if (pc, nc) in legal_pairs:
                        continue
                    pv = choice_var(i, d, pc)
                    nv = choice_var(i, d + 1, nc)
                    if isinstance(pv, int) and isinstance(nv, int):
                        if pv == 1 and nv == 1:
                            raise ValueError(f"infeasible fixed pair for staff {i} days {d}-{d+1}")
                        continue
                    if isinstance(pv, int):
                        if pv == 1:
                            model.Add(nv == 0)
                    elif isinstance(nv, int):
                        if nv == 1:
                            model.Add(pv == 0)
                    else:
                        model.AddBoolOr([pv.Not(), nv.Not()])

    # --- Exactly 2 consecutive nights forces the next TWO days to O (real tail included) ---
    def night_var(i, d):
        return choice_var(i, d, "N")

    for i in range(n):
        tail = tail_by_user.get(str(i))

        def code_at(pos):
            """pos is a day index possibly negative (into the real tail)."""
            if pos >= 0:
                return None  # handled as a variable, not a fixed lookup, below
            idx = -pos - 1  # pos=-1 -> idx0 (tail[0] = most recent real day), pos=-2 -> idx1
            if tail and idx < len(tail):
                return tail[idx]
            return None

        for d in range(-2, n_days - 2):
            # window is days [d, d+1] both Night -> day d+2 forced O, day d+3 forced O
            c0 = code_at(d) if d < 0 else None
            c1 = code_at(d + 1) if d + 1 < 0 else None
            v0 = 1 if c0 == "N" else (0 if c0 is not None else (night_var(i, d) if 0 <= d < n_days else 0))
            v1 = 1 if c1 == "N" else (0 if c1 is not None else (night_var(i, d + 1) if 0 <= d + 1 < n_days else 0))
            for off, target_day in ((2, d + 2), (3, d + 3)):
                if not (0 <= target_day < n_days):
                    continue
                if fixed.get((i, target_day)) is not None:
                    continue  # a real fixed leave/deputation day already satisfies "not working"
                force_o = x[(i, target_day, "O")]
                if isinstance(v0, int) and isinstance(v1, int):
                    if v0 == 1 and v1 == 1:
                        model.Add(force_o == 1)
                    continue
                if isinstance(v0, int):
                    # v0 is a fixed historical fact (real tail): if it's 0,
                    # the AND is always false and there's nothing to enforce;
                    # if it's 1, the AND reduces to v1 itself, so v1 is
                    # directly the enforcement literal — no intermediate
                    # BoolVar needed (and, critically, none of this risks
                    # leaving the rule unenforced the way `b <= v1` alone
                    # would, since that only upper-bounds b without ever
                    # forcing it to match v1).
                    if v0 == 1:
                        model.Add(force_o == 1).OnlyEnforceIf(v1)
                    continue
                if isinstance(v1, int):
                    if v1 == 1:
                        model.Add(force_o == 1).OnlyEnforceIf(v0)
                    continue
                b = model.NewBoolVar(f"nn_{i}_{d}")
                model.AddMultiplicationEquality(b, [v0, v1])
                model.Add(force_o == 1).OnlyEnforceIf(b)

    # --- Max 6 consecutive working days (real tail included) ---
    for i in range(n):
        tail = tail_by_user.get(str(i), [])
        tail_working = [1 if (len(tail) > k and tail[k] in WORK_CODES) else 0 for k in range(min(len(tail), MAX_CONSECUTIVE_DUTY_DAYS))]
        # tail_working[0] = yesterday (real prev month last day), etc., most-recent-first
        for start in range(-MAX_CONSECUTIVE_DUTY_DAYS, n_days - MAX_CONSECUTIVE_DUTY_DAYS):
            window_terms = []
            skip = False
            for dd in range(start, start + MAX_CONSECUTIVE_DUTY_DAYS + 1):
                if dd < 0:
                    idx = -dd - 1
                    if idx < len(tail_working):
                        window_terms.append(tail_working[idx])
                    else:
                        skip = True  # no real tail data this far back — don't guess, skip this window
                        break
                else:
                    window_terms.append(working_expr(i, dd))
            if skip or not window_terms:
                continue
            int_terms = [t for t in window_terms if isinstance(t, int)]
            var_terms = [t for t in window_terms if not isinstance(t, int)]
            # Capped at 0, not left as a raw inequality that could go
            # negative: the REAL algorithm (violatesCrossMonthDutyCap)
            # never asks "does the past itself already satisfy this" — it
            # only ever rejects a NEW day's proposed working code when
            # adding it would push the lookback over the cap, falling back
            # to a rest day, which is always accepted no matter how heavy
            # the immutable real history already was. A plain
            # `<= MAX_CONSECUTIVE_DUTY_DAYS` constraint would make the
            # model impossible to satisfy the moment real tail data alone
            # already reaches the cap (confirmed happens in practice: a
            # perfectly ordinary 6-consecutive-working-day block, which the
            # standard rotation produces every cycle, leaves zero slack);
            # this clamp instead does exactly what the real algorithm does
            # — force every still-free day in the window to be non-working.
            if var_terms:
                model.Add(sum(var_terms) <= max(0, MAX_CONSECUTIVE_DUTY_DAYS - sum(int_terms)))

    # --- Max 48h in any rolling 7-day window (real tail included) ---
    for i in range(n):
        tail = tail_by_user.get(str(i), [])
        tail_hours = [hours_units.get(tail[k], 0) if k < len(tail) else None for k in range(7)]
        for start in range(-6, n_days - 6):
            window_terms = []
            skip = False
            for dd in range(start, start + 7):
                if dd < 0:
                    idx = -dd - 1
                    if idx < len(tail_hours) and tail_hours[idx] is not None:
                        window_terms.append(tail_hours[idx])
                    else:
                        skip = True
                        break
                else:
                    window_terms.append(hours_expr(i, dd))
            if skip or not window_terms:
                continue
            int_terms = [t for t in window_terms if isinstance(t, int)]
            var_terms = [t for t in window_terms if not isinstance(t, int)]
            # Same clamp as the 6-day cap above, for the same reason — and
            # considerably more important here: a real 6-day block of the
            # standard M/A/N rotation alone already totals 51 hours (2
            # nights + 2 afternoons + 2 mornings), genuinely over 48 before
            # a single new-month hour is even proposed. An unclamped
            # `<= 96` (half-hour units) constraint would make the model
            # outright infeasible for that — completely ordinary — case;
            # this instead forces every still-free day in the window to
            # contribute zero hours, exactly mirroring what
            # violatesCrossMonthDutyCap actually does (reject the proposal,
            # fall back to a rest day) rather than asserting an invariant
            # about immutable history that was never true in the first
            # place.
            if var_terms:
                model.Add(sum(var_terms) <= max(0, int(MAX_WEEKLY_HOURS * 2) - sum(int_terms)))

    # --- Objective: minimize mandatory shortfall (primary), then balance total working days (secondary) ---
    total_working = [sum(working_expr(i, d) for d in range(n_days) if (i, d) not in fixed) for i in range(n)]
    model.Minimize(sum(slack_vars) * 10000 + sum(total_working))

    # Seed the search from the EXISTING heuristic's own output for this same
    # staff/month (hint_assignments), not from "everyone O" — confirmed
    # directly to matter at real production scale: on a large, multi-
    # category model (30+ staff) the search may not have time to move far
    # from wherever it starts, and starting from "everyone O" produced a
    # roster that was mostly empty (hundreds of unmet mandatory slots) even
    # though a much better arrangement existed and was found instantly on a
    # smaller test case — the time-limited search was simply never given a
    # head start toward satisfying coverage. Warm-starting from the
    # heuristic's own (already coverage-aware, battle-tested) arrangement
    # means the worst case if the search can't improve at all within its
    # budget is "as good as today's existing mode", never "mostly empty".
    # Falls back to "everyone O" — still always a valid starting point under
    # every hard rule here (rest-gap/6-day/48h/night-rule only ever restrict
    # or cap WORKING codes, never exclude O) — for any (staff, day) the
    # heuristic didn't cover, and for callers (e.g. existing tests) that
    # don't send hintAssignments at all.
    for (i, d, c), var in x.items():
        hinted_code = hint_assignments.get(str(i), {}).get(str(d))
        if hinted_code is not None:
            model.AddHint(var, 1 if c == hinted_code else 0)
        else:
            model.AddHint(var, 1 if c == "O" else 0)

    _log(f"model built: {time.time() - t_solve_start:.2f}s ({len(x)} free variables, {n} staff x {n_days} days)")

    solver = cp_model.CpSolver()
    solver.parameters.max_time_in_seconds = MAX_SOLVE_SECONDS
    solver.parameters.num_search_workers = NUM_SEARCH_WORKERS
    status = solver.Solve(model)

    _log(f"solver.Solve() returned ({solver.StatusName(status)}) after {solver.WallTime():.2f}s solver-internal "
         f"/ {time.time() - t_solve_start:.2f}s since solve() started")

    if status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        status_name = solver.StatusName(status)
        # Problem-size stats included directly in the error text — the only
        # way to tell "this is a genuinely bigger/harder real scenario than
        # anything tested so far" from "something is still wrong" without
        # needing server log access or the real roster data itself.
        free_days = sum(1 for d in range(n_days) for i in range(n) if (i, d) not in fixed)
        total_days = n * n_days
        sizing = (f"[sizing: {n} staff, {n_days} days, {free_days}/{total_days} day-slots free "
                  f"({total_days - free_days} fixed by leave/deputation/block), "
                  f"tail data for {len(tail_by_user)} staff, {len(slack_vars)} mandatory slots tracked, "
                  f"{NUM_SEARCH_WORKERS} worker(s)]")
        if status == cp_model.INFEASIBLE:
            detail = ("the model is PROVEN infeasible — some combination of real leave/blocked-staff facts and the "
                      f"hard rules (rest gap, consecutive-day cap, weekly-hour cap, or the 2-night rule) genuinely "
                      f"leaves no valid arrangement for this category this month. {sizing}")
        else:
            detail = (f"the solver could not reach a conclusion within its {MAX_SOLVE_SECONDS:.0f}-second budget "
                      f"(status: {status_name}, {solver.WallTime():.1f}s spent) — this does NOT mean no solution exists, "
                      f"only that the search didn't finish in time. Worth retrying, or this environment's CPU may "
                      f"need a longer budget. {sizing}")
        return {"status": status_name, "error": detail, "solveTimeSeconds": solver.WallTime()}

    assignments = []
    for i in range(n):
        for d in range(n_days):
            f = fixed.get((i, d))
            if f is not None:
                continue  # the caller already knows about fixed (leave/deputation/blocked) days — only report the solver's own choices
            chosen = next(c for c in CODES if solver.Value(x[(i, d, c)]))
            assignments.append({"staffIndex": i, "day": d, "code": chosen})

    unmet = []
    for slack, meta in zip(slack_vars, slack_meta):
        v = solver.Value(slack)
        if v > 0:
            unmet.append({**meta, "shortfall": v})

    return {
        "status": solver.StatusName(status),
        "assignments": assignments,
        "unmetMandatory": unmet,
        "solveTimeSeconds": solver.WallTime(),
    }


def main():
    t0 = time.time()
    raw = sys.stdin.read()
    data = json.loads(raw)
    _log(f"stdin read + parsed: {time.time() - t0:.2f}s ({len(data.get('staff', []))} staff, {data.get('nDays')} days)")
    try:
        result = solve(data)
    except ValueError as e:
        print(json.dumps({"error": str(e)}))
        sys.exit(1)
    _log(f"total process time: {time.time() - t0:.2f}s")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
