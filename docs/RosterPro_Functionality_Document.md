% RosterPro Functionality Document
% Prepared for internal IT evaluation
% December 2026

---

**Document status:** Internal / for IT evaluation only
**Scope:** Based entirely on a direct reading of the RosterPro application's source code and database schema as of December 2026. Nothing in this document is based on marketing material, assumptions, or guesses — where something could not be confirmed from the code, it is marked **To be confirmed**.
**Note on names:** No real staff names, employee numbers, or personal data appear anywhere in this document. Sample staff are referred to with generic IDs such as S01, S02.

---

## 1. Purpose and Overview

RosterPro is a web-based workforce and compliance management system built specifically for airline line-maintenance operations. It is used to plan, generate, publish, and audit monthly duty rosters for engineering and maintenance staff, while also tracking the regulatory qualifications, leave, and attendance that make a roster lawful and safe to publish in the first place.

**The problem it solves.** Building a month's roster by hand is a genuinely hard scheduling problem: a station must keep enough of the right licensed category on every shift, every day, while respecting legal rest periods, duty-day limits, approved leave, staff on deputation, lapsed qualifications, and each person's usual rotation. Doing this by hand makes it easy to miss a rest-hour violation or run out of time before the month starts. RosterPro automates the mechanical, rule-checking part of this, while leaving a human manager full visibility and the ability to review, adjust, and override before anything is published.

**Who uses it.** The system is used by:
- **Station-level managers** (Station Managers, Line Maintenance Managers) who configure a station's staffing requirements, generate and publish rosters, and approve leave.
- **Shift supervisors** who review day-to-day coverage and approve leave/attendance matters for their own direct reports.
- **Operational staff** (engineers, technicians, certifying staff, stores staff) who view their own schedule, apply for leave, and record attendance.
- **Airline-level administrators** who oversee multiple stations under one airline, manage billing, and see cross-station reporting.
- **A platform-level administrator** (the software vendor's own support role) who provisions new airline customers onto the platform.

**Which stations.** RosterPro is built as a genuinely multi-tenant system: one deployment can serve multiple airline customers at once, and each airline can operate multiple physical stations (for example, separate line-maintenance bases at different airports). Almost all operational data — rosters, flight schedules, shift patterns, staffing rules — is scoped to one station at a time, so one station's data is never visible to a different station unless a user holds an airline-wide administrative role.

---

## 2. User Roles and Permissions

RosterPro defines 15 named roles. Access to every feature in the system is controlled centrally by a permission system (each role is granted a specific list of "resource + action" permissions, such as "roster: publish"), rather than being hardcoded per screen — this means permissions can in principle be adjusted by an administrator without a software change, **to be confirmed** whether this is exposed as an editable admin screen in the current release or only changeable directly in the database.

### 2.1 The roles

| Role | Who this typically is |
|---|---|
| **Platform Administrator** (SUPER_ADMIN) | The software vendor's own support/operations staff. The only role that can see or act across more than one airline. |
| **Airline Administrator** (AIRLINE_ADMIN) | The top administrator for one airline customer, overseeing every station that airline operates, and the only role that manages that airline's subscription/billing. |
| **Station Manager** (STATION_MANAGER) | Runs day-to-day operations at exactly one station — the main hands-on operator of the system. |
| **Line Maintenance Manager** (LMM) | A senior operational manager at one station, one step below the Station Manager — can generate/publish rosters, approve leave, and manage staff qualifications, but cannot create or delete staff accounts or manage station/airline settings. |
| **Shift In-Charge** (SHIFT_INCHARGE) | An on-shift supervisor. Mostly views information, but can approve leave and attendance matters specifically for the staff who report to them. |
| **Operational staff** (9 separate role names: Duty Engineer, Senior AME, AME, CM, Senior Technician, Technician, Junior Technician, NCS, Stores) | The people actually doing the maintenance/operational work. All nine share the same system access: they view their own schedule and records, apply for their own leave, and record their own attendance — none of them can edit or approve anything for anyone else. They are kept as separate role names because a person's specific designation is shown throughout the system (for example on the roster grid), not because they have different access levels. |
| **Read-Only Auditor** (READ_ONLY_AUDITOR) | A role with view-only access across almost the entire system, including the audit trail — intended for a compliance reviewer who should see everything but change nothing. |

### 2.2 What each role can View, Edit, Approve, and Export

| Module | View | Edit | Approve | Export |
|---|---|---|---|---|
| Staff Registry | All roles (their own area); admin tiers see everyone at their station/airline | Airline Admin, Station Manager | — | *To be confirmed* (no dedicated staff export permission was found; may share the general Reports export permission) |
| Leave & Absence | All roles (their own leave); admin tiers see everyone | Staff member edits their own pending request | Airline Admin, Station Manager, LMM (station-wide); Shift In-Charge (direct reports only) | — |
| Roster Generation & Editing | All roles | Airline Admin, Station Manager, LMM | Publish/unpublish: Airline Admin, Station Manager; LMM can publish but not unpublish | Roster PDF/Excel: Airline Admin, Station Manager |
| Mandatory Coverage & Workload Setup | Airline Admin, Station Manager, LMM | Airline Admin, Station Manager, LMM | — | — |
| Shift Patterns & Staff Allocation | Airline Admin, Station Manager, LMM | Same | — | — |
| Attendance | Everyone (their own); admin tiers and Shift In-Charge see the overview | Geofence/location setup: Airline Admin, Station Manager | Regularization requests: Airline Admin, Station Manager, LMM (station-wide); Shift In-Charge (direct reports only) | *To be confirmed* |
| Task Allocation (if enabled for the station) | Airline Admin, Station Manager, LMM, Shift In-Charge | Airline Admin, Station Manager, LMM (create/assign); Shift In-Charge (assign only) | Reallocation: Airline Admin, Station Manager, LMM. (A further "override"/"settings" tier of permission exists for exceptional cases but is not granted to any role by default — it would need to be assigned deliberately.) | — |
| Flight Schedule / Turn Report | Airline Admin, Station Manager, LMM | Airline Admin, Station Manager, LMM (import) | — | — |
| Audit Trail (Change History) | Airline Admin, Station Manager, LMM, Shift In-Charge, Read-Only Auditor | — (read-only module) | — | — |
| Billing | Airline Administrator only | Airline Administrator only | — | — |
| Qualifications, Licenses, Training | Everyone (their own); admin tiers see everyone | Airline Admin, Station Manager, LMM | — | — |
| Station / Airline Administration | Airline Admin, Station Manager (own station); Platform Administrator (any airline) | Airline Admin, Station Manager; only the Platform Administrator can create a new airline | — | — |

---

## 3. Feature List

This section describes every module in the system: what it does, who uses it, and what it produces.

**Staff Registry.** The master staff list at a station: profile, category (B1/B2/CM/NCS/STO), designation, reporting manager, active/inactive status — the foundation every other module draws from. Station Managers/Airline Administrators onboard, update, deactivate, or reassign staff here.

**Leave & Absence.** Staff apply for leave; their manager (or, for a Shift In-Charge, their direct reports) approves or rejects with a comment. Balances are tracked per leave type, and the roster generator automatically blocks approved leave days.

**Qualifications, Licenses, Training & Authorizations (Compliance).** Tracks certifications, licenses (with expiry/status), training, and task/aircraft authorizations, with supporting documents attached. Feeds compliance warnings elsewhere and excludes anyone whose qualification has lapsed from roster coverage.

**Shift Definitions, Shift Patterns & Staff Allocation.** The configuration behind roster generation: a station's shift-code catalogue (Morning/Afternoon/Night/Off/Leave, each with a real start/end time), named recurring rotations (for example an 8-day "MMAANNOO" cycle), and who follows which pattern.

**Mandatory Minimum Coverage.** The non-negotiable minimum headcount per category per shift (for example, "every shift needs at least one B1"), configured separately from ordinary workload sizing — the hard safety floor roster generation is built around.

**Roster Generation (Auto Generator).** Produces a full month's roster in one of four modes (Section 4); a manager reviews a preview (gap summary, fairness score) before committing.

**Shift Roster (the roster grid).** The day-by-day, staff-by-staff grid view of a roster, with a live rule-violation panel and individual/bulk manual edits.

**Roster Versioning & History.** Every overwrite is automatically snapshotted first, viewable and restorable later — a rollback safety net.

**Roster Import (Excel).** A "validate, then commit" wizard for bulk-importing a roster, showing row errors first; a simpler one-step legacy import also exists.

**Manpower Plan, Coverage Analysis & Man-Hours Summary.** Three read-only reports: staffing needed vs. available, whether a roster meets the Mandatory Minimum Coverage rules, and expected vs. available staffing hours.

**Flight Schedule / Turn Report Import.** Imports the month's flight schedule (inbound/outbound turns, plus charters), driving workload sizing, demand estimates, and departure allocation.

**Departure Manpower Allocation.** For each real departure, auto-allocates (or lets a manager manually assign) a certifying staff member plus a support staff member.

**Daily Coverage & Daily Operational Adjustments.** A rolling day-by-day coverage view, with manual day-specific notes/overrides layered on top.

**Attendance.** Staff punch in/out from a mobile device; the system validates the location against a configured geofence and captures a photo at each punch, producing a daily status and monthly register.

**Regularization.** A staff member requests a correction for a flagged attendance record, routed to their manager — the same approval structure as leave.

**Task Allocation** *(optional, enabled per station)*. Converts real flights into discrete maintenance tasks, auto-assigns them by a configurable scoring engine (deadline, workload balance, travel time), supports manual assignment and "what-if" simulation, and flags conflicts (double-booking, missing qualification, impossible travel time, missed deadline) with a full decision audit trail. Never writes back into Roster/Leave/Qualification data.

**Holidays.** A calendar of airline-wide or station-specific holidays. **To be confirmed with the product owner:** currently informational only — not read by the roster generator.

**Rule Builder (custom Workload Rules & Staff Groups).** Lets an administrator define their own roster rules, scoped to a category, group, or person, classified as enforced ("hard") or scored-only ("soft") — see Section 4.

**Reports & Exports.** A printable PDF roster, Excel exports in several formats (including two matched to specific external/partner systems), and an email-delivery option.

**Dashboard.** Read-only summary widgets: staffing/coverage overview, qualification-expiry warnings, leave balances, flight coverage, a compliance snapshot, staff workload, a "today" view, and a workload trend.

**Audit Trail & Activity Log (Change History).** A field-level history of every change (old value, new value, who, when, IP address), plus a lighter activity feed for dashboards.

**Roster Assistant (chat).** A conversational Q&A feature over a station's roster/compliance data, available alongside the relevant screens rather than as its own page; every Q&A pair is logged, including which system function actually answered it.

**Notifications.** Queued/sent reminders and approval alerts — email, SMS, WhatsApp, or in-app.

**Billing.** The Airline Administrator's subscription management (payment method, charge history), backed by a third-party payment provider; a separate platform-administrator-only process runs the billing cycle across every airline.

**Flight & Engineering Delay Tracking.** Records real flight movements and any engineering delay logged against one.

**Airline / Station Administration.** The Platform Administrator provisions new airline customers; an Airline Administrator or Station Manager manages the stations within their own airline.

## 4. Roster Rules Built Into the System

RosterPro's roster generator enforces a consistent set of rules regardless of which of the four generation modes is used. This section lists every rule found in the system and states plainly whether it is a **hard rule** (never knowingly violated during generation, and checked afterward as a compliance breach if it somehow still occurs), a **preference** (respected by default but can be overridden when there is genuinely no other way to meet a safety-critical requirement), or **warning only** (tracked and scored, but never changes what gets generated).

| Rule | What it means in practice | Classification |
|---|---|---|
| Minimum rest between shifts (11 hours) | The real clock gap between the end of one shift and the start of the next must be at least 11 hours, using each shift's actual configured timing. | Hard rule |
| Maximum consecutive working days (6) | Nobody is scheduled to work more than 6 days in a row. | Hard rule |
| Mandatory rest after a maxed-out work run | After 6 consecutive working days that included a night shift, the next 2 days must both be a rest day (otherwise, 1 day). | Hard rule |
| Maximum weekly working hours (48 in any rolling 7 days) | A person's total net working hours (shift length minus break) in any 7-day window cannot exceed 48. | Hard rule |
| Two consecutive night shifts force two full rest days | After two night shifts in a row, both of the next two days must be off — not just one. | Hard rule |
| Carry-over from the previous month | When "Continue from Previous Roster" is switched on, the rules above are checked against a person's *real* recent work history from the end of the previous month, not reset to zero on day one. | Hard rule |
| Named shift pattern (for example, an MMAANNOO-style rotation) | A station-authored recurring rotation assigned to an individual. | Preference — respected by default; a person's day off from it can only be used as an absolute last resort to cover a Mandatory Minimum Coverage gap, never for ordinary demand |
| General/non-rotational staff (for example, an office-pattern-only staff member) | Follows their own hand-set pattern rather than the automatic rotation; can still be asked to help cover a Mandatory Minimum Coverage gap in their category if they are genuinely free that day. | Preference |
| Training-pending staff | Defaults to a rest day every day (unless they have their own separate duty pattern) and is never counted as available coverage until training is complete. | Hard rule |
| Staff with an expired qualification/license | Automatically excluded from coverage — scheduled as unavailable every day until the qualification is renewed. | Hard rule |
| Staff on deputation (temporarily working elsewhere) | Marked with its own code and excluded from coverage for those days. | Hard rule |
| Approved leave | Overrides whatever the rotation or pattern would otherwise propose; the person is unavailable for coverage on leave days. | Hard rule |
| Mandatory Minimum Coverage (the safety floor per category/shift) | The generator will move staff between shifts, and as a last resort pull someone's day off, to try to meet this. If it genuinely cannot be met, it is honestly reported as a critical gap rather than hidden. | Hard rule, enforced as strongly as the system is able to |
| Ordinary / advisory workload demand (beyond the safety floor, based on real flight schedule and maintenance workload) | The generator tries to meet this too, but will only pull someone's day off to do so in the "Patterns + Automatic" mode's last-resort fallback. | Preference — an unmet slot is reported as a non-critical advisory gap |
| Custom rule: a category/group restricted to no night shifts, or to night shifts only | Defined by an administrator through the Rule Builder. | Hard rule, actively enforced during generation, when turned on |
| Custom rules: a tighter maximum-consecutive-nights, rest-after-night, minimum-rest, forced-rest-after-nights, or maximum weekly/monthly hours limit | An administrator can set their own, stricter version of the built-in rules above, scoped to a category, a named staff group, or one individual. | Checked and reported as a compliance breach after generation, rather than actively prevented during generation itself |
| Custom "soft" rules: Hours Balance, Night-Duty Balance | Measures how evenly total hours, or night shifts, are spread across a group of staff. Produces the "Soft Rule Optimization Score" (0–100), a fairness measure rather than a pass/fail check. | Warning / scoring only |

**The four generation modes, in plain language:**

- **Auto-distribute.** Ignores every individual's named rotation entirely and places unpatterned staff onto one of two simple built-in rotations (a general duty rotation, or a dedicated night-focused rotation), automatically balanced by how much of that category's real workload falls on night shifts. Best for a station that doesn't maintain individual rotation assignments and just wants a sensible, workload-aware roster with minimal setup.
- **Follow patterns.** Honours every staff member's assigned rotation as a firm commitment. If that leaves an ordinary shift short-staffed, it is reported as a gap rather than filled by disturbing anyone's day off. Best for a station that treats its hand-built rotations as a promise to staff.
- **Patterns + Automatic.** The same as "Follow patterns," plus one extra fallback: when an ordinary shortfall genuinely cannot be closed any other way, an unlocked (non-pattern) staff member's day off may be used as a last resort. A pattern-holder's own day off is still never touched for this routine reason.
- **Try Optimized** *(clearly labelled experimental in the interface)*. Instead of closing gaps one at a time, every category with a Mandatory Minimum Coverage rule turned on is handed to a mathematical optimization engine (Google OR-Tools CP-SAT — confirmed to be a genuine, working integration, not a placeholder) that searches for the best overall arrangement across the whole month at once, starting from what the existing method would already produce and trying to improve on it. Every other category still generates exactly as "Patterns + Automatic" would. It currently ignores named rotation patterns for the categories it optimizes, does not yet support regenerating only part of a month, can take noticeably longer to run, and — being new — its result quality can still vary somewhat between runs on a particularly difficult month.

**Two other settings worth knowing about:** "Continue from Previous Roster" carries a staff member's rotation phase and recent duty/rest history over from how the previous month genuinely ended, instead of starting everyone fresh. A separate "regenerate just part of the month" option lets a manager regenerate only a specific date range (for example, after a late leave change) while leaving everything else — including any hand edits — completely untouched; this option is not yet available in "Try Optimized" mode.

---

## 5. Workload & Compliance Calculation Logic

Section 4 covers *which rules* the roster generator enforces. This section covers *how the underlying numbers are actually calculated* — the workload-demand engine behind the Mandatory Minimum Coverage comparisons, the Manpower Plan, and the Dashboard's compliance alerts. Every figure below is the real formula used, not a simplified approximation — with the station-adjustable settings named so an admin knows exactly which dial changes which number.

### 5.1 How staffing demand is calculated

**Transit demand.** A flight's ground time (arrival to its next departure) classifies it as "Transit" if that ground time is 120 minutes or less (the "Transit vs PDC Threshold," itself adjustable per station). If a flight's ground time isn't known, a default Transit duration of 40 minutes is assumed. For each shift, the system finds the **busiest simultaneous moment** across the day — not a simple count of flights — and converts that peak into a headcount using three station-adjustable ratios: by default, 1 B1 engineer per 4 simultaneous movements, 1 Certifying Mechanic (CM) per 1 movement, and 1 NCS/Technician per 1 movement (each rounded up). B1 and CM share the same demand pool — B1's own required headcount absorbs as much of the concurrency as it can first, and only the remainder needs a CM.

**PDC (Pre-Departure Check) demand.** Any flight with ground time over 120 minutes is classified as "PDC" instead — a flight is always one or the other, never both. A PDC's workload window runs for a station-adjustable 60 minutes immediately before its scheduled departure. PDC and Transit events are combined into the same peak-concurrency calculation per shift, so PDC demand drives the same B1/CM/NCS ratios above — there is no separate PDC-specific ratio.

**Automatic departure clashes.** Two or more departures count as "clashing" if they fall within a station-adjustable 60-minute window of each other (each departure gets a ±30-minute window; overlapping windows count as simultaneous). On a clash day, the system requires NCS headcount to be at least the clash count, and combined B1+CM headcount to be at least the clash count — layered on top of the ordinary concurrency figure as a floor, not simply added to it.

**Planned maintenance workload.** Each configured maintenance task (a "Task Master" entry — for example a Weekly Check or a Wheel Change) contributes monthly hours as: its frequency (per month, per week, or per real operating day) × its average duration × the headcount it requires per staff category. Those hours are spread across the task's own **Preferred Shift** if one is set — only a task explicitly marked "Any" shift is split evenly across Morning/Afternoon/Night. The monthly total is averaged across the days in the month and divided by an assumed 8-hour shift to arrive at a per-day, per-shift headcount, which is then compared against (never simply added to) the Mandatory Minimum Coverage floor — the higher of the two wins, since the floor is treated as already covering ordinary recurring workload.

**Unplanned workload.** Configurable per station as one of three methods: "frequency" (the default — the same calculation as planned maintenance, using an average-occurrences-per-month figure instead of a fixed schedule), "manpower hours" (a flat configured hours allowance per category), or "both" (the two added together). On top of whichever total applies, a buffer percentage (20% by default) is added per category, scaled to that category's own planned-hours total — a category with no planned hours gets no buffer. These hours are spread evenly across Morning/Afternoon/Night, since unplanned work has no "preferred shift" concept.

**AOG (Aircraft on Ground) buffer.** Entered per generation run (not a saved station setting): a buffer of N days is treated as N × 24 hours of round-the-clock extra coverage for the month, converted into a per-shift headcount by dividing by the days in the month and by an 8-hour shift. It is applied identically across all four categories (B1/B2/CM/NCS) and added on top of the station's own configured buffer — always additive, never folded into any of the floors above.

**Average vs. Peak Day.** Shown side by side specifically so a planner can see how far apart "typical" and "worst case" really are for their station. The "Average" figure is the typical day's demand; the "Peak" figure is the single real day in the month whose combined B1+CM+NCS demand is highest — all three category numbers shown for that peak row come from that same one day, not each category's own separate worst day.

### 5.2 Expected vs. available man-hours

**Expected man-hours** are calculated as the per-day, per-shift, per-category headcount demand described above (whichever source wins under the comparison rules) multiplied by that shift's real net hours — taken from the station's actual configured shift start/end time minus its break, never a flat assumption — summed across the whole month.

**Available man-hours** are calculated from the real generated or published roster: only shifts whose shift-code type is "duty" or "night" count (an Off, Leave, or General-type code contributes nothing); hours use that same real net-hours calculation; and only the B1, B2, CM, and NCS categories are counted. **STO is deliberately excluded** — STO sits outside this app's whole mandatory-coverage/workload-demand system, so there is no "expected" figure to compare an STO total against in the first place.

### 5.3 Qualification-expiry blocking

A staff member becomes "blocked" from being scheduled the moment **any single one** of their compliance records — a Qualification, License, Training, or Authorization, with no distinction between the four — has an expiry date earlier than the current date. There is no grace period: blocking is exact to the moment of expiry, not a buffer of a few days. There is also currently no way to mark a particular qualification/license/training as "optional" — every record a person holds is treated as equally required, so one expired Training record blocks exactly the same way one expired License does.

Blocking is decided fresh each time a roster generation run actually happens, as a single snapshot at that moment — not calculated day-by-day against the real expiry date within the month. In practice: generating a month's roster *before* someone's mid-month expiry schedules them normally throughout, since the system has no way to know in advance; regenerating that same month *after* the expiry date blocks them for every day being regenerated, including days before the expiry date — not just the days from expiry onward. A blocked staff member is never pulled onto any shift, mandatory or advisory, until the record is renewed and the roster is regenerated again. This is visible on the Dashboard's "Staff Blocked" tile and on the Shift Roster grid, which flags each blocked person with the specific expired record causing it.

### 5.4 Compliance alerts (Dashboard)

The Dashboard's qualification-expiry warnings use a fixed 30-day window: a record is flagged "Expiring" if its expiry date is within the next 30 days but hasn't passed yet, and "Expired" if it already has. There are only these two states — no separate 7-day-or-sooner tier. This 30-day figure is a fixed value in the current build, not an adjustable per-station setting. These alerts are computed from the exact same expiry data that drives the blocking logic in Section 5.3 — it is one underlying system, not two separate ones. The static Compliance Rules reference page (Section 7) is **not connected** to this alerting at all; it is purely informational reading material, unrelated to any staff member's actual stored expiry dates.

---

## 6. Typical Workflow

A realistic month-to-month sequence for a Station Manager or Line Maintenance Manager. The first six steps can all be done without leaving the Auto Generator screen, since it holds its own tabs for most of the setup:

1. **Auto Generator → Shift Definitions / Shift Patterns / Staff Allocation tabs** — confirm the station's shift codes, named rotation cycles, and which staff follow which cycle (only needed when something changes, not every month).
2. **Auto Generator → Flight Schedule tab** (or the standalone **Flight Schedule** screen) — import the month's Turn Report, which drives workload sizing.
3. **Auto Generator → Workload Config tab** — confirm the Mandatory Minimum Coverage floor per category/shift and review the Explainable Workload Analysis.
4. **Auto Generator → Leave/Trainings tab** — enter any leave, training, or deputation spans not already captured via the Leave & Absence approval flow.
5. **Auto Generator → Generate tab** — choose a generation mode, click "Calculate & Generate Roster," and review the resulting gap/violation summary and fairness score.
6. **Shift Roster** — review the complete day-by-day grid, make any manual adjustments, then click "Publish Roster."
7. **Coverage Analysis** and **Daily Coverage** — ongoing monitoring once the roster is live; **Past Rosters** keeps previous months as an archive.

---

## 7. Screens

Each screen below lists its purpose and key actions, with a screenshot from a demo station seeded with sample data (staff IDs S01–S12; no real names, employee numbers, or company data appear anywhere in this document).

### Auto Generator

A single page with its own internal tab bar, holding essentially the whole roster-setup workflow in one place:

- **Shift Definitions** — define every shift code the station uses (code, name, start/end time, break, type, colour), add/delete codes; type must be set correctly (for example Night shifts typed "night," not "duty") or rest-gap/no-night rules won't recognize them.

![Auto Generator — Shift Definitions tab](screenshots/04-auto-generator-shift-definitions.jpg)
- **Shift Patterns** — define named recurring cycles (for example "MMAANNOO"); add/delete a pattern.

![Auto Generator — Shift Patterns tab](screenshots/05-auto-generator-shift-patterns.jpg)
- **Staff Allocation** — assign each staff member to a pattern and a cycle start day (or leave as "MANUAL" for the default rotation); an "Auto-Allocate" button can do this for everyone at once.

![Auto Generator — Staff Allocation tab](screenshots/06-auto-generator-staff-allocation.jpg)
- **Leave/Trainings** — add/edit a leave, training, or deputation entry for a staff member over a date range; the generator blocks those exact days.

![Auto Generator — Leave/Trainings tab](screenshots/07-auto-generator-leave-trainings.jpg)
- **Flight Schedule** — import/view the month's Turn Report; this is the same import feature as the standalone Flight Schedule screen, without that screen's departure-allocation step (see below).

![Auto Generator — Flight Schedule tab](screenshots/08-auto-generator-flight-schedule-tab.jpg)
- **Workload Config** — set standard shift durations, staffing ratios, and task-master entries (planned/unplanned workload sources) the generator reads from.

![Auto Generator — Workload Config tab](screenshots/09-auto-generator-workload-config.jpg)
- **Rule Builder** — define custom Workload Rules (hard or soft) and **Staff Groups** (named sets of staff a rule can target) — this is where Staff Groups are actually managed, not a separate screen.

![Auto Generator — Rule Builder tab](screenshots/10-auto-generator-rule-builder.jpg)
- **Generate** — pick a month, toggle "Apply leave entries" / "Continue from Previous Roster" and the AOG buffer, choose one of the four generation modes, click "▶ Run Workload Analysis" (optional, read-only) or "Calculate & Generate Roster," review the gap summary and Soft Rule Optimization Score, then click "Apply → Open Shift Roster" to commit and jump straight to the grid.

![Auto Generator — Generate tab, with the Mandatory Minimum Coverage table](screenshots/11-auto-generator-generate.jpg)

### Roster

- **Dashboard** — review KPI tiles (Total Staff, Total Flights, On Duty Today, Compliance Alerts, qualification-expiry counts, Staff Blocked) — several are clickable shortcuts to the relevant screen — plus Man-Hours, Leave Balance, Roster Status, and Workload Trend widgets, and a Quick Actions tile linking to Import, Generate, Reports, or Leave.

![Dashboard, showing the sample station's KPI tiles, Man-Hours summary, and Roster Status](screenshots/02-dashboard.jpg)
- **Shift Roster** — navigate months, filter by category, switch Month/Week/Day view; click a cell to select it (or shift-click a range), double-click to edit, use copy/cut/paste across cells; use the toolbar for History (view/restore past versions), Export, Import, a Generate shortcut, Publish, and Unpublish; a violations panel at the bottom includes a "Fix Automatically" shortcut back to Auto Generator.

![Shift Roster grid for the sample station's published month](screenshots/03-shift-roster.jpg)
- **Daily Coverage** — one page, three view buttons: **Daily** (one day's headcount vs. the Mandatory Minimum Coverage floor), **7-Day Rolling** (the same across a week), and **Rolling Hours** (each staff member's rolling 7-day hours, flagged amber/red near the fatigue limits).

![Daily Coverage — Daily view](screenshots/12-daily-coverage.jpg)
- **Coverage Analysis** — pick a month, review headcount-by-category and any "on leave all month" warnings, expand a shortfall to see exactly which days are short and a suggested cause, then download a detailed Excel report.

![Coverage Analysis for the sample station's published month](screenshots/13-coverage-analysis.jpg)

### Operations

- **Flight Schedule** (standalone) — pick a month, import/view the Turn Report; click a day to expand it and either auto-allocate or manually reassign the releaser/support staff for each real departure (this departure-allocation step is what distinguishes this screen from the embedded Auto Generator tab of the same name).

![Flight Schedule (standalone screen)](screenshots/14-flight-schedule-standalone.jpg)
- **Staff Registry** — browse staff by category; Add/Edit (via a form), Deactivate/Reactivate, or Delete a person; download a template, import, or export the staff list in bulk via Excel.

![Staff Registry, showing the sample staff IDs S01–S12 grouped by category](screenshots/15-staff-registry.jpg)
- **Qualifications** — filter/search staff, select one, then switch between Overview, Qualifications, Licenses, Trainings, Authorisations, and History tabs; add a new record (where permitted) and view the qualification timeline and compliance percentage.

![Qualifications, Training & Authorisations screen](screenshots/16-qualifications.jpg)
- **Leave & Absence** — **My Leave** tab: fill in leave type and dates, submit, and track/cancel your own requests. **Approvals** tab (manager roles only): approve or reject a direct report's or station's pending request, with a mandatory comment on rejection (a broader approver overriding someone else's team gets an extra confirmation step). **Team Calendar** and **Holidays** tabs are also present.

![Leave & Absence — My Leave tab](screenshots/17-leave-my-leave.jpg)

![Leave & Absence — Approvals tab](screenshots/18-leave-approvals.jpg)
- **Attendance** — **My Attendance** (pick a month, view your daily punch record), **Approvals** (review/decide regularization requests), **Office Locations** (configure the geofenced areas punches are checked against), and **Register** (download the monthly attendance register) — the latter three are role-gated.

![Attendance screen](screenshots/19-attendance.jpg)
- **Punch In / Out** — mobile-only. Shows today's scheduled shift, requests GPS and camera access, shows live distance to the nearest configured location, then "Punch In" / "Punch Out" captures a GPS location and photo; punches made while offline queue locally and sync automatically.

![Punch In / Out, captured in a mobile viewport (this screen blocks desktop browsers)](screenshots/36-punch.jpg)

### Reports

- **Staff Reports** — two independent tools on one page: export the "BA Roster" (a Breath-Analyser on-duty list) for a date range, or pick a report type (Roster/Compliance Status/Leave Balance), a format (Excel/PDF/CSV), and either download it or email it to an address you enter.

![Staff Reports screen](screenshots/20-staff-reports.jpg)
- **Compliance Rules** — a static, read-only reference list of regulatory rules; no actions beyond reading it.

![Compliance Rules reference page](screenshots/21-compliance-rules.jpg)
- **Change History** — three tabs: **Activity Feed** (a simple chronological list), **Detailed Changes** (the real audit trail — filter by date/type/user/station, click a row to see the exact old value → new value), and **Roster Assistant** (the logged history of every question asked to the Roster Assistant chat feature, each expandable to show the answer and which backend function actually answered it).

![Change History — Activity Feed tab](screenshots/22-change-history-activity.jpg)

![Change History — Detailed Changes tab](screenshots/23-change-history-detailed.jpg)

![Change History — Roster Assistant tab](screenshots/24-change-history-roster-assistant.jpg)
- **Past Rosters** — browse the archive table (month, status, shift count, publish date); click "View" to jump straight to that month in the Shift Roster grid.

![Past Rosters archive](screenshots/25-past-rosters.jpg)
- **Import / Export** — four sections on one page: Shift Definitions, Monthly Roster, Employee Master (each with Download Template / Export / Import), and one-click exports for the BA Roster and PeopleStrong formats.

![Import / Export screen](screenshots/26-import-export.jpg)

### Task Allocation (optional module, enabled per station)

- **Task Board** — pick a date, filter by status/task type/aircraft; click "Generate Tasks" to create the day's tasks from real flights, or "Run Auto Allocation" to assign them automatically; click any task to open its assignment detail (there is no drag-and-drop in this module — every assignment goes through that detail view, where you can Assign, Override & Assign with a typed reason, Reallocate, or Cancel).

![Task Allocation — Task Board](screenshots/27-task-allocation-board.jpg)
- **Unassigned Tasks** — for each task with no eligible staff, click "Why?" to see which candidates were considered and why each failed, or assign manually via the same detail view.

![Task Allocation — Unassigned Tasks](screenshots/28-task-allocation-unassigned.jpg)
- **Conflicts** — a read-only, re-scannable list of detected conflicts (double-booking, missing qualification, travel-time, deadline, resource shortage), each marked Blocking or Warning; resolving happens back on the Task Board.

![Task Allocation — Conflicts](screenshots/29-task-allocation-conflicts.jpg)
- **Allocation History** — three tabs: **Event History** (every assign/reassign/override/cancel), **Allocation Runs** (each batch run's processed/assigned/unassigned/conflict counts), and **What-If Simulation** (role-gated: enter a staff member and date, simulate what reassigning their tasks would look like, then confirm to actually apply it, or discard the preview).

![Task Allocation — Allocation History](screenshots/30-task-allocation-history.jpg)
- **Settings** — four tabs: Allocation Rules (how a flight becomes tasks), Optimizer Weights (the scoring engine's priorities), Travel Time Matrix, and Flight Instances.

![Task Allocation — Settings](screenshots/31-task-allocation-settings.jpg)

### Admin

- **Tenants** *(Platform Administrator only)* — browse every airline customer; "Add Airline" or "Edit" a tenant via a form.

![Tenants screen](screenshots/32-tenants.jpg)
- **Billing** *(Airline Administrator only)* — review subscription status and charge history; add or update a payment method via an embedded checkout; if the account has gone read-only after a failed charge, every other screen stays viewable but nothing can be created, edited, or deleted until payment is resolved here.

![Billing screen](screenshots/35-billing.jpg)
- **My Account** — a read-only profile summary (name, email, designation, station, roles) and a "Request account deletion" flow (routed to a station admin to action, never instant). **Correction to an earlier draft of this document:** this screen does **not** currently offer password-change or MFA setup, even though the backend has the endpoints for both — flagged as a gap below.

![My Account screen](screenshots/33-my-account.jpg)

### Other

- **Flights** — a "today's flights" list, reachable from other screens rather than the main navigation.

![Flights screen](screenshots/34-flights.jpg)
- **Login** — email + password, plus a 6-digit code field if MFA is already enabled on the account. A "Forgot password?" link is present but **currently points to a page that doesn't exist in this build** — flagged as a gap below.

![Login screen](screenshots/01-login.jpg)

**Known gaps surfaced by this review (not previously documented):**
- There is no screen anywhere in the app for a user to turn MFA on for their own account, or to change their own password — both exist on the backend but aren't exposed in the frontend yet.
- The Login page's "Forgot password?" link leads to a page that isn't built.

---

## 8. Technical Overview

In plain terms, RosterPro is built from three parts that work together:

- **The frontend** — the part a user actually sees and clicks on in their browser, built with React. It is a single downloadable set of web pages that runs the whole interface on the user's own device and talks to the backend over the internet to fetch and save data.
- **The backend** — a program that runs continuously on a server, built with Node.js and the Express framework. It is the only part allowed to read or write the database, and it is responsible for checking who is allowed to do what (the role/permission system), applying all the business rules (like the roster generation logic), and talking to the database on the frontend's behalf.
- **The database** — a PostgreSQL database that stores everything: staff records, rosters, leave, attendance, licenses, audit history, and so on.
- **The optimizer** — a separate, small Python program the backend can call on for the experimental "Try Optimized" roster mode, using Google's OR-Tools CP-SAT mathematical optimization engine. It runs only when that mode is used, and has no effect on the other three modes.

**Where it runs (hosting).** The whole system is hosted on Render, a cloud hosting platform. Render runs the backend and the frontend as two separate, automatically-deployed services, and provides the PostgreSQL database as a separate managed service. When a developer pushes an approved code change, Render automatically rebuilds and redeploys the affected service — there is no manual server management involved.

**How the parts connect.**

```
   +----------------+        +--------------------+        +----------------------+
   | User's browser | -----> |      Frontend       | -----> |       Backend        |
   |                | <----- | (React, static web  | <----- | (Node.js / Express)  |
   +----------------+  HTTPS |       pages)         | HTTPS  +----------+-----------+
                             +--------------------+                    |
                                                                        | SQL
                                                                        v
                             +--------------------+        +----------------------+
                             |     Optimizer       | <----- |   PostgreSQL         |
                             | (Python + Google    | spawns |   database           |
                             |  OR-Tools, only for |        +----------------------+
                             |  "Try Optimized")   |
                             +--------------------+

   Backend also talks outward to:
     - Notification providers (email / SMS / WhatsApp)
     - Document storage service (uploaded qualification/license files)
```

In plain words: a user's browser talks only to the frontend; the frontend talks only to the backend over the internet; the backend is the only part that talks to the database, to the optimizer program, to outside notification services, and to the file-storage service used for uploaded documents (qualification/license certificates, and similar).

**How deployment works, in plain terms:** the application's source code is stored in a Git repository. A deployment configuration file in that repository tells Render exactly how to build and run each of the three services (frontend, backend, database) — so standing up the whole system on a fresh Render account, or recovering from a total loss, is a documented, repeatable process rather than something that depends on manual setup steps.

---

## 9. Data

This section describes, in plain language, the categories of data RosterPro stores — not a field-by-field schema.

**Organizational data.** Which airline customers and physical stations exist, and which staff belong to which station.

**Staff records.** Each person's profile (name, contact details, employee ID, department, staff category, designation), their login credentials (as a securely hashed password, never stored in plain readable form), their assigned reporting manager, and their active/inactive status.

**Access & permissions.** The 15 roles described in Section 2, which permissions each role carries, and which role(s) each staff member holds.

**Roster & scheduling data.** Shift code definitions, named rotation patterns, who follows which pattern, the actual day-by-day roster assignments for each month, a full version history of every roster, and records of any bulk Excel import of a roster.

**Leave data.** Leave requests, their type, dates, status, and the approving manager's decision and comments.

**Qualifications & compliance data.** Each staff member's certifications, licenses (with expiry tracking), completed training records, and specific task/aircraft-type authorizations, along with metadata for any supporting documents uploaded (the documents themselves are stored in a separate file-storage service, not the database).

**Attendance data.** Each punch-in/punch-out record, including GPS location, location accuracy, and a photo taken at the moment of the punch — this is the most personally sensitive category of data the system holds, since it combines location and photo information. Also, any requests to correct a flagged attendance record.

**Flight & workload data.** Imported flight schedules (the Turn Report), workload-sizing configuration, and the various sources of staffing demand the system calculates from (planned maintenance tasks, unplanned/reserve workload estimates, and manual entries).

**Task Allocation data** *(where that module is enabled)*. Generated maintenance tasks, who they were assigned to and why, detected scheduling conflicts, and a full history of allocation decisions.

**Audit & activity data.** A field-level record of changes made throughout the system (who changed what, from what value to what value, when, and from what IP address), a lighter activity feed, and a full log of questions asked to the Roster Assistant chat feature.

**Billing data.** An airline's subscription status and billing history, linked to a third-party payment provider — RosterPro itself does not store full card details.

**Where it's stored.** All of the above lives in the single PostgreSQL database described in Section 8, hosted on Render, with the exception of uploaded document files (qualification/license certificates and similar), which are stored in a separate file-storage service rather than the database itself.

**What personal data is held.** In summary: names, contact details, employee IDs, department/role information, login credentials (hashed, not readable), leave reasons, license/qualification numbers and expiry dates, and — for anyone using the Attendance feature — GPS location and a photo per punch. Anyone with a genuine "right to be forgotten" request can submit one through their own My Account screen; it is routed to a human to action rather than being automatically deleted on submission.

---

## 10. Security

The table below reflects what currently exists in the code, written plainly, including honest gaps — this is meant for an internal evaluation, not a marketing summary.

| Area | Current state | Gap or recommendation |
|---|---|---|
| Authentication | Email-and-password login; passwords are hashed, never stored as plain text. The backend supports an authenticator-app-style two-factor code per account, and the Login screen can accept one if already set up. | **Gap:** there is currently no screen anywhere in the app for a user to turn two-factor on for their own account, or to change their own password — both exist on the backend but aren't exposed in the frontend yet, so in practice almost no account can have two-factor enabled today. Separately, the Login screen's "Forgot password?" link points to a page that doesn't exist in the current build. Recommend building both before relying on either. |
| Authorization (role-based access) | Every protected action in the backend checks the user's role/permission list before allowing it; the platform administrator role bypasses these checks (by design, for platform support purposes). | A permission change to a role can take up to about 15 minutes to take effect for an already-logged-in user, since it's carried in their login token rather than checked fresh every time — acceptable for most cases, but worth knowing for an urgent access-removal scenario. |
| Session handling | A short-lived login token (about 15 minutes) plus a longer-lived (30-day) renewal token that is stored, server-side, only in a scrambled (hashed) form — so it can be individually cancelled (for example, on logout) without ever being stored in a form that could be stolen and reused directly. | None significant — this is a standard, sound approach. |
| Password storage & reset | Passwords are hashed with a modern, deliberately slow hashing algorithm (bcrypt) designed to resist cracking even if the database were ever exposed. Password-reset links use a random, unguessable token and are rate-limited. | **To be confirmed:** whether the reset token itself is stored in the database as a hash (matching the same precaution used for the login renewal token) — worth a direct confirmation before sign-off. |
| Transport encryption | All traffic is encrypted (HTTPS), with Render handling encryption at the network edge for both the frontend and backend. The backend also sends modern browser security headers (forcing HTTPS, restricting which sites can embed or script against it). | None found. |
| Data-at-rest encryption | Two-factor authentication secrets are specifically encrypted before being stored. Login renewal tokens and password-reset tokens are stored as hashes, not raw values. Ordinary business data (staff records, rosters, leave, attendance location/photos) is stored as regular database fields with no additional application-level encryption layer. | Whether the underlying database disk itself is encrypted is a setting controlled by the hosting provider, not something visible in the application code — **to be confirmed directly with Render's own documentation for the database plan in use.** |
| Backups | No backup schedule or retention policy is defined anywhere in the application's own configuration. | **Gap:** backup policy is entirely whatever Render's managed database plan provides by default. Recommend obtaining Render's written backup/retention policy for the specific plan in use, and periodically testing that a restore actually works. |
| Logging & audit trail | A dedicated audit trail records who changed what, when, and from where, across the application. General application logs go to the console only, picked up by Render's own log capture — there is no separate, independent log-storage service in use. | Worth a direct confirmation that sensitive fields (such as the GPS/photo data from attendance punches) never appear in ordinary application logs — a targeted review, rather than something this document alone can guarantee. |
| Rate limiting / brute-force protection | Login, password reset, and two-factor verification all have their own limits on repeated attempts from the same source, in addition to a general limit across the whole system. | None significant — a reasonably tiered setup is in place. |
| CORS / API exposure | The backend only accepts browser requests from one specifically configured website address, not from anywhere on the internet. | Confirm, at deployment time, that this setting is pointed at exactly the real production website address and nothing broader. |
| Secrets management | Every sensitive value the application needs (database connection details, signing keys, third-party service keys) is supplied through Render's own environment-variable settings, never written into the application's own code. | None found from a code review — this is standard practice. Key-rotation schedule is a separate operational decision, not something a code review can assess. |
| Dependency / vulnerability management | No automated tool was found in the repository for checking whether any of the third-party software libraries the app depends on has a known security issue. | **Gap:** recommend turning on an automated dependency-scanning tool (for example, GitHub's own Dependabot) so known vulnerabilities in a library are flagged automatically rather than relying on someone noticing manually. |
| General error handling | When something goes wrong, the user is shown a generic message and a reference code — never the kind of internal technical detail that could help an attacker, even when testing the system directly. | None found. |

---

## 11. Integrations

**What RosterPro connects to today:**
- A third-party payment provider, for airline subscription billing.
- Email, SMS, and WhatsApp notification channels, for reminders and approval alerts.
- A file-storage service, for uploaded qualification/license/training documents.

**What is not currently connected, but is a realistic, commonly-requested next step:**
- **Microsoft Teams tab** — embedding RosterPro (or a summary view of it) inside a Teams tab for a station's team channel. Not present today.
- **Microsoft Entra single sign-on** — letting staff log in with their existing company Microsoft account instead of a separate RosterPro password. Not present today; the current login is a standalone email-and-password system.
- **AMOS import/export** — exchanging data directly with an AMOS maintenance-management system (for example, importing qualification data, or exporting roster/attendance data). Not present today.

None of the above three are built into the current codebase; they are noted here only because they are realistic directions a future phase could take, not because any groundwork for them currently exists in the code. **To be confirmed with the product owner** whether any of these are already planned for a specific future release.

---

## 12. Known Limitations and Planned Improvements

- **"Try Optimized" roster mode is still experimental.** It does not yet respect named staff rotation patterns, cannot yet regenerate only part of a month, can take noticeably longer to run than the other three modes, and its result quality can still vary somewhat between runs on a particularly difficult month. It is clearly labelled "Experimental" in the interface for this reason.
- **No automated dependency-vulnerability scanning** is currently in place (see Section 10).
- **No documented backup/retention policy** specific to this application exists beyond whatever the hosting provider's database plan provides by default (see Section 10).
- **No frontend screen exists for a user to enable two-factor login or change their own password**, even though the backend supports both — in practice this means almost no account can have two-factor turned on today despite it existing at the code level.
- **The Login screen's "Forgot password?" link points to a page that doesn't exist** in the current build.
- **The Holidays feature is informational only** and is not currently read by the roster generator.
- Several items in this document are marked **To be confirmed** (see the consolidated list the author of this document will provide separately) — these are genuine open questions rather than known problems, and should be resolved with the product owner before this document is treated as final.

---

## 13. Dependencies and Licences

The table below lists the main, recognizable software libraries RosterPro is built on (not every minor supporting library), and the licence type each is published under.

**Backend**

| Library | What it's used for | Licence |
|---|---|---|
| Express | The core web-server framework | MIT |
| Prisma | Talks to the PostgreSQL database | Apache-2.0 |
| jsonwebtoken | Login tokens | MIT |
| bcryptjs | Password hashing | MIT |
| Helmet | Security-related browser headers | MIT |
| Winston | Application logging | MIT |
| PDFKit | Generates the PDF roster export | MIT |
| ExcelJS | Generates/reads Excel exports and imports | MIT |
| Zod | Validates incoming data | MIT |
| Razorpay (SDK) | Billing/payment integration | MIT |
| Twilio (SDK) | SMS/WhatsApp notifications | MIT |
| AWS SDK | Document file storage | Apache-2.0 |

**Frontend**

| Library | What it's used for | Licence |
|---|---|---|
| React | The user interface framework | MIT |
| React Router | Page navigation | MIT |
| TanStack Virtual | Efficient rendering of long lists/grids | MIT |

**Optimizer (the "Try Optimized" roster mode only)**

| Library | What it's used for | Licence |
|---|---|---|
| Google OR-Tools (CP-SAT) | The mathematical optimization engine behind "Try Optimized" | Apache-2.0 |

**Licences that could restrict commercial use (GPL, AGPL, SSPL, or similar):** none found among the libraries reviewed. Every one listed above is MIT, Apache-2.0, or ISC — all standard, permissive licences with no obligation to share RosterPro's own source code and no restriction on commercial, proprietary use.

---

*End of document.*
