import { useState, useEffect, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { usePageHeader } from "../store/PageHeaderContext.jsx";
import { useStation } from "../store/StationContext.jsx";
import * as rosterApi from "../api/roster.js";
import * as planningApi from "../api/rosterPlanning.js";
import * as staffApi from "../api/staff.js";
import * as leaveApi from "../api/leave.js";
import * as workloadConfigApi from "../api/workloadConfig.js";
import * as ruleBuilderApi from "../api/ruleBuilder.js";
import * as dailyOpsApi from "../api/dailyOps.js";
import FlightScheduleManager from "../components/flights/FlightScheduleManager.jsx";

const CAT_LABELS = { B1: "B1 AME", B2: "B2 AME", CM: "Certifying Mechanic", NCS: "NCS / Tech", STO: "Stores" };
const SHIFT_LABELS = { M: "Morning", A: "Afternoon", N: "Night" };
const SHIFT_TYPES = ["duty", "night", "off", "leave", "training", "deputation", "other"];
const LEAVE_TYPE_OPTIONS = [
  { value: "ANNUAL", label: "L — Annual/Earned" },
  { value: "SICK", label: "SL — Sick" },
  { value: "CASUAL", label: "CL — Casual" },
  { value: "MEDICAL", label: "ML — Medical" },
  { value: "LWP", label: "LWP — Leave W/O Pay" },
  { value: "TRAINING", label: "TRG — Training" },
  { value: "DEPUTATION", label: "D — Deputation (to another station)" },
  { value: "OTHER", label: "Other" },
];
// Training and Deputation are entered the same way as real leave (they
// block the rotation and reduce available manpower here exactly like
// Annual/Sick/etc. does), but they AREN'T leave — a staff member on
// Training or Deputation hasn't taken time off, so neither should count
// against their leave balance or show up in "on leave" figures elsewhere
// in the app. Kept as one tab (same workflow, same date-range entry) but
// visually and semantically separated wherever leave gets summarized.
const NON_LEAVE_TYPES = new Set(["TRAINING", "DEPUTATION"]);

// The RosterPro PWA's Auto-Roster Generator is a multi-tab wizard — Shift
// Definitions, Shift Patterns, Staff Allocation, Leave/Trainings, Flight
// Schedule, Workload Config, Rule Builder, Daily Ops, Generate — backed by
// real station-scoped data instead of that PWA's in-browser-only arrays,
// feeding the same buildRosterAssignments()/computeManpowerPlan() ports
// used everywhere else in this app.
export default function AutoRosterPage() {
  const { stationId, currentStation } = useStation();
  const [tab, setTab] = useState("defs");

  usePageHeader({ title: "Auto-Roster Generator", subtitle: currentStation ? `${currentStation.name} Line Maintenance` : "" });

  const TABS = [
    { key: "defs", label: "⏱ Shift Definitions" },
    { key: "patterns", label: "🔁 Shift Patterns" },
    { key: "allocation", label: "👤 Staff Allocation" },
    { key: "leave", label: "🌴 Leave/Trainings" },
    { key: "flightschedule", label: "✈ Flight Schedule" },
    { key: "workloadconfig", label: "⚙ Workload Config" },
    { key: "rulebuilder", label: "📐 Rule Builder" },
    // Daily Ops tab hidden per user request (not useful to them currently) —
    // the DailyOpsTab component and its route below are left in place so
    // it's a one-line restore, not a rebuild, if they want it back later.
    { key: "generate", label: "🤖 Generate" },
  ];

  return (
    <div>
      <div style={{ display: "flex", gap: 6, marginBottom: 14, flexWrap: "wrap" }}>
        {TABS.map(t => (
          <button key={t.key} className={`tab-btn ${tab === t.key ? "active" : ""}`} onClick={() => setTab(t.key)}>{t.label}</button>
        ))}
      </div>

      {tab === "defs" && <ShiftDefinitionsTab stationId={stationId} />}
      {tab === "patterns" && <ShiftPatternsTab stationId={stationId} />}
      {tab === "allocation" && <StaffAllocationTab stationId={stationId} />}
      {tab === "leave" && <LeaveAbsenceTab stationId={stationId} />}
      {tab === "flightschedule" && <FlightScheduleTab stationId={stationId} />}
      {tab === "workloadconfig" && <WorkloadConfigTab stationId={stationId} />}
      {tab === "rulebuilder" && <RuleBuilderTab stationId={stationId} />}
      {tab === "dailyops" && <DailyOpsTab stationId={stationId} />}
      {tab === "generate" && <GenerateTab stationId={stationId} />}
    </div>
  );
}

// ═══ TAB 1: SHIFT DEFINITIONS ════════════════════════════════════════════════
function ShiftDefinitionsTab({ stationId }) {
  const [defs, setDefs] = useState(null);
  const [psLabels, setPsLabels] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(() => {
    if (!stationId) return;
    rosterApi.getShiftDefinitions(stationId).then(setDefs).catch(err => setError(err.message));
  }, [stationId]);
  useEffect(load, [load]);
  useEffect(() => {
    rosterApi.getPeopleStrongShiftLabels().then(r => setPsLabels(r.labels || [])).catch(() => {});
  }, []);

  function netHours(d) {
    if (!d.startTime || !d.endTime) return 0;
    const [sh, sm] = d.startTime.split(":").map(Number);
    const [eh, em] = d.endTime.split(":").map(Number);
    let mins = (eh * 60 + em) - (sh * 60 + sm);
    if (mins <= 0) mins += 24 * 60;
    return Math.max(0, (mins - (d.breakMin || 0)) / 60);
  }

  function updateField(id, field, value) {
    setDefs(list => list.map(d => (d.id === id ? { ...d, [field]: value } : d)));
  }

  async function save(d) {
    setBusy(true);
    setError("");
    try {
      await planningApi.upsertShiftDefinition({
        code: d.code, name: d.name, startTime: d.startTime || null, endTime: d.endTime || null,
        breakMin: Number(d.breakMin) || 0, type: d.type, color: d.color,
        peopleStrongLabel: d.peopleStrongLabel || "",
      }, stationId);
      load();
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  async function addNew() {
    setBusy(true);
    setError("");
    try {
      await planningApi.upsertShiftDefinition({ code: "NEW" + Math.floor(Math.random() * 900 + 100), name: "New Shift", breakMin: 0, type: "duty", color: "#AABBCC" }, stationId);
      load();
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  async function remove(id) {
    setBusy(true);
    setError("");
    try { await planningApi.deleteShiftDefinition(id, stationId); load(); } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  if (!defs) return <div className="card">Loading…</div>;

  return (
    <>
      <HowToUseTab>
        Define every shift code this station uses — its start/end time, break, and type (duty/night/off/leave/other). The generator reads these times directly for rest-gap and mandatory-coverage checks, so a Night shift must be typed "night" (not "duty") or the rest-gap and no-night rules won't recognize it. The PeopleStrong Label column sets which Shift_List entry this code exports as in the PeopleStrong biometric-attendance roster (Import/Export tab) — leave it "— Unmapped —" and that code's cells come back blank in the file, flagged as a warning, instead of guessing.
      </HowToUseTab>
      <div className="two-col">
      <div>
        <div className="card">
          <div className="card-title">⏱ Define Shifts & Timings</div>
          {error && <div className="ab red">{error}</div>}
          <div style={{ display: "grid", gridTemplateColumns: "60px minmax(140px,2fr) 100px 100px 60px 90px 50px minmax(160px,1.4fr) 32px", gap: 7, marginBottom: 4, fontSize: 9, color: "var(--text-dim)", fontWeight: 700 }}>
            <span>Code</span><span>Name</span><span>Start</span><span>End</span><span>Brk</span><span>Type</span><span>Colour</span><span>PeopleStrong Label</span><span />
          </div>
          <div className="wl-scroll">
            {defs.map(d => (
              <div key={d.id} style={{ display: "grid", gridTemplateColumns: "60px minmax(140px,2fr) 100px 100px 60px 90px 50px minmax(160px,1.4fr) 32px", gap: 7, marginBottom: 6, alignItems: "center" }}>
                <input className="fi" value={d.code} style={{ fontSize: 10, fontWeight: 700, color: d.color }}
                  onChange={e => updateField(d.id, "code", e.target.value.toUpperCase())} onBlur={() => save(defs.find(x => x.id === d.id))} disabled={busy} />
                <input className="fi" value={d.name} style={{ fontSize: 10 }}
                  onChange={e => updateField(d.id, "name", e.target.value)} onBlur={() => save(defs.find(x => x.id === d.id))} disabled={busy} />
                <input className="fi" type="time" value={d.startTime || ""} style={{ fontSize: 10 }}
                  onChange={e => updateField(d.id, "startTime", e.target.value)} onBlur={() => save(defs.find(x => x.id === d.id))} disabled={busy} />
                <input className="fi" type="time" value={d.endTime || ""} style={{ fontSize: 10 }}
                  onChange={e => updateField(d.id, "endTime", e.target.value)} onBlur={() => save(defs.find(x => x.id === d.id))} disabled={busy} />
                <input className="fi" type="number" min="0" value={d.breakMin} style={{ fontSize: 10, textAlign: "center" }}
                  onChange={e => updateField(d.id, "breakMin", e.target.value)} onBlur={() => save(defs.find(x => x.id === d.id))} disabled={busy} />
                <select className="fi" value={d.type} style={{ fontSize: 10 }}
                  onChange={e => { updateField(d.id, "type", e.target.value); save({ ...d, type: e.target.value }); }} disabled={busy}>
                  {SHIFT_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
                </select>
                <input type="color" value={d.color} title="Shift colour" style={{ width: "100%", height: 28, padding: 2, border: "1px solid var(--border)", borderRadius: 6, background: "var(--navy-lite)", cursor: "pointer" }}
                  onChange={e => { updateField(d.id, "color", e.target.value); save({ ...d, color: e.target.value }); }} disabled={busy} />
                <select className="fi" title="Label this code exports as in the PeopleStrong biometric-attendance roster. Leave unmapped and the cell comes back blank, flagged as a warning."
                  value={d.peopleStrongLabel || ""} style={{ fontSize: 10 }}
                  onChange={e => { updateField(d.id, "peopleStrongLabel", e.target.value); save({ ...d, peopleStrongLabel: e.target.value }); }} disabled={busy}>
                  <option value="">— Unmapped —</option>
                  {psLabels.map(l => <option key={l} value={l}>{l}</option>)}
                </select>
                <button className="wl-del" onClick={() => remove(d.id)} disabled={busy}>✕</button>
              </div>
            ))}
          </div>
          <button className="btn btn-ghost btn-sm" onClick={addNew} disabled={busy}>＋ Add Shift</button>
        </div>
      </div>
      <div>
        <div className="card">
          <div className="card-title">🎨 Shift Colour Preview</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {defs.filter(d => d.code && d.name).map(d => {
              const hrs = netHours(d);
              return (
                <div key={d.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 0", borderBottom: "1px solid var(--border)" }}>
                  <span style={{ display: "inline-block", minWidth: 42, padding: "2px 5px", borderRadius: 4, background: hexToRgba(d.color, 0.14), color: d.color, fontWeight: 800, fontSize: 10, textAlign: "center" }}>{d.code}</span>
                  <span style={{ fontSize: 10, fontWeight: 600, flex: 1 }}>{d.name}</span>
                  <span style={{ fontSize: 9, color: "var(--text-dim)", fontFamily: "var(--mono)" }}>{d.startTime && d.endTime ? `${d.startTime}–${d.endTime}` : "—"}</span>
                  <span style={{ fontSize: 9, fontWeight: 700, color: hrs > 0 ? "var(--green)" : "var(--text-dim)" }}>{hrs > 0 ? hrs.toFixed(1) + "h" : "—"}</span>
                </div>
              );
            })}
          </div>
        </div>
      </div>
      </div>
    </>
  );
}

function hexToRgba(hex, alpha) {
  const h = (hex || "#AABBCC").replace("#", "");
  const full = h.length === 3 ? h.split("").map(c => c + c).join("") : h;
  const r = parseInt(full.substring(0, 2), 16) || 0;
  const g = parseInt(full.substring(2, 4), 16) || 0;
  const b = parseInt(full.substring(4, 6), 16) || 0;
  return `rgba(${r},${g},${b},${alpha})`;
}

// Mirrors backend/src/utils/shiftPatternCycle.js's parseCycle() exactly — a
// naive character split would break any pattern using a multi-char code
// (e.g. "G2G2G2OO" is 5 codes — G2, G2, G2, O, O — not 8 single letters;
// "DEP" is 1 code, not 3). Tried longest-known-code-first, same as the
// backend, so the preview here always matches what the server will
// actually schedule.
function parseCycle(cycle, knownCodes) {
  const codes = [];
  const str = (cycle || "").toUpperCase().replace(/\s/g, "");
  const multiCodes = (knownCodes || []).filter(c => c.length > 1).sort((a, b) => b.length - a.length);
  let i = 0;
  while (i < str.length) {
    let matched = false;
    for (const mc of multiCodes) {
      if (str.startsWith(mc, i)) { codes.push(mc); i += mc.length; matched = true; break; }
    }
    if (!matched) { codes.push(str[i]); i++; }
  }
  return codes.length ? codes : ["O"];
}

// ═══ TAB 2: SHIFT PATTERNS ════════════════════════════════════════════════════
function ShiftPatternsTab({ stationId }) {
  const [patterns, setPatterns] = useState(null);
  const [knownCodes, setKnownCodes] = useState([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    if (!stationId) return;
    planningApi.listPatterns(stationId).then(setPatterns).catch(err => setError(err.message));
  }, [stationId]);
  useEffect(load, [load]);
  useEffect(() => {
    if (!stationId) return;
    rosterApi.getShiftDefinitions(stationId).then(defs => setKnownCodes(defs.map(d => d.code))).catch(() => {});
  }, [stationId]);

  function updateField(id, field, value) {
    setPatterns(list => list.map(p => (p.id === id ? { ...p, [field]: value } : p)));
  }

  async function save(p) {
    setBusy(true);
    setError("");
    try {
      await planningApi.upsertPattern({ id: p.id, stationId, code: p.code, name: p.name, cycle: p.cycle.toUpperCase().replace(/\s/g, "") });
      load();
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  async function addNew() {
    setBusy(true);
    setError("");
    try {
      await planningApi.upsertPattern({ stationId, code: "P" + (patterns.length + 1), name: "New Pattern", cycle: "MMAANNOO" });
      load();
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  async function remove(id) {
    setBusy(true);
    setError("");
    try { await planningApi.deletePattern(id); load(); } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  if (!patterns) return <div className="card">Loading…</div>;

  return (
    <>
      <HowToUseTab>
        A Shift Pattern is a fixed repeating cycle (e.g. MMAANNOO) assigned to specific staff on the Staff Allocation tab, instead of the default 8-day rotation. Anyone on an assigned pattern is LMPM-locked: the generator will never pull them onto a shift on their pattern's OFF day, even to cover a coverage shortfall elsewhere.
      </HowToUseTab>
      <div className="two-col">
      <div>
        <div className="card">
          <div className="card-title">🔁 Define Shift Patterns</div>
          <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 10 }}>
            A pattern is a repeating cycle (e.g. MMAANNOO = 2 Morning, 2 Afternoon, 2 Night, 2 Off). Use shift codes separated by nothing. Cycle length = number of characters/codes.
          </div>
          {error && <div className="ab red">{error}</div>}
          {patterns.map(p => (
            <div key={p.id} style={{ marginBottom: 10 }}>
              <div style={{ display: "grid", gridTemplateColumns: "70px 1fr 1fr 32px", gap: 7, alignItems: "center", marginBottom: 4 }}>
                <input className="fi" value={p.code} style={{ fontSize: 10, fontWeight: 700 }} onChange={e => updateField(p.id, "code", e.target.value)} onBlur={() => save(patterns.find(x => x.id === p.id))} disabled={busy} />
                <input className="fi" value={p.name} style={{ fontSize: 10 }} onChange={e => updateField(p.id, "name", e.target.value)} onBlur={() => save(patterns.find(x => x.id === p.id))} disabled={busy} />
                <input className="fi" value={p.cycle} style={{ fontSize: 10, fontFamily: "var(--mono)", letterSpacing: 1 }} onChange={e => updateField(p.id, "cycle", e.target.value)} onBlur={() => save(patterns.find(x => x.id === p.id))} disabled={busy} />
                <button className="wl-del" onClick={() => remove(p.id)} disabled={busy}>✕</button>
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 3 }}>
                {(() => {
                  const codes = parseCycle(p.cycle, knownCodes);
                  return <>
                    {codes.slice(0, 14).map((c, i) => <span key={i} style={{ padding: "1px 5px", borderRadius: 3, background: "rgba(0,198,255,.1)", color: "var(--cyan)", fontSize: 9, fontWeight: 700 }}>{c}</span>)}
                    {codes.length > 14 && <span style={{ fontSize: 9, color: "var(--text-dim)" }}>+{codes.length - 14} more</span>}
                    <span style={{ fontSize: 9, color: "var(--text-dim)", marginLeft: 4 }}>({codes.length}-day cycle)</span>
                  </>;
                })()}
              </div>
            </div>
          ))}
          <button className="btn btn-ghost btn-sm" onClick={addNew} disabled={busy}>＋ Add Pattern</button>
        </div>
      </div>
      <div>
        <div className="card">
          <div className="card-title">📖 Pattern Reference</div>
          <div style={{ fontSize: 10, color: "var(--text-dim)", display: "flex", flexDirection: "column", gap: 6 }}>
            <div><strong style={{ color: "var(--cyan)" }}>MMAANNOO</strong> — 2M 2A 2N 2Off (standard 8-day cycle)</div>
            <div><strong style={{ color: "var(--cyan)" }}>NNOO</strong> — 2 Nights then 2 Off</div>
            <div><strong style={{ color: "var(--cyan)" }}>GGGGGGO</strong> — 6 General + 1 Off (weekly)</div>
            <div><strong style={{ color: "var(--cyan)" }}>MMMMMMO</strong> — 6 Morning + 1 Off</div>
            <div><strong style={{ color: "var(--cyan)" }}>AAAAAAO</strong> — 6 Afternoon + 1 Off</div>
            <div><strong style={{ color: "var(--cyan)" }}>DEP</strong> — Deputation (marks all days as SOD)</div>
            <div><strong style={{ color: "var(--cyan)" }}>FS</strong> — All days Flexi Shift</div>
          </div>
        </div>
      </div>
      </div>
    </>
  );
}

// ═══ TAB 3: STAFF ALLOCATION ══════════════════════════════════════════════════
function StaffAllocationTab({ stationId }) {
  const [rows, setRows] = useState(null);
  const [patterns, setPatterns] = useState([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    if (!stationId) return;
    Promise.all([planningApi.listAllocations(stationId), planningApi.listPatterns(stationId)])
      .then(([allocs, pats]) => { setRows(allocs); setPatterns(pats); })
      .catch(err => setError(err.message));
  }, [stationId]);
  useEffect(load, [load]);

  async function save(userId, patternId, cycleStartDay) {
    setBusy(true);
    setError("");
    try {
      await planningApi.upsertAllocation({ userId, patternId: patternId || null, cycleStartDay: Number(cycleStartDay) || 0 });
      load();
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  function autoPatternForCat(cat) {
    if (cat === "STO") return patterns.find(p => p.code === "P6")?.id || patterns[0]?.id;
    return patterns[0]?.id || null;
  }

  async function autoAllocate() {
    setBusy(true);
    setError("");
    try {
      for (let i = 0; i < rows.length; i++) {
        await planningApi.upsertAllocation({ userId: rows[i].userId, patternId: autoPatternForCat(rows[i].category), cycleStartDay: i % 8 });
      }
      load();
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  if (!rows) return <div className="card">Loading…</div>;

  return (
    <>
      <HowToUseTab>
        Assigning a staff member to a Shift Pattern here locks them to that pattern's cycle instead of the default rotation — and, once locked, they're excluded from every coverage-filling pass during generation, so a mandatory or advisory shortfall can never pull them onto a shift on their pattern's OFF day.
      </HowToUseTab>
      <div className="card">
      <div className="card-title" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <span>👤 Assign Staff to Shift Patterns</span>
        <div style={{ display: "flex", gap: 6 }}>
          <button className="btn btn-ghost btn-sm" onClick={autoAllocate} disabled={busy || !patterns.length}>Auto-Allocate</button>
        </div>
      </div>
      <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 10 }}>
        Assign each active staff member to a shift pattern and a start offset (which day of the cycle they begin on). Leave as MANUAL to keep the default 8-day auto-distribute rotation.
      </div>
      {error && <div className="ab red">{error}</div>}
      <div className="wl-scroll">
        <table className="rt" style={{ width: "100%" }}>
          <thead><tr><th style={{ textAlign: "left", paddingLeft: 9 }}>Staff</th><th>Category</th><th>Shift Pattern</th><th>Cycle Start Day</th></tr></thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.userId}>
                <td style={{ textAlign: "left", paddingLeft: 9, fontWeight: 600 }}>{r.fullName}</td>
                <td><span className={`cat-tag cat-${r.category || "NCS"}`}>{r.category || "NCS"}</span></td>
                <td>
                  <select className="fi" style={{ fontSize: 10 }} value={r.patternId || ""} disabled={busy}
                    onChange={e => save(r.userId, e.target.value, r.cycleStartDay)}>
                    <option value="">MANUAL (no pattern)</option>
                    {patterns.map(p => <option key={p.id} value={p.id}>{p.code}: {p.name}</option>)}
                  </select>
                </td>
                <td>
                  <input className="fi" type="number" min="0" max="60" style={{ fontSize: 10, textAlign: "center", width: 70 }} value={r.cycleStartDay} disabled={busy}
                    onChange={e => setRows(list => list.map(x => (x.userId === r.userId ? { ...x, cycleStartDay: e.target.value } : x)))}
                    onBlur={e => save(r.userId, r.patternId, e.target.value)} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      </div>
    </>
  );
}

// ═══ TAB 4: LEAVE & ABSENCE ═══════════════════════════════════════════════════
function LeaveAbsenceTab({ stationId }) {
  const [monthKey, setMonthKey] = useState(new Date().toISOString().slice(0, 7));
  const [staff, setStaff] = useState([]);
  const [userId, setUserId] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [leaveType, setLeaveType] = useState("ANNUAL");
  const [entries, setEntries] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Set while editing an existing entry's own dates/type in place (changed
  // duty/deputation/leave plans mid-month) instead of cancel-then-recreate
  // — null means the form below is for adding a brand-new entry.
  const [editingId, setEditingId] = useState(null);

  function startEdit(e) {
    setEditingId(e.id);
    setUserId(e.userId);
    setFromDate(e.fromDate?.slice(0, 10) || "");
    setToDate(e.toDate?.slice(0, 10) || "");
    setLeaveType(e.leaveType);
    setError("");
  }
  function cancelEdit() {
    setEditingId(null);
    setFromDate(""); setToDate("");
    setError("");
  }

  useEffect(() => {
    if (!stationId) return;
    staffApi.listStaff({ stationId, pageSize: 500 }).then(r => {
      const list = r.items || r;
      setStaff(list);
      if (!userId && list.length) setUserId(list[0].id);
    }).catch(() => {});
  }, [stationId]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadEntries = useCallback(() => {
    if (!stationId) return;
    const from = `${monthKey}-01`;
    const to = `${monthKey}-31`;
    leaveApi.listLeave({ stationId, status: "APPROVED", from, to, pageSize: 100 })
      .then(r => setEntries(r.items || r))
      .catch(err => setError(err.message));
  }, [stationId, monthKey]);
  useEffect(loadEntries, [loadEntries]);

  async function addLeave() {
    if (!userId || !fromDate || !toDate) { setError("Staff, From Date and To Date are required"); return; }
    setBusy(true);
    setError("");
    try {
      if (editingId) {
        // In-place correction — e.g. a deputation that was entered as
        // ending the 20th actually runs to the 25th. Keeps the entry's
        // existing APPROVED status rather than cancel + recreate, which
        // would also lose its history/audit trail as one continuous record.
        await leaveApi.updateLeave(editingId, { leaveType, fromDate, toDate });
        setEditingId(null);
      } else {
        const created = await leaveApi.requestLeave({ userId, leaveType, fromDate, toDate });
        // This tab is an admin/manager tool for recording already-known leave
        // directly onto the roster plan (matching the PWA's single-step "+Add
        // Leave" with no separate approval step), so immediately approve it —
        // the algorithm only ever reads APPROVED leave. If the actor doesn't
        // have approval rights over this person, this 403s and the error
        // surfaces rather than silently leaving it pending.
        await leaveApi.decideLeave(created.id, "APPROVED");
      }
      setFromDate(""); setToDate("");
      loadEntries();
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  // Deleting a leave entry here means cancelling the underlying
  // LeaveRequest — this tab and the self-service "My Leave" page both read
  // and write the exact same Leave table, so this removes it everywhere,
  // not just from this month's list.
  async function removeLeave(id) {
    if (!confirm("Remove this leave entry? This cancels the underlying leave request everywhere it's shown.")) return;
    try {
      await leaveApi.cancelLeave(id);
      if (editingId === id) cancelEdit();
      loadEntries();
    } catch (err) { alert(`Failed: ${err.message}`); }
  }

  // Training and Deputation entries are kept out of the "leave" bucket
  // everywhere they're summarized here — they share this tab's entry form
  // (same date-range workflow, same blocking-the-rotation effect) but
  // aren't actual leave, so they shouldn't inflate a leave count.
  const leaveEntries = (entries || []).filter(e => !NON_LEAVE_TYPES.has(e.leaveType));
  const trainingEntries = (entries || []).filter(e => e.leaveType === "TRAINING");
  const deputationEntries = (entries || []).filter(e => e.leaveType === "DEPUTATION");
  const byLeaveType = {};
  for (const e of leaveEntries) (byLeaveType[e.leaveType] ??= []).push(e);

  function entryIcon(type) { return type === "TRAINING" ? "🎓" : type === "DEPUTATION" ? "🔁" : "🏖"; }
  function entryPillClass(type) { return type === "TRAINING" ? "pill-sky" : type === "DEPUTATION" ? "pill-brand" : "pill-neutral"; }
  function initials(name) {
    const parts = (name || "").trim().split(/\s+/);
    return ((parts[0]?.[0] || "") + (parts[1]?.[0] || parts[0]?.[1] || "")).toUpperCase();
  }

  return (
    <>
      <HowToUseTab>
        Approved leave entered here overrides the base rotation on those exact dates — the generator marks the staff member's leave/training/deputation code on the roster and never considers them for a shift (mandatory or advisory) on those days, regardless of coverage pressure. Training and Deputation work the same way (blocked from rostering, deducted from available manpower) but are NOT leave — they're tracked and shown separately, and never count against a staff member's leave balance.
      </HowToUseTab>
      <div className="two-col">
      <div>
        <div className="card">
          <div className="card-title">{editingId ? "Entry Details" : "🌴 Leave / Training / Deputation Entries for Target Month"}</div>
          {editingId ? (
            <div className="editing-banner">✎ Editing <b>{staff.find(s => s.id === userId)?.fullName || "this entry"}</b>'s entry — change the dates or type below and save, or cancel to add a new one instead.</div>
          ) : (
            <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 10 }}>
              Enter approved leave, scheduled training, or a staff member's deputation to another station. Any of these automatically marks the roster and blocks that staff member from being manually or auto-rostered on those dates — a deputed staff member is deducted from this station's available manpower for the period.
            </div>
          )}
          {error && <div className="ab red">{error}</div>}
          <div className="fg2" style={{ marginBottom: 10 }}>
            <div className="fg"><label className="fl">Target Month</label><input className="fi" type="month" value={monthKey} onChange={e => setMonthKey(e.target.value)} /></div>
            <div className="fg"><label className="fl">{editingId ? "For" : "Add For"}</label>
              <select className="fi" value={userId} onChange={e => setUserId(e.target.value)} disabled={!!editingId} title={editingId ? "Who this entry belongs to can't be changed here — cancel it and add a new one for the right person instead." : undefined}>
                {staff.map(s => <option key={s.id} value={s.id}>{s.fullName}</option>)}
              </select>
            </div>
          </div>
          <div className="fg2" style={{ marginBottom: 10 }}>
            <div className="fg"><label className="fl">From Date</label><input className="fi" type="date" value={fromDate} onChange={e => setFromDate(e.target.value)} /></div>
            <div className="fg"><label className="fl">To Date</label><input className="fi" type="date" value={toDate} onChange={e => setToDate(e.target.value)} /></div>
          </div>
          <div className="fg" style={{ marginBottom: 10 }}>
            <label className="fl">Type</label>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {LEAVE_TYPE_OPTIONS.map(o => (
                <button key={o.value} type="button" className={`chip-btn${leaveType === o.value ? " active" : ""}`} onClick={() => setLeaveType(o.value)}>
                  {entryIcon(o.value)} {o.label.split(" — ")[0]}
                </button>
              ))}
            </div>
          </div>
          <div style={{ display: "flex", gap: 7 }}>
            <button className="btn btn-primary btn-sm" onClick={addLeave} disabled={busy}>{editingId ? "💾 Save Changes" : "＋ Add Entry"}</button>
            {editingId && <button className="btn btn-ghost btn-sm" onClick={cancelEdit} disabled={busy}>Cancel</button>}
          </div>
        </div>
        <div className="card" style={{ marginTop: 0 }}>
          <div className="card-title">📋 Entries This Month</div>
          <div style={{ maxHeight: 300, overflowY: "auto" }}>
            {!entries || entries.length === 0 ? (
              <div style={{ fontSize: 11, color: "var(--text-dim)" }}>No entries for this month.</div>
            ) : entries.map(e => (
              <div key={e.id} className="entry-row" style={{ background: editingId === e.id ? "var(--navy-lite)" : undefined, borderRadius: editingId === e.id ? 8 : 0 }}>
                <span className="avatar-chip">{initials(e.user?.fullName || e.userId)}</span>
                <div className="er-who">
                  <div className="er-name">{e.user?.fullName || e.userId}</div>
                  <div className="er-role">{e.user?.category || ""}</div>
                </div>
                <span className={`pill ${entryPillClass(e.leaveType)}`}>{entryIcon(e.leaveType)} {e.leaveType}</span>
                <span className="er-dates">{e.fromDate?.slice(0, 10)} → {e.toDate?.slice(0, 10)}</span>
                <span className="er-acts">
                  <button className="btn btn-ghost btn-sm" onClick={() => startEdit(e)} title="Edit this entry's dates or type">✎</button>
                  <button className="btn btn-ghost btn-sm" onClick={() => removeLeave(e.id)} title="Cancel this entry">✕</button>
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
      <div>
        <div className="card">
          <div className="card-title">📊 Leave Summary — {monthKey}</div>
          {leaveEntries.length === 0 ? (
            <div style={{ fontSize: 11, color: "var(--text-dim)" }}>No leave entries this month.</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {Object.entries(byLeaveType).map(([type, list]) => (
                <div key={type} style={{ display: "flex", justifyContent: "space-between", fontSize: 11 }}>
                  <span style={{ color: "var(--text-dim)" }}>{type}</span>
                  <strong>{list.length}</strong>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="card" style={{ marginTop: 10 }}>
          <div className="card-title">🎓 Training &amp; 🔁 Deputation — {monthKey}</div>
          <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 8 }}>
            Not leave — shown separately and excluded from the Leave Summary above and from leave-balance figures.
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11 }}>
              <span style={{ color: "var(--text-dim)" }}>🎓 Training</span><strong>{trainingEntries.length}</strong>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11 }}>
              <span style={{ color: "var(--text-dim)" }}>🔁 Deputation</span><strong>{deputationEntries.length}</strong>
            </div>
          </div>
        </div>
      </div>
      </div>
    </>
  );
}

// Collapsible "How to use this tab" help box — matches the reference PWA's
// own header pattern on every Auto-Roster sub-tab (collapsed by default so
// it doesn't crowd out the actual controls).
function HowToUseTab({ children }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="ab" style={{ background: "rgba(0,198,255,.07)", borderColor: "var(--cyan)", cursor: "pointer" }} onClick={() => setOpen(o => !o)}>
      <div style={{ fontSize: 10, fontWeight: 700, color: "var(--cyan)" }}>{open ? "▼" : "▶"} ⓘ How to use this tab (click to expand)</div>
      {open && <div style={{ fontSize: 10, color: "var(--text-dim)", marginTop: 6, lineHeight: 1.5 }}>{children}</div>}
    </div>
  );
}

// ═══ TAB: FLIGHT SCHEDULE ═════════════════════════════════════════════════════
function FlightScheduleTab({ stationId }) {
  // Same shared import + daily-schedule component the standalone Flight
  // Schedule page (left sidebar) uses — one implementation, not two copies
  // that can drift apart. The day-wise Manpower Allocation panel lives only
  // on the standalone page (this tab stays focused on import + schedule).
  return (
    <>
      <HowToUseTab>
        Import the monthly Turn Report / Charter schedule here — this is what Workload Config's peak-concurrency demand and the Generate tab's Flight/PDC workload figures are actually computed from. Without an import for the target month, generation falls back to flat base coverage only.
      </HowToUseTab>
      <FlightScheduleManager stationId={stationId} />
    </>
  );
}

// ═══ TAB: WORKLOAD CONFIG ═════════════════════════════════════════════════════
const CATEGORIES = ["B1", "B2", "CM", "NCS"];
const PREFERRED_SHIFT_OPTIONS = [{ value: "Any", label: "Any (split evenly)" }, { value: "M", label: "Morning" }, { value: "A", label: "Afternoon" }, { value: "N", label: "Night" }];

// Planned/Unplanned Task Master rows use this instead of raw `id` for
// React keys and edit/delete matching — a station with no saved rows yet
// gets back synthesized placeholder defaults that all share id: null (see
// workloadConfigService.listPlannedTasks/listUnplannedTasks), so matching
// by id alone would make editing one placeholder edit all of them.
// clientKey is unique per row precisely for the case id isn't.
const rowKey = (t) => t.id || t.clientKey;

function WorkloadConfigTab({ stationId }) {
  const [config, setConfig] = useState(null);
  const [mandatory, setMandatory] = useState(null);
  const [plannedTasks, setPlannedTasks] = useState(null);
  const [unplannedTasks, setUnplannedTasks] = useState(null);
  const [manualDemand, setManualDemand] = useState(null);
  const [flightDerived, setFlightDerived] = useState(null);
  const [monthKey, setMonthKey] = useState(new Date().toISOString().slice(0, 7));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(() => {
    if (!stationId) return;
    workloadConfigApi.getConfig(stationId).then(setConfig).catch(err => setError(err.message));
    workloadConfigApi.listMandatoryCoverageRules(stationId).then(setMandatory).catch(err => setError(err.message));
    workloadConfigApi.listPlannedTasks(stationId).then(setPlannedTasks).catch(err => setError(err.message));
    workloadConfigApi.listUnplannedTasks(stationId).then(setUnplannedTasks).catch(err => setError(err.message));
  }, [stationId]);
  useEffect(load, [load]);

  useEffect(() => {
    if (!stationId) return;
    workloadConfigApi.listManualDemand(stationId, monthKey).then(setManualDemand).catch(err => setError(err.message));
    const [y, m] = monthKey.split("-").map(Number);
    workloadConfigApi.getFlightDerivedSummary(stationId, y, m).then(setFlightDerived).catch(() => setFlightDerived({ imported: false }));
  }, [stationId, monthKey]);

  const NUMERIC_CONFIG_FIELDS = [
    "transitMinutesDefault", "pdcMinutesBeforeDeparture", "clashProximityMinutes", "transitVsPdcThresholdMinutes",
    "movementsPerB1Staff", "movementsPerCMStaff", "movementsPerNCSStaff",
    "unplannedHoursB1", "unplannedHoursB2", "unplannedHoursCM", "unplannedHoursNCS",
    "unplannedBufferPct", "bufferB1", "bufferB2", "bufferCM", "bufferNCS",
  ];
  async function saveConfig() {
    setBusy(true);
    setError("");
    try {
      // Number inputs report their value as a string via onChange — every
      // numeric field must be coerced back before it hits the API's
      // z.number() schema, the same convention every other tab in this
      // wizard follows in its own save().
      const payload = { stationId, unplannedMethod: config.unplannedMethod };
      NUMERIC_CONFIG_FIELDS.forEach(f => { payload[f] = Number(config[f]) || 0; });
      await workloadConfigApi.upsertConfig(payload);
      load();
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  async function saveMandatory(row) {
    setBusy(true);
    setError("");
    try {
      await workloadConfigApi.upsertMandatoryCoverageRule({ stationId, category: row.category, shift: row.shift, enabled: row.enabled, minCount: Number(row.minCount) || 1 });
      load();
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  async function savePlannedTask(t) {
    setBusy(true);
    setError("");
    try {
      await workloadConfigApi.upsertPlannedTask({
        id: t.id, stationId, name: t.name, frequency: Number(t.frequency) || 0, frequencyUnit: t.frequencyUnit,
        avgDurationMin: Number(t.avgDurationMin) || 0, reqB1: Number(t.reqB1) || 0, reqB2: Number(t.reqB2) || 0,
        reqCM: Number(t.reqCM) || 0, reqNCS: Number(t.reqNCS) || 0, preferredShift: t.preferredShift || "Any",
      });
      load();
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }
  async function addPlannedTask() {
    setBusy(true); setError("");
    try { await workloadConfigApi.upsertPlannedTask({ stationId, name: "New Task", frequency: 0, frequencyUnit: "per_month", avgDurationMin: 0, reqB1: 0, reqB2: 0, reqCM: 0, reqNCS: 0, preferredShift: "Any" }); load(); } catch (err) { setError(err.message); } finally { setBusy(false); }
  }
  // A never-saved default row (id: null — see workloadConfigService's
  // listPlannedTasks) has nothing to delete on the server; just drop it
  // from view. rowKey lets it be told apart from every other unsaved
  // default row sharing the same null id.
  async function removePlannedTask(t) {
    if (!t.id) { setPlannedTasks(l => l.filter(x => rowKey(x) !== rowKey(t))); return; }
    setBusy(true); setError("");
    try { await workloadConfigApi.deletePlannedTask(t.id); load(); } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  async function saveUnplannedTask(t) {
    setBusy(true);
    setError("");
    try {
      await workloadConfigApi.upsertUnplannedTask({
        id: t.id, stationId, name: t.name, avgFreqPerMonth: Number(t.avgFreqPerMonth) || 0,
        avgDurationMin: Number(t.avgDurationMin) || 0, reqB1: Number(t.reqB1) || 0, reqB2: Number(t.reqB2) || 0,
        reqCM: Number(t.reqCM) || 0, reqNCS: Number(t.reqNCS) || 0, preferredShift: t.preferredShift || "Any",
      });
      load();
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }
  async function addUnplannedTask() {
    setBusy(true); setError("");
    try { await workloadConfigApi.upsertUnplannedTask({ stationId, name: "New Task", avgFreqPerMonth: 0, avgDurationMin: 0, reqB1: 0, reqB2: 0, reqCM: 0, reqNCS: 0, preferredShift: "Any" }); load(); } catch (err) { setError(err.message); } finally { setBusy(false); }
  }
  // Same "nothing to delete server-side yet" case as removePlannedTask.
  async function removeUnplannedTask(t) {
    if (!t.id) { setUnplannedTasks(l => l.filter(x => rowKey(x) !== rowKey(t))); return; }
    setBusy(true); setError("");
    try { await workloadConfigApi.deleteUnplannedTask(t.id); load(); } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  const [demandForm, setDemandForm] = useState({ date: "", timeStart: "", timeEnd: "", reqB1: 0, reqB2: 0, reqCM: 0, reqNCS: 0, remarks: "" });
  async function addManualDemand() {
    if (!demandForm.date) { setError("Date is required"); return; }
    setBusy(true); setError("");
    try {
      await workloadConfigApi.createManualDemand({ stationId, ...demandForm, reqB1: Number(demandForm.reqB1) || 0, reqB2: Number(demandForm.reqB2) || 0, reqCM: Number(demandForm.reqCM) || 0, reqNCS: Number(demandForm.reqNCS) || 0 });
      setDemandForm({ date: "", timeStart: "", timeEnd: "", reqB1: 0, reqB2: 0, reqCM: 0, reqNCS: 0, remarks: "" });
      workloadConfigApi.listManualDemand(stationId, monthKey).then(setManualDemand);
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }
  async function removeManualDemand(id) {
    setBusy(true); setError("");
    try { await workloadConfigApi.deleteManualDemand(id); workloadConfigApi.listManualDemand(stationId, monthKey).then(setManualDemand); } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  if (!config || !mandatory || !plannedTasks || !unplannedTasks) return <div className="card">Loading…</div>;

  const incompletePlanned = plannedTasks.filter(t => !t.frequency);
  const incompleteUnplanned = unplannedTasks.filter(t => !t.avgFreqPerMonth);
  const hasIncomplete = incompletePlanned.length > 0 || incompleteUnplanned.length > 0;

  return (
    <div>
      <HowToUseTab>
        Set the standard durations, staffing ratios, and task masters generation reads from. Transit and PDC are mutually exclusive — every turn is classified as ONE or the other by its actual ground time against the Transit vs PDC Threshold below, never counted as both. Task Master rows contribute nothing to workload until a frequency/occurrence is set — the warning banner below always lists which ones are still at zero.
      </HowToUseTab>

      <div className="card">
        <div className="card-title">⚙ Standard Durations & Unplanned Method</div>
        {error && <div className="ab red">{error}</div>}
        <div className="fg2">
          <div className="fg"><label className="fl">Transit Duration (min, fallback only)</label><input className="fi" type="number" value={config.transitMinutesDefault} onChange={e => setConfig(c => ({ ...c, transitMinutesDefault: e.target.value }))} /></div>
          <div className="fg"><label className="fl">PDC Duration Before Departure (min)</label><input className="fi" type="number" value={config.pdcMinutesBeforeDeparture} onChange={e => setConfig(c => ({ ...c, pdcMinutesBeforeDeparture: e.target.value }))} /></div>
          <div className="fg"><label className="fl">Clash Proximity Threshold (min) <span className="help-tip" tabIndex={0} title="Independent of PDC duration — how close together two departures have to be to count as a clash, not how long a PDC takes.">ⓘ</span></label><input className="fi" type="number" value={config.clashProximityMinutes} onChange={e => setConfig(c => ({ ...c, clashProximityMinutes: e.target.value }))} /></div>
          <div className="fg"><label className="fl">Transit vs PDC Threshold (min) <span className="help-tip" tabIndex={0} title="Ground time <= this = Transit (quick turn); ground time > this = PDC (needs a full check). Mutually exclusive.">ⓘ</span></label><input className="fi" type="number" value={config.transitVsPdcThresholdMinutes} onChange={e => setConfig(c => ({ ...c, transitVsPdcThresholdMinutes: e.target.value }))} /></div>
          <div className="fg"><label className="fl">Unplanned Method</label>
            <select className="fi" value={config.unplannedMethod} onChange={e => setConfig(c => ({ ...c, unplannedMethod: e.target.value }))}>
              <option value="frequency">Frequency Based</option>
              <option value="manpower_hours">Manpower-Hours Allowance</option>
              <option value="both">Both (summed)</option>
            </select>
          </div>
        </div>
        <div style={{ fontSize: 10, color: "var(--text-dim)", margin: "10px 0 6px" }}>
          Unplanned Manpower-Hours Allowance, per category (monthly total) <span className="help-tip" tabIndex={0} title="Split by category, not one combined number — this is what actually feeds Generate's demand calculation (max with the Mandatory Minimum floor, same as Task Master), spread evenly across the month and across M/A/N shifts. Only used when Unplanned Method is 'Manpower-Hours Allowance' or 'Both'.">ⓘ</span>
        </div>
        <div className="fg2">
          {["B1", "B2", "CM", "NCS"].map(cat => (
            <div className="fg" key={cat}><label className="fl">{cat}</label><input className="fi" type="number" min="0" value={config[`unplannedHours${cat}`]} onChange={e => setConfig(c => ({ ...c, [`unplannedHours${cat}`]: e.target.value }))} /></div>
          ))}
        </div>
        <div className="fg" style={{ marginTop: 8, maxWidth: 260 }}><label className="fl">Unplanned Buffer % (on planned hours) <span className="help-tip" tabIndex={0} title="Applied per category, scaled to that category's OWN planned hours — a category with zero planned hours gets zero buffer, not a share of another category's workload.">ⓘ</span></label><input className="fi" type="number" value={config.unplannedBufferPct} onChange={e => setConfig(c => ({ ...c, unplannedBufferPct: e.target.value }))} /></div>
        <button className="btn btn-primary btn-sm" style={{ marginTop: 10 }} onClick={saveConfig} disabled={busy}>💾 Save Config</button>
      </div>

      <div className="card">
        <div className="card-title">👥 Transit/PDC → Staffing Ratios & Per-Shift Buffer</div>
        <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 10 }}>
          How many CONCURRENT transit/PDC movements one staff member of each category can reasonably cover within a shift — based on PEAK CONCURRENCY within that shift, not a raw count of everything touching it. E.g. 3 transits spread across a shift with real gaps between them (never more than 1 active at once) need only 1 person per category, not 3. Default ratio of 1 means "1 concurrent movement needs 1 person of that category."
        </div>
        <div className="fg2">
          <div className="fg"><label className="fl">Concurrent Movements per B1</label><input className="fi" type="number" min="1" value={config.movementsPerB1Staff} onChange={e => setConfig(c => ({ ...c, movementsPerB1Staff: e.target.value }))} /></div>
          <div className="fg"><label className="fl">Concurrent Movements per CM</label><input className="fi" type="number" min="1" value={config.movementsPerCMStaff} onChange={e => setConfig(c => ({ ...c, movementsPerCMStaff: e.target.value }))} /></div>
          <div className="fg"><label className="fl">Concurrent Movements per NCS</label><input className="fi" type="number" min="1" value={config.movementsPerNCSStaff} onChange={e => setConfig(c => ({ ...c, movementsPerNCSStaff: e.target.value }))} /></div>
        </div>
        <div style={{ fontSize: 10, color: "var(--text-dim)", margin: "10px 0 6px" }}>
          Standing per-shift reserve for unplanned/ad-hoc work DURING a shift (e.g. "give every shift 1 extra NCS") — separate from the Unplanned Task Master's monthly frequency-based planning above. Defaults to 0 until set.
        </div>
        <div className="fg2">
          {["B1", "B2", "CM", "NCS"].map(cat => (
            <div className="fg" key={cat}><label className="fl">{cat}</label><input className="fi" type="number" min="0" value={config[`buffer${cat}`]} onChange={e => setConfig(c => ({ ...c, [`buffer${cat}`]: e.target.value }))} /></div>
          ))}
        </div>
        <button className="btn btn-primary btn-sm" style={{ marginTop: 8 }} onClick={saveConfig} disabled={busy}>💾 Save Config</button>
      </div>

      {hasIncomplete && (
        <div className="ab red">
          ⚠ Task master configuration looks incomplete — these will currently contribute ZERO to any workload calculation:
          <br />• Zero frequency configured: {[...incompletePlanned.map(t => `"${t.name}" (Planned)`), ...incompleteUnplanned.map(t => `"${t.name}" (Unplanned)`)].join(", ")}
        </div>
      )}

      <div className="card">
        <div className="card-title">🔒 Mandatory Minimum Coverage</div>
        <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 8 }}>A non-negotiable floor — separate from workload-driven advisory sizing. Unmet mandatory coverage is reported as a critical violation.</div>
        <table className="rt" style={{ width: "100%" }}>
          <thead><tr><th style={{ textAlign: "left", paddingLeft: 9 }}>Category</th><th>Morning</th><th>Afternoon</th><th>Night</th></tr></thead>
          <tbody>
            {CATEGORIES.map(cat => (
              <tr key={cat}>
                <td style={{ textAlign: "left", paddingLeft: 9 }}><span className={`cat-tag cat-${cat}`}>{cat}</span></td>
                {["M", "A", "N"].map(sh => {
                  const row = mandatory.find(m => m.category === cat && m.shift === sh);
                  return (
                    <td key={sh} style={{ textAlign: "center" }}>
                      <input type="checkbox" checked={row.enabled} disabled={busy}
                        onChange={e => saveMandatory({ ...row, enabled: e.target.checked })} />
                      <input className="fi" type="number" min="1" style={{ width: 44, marginLeft: 4, display: "inline-block", fontSize: 10 }} value={row.minCount} disabled={busy || !row.enabled}
                        onChange={e => setMandatory(list => list.map(m => (m === row ? { ...m, minCount: e.target.value } : m)))}
                        onBlur={e => saveMandatory({ ...row, minCount: e.target.value })} />
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="card">
        <div className="card-title">🔧 Planned Maintenance Task Master</div>
        {flightDerived?.imported && (
          <div className="wl-scroll" style={{ marginBottom: 10 }}>
            <table className="rt" style={{ width: "100%" }}>
              <thead><tr><th style={{ textAlign: "left", paddingLeft: 9 }}>Source</th><th>Occurrences (this month)</th><th>Classification Rule</th><th>Manpower Conversion</th></tr></thead>
              <tbody>
                <tr>
                  <td style={{ textAlign: "left", paddingLeft: 9 }}>✈ Transit (auto, from Flight Schedule)</td>
                  <td style={{ textAlign: "center" }}>{flightDerived.transitOccurrences}</td>
                  <td style={{ fontSize: 9, color: "var(--text-dim)" }}>Ground time ≤ {flightDerived.transitVsPdcThresholdMinutes} min (quick turn)</td>
                  <td style={{ fontSize: 9, color: "var(--text-dim)" }}>B1: 1-per-{flightDerived.movementsPerB1Staff} · CM: 1-per-{flightDerived.movementsPerCMStaff} · NCS: 1-per-{flightDerived.movementsPerNCSStaff} (peak concurrency)</td>
                </tr>
                <tr>
                  <td style={{ textAlign: "left", paddingLeft: 9 }}>✈ PDC (auto, from Flight Schedule)</td>
                  <td style={{ textAlign: "center" }}>{flightDerived.pdcOccurrences}</td>
                  <td style={{ fontSize: 9, color: "var(--text-dim)" }}>Ground time &gt; {flightDerived.transitVsPdcThresholdMinutes} min (needs a full check)</td>
                  <td style={{ fontSize: 9, color: "var(--text-dim)" }}>B1: 1-per-{flightDerived.movementsPerB1Staff} · CM: 1-per-{flightDerived.movementsPerCMStaff} · NCS: 1-per-{flightDerived.movementsPerNCSStaff} (peak concurrency)</td>
                </tr>
              </tbody>
            </table>
            <div style={{ fontSize: 9, color: "var(--text-dim)", marginTop: 4 }}>Mutually exclusive — each turn is classified as ONE or the other by its actual ground time, never counted as both. Threshold and durations are set above (Standard Durations card).</div>
          </div>
        )}
        <div className="wl-scroll">
          <div style={{ display: "grid", gridTemplateColumns: "1.4fr 70px 90px 70px 40px 40px 40px 40px 90px 28px", gap: 4, marginBottom: 4, fontSize: 9, color: "var(--text-dim)", fontWeight: 700 }}>
            <span>Task</span><span>Freq</span><span>Unit</span><span>Duration (min)</span><span>B1</span><span>B2</span><span>CM</span><span>NCS</span><span>Preferred Shift</span><span></span>
          </div>
          {plannedTasks.map(t => (
              <div key={rowKey(t)} style={{ display: "grid", gridTemplateColumns: "1.4fr 70px 90px 70px 40px 40px 40px 40px 90px 28px", gap: 4, marginBottom: 5, alignItems: "center" }}>
                <input className="fi" value={t.name} style={{ fontSize: 9 }} onChange={e => setPlannedTasks(l => l.map(x => (rowKey(x) === rowKey(t) ? { ...x, name: e.target.value } : x)))} onBlur={() => savePlannedTask(plannedTasks.find(x => rowKey(x) === rowKey(t)))} disabled={busy} />
                <input className="fi" type="number" min="0" title="Frequency" value={t.frequency} style={{ fontSize: 9 }} onChange={e => setPlannedTasks(l => l.map(x => (rowKey(x) === rowKey(t) ? { ...x, frequency: e.target.value } : x)))} onBlur={() => savePlannedTask(plannedTasks.find(x => rowKey(x) === rowKey(t)))} disabled={busy} />
                <select className="fi" value={t.frequencyUnit} style={{ fontSize: 9 }} onChange={e => { setPlannedTasks(l => l.map(x => (rowKey(x) === rowKey(t) ? { ...x, frequencyUnit: e.target.value } : x))); savePlannedTask({ ...t, frequencyUnit: e.target.value }); }} disabled={busy}>
                  <option value="per_month">/month</option><option value="per_week">/week</option><option value="per_operating_day">/op-day</option>
                </select>
                <input className="fi" type="number" min="0" title="Avg duration (min)" value={t.avgDurationMin} style={{ fontSize: 9 }} onChange={e => setPlannedTasks(l => l.map(x => (rowKey(x) === rowKey(t) ? { ...x, avgDurationMin: e.target.value } : x)))} onBlur={() => savePlannedTask(plannedTasks.find(x => rowKey(x) === rowKey(t)))} disabled={busy} />
                {["reqB1", "reqB2", "reqCM", "reqNCS"].map(f => (
                  <input key={f} className="fi" type="number" min="0" title={f} value={t[f]} style={{ fontSize: 9, textAlign: "center" }} onChange={e => setPlannedTasks(l => l.map(x => (rowKey(x) === rowKey(t) ? { ...x, [f]: e.target.value } : x)))} onBlur={() => savePlannedTask(plannedTasks.find(x => rowKey(x) === rowKey(t)))} disabled={busy} />
                ))}
                <select className="fi" value={t.preferredShift || "Any"} style={{ fontSize: 9 }} onChange={e => { setPlannedTasks(l => l.map(x => (rowKey(x) === rowKey(t) ? { ...x, preferredShift: e.target.value } : x))); savePlannedTask({ ...t, preferredShift: e.target.value }); }} disabled={busy}>
                  {PREFERRED_SHIFT_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
                <button className="wl-del" onClick={() => removePlannedTask(t)} disabled={busy}>✕</button>
              </div>
            ))}
          </div>
          <button className="btn btn-ghost btn-sm" onClick={addPlannedTask} disabled={busy}>＋ Add Planned Task</button>
        </div>

        <div className="card">
          <div className="card-title">⚠ Unplanned Maintenance Task Master</div>
          <div className="wl-scroll">
            <div style={{ display: "grid", gridTemplateColumns: "1.4fr 90px 90px 40px 40px 40px 40px 90px 28px", gap: 4, marginBottom: 4, fontSize: 9, color: "var(--text-dim)", fontWeight: 700 }}>
              <span>Task</span><span>Freq/Month</span><span>Duration (min)</span><span>B1</span><span>B2</span><span>CM</span><span>NCS</span><span>Preferred Shift</span><span></span>
            </div>
            {unplannedTasks.map(t => (
              <div key={rowKey(t)} style={{ display: "grid", gridTemplateColumns: "1.4fr 90px 90px 40px 40px 40px 40px 90px 28px", gap: 4, marginBottom: 5, alignItems: "center" }}>
                <input className="fi" value={t.name} style={{ fontSize: 9 }} onChange={e => setUnplannedTasks(l => l.map(x => (rowKey(x) === rowKey(t) ? { ...x, name: e.target.value } : x)))} onBlur={() => saveUnplannedTask(unplannedTasks.find(x => rowKey(x) === rowKey(t)))} disabled={busy} />
                <input className="fi" type="number" min="0" title="Avg freq/month" value={t.avgFreqPerMonth} style={{ fontSize: 9 }} onChange={e => setUnplannedTasks(l => l.map(x => (rowKey(x) === rowKey(t) ? { ...x, avgFreqPerMonth: e.target.value } : x)))} onBlur={() => saveUnplannedTask(unplannedTasks.find(x => rowKey(x) === rowKey(t)))} disabled={busy} />
                <input className="fi" type="number" min="0" title="Avg duration (min)" value={t.avgDurationMin} style={{ fontSize: 9 }} onChange={e => setUnplannedTasks(l => l.map(x => (rowKey(x) === rowKey(t) ? { ...x, avgDurationMin: e.target.value } : x)))} onBlur={() => saveUnplannedTask(unplannedTasks.find(x => rowKey(x) === rowKey(t)))} disabled={busy} />
                {["reqB1", "reqB2", "reqCM", "reqNCS"].map(f => (
                  <input key={f} className="fi" type="number" min="0" title={f} value={t[f]} style={{ fontSize: 9, textAlign: "center" }} onChange={e => setUnplannedTasks(l => l.map(x => (rowKey(x) === rowKey(t) ? { ...x, [f]: e.target.value } : x)))} onBlur={() => saveUnplannedTask(unplannedTasks.find(x => rowKey(x) === rowKey(t)))} disabled={busy} />
                ))}
                <select className="fi" value={t.preferredShift || "Any"} style={{ fontSize: 9 }} onChange={e => { setUnplannedTasks(l => l.map(x => (rowKey(x) === rowKey(t) ? { ...x, preferredShift: e.target.value } : x))); saveUnplannedTask({ ...t, preferredShift: e.target.value }); }} disabled={busy}>
                  {PREFERRED_SHIFT_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
                <button className="wl-del" onClick={() => removeUnplannedTask(t)} disabled={busy}>✕</button>
              </div>
            ))}
          </div>
          <button className="btn btn-ghost btn-sm" onClick={addUnplannedTask} disabled={busy}>＋ Add Unplanned Task</button>
        </div>

        <div className="card">
          <div className="card-title">➕ Manual Additional Demand</div>
          <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 10 }}>
            Planner-added demand, by category — shown separately from automatic calculations and never overwrites them, but IS added on top when generating that specific date's shift (the time window determines which shift — Morning/Afternoon/Night — it applies to).
          </div>
          <div className="fg" style={{ marginBottom: 8, maxWidth: 200 }}><label className="fl">Month</label><input className="fi" type="month" value={monthKey} onChange={e => setMonthKey(e.target.value)} /></div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 70px 70px 40px 40px 40px 40px 1fr auto", gap: 4, marginBottom: 4, fontSize: 9, color: "var(--text-dim)", fontWeight: 700 }}>
            <span>Date</span><span>From</span><span>To</span><span>B1</span><span>B2</span><span>CM</span><span>NCS</span><span>Remarks</span><span></span>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 70px 70px 40px 40px 40px 40px 1fr auto", gap: 4, marginBottom: 6, alignItems: "center" }}>
            <input className="fi" type="date" style={{ fontSize: 9 }} value={demandForm.date} onChange={e => setDemandForm(f => ({ ...f, date: e.target.value }))} />
            <input className="fi" type="time" style={{ fontSize: 9 }} value={demandForm.timeStart} onChange={e => setDemandForm(f => ({ ...f, timeStart: e.target.value }))} />
            <input className="fi" type="time" style={{ fontSize: 9 }} value={demandForm.timeEnd} onChange={e => setDemandForm(f => ({ ...f, timeEnd: e.target.value }))} />
            {["reqB1", "reqB2", "reqCM", "reqNCS"].map(f => (
              <input key={f} className="fi" type="number" min="0" title={f} style={{ fontSize: 9, textAlign: "center" }} value={demandForm[f]} onChange={e => setDemandForm(v => ({ ...v, [f]: e.target.value }))} />
            ))}
            <input className="fi" placeholder="Remarks" style={{ fontSize: 9 }} value={demandForm.remarks} onChange={e => setDemandForm(f => ({ ...f, remarks: e.target.value }))} />
            <button className="btn btn-primary btn-sm" onClick={addManualDemand} disabled={busy}>＋ Add</button>
          </div>
          <div className="wl-scroll" style={{ marginTop: 8 }}>
            {(manualDemand || []).map(m => (
              <div key={m.id} style={{ display: "flex", justifyContent: "space-between", fontSize: 10, padding: "4px 0", borderBottom: "1px solid var(--border)" }}>
                <span>{m.date?.slice(0, 10)} {m.timeStart || ""}{m.timeEnd ? `–${m.timeEnd}` : ""} — B1:{m.reqB1} B2:{m.reqB2} CM:{m.reqCM} NCS:{m.reqNCS} {m.remarks && `(${m.remarks})`}</span>
                <button className="wl-del" onClick={() => removeManualDemand(m.id)} disabled={busy}>✕</button>
              </div>
            ))}
            {(!manualDemand || manualDemand.length === 0) && <div style={{ fontSize: 10, color: "var(--text-dim)" }}>No manual additions yet.</div>}
          </div>
        </div>
    </div>
  );
}

// ═══ TAB: RULE BUILDER ════════════════════════════════════════════════════════
const HARD_CONDITION_TYPES = [
  "max_consecutive_nights", "rest_after_night", "min_rest_hours", "forced_off_after_nights",
  "max_weekly_hours", "max_monthly_hours", "night_only", "no_night",
];
const SOFT_CONDITION_TYPES = ["balance_total_hours", "balance_night_duties"];

// Which of the two generic number fields (limitValue/offDays) each
// condition type's own checker in ruleEngine.js actually reads — night_only/
// no_night/rest_after_night read neither, both balance_* soft-rule scorers
// read neither, forced_off_after_nights is the only one that reads both,
// and everything else reads just limitValue. The Rule Builder grid used to
// show both inputs live/editable regardless of conditionType, which read as
// "these need a value" even for a rule type that silently ignores whatever
// was typed in them — confirmed directly with the user, who'd set 2/0 on a
// night_only row expecting them to mean something. Greying out (not
// clearing — a value typed for a previously-selected condition type stays
// intact if they switch back) whichever field the current conditionType
// doesn't use makes that "not applicable" status visible instead of silent.
const RULE_FIELD_USAGE = {
  max_consecutive_nights: { limit: true, offDays: false },
  rest_after_night: { limit: false, offDays: false },
  min_rest_hours: { limit: true, offDays: false },
  forced_off_after_nights: { limit: true, offDays: true },
  max_weekly_hours: { limit: true, offDays: false },
  max_monthly_hours: { limit: true, offDays: false },
  night_only: { limit: false, offDays: false },
  no_night: { limit: false, offDays: false },
  balance_total_hours: { limit: false, offDays: false },
  balance_night_duties: { limit: false, offDays: false },
};

function RuleBuilderTab({ stationId }) {
  const [groups, setGroups] = useState(null);
  const [rules, setRules] = useState(null);
  const [staff, setStaff] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [newGroupName, setNewGroupName] = useState("");

  const load = useCallback(() => {
    if (!stationId) return;
    ruleBuilderApi.listStaffGroups(stationId).then(setGroups).catch(err => setError(err.message));
    ruleBuilderApi.listRules(stationId).then(setRules).catch(err => setError(err.message));
  }, [stationId]);
  useEffect(load, [load]);
  useEffect(() => {
    if (!stationId) return;
    staffApi.listStaff({ stationId, pageSize: 500 }).then(r => setStaff(r.items || r)).catch(() => {});
  }, [stationId]);

  async function addGroup() {
    if (!newGroupName.trim()) return;
    setBusy(true); setError("");
    try { await ruleBuilderApi.upsertStaffGroup({ stationId, name: newGroupName.trim(), memberUserIds: [] }); setNewGroupName(""); load(); } catch (err) { setError(err.message); } finally { setBusy(false); }
  }
  async function toggleMember(group, userId) {
    const memberUserIds = group.members.some(m => m.userId === userId) ? group.members.filter(m => m.userId !== userId).map(m => m.userId) : [...group.members.map(m => m.userId), userId];
    setBusy(true); setError("");
    try { await ruleBuilderApi.upsertStaffGroup({ id: group.id, stationId, name: group.name, memberUserIds }); load(); } catch (err) { setError(err.message); } finally { setBusy(false); }
  }
  async function removeGroup(id) {
    setBusy(true); setError("");
    try { await ruleBuilderApi.deleteStaffGroup(id); load(); } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  async function saveRule(r) {
    setBusy(true); setError("");
    try {
      await ruleBuilderApi.upsertRule({
        id: r.id, stationId, name: r.name, appliesToType: r.appliesToType, appliesToValue: r.appliesToValue || null,
        conditionType: r.conditionType, limitValue: r.limitValue === "" ? null : Number(r.limitValue),
        offDays: r.offDays === "" ? null : Number(r.offDays), priority: r.priority, type: r.type, enabled: r.enabled,
      });
      load();
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }
  async function addRule(type) {
    setBusy(true); setError("");
    try {
      await ruleBuilderApi.upsertRule({
        stationId, name: type === "hard" ? "New Hard Rule" : "New Soft Rule", appliesToType: "all",
        conditionType: type === "hard" ? "max_consecutive_nights" : "balance_total_hours",
        limitValue: type === "hard" ? 2 : null, priority: "Medium", type, enabled: true,
      });
      load();
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }
  async function removeRule(id) {
    setBusy(true); setError("");
    try { await ruleBuilderApi.deleteRule(id); load(); } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  if (!groups || !rules) return <div className="card">Loading…</div>;

  return (
    <>
      <HowToUseTab>
        A Hard Rule is enforced proactively during generation (night_only/no_night are applied inline; the rest are checked after and reported as violations); a Soft Rule is scored only, never blocks generation. "Applies To" genuinely scopes who the rule affects — a rule set to Category or Group only touches that subset of staff, never the whole roster.
      </HowToUseTab>
      <div className="two-col">
      <div>
        <div className="card">
          <div className="card-title">👥 Staff Groups</div>
          {error && <div className="ab red">{error}</div>}
          <div className="fg2" style={{ marginBottom: 8 }}>
            <input className="fi" placeholder="New group name" value={newGroupName} onChange={e => setNewGroupName(e.target.value)} />
            <button className="btn btn-ghost btn-sm" onClick={addGroup} disabled={busy}>＋ Add Group</button>
          </div>
          {groups.map(g => (
            <div key={g.id} style={{ marginBottom: 10, borderBottom: "1px solid var(--border)", paddingBottom: 8 }}>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, fontWeight: 700, marginBottom: 4 }}>
                <span>{g.name} ({g.members.length})</span>
                <button className="wl-del" onClick={() => removeGroup(g.id)} disabled={busy}>✕</button>
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 4, maxHeight: 100, overflowY: "auto" }}>
                {staff.map(s => (
                  <label key={s.id} style={{ fontSize: 9, display: "flex", alignItems: "center", gap: 3 }}>
                    <input type="checkbox" checked={g.members.some(m => m.userId === s.id)} onChange={() => toggleMember(g, s.id)} disabled={busy} />
                    {s.fullName}
                  </label>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
      <div>
        <div className="card">
          <div className="card-title">🔒 Hard Rules (enforced during generation)</div>
          {rules.filter(r => r.type === "hard").map(r => (
            <RuleRow key={r.id} rule={r} groups={groups} conditionTypes={HARD_CONDITION_TYPES} onSave={saveRule} onDelete={removeRule} busy={busy} setRules={setRules} rules={rules} />
          ))}
          <button className="btn btn-ghost btn-sm" onClick={() => addRule("hard")} disabled={busy}>＋ Add Hard Rule</button>
        </div>
        <div className="card">
          <div className="card-title">⚖ Soft Rules (scored only)</div>
          {rules.filter(r => r.type === "soft").map(r => (
            <RuleRow key={r.id} rule={r} groups={groups} conditionTypes={SOFT_CONDITION_TYPES} onSave={saveRule} onDelete={removeRule} busy={busy} setRules={setRules} rules={rules} />
          ))}
          <button className="btn btn-ghost btn-sm" onClick={() => addRule("soft")} disabled={busy}>＋ Add Soft Rule</button>
        </div>
      </div>
      </div>
    </>
  );
}

function RuleRow({ rule: r, groups, conditionTypes, onSave, onDelete, busy, setRules, rules }) {
  function update(field, value) { setRules(list => list.map(x => (x.id === r.id ? { ...x, [field]: value } : x))); }
  const fieldUsage = RULE_FIELD_USAGE[r.conditionType] || { limit: true, offDays: true };
  return (
    <div style={{ display: "grid", gridTemplateColumns: "1.2fr 90px 90px 130px 50px 50px 80px 40px 28px", gap: 4, marginBottom: 5, alignItems: "center" }}>
      <input className="fi" value={r.name} style={{ fontSize: 9 }} onChange={e => update("name", e.target.value)} onBlur={() => onSave(rules.find(x => x.id === r.id))} disabled={busy} />
      <select className="fi" value={r.appliesToType} style={{ fontSize: 9 }} onChange={e => { update("appliesToType", e.target.value); onSave({ ...r, appliesToType: e.target.value }); }} disabled={busy}>
        <option value="all">All Staff</option><option value="category">Category</option><option value="group">Group</option><option value="staff">Staff</option>
      </select>
      {r.appliesToType === "category" ? (
        <select className="fi" value={r.appliesToValue || ""} style={{ fontSize: 9 }} onChange={e => { update("appliesToValue", e.target.value); onSave({ ...r, appliesToValue: e.target.value }); }} disabled={busy}>
          {CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
        </select>
      ) : r.appliesToType === "group" ? (
        <select className="fi" value={r.appliesToValue || ""} style={{ fontSize: 9 }} onChange={e => { update("appliesToValue", e.target.value); onSave({ ...r, appliesToValue: e.target.value }); }} disabled={busy}>
          <option value="">—</option>{groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
        </select>
      ) : <span style={{ fontSize: 9, color: "var(--text-dim)" }}>{r.appliesToType === "staff" ? r.appliesToValue : "—"}</span>}
      <select className="fi" value={r.conditionType} style={{ fontSize: 9 }} onChange={e => { update("conditionType", e.target.value); onSave({ ...r, conditionType: e.target.value }); }} disabled={busy}>
        {conditionTypes.map(c => <option key={c} value={c}>{c}</option>)}
      </select>
      <input
        className="fi" type="number" placeholder={fieldUsage.limit ? "limit" : "not used"} title={fieldUsage.limit ? "limitValue" : `"${r.conditionType}" doesn't use this field — it's ignored`}
        style={{ fontSize: 9, opacity: fieldUsage.limit ? 1 : .45 }} value={r.limitValue ?? ""}
        onChange={e => update("limitValue", e.target.value)} onBlur={() => onSave(rules.find(x => x.id === r.id))} disabled={busy || !fieldUsage.limit}
      />
      <input
        className="fi" type="number" placeholder={fieldUsage.offDays ? "offDays" : "not used"} title={fieldUsage.offDays ? "offDays" : `"${r.conditionType}" doesn't use this field — it's ignored`}
        style={{ fontSize: 9, opacity: fieldUsage.offDays ? 1 : .45 }} value={r.offDays ?? ""}
        onChange={e => update("offDays", e.target.value)} onBlur={() => onSave(rules.find(x => x.id === r.id))} disabled={busy || !fieldUsage.offDays}
      />
      <select className="fi" value={r.priority} style={{ fontSize: 9 }} onChange={e => { update("priority", e.target.value); onSave({ ...r, priority: e.target.value }); }} disabled={busy}>
        <option>High</option><option>Medium</option><option>Low</option>
      </select>
      <label style={{ fontSize: 9 }}><input type="checkbox" checked={r.enabled} onChange={e => { update("enabled", e.target.checked); onSave({ ...r, enabled: e.target.checked }); }} disabled={busy} /></label>
      <button className="wl-del" onClick={() => onDelete(r.id)} disabled={busy}>✕</button>
    </div>
  );
}

// ═══ TAB: DAILY OPERATIONAL ADJUSTMENT ════════════════════════════════════════
function DailyOpsTab({ stationId }) {
  const [monthKey, setMonthKey] = useState(new Date().toISOString().slice(0, 7));
  const [entries, setEntries] = useState(null);
  const [comparison, setComparison] = useState(null);
  const [form, setForm] = useState({ date: "", description: "", reqB1: 0, reqB2: 0, reqCM: 0, reqNCS: 0 });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(() => {
    if (!stationId) return;
    dailyOpsApi.listAdjustments(stationId, monthKey).then(setEntries).catch(err => setError(err.message));
    dailyOpsApi.getComparison(stationId, monthKey).then(setComparison).catch(err => setError(err.message));
  }, [stationId, monthKey]);
  useEffect(load, [load]);

  async function add() {
    if (!form.date || !form.description.trim()) { setError("Date and description are required"); return; }
    setBusy(true); setError("");
    try {
      await dailyOpsApi.createAdjustment({ stationId, ...form, reqB1: Number(form.reqB1) || 0, reqB2: Number(form.reqB2) || 0, reqCM: Number(form.reqCM) || 0, reqNCS: Number(form.reqNCS) || 0 });
      setForm({ date: "", description: "", reqB1: 0, reqB2: 0, reqCM: 0, reqNCS: 0 });
      load();
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }
  async function remove(id) {
    setBusy(true); setError("");
    try { await dailyOpsApi.deleteAdjustment(id); load(); } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  const STATUS_COLOR = { green: "var(--green)", amber: "var(--amber)", red: "var(--red)" };
  const STATUS_ICON = { green: "✅", amber: "⚠", red: "🛑" };

  return (
    <>
      <HowToUseTab>
        Log real-world changes here as they become known (a sick call, an unplanned AOG check) to compare against what's already rostered — this is read-only against the published roster: it flags shortfalls, it never edits or regenerates a shift on its own.
      </HowToUseTab>
      <div className="two-col">
      <div>
        <div className="card">
          <div className="card-title">📅 Log Daily Operational Adjustment</div>
          <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 10 }}>
            Records near-term operational reality as it becomes known — this NEVER auto-changes the published roster, it only informs the comparison view.
          </div>
          {error && <div className="ab red">{error}</div>}
          <div className="fg2" style={{ marginBottom: 8 }}>
            <div className="fg"><label className="fl">Date</label><input className="fi" type="date" value={form.date} onChange={e => setForm(f => ({ ...f, date: e.target.value }))} /></div>
            <div className="fg"><label className="fl">Description</label><input className="fi" value={form.description} onChange={e => setForm(f => ({ ...f, description: e.target.value }))} /></div>
          </div>
          <div className="fg2" style={{ marginBottom: 8 }}>
            {["reqB1", "reqB2", "reqCM", "reqNCS"].map(f => (
              <div className="fg" key={f}><label className="fl">{f.replace("req", "")}</label><input className="fi" type="number" min="0" value={form[f]} onChange={e => setForm(v => ({ ...v, [f]: e.target.value }))} /></div>
            ))}
          </div>
          <button className="btn btn-primary btn-sm" onClick={add} disabled={busy}>＋ Log Adjustment</button>
        </div>
        <div className="card">
          <div className="card-title">📋 Entries — {monthKey}</div>
          <div className="fg" style={{ marginBottom: 8 }}><label className="fl">Month</label><input className="fi" type="month" value={monthKey} onChange={e => setMonthKey(e.target.value)} /></div>
          <div className="wl-scroll">
            {(entries || []).map(e => (
              <div key={e.id} style={{ display: "flex", justifyContent: "space-between", fontSize: 10, padding: "4px 0", borderBottom: "1px solid var(--border)" }}>
                <span>{e.date?.slice(0, 10)} — {e.description} (B1:{e.reqB1} B2:{e.reqB2} CM:{e.reqCM} NCS:{e.reqNCS})</span>
                <button className="wl-del" onClick={() => remove(e.id)} disabled={busy}>✕</button>
              </div>
            ))}
            {(!entries || entries.length === 0) && <div style={{ fontSize: 10, color: "var(--text-dim)" }}>No entries this month.</div>}
          </div>
        </div>
      </div>
      <div>
        <div className="card">
          <div className="card-title">🚦 Comparison vs Rostered Coverage</div>
          {!comparison || comparison.length === 0 ? (
            <div style={{ fontSize: 10, color: "var(--text-dim)" }}>No entries to compare this month.</div>
          ) : comparison.map(c => (
            <div key={c.id} style={{ marginBottom: 10, borderLeft: `3px solid ${STATUS_COLOR[c.overallStatus]}`, paddingLeft: 8 }}>
              <div style={{ fontSize: 11, fontWeight: 700 }}>{STATUS_ICON[c.overallStatus]} {c.date?.slice(0, 10)} — {c.description}</div>
              <div style={{ display: "flex", gap: 10, fontSize: 9, marginTop: 3 }}>
                {c.byCategory.map(bc => (
                  <span key={bc.category} style={{ color: STATUS_COLOR[bc.status] }}>{bc.category}: {bc.rostered}/{bc.required}</span>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
      </div>
    </>
  );
}

// ═══ TAB 6: GENERATE ══════════════════════════════════════════════════════════
// Actual missing headcount, not just a count of (day, shift, category)
// combinations — a shift short by 3 people and one short by 1 used to look
// identical ("1 gap" either way). Falls back to counting 1 per entry for any
// older response shape that doesn't carry `shortfall` yet.
function sumShortfall(gaps) {
  return (gaps || []).reduce((sum, g) => sum + (g.shortfall ?? 1), 0);
}

// How many flexi exigency fills were pulled to close a MANDATORY (not
// advisory) shortfall — those happen automatically, unlike advisory ones
// which only fire under "Patterns + Automatic", so worth calling out
// separately rather than one undifferentiated count.
function countMandatoryFlexi(flexiAssignments) {
  return (flexiAssignments || []).filter(f => f.mandatory).length;
}

const MANHOURS_CATEGORIES = ["B1", "B2", "CM", "NCS"];

// Shared by the Generate preview and the post-Apply confirmation — both
// return the same { expected, available } man-hours shape off the
// generateRoster response, always freshly computed server-side so a later
// manual edit + republish is reflected without any client-side caching.
function ManhoursCard({ manhours, title }) {
  if (!manhours) return null;
  const { expected, available } = manhours;
  const pct = expected.total > 0 ? Math.round((available.total / expected.total) * 100) : null;
  return (
    <div className="card">
      <div className="card-title">⏱ {title}</div>
      <div style={{ fontSize: 11, marginBottom: 6 }}>
        Available: <strong>{available.total.toFixed(1)}h</strong> · Expected: <strong>{expected.total.toFixed(1)}h</strong>
        {pct !== null && <> · <strong style={{ color: pct < 100 ? "var(--amber)" : "var(--rp-green)" }}>{pct}%</strong> of expected demand</>}
      </div>
      <table style={{ width: "100%", fontSize: 10 }}>
        <thead><tr>
          <th style={{ textAlign: "left", padding: "3px 5px", background: "var(--navy-lite)" }}>Cat</th>
          <th style={{ padding: "3px 5px", background: "var(--navy-lite)" }}>Available</th>
          <th style={{ padding: "3px 5px", background: "var(--navy-lite)" }}>Expected</th>
          <th style={{ padding: "3px 5px", background: "var(--navy-lite)" }}>%</th>
        </tr></thead>
        <tbody>
          {MANHOURS_CATEGORIES.map(cat => {
            const a = available.byCategory[cat] ?? 0;
            const e = expected.byCategory[cat] ?? 0;
            const catPct = e > 0 ? Math.round((a / e) * 100) : null;
            return (
              <tr key={cat}>
                <td style={{ padding: "3px 5px", fontWeight: 700 }}>{cat}</td>
                <td style={{ textAlign: "center", padding: "3px 5px" }}>{a.toFixed(1)}h</td>
                <td style={{ textAlign: "center", padding: "3px 5px" }}>{e.toFixed(1)}h</td>
                <td style={{ textAlign: "center", padding: "3px 5px", color: catPct !== null && catPct < 100 ? "var(--amber)" : "var(--rp-green)" }}>{catPct === null ? "—" : `${catPct}%`}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function GenerateTab({ stationId }) {
  const navigate = useNavigate();
  const [monthKey, setMonthKey] = useState(new Date().toISOString().slice(0, 7));
  // "off": flat auto-distributed rotation only. "strict": follow Staff
  // Allocation patterns; coverage gaps are covered by same-day
  // redistribution alone (moving a staff member already on duty elsewhere
  // that day, above their shift's own mandatory floor) — nobody's OFF day is
  // ever touched. "hybrid": same patterns and same redistribution, plus a
  // genuine last-resort "flexi" exigency fallback — when redistribution
  // finds nobody, an UNLOCKED staff member's OFF day can be pulled to plug
  // the gap (a pattern-locked staff member's OFF day is still never
  // touched, even in hybrid mode).
  const [patternMode, setPatternMode] = useState("strict");
  const usePatterns = patternMode !== "off";
  const allowPatternOverride = patternMode === "hybrid";
  // EXPERIMENTAL: routes every category with an enabled Mandatory Minimum
  // Coverage rule through a CP-SAT solver that searches for an arrangement
  // closing every mandatory gap at once, instead of filling them one at a
  // time — see rosterGenerationService.js's generateOptimizedRoster for the
  // full scope. Every other category generates exactly as "Patterns +
  // Automatic" would; picking this mode never changes what the other three
  // modes do.
  const useOptimizer = patternMode === "optimized";
  const [applyLeave, setApplyLeave] = useState(true);
  const [continueFromPrevious, setContinueFromPrevious] = useState(true);
  const [aogBuffer, setAogBuffer] = useState(2);
  // Partial-month regeneration — both blank means "the whole month", same
  // as before this existed. Only meaningful when a roster already exists
  // for monthKey (the backend 400s otherwise with a clear message): a
  // mid-month duty/leave/deputation change can be pushed through without
  // touching already-published or hand-edited days outside this window.
  // Not yet supported by the experimental Optimized mode (see its own
  // option tile below) — cleared whenever that mode is selected.
  const [regenFromDate, setRegenFromDate] = useState("");
  const [regenToDate, setRegenToDate] = useState("");
  const regenOptions = useOptimizer ? {} : { fromDate: regenFromDate || undefined, toDate: regenToDate || undefined };
  const isWindowedRegen = !useOptimizer && !!(regenFromDate || regenToDate);
  const [plan, setPlan] = useState(null);
  const [preview, setPreview] = useState(null);
  const [applied, setApplied] = useState(null);
  const [busy, setBusy] = useState(false);
  const [analysisBusy, setAnalysisBusy] = useState(false);
  const [error, setError] = useState("");
  const [mandatory, setMandatory] = useState(null);

  useEffect(() => {
    if (!stationId) return;
    workloadConfigApi.listMandatoryCoverageRules(stationId).then(setMandatory).catch(() => {});
  }, [stationId]);

  async function saveMandatory(row) {
    setBusy(true);
    try {
      await workloadConfigApi.upsertMandatoryCoverageRule({ stationId, category: row.category, shift: row.shift, enabled: row.enabled, minCount: Number(row.minCount) || 1 });
      workloadConfigApi.listMandatoryCoverageRules(stationId).then(setMandatory);
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  // Runs the same underlying preview computation as Calculate & Generate,
  // but independently — a planner can review the Explainable Workload
  // Analysis / Real Requirement panels before touching Mandatory Coverage
  // or committing to an actual generation run.
  async function runWorkloadAnalysis() {
    setAnalysisBusy(true);
    setError("");
    try {
      const previewResult = await rosterApi.generateRoster(stationId, monthKey, { preview: true, continueFromPrevious, usePatterns, allowPatternOverride, useOptimizer, applyLeave, aogBuffer, ...regenOptions });
      setPreview(previewResult);
    } catch (err) { setError(err.message); } finally { setAnalysisBusy(false); }
  }

  async function calculate() {
    setBusy(true);
    setError("");
    setApplied(null);
    try {
      const [planResult, previewResult] = await Promise.all([
        planningApi.getManpowerPlan(stationId, monthKey, aogBuffer),
        rosterApi.generateRoster(stationId, monthKey, { preview: true, continueFromPrevious, usePatterns, allowPatternOverride, useOptimizer, applyLeave, aogBuffer, ...regenOptions }),
      ]);
      setPlan(planResult);
      setPreview(previewResult);
    } catch (err) { setError(err.message); setPlan(null); setPreview(null); } finally { setBusy(false); }
  }

  async function apply() {
    if (preview?.existingRosterExists) {
      const msg = isWindowedRegen
        ? `A roster already exists for ${monthKey}.\n\nApplying now will REPLACE only ${regenFromDate || "day 1"} → ${regenToDate || "month-end"} with this newly generated plan — every day outside that window is left exactly as it is. This cannot be undone.\n\nContinue?`
        : `A roster already exists for ${monthKey} (may include manual edits).\n\nApplying now will REPLACE it with this newly generated roster. This cannot be undone.\n\nContinue?`;
      if (!confirm(msg)) return;
    }
    setBusy(true);
    setError("");
    try {
      const result = await rosterApi.generateRoster(stationId, monthKey, { continueFromPrevious, usePatterns, allowPatternOverride, useOptimizer, applyLeave, aogBuffer, ...regenOptions });
      setApplied(result);
      // The button itself promises "Apply → Open Shift Roster" — this is
      // that promise kept: land on the exact month just generated (Shift
      // Roster reads ?month= from the URL) instead of requiring a separate
      // manual click to the sidebar afterward.
      navigate(`/roster?month=${monthKey}`);
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  function exportPlan() {
    if (!plan) return;
    const rows = [["Shift", "B1 Required", "B2 Required", "CM Required", "NCS Required", "AOG Buffer", "Total Needed"]];
    for (const sh of ["M", "A", "N"]) {
      rows.push([SHIFT_LABELS[sh], plan.peak[sh].b1, plan.peak[sh].b2, plan.peak[sh].cm, plan.peak[sh].ncs, plan.aogPerShift, plan.target[sh]]);
    }
    rows.push([]);
    rows.push(["Effective available", plan.effectiveStaff]);
    rows.push(["Peak daily need (all shifts)", plan.grandNeeded]);
    const csv = rows.map(r => r.map(v => { const s = String(v ?? ""); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(",")).join("\r\n");
    const blob = new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = `RosterPro_ManpowerPlan_${monthKey}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(url);
  }

  const a = preview?.analysis;

  return (
    <div>
      <HowToUseTab>
        Every number below is broken down into what produced it — flight/PDC demand, planned maintenance, and unplanned reserve — never a single opaque total. This isn't just a display: Planned/Unplanned Task Master workload (Layover, Weekly Check, Service Check, Wheel Change, Brake Change, etc.) is spread across the month and folded directly into Category Requirement and what Auto Generate actually rosters, alongside flight-schedule demand. The mandatory safety floor per shift is set separately in the Mandatory Minimum Coverage table below, not here. Requires a Flight Schedule import (see the Flight Schedule tab) for the target month.
      </HowToUseTab>

      <div className="card">
        <div className="card-title">📈 Explainable Workload Analysis</div>
        <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 10 }}>
          Every number below is broken down into what produced it — flight/PDC demand, planned maintenance, and unplanned reserve — never a single opaque total. The mandatory safety floor per shift is set separately in the Mandatory Minimum Coverage table below, not here. Requires a Flight Schedule import (see the Flight Schedule tab) for the target month.
        </div>
        <button className="btn btn-primary btn-sm" onClick={runWorkloadAnalysis} disabled={analysisBusy}>{analysisBusy ? "Analyzing…" : "▶ Run Workload Analysis"}</button>
      </div>

      {a && (
        <>
          {a.flightScheduleFallback?.used && (
            <div className="ab amber" style={{ marginBottom: 10 }}>
              ⚠ No flight schedule imported for {monthKey} — using {a.flightScheduleFallback.fromMonthKey}'s imported flight schedule as a fallback estimate (same days-of-week pattern, re-applied to this month's actual dates). Import this month's real flight schedule for an accurate figure.
            </div>
          )}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            <div className="card">
              <div className="card-title">✈ Flight Workload</div>
              <div style={{ fontSize: 11, display: "flex", flexDirection: "column", gap: 3 }}>
                <div>Operating Days <strong style={{ float: "right" }}>{a.flightWorkload.operatingDays} / {a.flightWorkload.daysInMonth}</strong></div>
                <div>Total Flight Movements <strong style={{ float: "right" }}>{a.flightWorkload.totalMovements}</strong></div>
                <div>Average Daily Flights <strong style={{ float: "right" }}>{a.flightWorkload.avgDailyMovements}</strong></div>
                <div>Transit Occurrences <strong style={{ float: "right" }}>{a.flightWorkload.transitOccurrences}</strong></div>
                <div>Average Daily Transit <strong style={{ float: "right" }}>{a.flightWorkload.avgDailyTransit}</strong></div>
                <div>Peak Simultaneous Transit <strong style={{ float: "right" }}>{a.flightWorkload.peakSimultaneousTransit}{a.flightWorkload.peakSimultaneousTransitDate ? ` (${a.flightWorkload.peakSimultaneousTransitDate})` : ""}</strong></div>
                <div>PDC Occurrences <strong style={{ float: "right" }}>{a.flightWorkload.pdcOccurrences}</strong></div>
                <div>Peak Departure Clash <strong style={{ float: "right" }}>{a.flightWorkload.peakDepartureClash}{a.flightWorkload.peakDepartureClashDate ? ` (${a.flightWorkload.peakDepartureClashDate})` : " (-)"}</strong></div>
                <div>Manual Additional Demand <span style={{ float: "right", fontSize: 9, color: "var(--text-dim)" }}>B1:+{a.flightWorkload.manualAdditionalDemand.B1} B2:+{a.flightWorkload.manualAdditionalDemand.B2} CM:+{a.flightWorkload.manualAdditionalDemand.CM} NCS:+{a.flightWorkload.manualAdditionalDemand.NCS}</span></div>
              </div>
            </div>
            <div className="card">
              <div className="card-title">⚡ Automatic Departure Clashes <span style={{ fontWeight: 400, textTransform: "none", letterSpacing: 0 }}>— days with 2+ overlapping departures</span></div>
              <div style={{ fontSize: 9, color: "var(--text-dim)", marginBottom: 4 }}>
                Every departure already gets its own certifying staff + NCS pair. This only lists days where 2 or more departures overlap within the configured clash window, which tops up staffing further for those specific days — it is not a minimum applied elsewhere.
              </div>
              {a.automaticClashes.clashDays.length === 0 ? (
                <div style={{ fontSize: 11, color: "var(--text-dim)" }}>No clashes detected.</div>
              ) : (
                <div style={{ fontSize: 10, display: "flex", flexDirection: "column", gap: 4, maxHeight: 160, overflowY: "auto" }}>
                  {a.automaticClashes.clashDays.map((c, i) => (
                    <div key={i}>{c.date} {c.timeWindowStart} — {c.simultaneousCount} simultaneous: {c.flights.join(", ")}</div>
                  ))}
                </div>
              )}
            </div>
            <div className="card">
              <div className="card-title">🔧 Planned Maintenance (Expected)</div>
              <div style={{ fontSize: 11 }}>Expected Manpower-Hours: <strong>{a.plannedMaintenance.expectedManpowerHours}h</strong></div>
              <div style={{ fontSize: 9, color: "var(--text-dim)", marginTop: 4 }}>
                B1 {a.plannedMaintenance.byCategory.B1.toFixed(1)}h · B2 {a.plannedMaintenance.byCategory.B2.toFixed(1)}h · CM {a.plannedMaintenance.byCategory.CM.toFixed(1)}h · NCS {a.plannedMaintenance.byCategory.NCS.toFixed(1)}h
              </div>
              <div style={{ fontSize: 9, color: "var(--text-dim)", marginTop: 4 }}>
                By shift (per each task's own Preferred Shift, not an even split): Morning {a.plannedMaintenance.byShift.M.toFixed(1)}h · Afternoon {a.plannedMaintenance.byShift.A.toFixed(1)}h · Night {a.plannedMaintenance.byShift.N.toFixed(1)}h
              </div>
              {a.plannedMaintenance.taskBreakdown?.length > 0 && (
                <div style={{ fontSize: 9, marginTop: 6, borderTop: "1px solid var(--border)", paddingTop: 4 }}>
                  {/* Which specific Task Master row is actually driving this
                      total — traces "why is this number what it is" back to
                      one row instead of leaving it as an opaque combined
                      figure a planner has no way to verify. */}
                  {[...a.plannedMaintenance.taskBreakdown].sort((x, y) => y.totalHours - x.totalHours).map((t, i) => (
                    <div key={i} style={{ display: "flex", justifyContent: "space-between", padding: "2px 0" }}>
                      <span>{t.name} ({t.occurrences}× {t.preferredShift})</span>
                      <strong>{t.totalHours}h <span style={{ fontWeight: 400, color: "var(--text-dim)" }}>(B1 {t.byCategory.B1} · B2 {t.byCategory.B2} · CM {t.byCategory.CM} · NCS {t.byCategory.NCS})</span></strong>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="card">
              <div className="card-title">⚠ Expected Unplanned Workload</div>
              <div style={{ fontSize: 11 }}>From Tasks/Allowance: <strong>{a.unplannedWorkload.fromTasksOrAllowance}h</strong> + Buffer ({a.unplannedWorkload.bufferPct}%): <strong>{a.unplannedWorkload.bufferHours}h</strong></div>
              <div style={{ fontSize: 11, marginTop: 4 }}>Total: <strong>{a.unplannedWorkload.totalHours}h</strong> — planning estimate, not a confirmed maintenance event</div>
              {a.unplannedWorkload.taskBreakdown?.length > 0 && (
                <div style={{ fontSize: 9, marginTop: 6, borderTop: "1px solid var(--border)", paddingTop: 4 }}>
                  {[...a.unplannedWorkload.taskBreakdown].sort((x, y) => y.totalHours - x.totalHours).map((t, i) => (
                    <div key={i} style={{ display: "flex", justifyContent: "space-between", padding: "2px 0" }}>
                      <span>{t.name} ({t.occurrences}× {t.preferredShift})</span>
                      <strong>{t.totalHours}h <span style={{ fontWeight: 400, color: "var(--text-dim)" }}>(B1 {t.byCategory.B1} · B2 {t.byCategory.B2} · CM {t.byCategory.CM} · NCS {t.byCategory.NCS})</span></strong>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* "Manpower Requirement — Explainable Breakdown" card hidden per
              user request — it's a purely informational, flat monthly-
              average view (computeExplainableManpower) that never feeds
              generation at all; only the "Real Requirement — Average vs
              Peak Day" table below (computeDailyShiftDemand's real output)
              does. Data computation (a.manpowerRequirement) is untouched,
              just not rendered — a one-block restore if wanted back. */}

          <div className="card">
            <div className="card-title">📐 Real Requirement — Average vs Peak Day (what generation actually uses)</div>
            <div style={{ fontSize: 9, color: "var(--text-dim)", marginBottom: 8 }}>Computed by the exact same function generation calls — PEAK CONCURRENCY within each shift (not raw movement counts) — this can never silently disagree with what actually gets generated.</div>
            <table className="rt" style={{ width: "100%" }}>
              <thead><tr><th style={{ textAlign: "left", paddingLeft: 9 }}>Shift</th><th>B1 Avg/Peak</th><th>CM Avg/Peak</th><th>NCS Avg/Peak</th><th>Peak Date</th></tr></thead>
              <tbody>
                {["M", "A", "N"].map(sh => {
                  const row = a.averagePeakByShift[sh];
                  return (
                    <tr key={sh}>
                      <td style={{ textAlign: "left", paddingLeft: 9, fontWeight: 700 }}>{SHIFT_LABELS[sh]}</td>
                      <td style={{ textAlign: "center" }}>{row.B1.avg} / <strong>{row.B1.peak}</strong></td>
                      <td style={{ textAlign: "center" }}>{row.CM.avg} / <strong>{row.CM.peak}</strong></td>
                      <td style={{ textAlign: "center" }}>{row.NCS.avg} / <strong>{row.NCS.peak}</strong></td>
                      <td style={{ textAlign: "center", fontSize: 9, color: "var(--text-dim)" }}>Day {row.peakDay ?? "-"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {a.hardRuleViolations.length > 0 && (
            <div className="ab red">⚠ {a.hardRuleViolations.length} hard rule violation(s) detected — see Rule Builder.</div>
          )}
        </>
      )}

      {mandatory && (
        <div className="card">
          <div className="card-title">🔒 Mandatory Minimum Coverage</div>
          <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 8 }}>
            Choose which categories genuinely need a guaranteed minimum on which shifts before generating — this is the non-negotiable safety floor the generator attempts FIRST, above and separate from workload-driven extra staffing. Turn a cell off if that category/shift combination doesn't apply at your station (e.g. no Certifying Mechanics, or B2 not required outside Night). Changes apply the next time you generate.
          </div>
          <table className="rt" style={{ width: "100%" }}>
            <thead><tr><th style={{ textAlign: "left", paddingLeft: 9 }}>Category</th><th>Morning</th><th>Afternoon</th><th>Night</th></tr></thead>
            <tbody>
              {CATEGORIES.map(cat => (
                <tr key={cat}>
                  <td style={{ textAlign: "left", paddingLeft: 9 }}><span className={`cat-tag cat-${cat}`}>{cat}</span></td>
                  {["M", "A", "N"].map(sh => {
                    const row = mandatory.find(m => m.category === cat && m.shift === sh);
                    return (
                      <td key={sh} style={{ textAlign: "center" }}>
                        <input type="checkbox" checked={row.enabled} disabled={busy}
                          onChange={e => saveMandatory({ ...row, enabled: e.target.checked })} />
                        <input className="fi" type="number" min="1" style={{ width: 44, marginLeft: 4, display: "inline-block", fontSize: 10 }} value={row.minCount} disabled={busy || !row.enabled}
                          onChange={e => setMandatory(list => list.map(m => (m === row ? { ...m, minCount: e.target.value } : m)))}
                          onBlur={e => saveMandatory({ ...row, minCount: e.target.value })} />
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

    <div className="two-col">
      <div>
        <div className="card">
          <div className="card-title">1 · Scope</div>
          <div className="fg2" style={{ marginBottom: 4 }}>
            <div className="fg"><label className="fl">Target Month</label><input className="fi" type="month" value={monthKey} onChange={e => { setMonthKey(e.target.value); setPlan(null); setPreview(null); setApplied(null); setRegenFromDate(""); setRegenToDate(""); }} /></div>
          </div>
          <div className="toggle-row" style={useOptimizer ? { opacity: 0.5 } : undefined}>
            <div>
              <div className="toggle-row-t">Regenerate a window only</div>
              <div className="toggle-row-d">
                {useOptimizer
                  ? "Not supported yet in the experimental Optimized mode — it always regenerates the whole month."
                  : "Leave off to generate the whole month, same as always. Requires a roster to already exist for this month."}
              </div>
            </div>
            <button type="button" className="toggle-switch" role="switch" aria-pressed={isWindowedRegen} disabled={useOptimizer} onClick={() => {
              if (isWindowedRegen) { setRegenFromDate(""); setRegenToDate(""); }
              else { const today = new Date().toISOString().slice(0, 10); setRegenFromDate(today.startsWith(monthKey) ? today : `${monthKey}-15`); }
            }} />
          </div>
          {isWindowedRegen && (
            <>
              <div className="fg2" style={{ marginTop: 10 }}>
                <div className="fg"><label className="fl">From</label>
                  <input className="fi" type="date" min={`${monthKey}-01`} max={`${monthKey}-31`} value={regenFromDate} onChange={e => setRegenFromDate(e.target.value)} />
                </div>
                <div className="fg"><label className="fl">…Till</label>
                  <input className="fi" type="date" min={regenFromDate || `${monthKey}-01`} max={`${monthKey}-31`} value={regenToDate} onChange={e => setRegenToDate(e.target.value)} placeholder="Defaults to month-end" />
                </div>
              </div>
              <div className="ab amber" style={{ marginTop: 10, marginBottom: 0 }}>
                ⚠ Only {regenFromDate || "day 1"} → {regenToDate || "month-end"} will be regenerated. Every other day this month keeps its current shifts untouched.
              </div>
            </>
          )}
        </div>

        <div className="card">
          <div className="card-title">2 · Rules</div>
          <div style={{ fontSize: 11, color: "var(--text-dim)", marginBottom: 10 }}>
            How strictly generated shifts should follow each staff member's assigned Staff Allocation pattern. Neither mode ever pulls anyone off their scheduled OFF day for routine coverage — a shortfall is covered first by moving someone already on duty elsewhere that day, above their own shift's mandatory minimum.
          </div>
          <div className="option-tiles" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <button type="button" className={`option-tile${patternMode === "off" ? " active" : ""}`} onClick={() => setPatternMode("off")}>
              <div className="ot-t">⚡ Auto-distribute</div>
              <div className="ot-d">Ignore patterns, balance purely by workload.</div>
            </button>
            <button type="button" className={`option-tile${patternMode === "strict" ? " active" : ""}`} onClick={() => setPatternMode("strict")}>
              <div className="ot-t">📋 Follow patterns</div>
              <div className="ot-d">Honour assignments; report gaps rather than force-fill.</div>
            </button>
            <button type="button" className={`option-tile${patternMode === "hybrid" ? " active" : ""}`} onClick={() => setPatternMode("hybrid")}>
              <div className="ot-t">🤖 Patterns + automatic</div>
              <div className="ot-d">Same, plus a last-resort off-day fill for real gaps.</div>
            </button>
            <button type="button" className={`option-tile${patternMode === "optimized" ? " active" : ""}`} onClick={() => { setPatternMode("optimized"); setRegenFromDate(""); setRegenToDate(""); }}
              title="Searches for the best arrangement across every category with a Mandatory Minimum Coverage rule enabled (normally B1/B2), instead of filling gaps one at a time. Every other category still generates exactly as Patterns + Automatic would. Ignores named Staff Allocation patterns for the categories it optimizes, doesn't yet support regenerating only part of a month, and can take longer to run.">
              <div className="ot-t">🧪 Try Optimized <span style={{ fontSize: 9, fontWeight: 700, color: "var(--amber)", border: "1px solid var(--amber)", borderRadius: 4, padding: "1px 4px", marginLeft: 4 }}>EXPERIMENTAL</span></div>
              <div className="ot-d">Solve for the best coverage across mandatory categories, not just the first fix that fits.</div>
            </button>
          </div>
          {useOptimizer && (
            <div className="ab amber" style={{ marginTop: 10, marginBottom: 0 }}>
              🧪 Experimental: searches for the best arrangement for every category with a Mandatory Minimum Coverage rule enabled. Doesn't yet respect named Staff Allocation patterns for those categories, and partial-month regeneration isn't supported in this mode — the whole month is always regenerated.
            </div>
          )}
        </div>

        <div className="card">
          <div className="card-title">3 · Safety Nets</div>
          <div className="toggle-row">
            <div><div className="toggle-row-t">Apply leave entries</div><div className="toggle-row-d">Block leave/training/deputation days automatically — the generator never rosters over them.</div></div>
            <button type="button" className="toggle-switch" role="switch" aria-pressed={applyLeave} onClick={() => setApplyLeave(v => !v)} />
          </div>
          <div className="toggle-row">
            <div><div className="toggle-row-t">Continue from Previous Roster</div><div className="toggle-row-d">Resume each staff member's real rotation phase and rest-gap history from last month, instead of starting everyone fresh.</div></div>
            <button type="button" className="toggle-switch" role="switch" aria-pressed={continueFromPrevious} onClick={() => setContinueFromPrevious(v => !v)} />
          </div>
          <div className="toggle-row">
            <div><div className="toggle-row-t">AOG Buffer (days) <span className="help-tip" tabIndex={0} title="Extra standby reserve for unplanned Aircraft-On-Ground events, entered as a number of DAYS of round-the-clock extra coverage for the month. Converted to man-hours (days x 24h) and spread evenly across the month the same way Task Master demand is, then added identically to B1, B2, CM, and NCS requirement — not B1 only. Feeds both the Explainable Workload Analysis and the actual generated roster.">ⓘ</span></div></div>
            <input className="fi" type="number" min="0" value={aogBuffer} onChange={e => setAogBuffer(e.target.value)} style={{ width: 64, textAlign: "center", flexShrink: 0 }} />
          </div>
          <button className="btn btn-primary" style={{ width: "100%", justifyContent: "center", padding: 12, fontSize: 13, marginTop: 14 }} onClick={calculate} disabled={busy}>
            {busy ? "Calculating…" : isWindowedRegen ? "🤖 Calculate & Regenerate Window" : "🤖 Calculate & Generate Roster"}
          </button>
        </div>

        {error && <div className="ab red">{error}</div>}

        {plan && (
          <>
            {plan.flightScheduleFallback?.used && (
              <div className="ab amber" style={{ marginBottom: 10 }}>
                ⚠ No flight schedule imported for {monthKey} — this plan uses {plan.flightScheduleFallback.fromMonthKey}'s imported flight schedule as a fallback estimate. Import this month's real flight schedule for an accurate figure.
              </div>
            )}
            <div className={`ab ${plan.sufficient ? "green" : "red"}`}>
              {plan.sufficient ? "✅" : "⚠"} Peak daily need: <strong>{plan.grandNeeded}</strong> · Available: <strong title={`Excludes ${plan.blockedCount ?? 0} compliance-blocked, ${plan.onLeaveCount ?? 0} on approved leave, and ${plan.trainingPendingCount ?? 0} training-pending this month`}>{plan.effectiveStaff}</strong> · {plan.sufficient ? "Sufficient coverage" : `⚠ Shortfall of ${plan.shortfall} staff`}
            </div>
            <div className="result-box">
              <div className="result-title" style={{ fontSize: 11, fontWeight: 700, marginBottom: 8 }}>📊 Manpower Requirement — {monthKey}</div>
              <div className="manpower-grid">
                {["M", "A", "N"].map(sh => (
                  <div className="mp-card" key={sh}>
                    <div className="mp-shift" style={{ fontSize: 10, color: "var(--text-dim)" }}>{SHIFT_LABELS[sh]}</div>
                    <div className="mp-total" style={{ fontSize: 20, fontWeight: 800 }}>{plan.target[sh]}</div>
                    <div className="mp-breakdown" style={{ fontSize: 9, color: "var(--text-dim)" }}>B1:{plan.peak[sh].b1} · B2:{plan.peak[sh].b2} · CM:{plan.peak[sh].cm} · NCS:{plan.peak[sh].ncs}</div>
                  </div>
                ))}
              </div>
            </div>
            {preview && (() => {
              const missing = sumShortfall(preview.violations);
              const advisoryMissing = sumShortfall(preview.advisoryGaps);
              return (
                <div className="card" style={{ borderColor: missing ? "var(--amber)" : "var(--rp-green)" }}>
                  <div className="card-title">{missing ? `⚠️ ${missing} Critical Coverage Gap(s) in Generated Roster (${preview.violations.length} shift/day combination(s))` : "✅ Generated Roster: Full Mandatory Coverage"}</div>
                  <div style={{ fontSize: 11 }}>{preview.staffCount} staff · {preview.blockedCount} blocked · {preview.assignmentCount} shifts to assign{advisoryMissing ? ` · ${advisoryMissing} advisory gap(s) short (${preview.advisoryGaps.length} combination(s))` : ""}{preview.flexiAssignments?.length ? ` · ${preview.flexiAssignments.length} flexi exigency fill(s)${countMandatoryFlexi(preview.flexiAssignments) ? ` (${countMandatoryFlexi(preview.flexiAssignments)} to meet a mandatory floor)` : ""}` : ""}</div>
                </div>
              );
            })()}

            <ManhoursCard manhours={preview?.manhours} title="Man-Hours — Available vs Expected (Preview)" />

            {preview?.analysis?.softRuleScore?.overallScore !== null && preview?.analysis && (
              <div className="card">
                <div className="card-title">⚖ Soft Rule Optimization Score</div>
                <div style={{ fontSize: 20, fontWeight: 800, color: "var(--cyan)" }}>{preview.analysis.softRuleScore.overallScore}<span style={{ fontSize: 11, color: "var(--text-dim)" }}> / 100</span></div>
                {preview.analysis.softRuleScore.results.map((r, i) => (
                  <div key={i} style={{ fontSize: 10, display: "flex", justifyContent: "space-between", padding: "3px 0", borderBottom: "1px solid var(--border)" }}>
                    <span>{r.ruleName} ({r.metric}, {r.appliesTo})</span><strong>{r.score}</strong>
                  </div>
                ))}
              </div>
            )}
            <div style={{ display: "flex", gap: 7, flexWrap: "wrap", marginTop: 10 }}>
              <button className="btn btn-primary" onClick={apply} disabled={busy}>{busy ? "Applying…" : "✅ Apply → Open Shift Roster"}</button>
              <button className="btn btn-ghost" onClick={exportPlan}>⬇ Export Plan</button>
            </div>
          </>
        )}

        {applied && (
          <div className="card" style={{ borderColor: "var(--rp-green)", marginTop: 12 }}>
            <div className="card-title">✅ Applied — {monthKey} Roster Saved{applied.regenWindow ? ` (days ${applied.regenWindow.fromDay}–${applied.regenWindow.toDay} only)` : ""}</div>
            <div style={{ fontSize: 11 }}>{applied.staffCount} staff, {applied.assignmentCount} shifts {applied.regenWindow ? "re-assigned in this window" : "assigned"}, {sumShortfall(applied.violations)} critical coverage gap(s){applied.advisoryGaps?.length ? `, ${sumShortfall(applied.advisoryGaps)} advisory gap(s)` : ""}{applied.flexiAssignments?.length ? `, ${applied.flexiAssignments.length} flexi exigency fill(s)${countMandatoryFlexi(applied.flexiAssignments) ? ` (${countMandatoryFlexi(applied.flexiAssignments)} to meet a mandatory floor)` : ""}` : ""} remaining. Open <strong>Shift Roster</strong> to review or hand-edit individual cells, then Publish when ready.</div>
          </div>
        )}
        {applied && <ManhoursCard manhours={applied.manhours} title="Man-Hours — Available vs Expected (Saved Roster)" />}
      </div>
      <div>
        <div className="card">
          <div className="card-title">👥 Category Requirement</div>
          {plan && <div style={{ fontSize: 9, color: "var(--text-dim)", marginBottom: 4 }}>B1/CM/NCS numbers are the worst day this month — hover a number to see which day and which flights drove it.</div>}
          {!plan ? <div style={{ fontSize: 10, color: "var(--text-dim)" }}>Run generation to see results</div> : (
            <table style={{ width: "100%", fontSize: 10 }}>
              <thead><tr>
                <th style={{ textAlign: "left", padding: "3px 5px", background: "var(--navy-lite)" }}>Cat</th>
                <th style={{ padding: "3px 5px", background: "var(--navy-lite)" }}>Morning</th>
                <th style={{ padding: "3px 5px", background: "var(--navy-lite)" }}>Afternoon</th>
                <th style={{ padding: "3px 5px", background: "var(--navy-lite)" }}>Night</th>
                <th style={{ padding: "3px 5px", background: "var(--navy-lite)" }}>Available</th>
                <th style={{ padding: "3px 5px", background: "var(--navy-lite)" }}>Status</th>
              </tr></thead>
              <tbody>
                {plan.categoryRequirement.map(r => (
                  <tr key={r.category}>
                    <td style={{ padding: "3px 5px" }}><span className={`cat-tag cat-${r.category}`}>{r.category}</span></td>
                    {["M", "A", "N"].map(sh => (
                      <td
                        key={sh}
                        title={r.explain?.[sh] || undefined}
                        style={{ textAlign: "center", padding: "3px 5px", fontWeight: 700, color: r.needs[sh] > r.available ? "var(--red)" : "var(--green)", cursor: r.explain?.[sh] ? "help" : "default" }}
                      >
                        {r.needs[sh]}
                      </td>
                    ))}
                    <td style={{ textAlign: "center", padding: "3px 5px", fontWeight: 700, color: "var(--cyan)" }}>{r.available}</td>
                    <td style={{ textAlign: "center", padding: "3px 5px" }}>
                      <span className="tag" style={{ background: r.status === "OK" ? "rgba(0,200,83,.15)" : "rgba(229,57,53,.15)", color: r.status === "OK" ? "var(--green)" : "var(--red)" }}>{r.status === "OK" ? "✅ OK" : "⚠ SHORT"}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <div className="card">
          <div className="card-title">📋 Workload Summary</div>
          {!plan ? <div style={{ fontSize: 10, color: "var(--text-dim)" }}>Run generation to see results</div> : plan.workloadSummary.length === 0 ? (
            <div style={{ fontSize: 10, color: "var(--text-dim)" }}>No workload configured yet — set up Task Masters, Manual Demand, or a Flight Schedule import in the Workload Config / Flight Schedule tabs.</div>
          ) : (
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
              {plan.workloadSummary.map((r, i) => (
                <div key={i}>
                  <div style={{ fontSize: 9, color: "var(--text-dim)" }}>{r.label}</div>
                  <div style={{ fontSize: 13 }}>
                    {r.count}{r.unit || ""}
                    {r.note ? (
                      <span style={{ fontSize: 9, color: "var(--text-dim)" }}> {r.note}</span>
                    ) : (
                      <span style={{ fontSize: 9, color: "var(--text-dim)" }}> B1:{r.b1} B2:{r.b2} CM:{r.cm} NCS:{r.ncs}</span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
    </div>
  );
}
