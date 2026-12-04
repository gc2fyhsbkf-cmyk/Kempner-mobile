"use strict";
/* Kempner Mobile — on the road: pre-visit brief (+ read aloud), day plan / route, visit check-ins, mileage log.
   Visits, plans and mileage live only on this phone (they're yours, not CRM records). */

let ROAD = {visits: [], plans: {}, mileage: {}, dist: {}, pc: {seen: {}, notes: {}, merged: ""}};
async function loadRoad() {
  try { for (const k of ["visits", "plans", "mileage", "dist", "pc"]) ROAD[k] = (await KV.get("road_" + k)) || ROAD[k]; } catch (e) {}
}
const saveRoad = k => { if (k === "visits" || k === "mileage") { META.roadDirty = true; try { saveMeta(); } catch (e) {} } return KV.set("road_" + k, ROAD[k]); };
// a meeting that isn't somewhere you drive to: a call, Teams/Zoom, or at the office
const REMOTE_RE = /\b(teams|zoom|video|phone|call|online|remote|webinar|google meet|office|at kempner|honeypot)\b/i;
const isRemoteMeeting = m => REMOTE_RE.test(`${m.location || ""} ${m.notes || ""} ${m.meeting_type || ""}`);
// 🚗 the mileage log, sent with every export so the CRM can keep its own copy (last 120 days)
function roadExport() {
  const since = addDays(-120), days = [...new Set(ROAD.visits.filter(v => v.date >= since).map(v => v.date))].sort();
  const realId = k => { const c = IDX.co.get(String(k)); return c && c.id != null && !String(k).startsWith("t:") ? c.id : null; };
  return {exported_at: nowIso(), home_pc: homePc(), office_pc: officePc(), rate_p: mileRateP(), settings_set_at: META.mileSetAt || "",
    claimed: Object.fromEntries(Object.entries(ROAD.mileage).filter(([k, v]) => k.startsWith("claimed:") && v).map(([k]) => [k.slice(8), true])),
    days: days.map(d => { const cfg = ROAD.mileage[d] || {}, {s, e} = dayEnds(cfg), legs = dayLegs(d);
      return {date: d, start: s, end: e,
        stops: visitsOn(d).map(v => ({id: v.id, key: v.key || "", company_id: v.key ? realId(v.key) : null, name: v.kind === "office" ? "Office" : v.name, pc: v.kind === "office" ? officePc() : (v.pc || companyPostcode(v.key) || ""), time: v.time || "", kind: v.kind || (v.key ? "visit" : "place"), src: v.src || ""})),
        legs: legs.map(l => ({from: l.from.label, to: l.to.label, from_pc: l.from.pc || "", to_pc: l.to.pc || "", mi: l.mi, est: !!l.est, edited: !!l.edited})),
        miles: Math.round(legs.reduce((t, l) => t + (+l.mi || 0), 0) * 10) / 10}; })};
}
const _bootCore = boot;
boot = async () => { await loadRoad(); await mergePcPlans(); return _bootCore(); };

// ---------- plans made on the PC (🗓 Plan visits) ----------
// Each snapshot carries the PC's plans from today on. A day you haven't touched on the phone just takes the PC's list;
// a day you've changed here keeps your changes, gains any stops newly added on the PC and loses ones removed there.
const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
// mileage settings changed on the PC come over in the snapshot; the newer of the two wins
async function mergePcMileSettings() {
  const m = SNAP && SNAP.mileage_settings;
  if (!m || !m.set_at || (META.mileSetAt && META.mileSetAt >= m.set_at)) return false;
  if (m.home_pc) META.homePostcode = m.home_pc;
  if (m.office_pc) META.officePostcode = m.office_pc;
  if (m.rate_p !== undefined && m.rate_p !== "") META.mileRate = +m.rate_p || "";
  META.mileSetAt = m.set_at; await saveMeta();
  try { await ensureGeo([homePc(), officePc()].filter(Boolean)); } catch (e) {}
  return true;
}
async function mergePcPlans() {
  try { await mergePcMileSettings(); } catch (e) {}
  if (!SNAP || !SNAP.plans || ROAD.pc.merged === SNAP.exported_at) return 0;
  const today = localDate(), pcPlans = {}; let changed = 0;
  for (const [d, list] of Object.entries(SNAP.plans)) if (d >= today) pcPlans[d] = list;
  const dates = new Set(Object.keys(pcPlans).concat(Object.keys(ROAD.pc.seen).filter(d => d >= today)));
  for (const d of dates) {
    const pc = (pcPlans[d] || []).map(s => String(s.company_id)), prev = ROAD.pc.seen[d] || [], phone = ROAD.plans[d] || [];
    ROAD.pc.notes[d] = Object.fromEntries((pcPlans[d] || []).filter(s => s.note).map(s => [String(s.company_id), s.note]));
    if (sameList(pc, prev)) continue;
    if (!phone.length || sameList(phone, prev)) ROAD.plans[d] = pc.slice();
    else { const gone = new Set(prev.filter(k => !pc.includes(k)));
      ROAD.plans[d] = phone.filter(k => !gone.has(k)).concat(pc.filter(k => !prev.includes(k) && !phone.includes(k))); }
    ROAD.pc.seen[d] = pc; changed++;
  }
  for (const d of Object.keys(ROAD.pc.seen)) if (d < today) { delete ROAD.pc.seen[d]; delete ROAD.pc.notes[d]; }
  ROAD.pc.merged = SNAP.exported_at || "";
  await saveRoad("plans"); await saveRoad("pc");
  return changed;
}
const fromPc = (d, k) => (ROAD.pc.seen[d] || []).includes(String(k));
const pcNote = (d, k) => (ROAD.pc.notes[d] || {})[String(k)] || "";
// Companies made on the phone have a temporary key until the CRM imports them; once a snapshot
// arrives with their real id, move any mileage stops and plan stops over to it.
async function remapTempKeys() {
  const tm = (SNAP && SNAP.company_temp_map) || {}, fix = k => { if (!String(k).startsWith("t:")) return k; const r = tm[String(k).slice(2)]; return r != null ? String(r) : k; };
  let n = 0;
  for (const v of ROAD.visits) if (v.key && fix(v.key) !== v.key) { v.key = fix(v.key); n++; }
  for (const d of Object.keys(ROAD.plans)) { const nu = ROAD.plans[d].map(fix); if (nu.some((k, i) => k !== ROAD.plans[d][i])) { ROAD.plans[d] = [...new Set(nu)]; n++; } }
  if (n) { await saveRoad("visits"); await saveRoad("plans"); }
}
window.onSnapshotLoaded = async () => { await remapTempKeys(); const n = await mergePcPlans();
  for (let i = 0; i < 14; i++) await mergeMeetingStops(addDays(i));
  setTimeout(() => readyForNoSignal().then(() => render()).catch(() => {}), 300);   // 📶 look up every postcode while there's Wi-Fi
  return n ? ` 🗓 ${n} day plan${n === 1 ? "" : "s"} from the PC.` : ""; };

// ---------- visits (check-ins + logged visits) ----------
function visitsOn(date) { return ROAD.visits.filter(v => v.date === date).sort((a, b) => (a.time || "").localeCompare(b.time || "")); }
async function recordVisit(key, date, time, src) {
  const c = IDX.co.get(String(key)); if (!c) return;
  date = date || localDate(); time = time || localTime();
  const ex = ROAD.visits.find(v => v.key === String(key) && v.date === date);
  if (ex) { if (time < ex.time) ex.time = time; if (src === "checkin" || !ex.src) ex.src = src; }
  else ROAD.visits.push({id: uuid(), date, time, key: String(key), name: c.name, pc: companyPostcode(key), src});
  await saveRoad("visits");
}
// Has a visit at this customer on this day been written up (visit/meeting, note or call)?
function visitLogged(key, date) {
  const k = String(key);
  if (pend(k).some(e => ["meeting", "note", "signoff", "sample_left"].includes(e.type) && String(e.created_at || "").slice(0, 10) === date)) return true;
  if (rows("meetings", k).some(m => m.date === date && m.status === "DONE")) return true;
  return rows("notes", k).some(n => n.date === date);
}
async function checkIn(key) {
  const d = localDate(), before = ROAD.visits.find(v => v.key === String(key) && v.date === d), snap = before ? Object.assign({}, before) : null;
  // the stop before this one today, if it hasn't been written up yet
  const prev = visitsOn(d).filter(v => v.key && v.key !== String(key) && v.kind !== "office" && v.kind !== "place").pop();
  const prevUnlogged = prev && !visitLogged(prev.key, d) ? prev : null;
  await recordVisit(key, d, localTime(), "checkin");
  const c = IDX.co.get(String(key));
  openSheet(`${prevUnlogged ? `<div class="card" style="margin:0 0 12px;background:var(--chip)"><b>How did ${esc(prevUnlogged.name)} go?</b><div class="small">You haven't written up that visit yet.</div>
      <div style="display:flex;gap:6px;margin-top:8px;flex-wrap:wrap"><button class="btn sm green" id="pvOk">👍 Fine — log it</button><a class="btn sm" href="#/add/meeting/${encodeURIComponent(prevUnlogged.key)}">📝 Write it up</a><button class="btn sm sec" id="pvSkip">Later</button></div>
      <input class="f" id="pvNote" placeholder="One line about it (optional)" style="margin-top:8px"></div>` : ""}
    <b style="font-size:17px">📍 Checked in · ${esc(c ? c.name : "")}</b><div class="small" style="margin:4px 0 14px">${localTime()} — added to today's mileage.</div>
    <a class="btn block green" href="#/add/meeting/${encodeURIComponent(key)}">🤝 Log the visit now</a>
    <a class="btn block sec" href="#/brief/${encodeURIComponent(key)}">📋 Read the brief</a>
    <button class="btn block sec" onclick="closeSheet()">Later</button>
    <button class="btn block sec" id="undoCi" style="color:var(--red)">↩ Undo — I didn't mean to check in</button>`, el => {
    const pvOk = el.querySelector("#pvOk"); if (pvOk) pvOk.onclick = async () => {
      const line = (el.querySelector("#pvNote").value || "").trim();
      await addEvent("meeting", prevUnlogged.key, {date: d, time: prevUnlogged.time || "", location: "", contacts: (mainContact(prevUnlogged.key) || {}).name || "",
        notes: line || "Visit", status: "DONE", meeting_type: "", films_seen: "", machines_seen: "", add_to_equipment: false});
      pvOk.closest(".card").remove(); toast(`✓ ${prevUnlogged.name} logged`); };
    const pvS = el.querySelector("#pvSkip"); if (pvS) pvS.onclick = () => pvS.closest(".card").remove();
    el.querySelector("#undoCi").onclick = async () => {
      if (snap) { const v = ROAD.visits.find(x => x.id === snap.id); if (v) Object.assign(v, snap); await saveRoad("visits"); }   // was already there: put it back as it was
      else { const v = ROAD.visits.find(x => x.key === String(key) && x.date === d); if (v) await removeVisit(v.id, true); }
      closeSheet(); toast("Check-in undone"); render(); };
  });
}
// Take a stop off a day's mileage (a mis-tapped check-in, or a visit you didn't drive to). Logged notes/meetings stay in the CRM.
async function removeVisit(id, quiet) {
  const v = ROAD.visits.find(x => x.id === id); if (!v) return;
  ROAD.visits = ROAD.visits.filter(x => x.id !== id); await saveRoad("visits");
  const cfg = ROAD.mileage[v.date]; if (cfg && cfg.over && Object.keys(cfg.over).length) { cfg.over = {}; await saveRoad("mileage"); if (!quiet) toast("Removed — that day's typed-in miles were reset as the legs changed", 4000); }
}
// Rate per mile is stored in pence; "0.55" or "£0.55" means 55p (nobody is paid under 5p a mile).
function mileRateP() { const v = parseFloat(String(META.mileRate || "").replace(/[£p\s]/gi, "")); return !(v > 0) ? 0 : v < 5 ? Math.round(v * 1000) / 10 : v; }

// ---------- geo helpers ----------
// Look up missing postcodes once per app session (so no signal or an odd reply can't make a screen keep retrying).
const _geoTried = new Set();
const geoPending = pcs => pcs.some(p => p && !GEO[p] && !_geoTried.has(p));
async function ensureGeo(pcs, force) { const miss = [...new Set(pcs.filter(p => p && !GEO[p] && (force || !_geoTried.has(p))))]; miss.forEach(p => _geoTried.add(p));
  if (miss.length && navigator.onLine !== false) { try { await geocodeMissing(miss); } catch (e) {} } }
const geoOf = pc => (pc && GEO[pc] && !GEO[pc].none) ? GEO[pc] : null;
const homePc = () => (META.homePostcode || "").toUpperCase().trim();
const officePc = () => (META.officePostcode || "HA7 1JZ").toUpperCase().trim();
// Where a day starts/ends: "home", "office" or "none" (first/last stop). Older days stored startHome/endHome true/false.
function dayEnds(cfg) { return {s: cfg.start || (cfg.startHome === false ? "none" : "home"), e: cfg.end || (cfg.endHome === false ? "none" : "home")}; }
const endPoint = w => w === "home" ? (homePc() ? {pc: homePc(), label: "Home"} : null) : w === "office" ? {pc: officePc(), label: "Office"} : null;
function hereNow(timeout = 12000) {
  return new Promise((res, rej) => navigator.geolocation ? navigator.geolocation.getCurrentPosition(p => res({lat: p.coords.latitude, lon: p.coords.longitude}), rej,
    {enableHighAccuracy: false, timeout, maximumAge: 120000}) : rej(new Error("no location on this device")));
}

// ---------- PRE-VISIT BRIEF ----------
function briefParts(key) {
  const c = IDX.co.get(String(key)), v = view(key) || {};
  const ppl = people(key), open = openActions(key), nts = notes(key).slice(0, 3);
  const openQ = (v.quote_groups || []).filter(g => ["pending", "counter-offered", "on hold", "negotiating"].includes(String(g.status || "").toLowerCase()));
  const og = (v.order_groups || []).slice(0, 2), eq = rows("owned_equipment", key), specs = rows("company_known_film_specs", key);
  const trials = rows("company_film_trials", key).slice().sort((a, b) => String(b.trial_date).localeCompare(String(a.trial_date))).slice(0, 3);
  const upMeet = meetings(key).filter(m => m.status !== "DONE" && m.date >= localDate()).sort((a, b) => (a.date + (a.time || "")).localeCompare(b.date + (b.time || "")))[0];
  return {c, v, ppl, open, nts, openQ, og, eq, specs, trials, upMeet};
}
function briefSpeech(key) {
  const b = briefParts(key), s = [];
  const clean = t => String(t || "").replace(/µm/g, " micron").replace(/·/g, ",").replace(/£/g, "").replace(/\s+/g, " ").trim();
  s.push(`Brief for ${b.c.name}.`);
  if (b.v.last_contact) s.push(`Last contact ${b.v.last_contact.replace(/\(.*\)/, "")}.`);
  if (siteInfo(key)) s.push(`On arrival: ${clean(siteInfo(key))}.`);
  const main = b.ppl.find(p => p.is_main_contact) || b.ppl[0];
  if (main) s.push(`Main contact ${main.name}${main.org_role ? ", " + main.org_role : ""}.`);
  if (b.upMeet) s.push(`Booked: ${MEETING_TYPES[b.upMeet.meeting_type || ""] || "meeting"} ${niceDate(b.upMeet.date)}${b.upMeet.time ? " at " + b.upMeet.time : ""}.`);
  const over = b.open.filter(a => a.date && dayDiff(a.date) < 0);
  if (over.length) s.push(`${over.length} overdue action${over.length === 1 ? "" : "s"}: ${over.slice(0, 2).map(a => clean(a.note)).join("; ")}.`);
  else if (b.open.length) s.push(`Next action: ${clean(b.open[0].note)}.`);
  if (b.nts.length) s.push(`Last note, ${niceDate(b.nts[0].date)}: ${clean(b.nts[0].content).slice(0, 260)}.`);
  if (b.openQ.length) s.push(`${b.openQ.length} open quote${b.openQ.length === 1 ? "" : "s"}: ${b.openQ.slice(0, 2).map(g => `${clean(g.headline)}, ${Math.round(g.grand_total)} pounds`).join("; ")}.`);
  if (b.og.length) s.push(`Last order ${niceDate(b.og[0].order_date)}: ${clean(b.og[0].headline)}.`);
  if (b.v.reorder && b.v.reorder.text) s.push(clean(b.v.reorder.text.replace(/^\S+\s/, "")) + ".");
  if (b.eq.length) s.push(`They run ${b.eq.slice(0, 4).map(e => clean(e.name)).join(", ")}.`);
  if (b.trials.length) s.push(`Last trial: ${clean(b.trials[0].spec_name)}${b.trials[0].trial_date ? ", " + niceDate(b.trials[0].trial_date) : ""}.`);
  return s.join(" ");
}
function speak(text) {
  if (!("speechSynthesis" in window)) return toast("Read aloud isn't available on this device");
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text), vs = speechSynthesis.getVoices();
  u.voice = vs.find(v => /en-GB/i.test(v.lang)) || vs.find(v => /^en/i.test(v.lang)) || null; u.lang = "en-GB"; u.rate = 1.02;
  speechSynthesis.speak(u);
}
route(/^#\/brief\/(.+)$/, key => {
  const b = briefParts(key); if (!b.c) return go("#/companies");
  setHeader("Brief · " + b.c.name, coHref(key), "companies");
  const st = companyStatus(b.c), addr = rows("addresses", key)[0];
  const sec = (t, body) => body ? `<h2>${t}</h2><div class="list">${body}</div>` : "";
  const it = (meta, body, cls = "") => `<div class="item ${cls}">${meta ? `<div class="meta">${meta}</div>` : ""}<div class="body">${body}</div></div>`;
  const checked = ROAD.visits.some(v => v.key === String(key) && v.date === localDate());
  $("#view").innerHTML = `
    <div class="card"><div style="display:flex;align-items:center;gap:10px"><span class="dot" style="width:12px;height:12px;background:${esc(STATUS_COL[st] || "#dde1ea")}"></span>
      <b style="font-size:19px;flex:1">${esc(b.c.name)}</b>${b.v.score != null ? `<span class="score ${scoreCls(b.v.score)}">${esc(b.v.score)}</span>` : ""}</div>
      ${(lt => lt ? `<div style="margin-top:8px;font-size:15px;line-height:1.35">${lt}</div>` : (b.v.last_contact ? `<div class="small" style="margin-top:6px">Last contact <b>${esc(b.v.last_contact)}</b></div>` : ""))(lastTimeLine(key))}
      ${siteInfoHtml(key)}
      <div style="margin-top:6px">${b.v.reorder ? `<span class="chip c-${esc(b.v.reorder.tone === "sub" ? "" : b.v.reorder.tone)}">${esc(b.v.reorder.text)}</span>` : ""}${b.v.rate ? `<span class="chip c-green">${esc(b.v.rate.text)}</span>` : ""}</div>
      <div class="qa" style="grid-template-columns:repeat(4,1fr)">
        <button id="speakBtn"><span class="i">🔊</span>Read aloud</button>
        <a class="${addr ? "" : "off"}" href="${addr ? navUrl((addr.lines || "").replace(/\n/g, ", ")) : ""}"><span class="i">🧭</span>Directions</a>
        <button id="ciBtn" ${checked ? 'style="background:var(--green-soft)"' : ""}><span class="i">📍</span>${checked ? "Checked in" : "Check in"}</button>
        <a href="#/add/meeting/${encodeURIComponent(key)}"><span class="i">🤝</span>Log visit</a></div></div>
    ${b.upMeet ? `<div class="banner blue">📅 <span>Booked ${esc(niceDate(b.upMeet.date))}${b.upMeet.time ? " " + esc(b.upMeet.time) : ""} · ${esc(MEETING_TYPES[b.upMeet.meeting_type || ""] || "Meeting")}${b.upMeet.notes ? " — " + esc(b.upMeet.notes.slice(0, 80)) : ""}</span></div>` : ""}
    ${sec("👤 Who you'll meet", b.ppl.map(p => it("", `<b>${esc(p.name)}</b>${p.is_main_contact ? " ★" : ""}${p.org_role ? ` <span class="chip">${esc(p.org_role)}</span>` : ""}${p.numbers[0] ? `<div class="small">📞 ${telLink(p.numbers[0].number, key)}</div>` : ""}`)).join(""))}
    ${sec("⚠ Open actions", b.open.slice(0, 5).map(a => it(`<span class="${dueClass(a.date)}">${niceDate(a.date) || "No date"}</span>`, esc(a.note))).join(""))}
    ${sec("💬 Last time", b.nts.map(n => it(`<b>${niceDate(n.date)}</b>${n.customer_name ? " · " + esc(n.customer_name) : ""}`, esc(String(n.content).slice(0, 400)), "fl-" + esc(n.status_prefix || ""))).join(""))}
    ${sec("💷 Open quotes", b.openQ.map(g => it(`${niceDate(g.date)} · ${esc(g.status)}${g.follow_up_date ? " · chase " + niceDate(g.follow_up_date) : ""}`, `<b>${esc(g.headline)}</b> — ${gbp(g.grand_total)}${g.competitor ? ` <span class="small">vs ${esc(g.competitor)}</span>` : ""}`)).join(""))}
    ${sec("🛒 Recent orders", b.og.map(g => it(niceDate(g.order_date), `<b>${esc(g.headline)}</b> — ${gbp(g.grand_total)}`)).join(""))}
    ${sec("🏭 What they run", b.eq.map(e => it("", `${e.machine_type === "film" ? "🎞" : "⚙"} ${esc(e.name)} ${e.is_ours ? '<span class="chip c-green">ours</span>' : '<span class="chip">theirs</span>'}`)).join("")
        + b.specs.map(s => it("", `🎞 ${num(s.width_mm)}mm × ${num(s.thickness_micron)}µm ${s.is_ours ? '<span class="chip c-green">ours</span>' : `<span class="chip c-red">${esc(s.supplier || "competitor")}</span>`}${s.roll_price ? ` · ${gbp(s.roll_price)}/roll` : ""}`)).join(""))}
    ${sec("🧪 Film trials", b.trials.map(t => it(niceDate(t.trial_date), `${esc(t.spec_name)} ${["worked", "interested", "ordered"].filter(k => t[k]).map(k => `<span class="chip c-green">${k}</span>`).join("")}`)).join(""))}
    <a class="btn block sec" href="${coHref(key)}">Open full company page</a>`;
  let speaking = false;
  $("#speakBtn").onclick = () => { if (speaking) { speechSynthesis.cancel(); speaking = false; $("#speakBtn").innerHTML = '<span class="i">🔊</span>Read aloud'; return; }
    speak(briefSpeech(key)); speaking = true; $("#speakBtn").innerHTML = '<span class="i">⏹</span>Stop'; };
  $("#ciBtn").onclick = () => checkIn(key);
});
window.addEventListener("hashchange", () => { try { if ("speechSynthesis" in window) speechSynthesis.cancel(); } catch (e) {} });

// ---------- ROAD TAB: segment header ----------
function roadSeg(on) {
  return `<div class="seg" style="margin:0 0 10px">${[["plan", "🗓 Plan my day", "#/plan"], ["nearby", "📍 Nearby", "#/nearby"], ["mileage", "🚗 Mileage", "#/mileage"]].map(([k, l, h]) => `<button data-go="${h}" class="${k === on ? "on" : ""}">${l}</button>`).join("")}</div>`;
}
document.addEventListener("click", e => { const b = e.target.closest("[data-go]"); if (b) { e.preventDefault(); go(b.dataset.go); } });

// snoozes made on the phone (until the CRM has them in a snapshot)
function phoneSnoozes() { const out = {}; for (const e of PENDING) if (e.type === "visit_snooze" && (!e.data.until || e.data.until >= localDate())) out[evCoKey(e)] = e.data.until || ""; return out; }
// ---------- PLAN MY DAY ----------
// Meetings booked for a day (on the PC or the phone) become stops on that day's plan, with their time.
function meetingsOn(d) {
  const out = [];
  for (const c of scope()) for (const m of meetings(c._key)) if (m.date === d && m.status !== "DONE") out.push({key: c._key, time: String(m.time || "").slice(0, 5), m});
  return out.sort((a, b) => (a.time || "99").localeCompare(b.time || "99"));
}
const stopTime = (d, k, mts) => ((mts || meetingsOn(d)).find(x => x.key === k) || {}).time || "";
async function mergeMeetingStops(d) {
  ROAD.pc.mt = ROAD.pc.mt || {};
  const seen = new Set(ROAD.pc.mt[d] || []), p = planFor(d), mts = meetingsOn(d); let n = 0;
  for (const x of mts) { if (seen.has(x.key)) continue; seen.add(x.key); if (p.includes(x.key) || isRemoteMeeting(x.m)) continue;
    // slot it in by time among the timed stops already there
    let at = p.length; if (x.time) { const i = p.findIndex(k => { const t = stopTime(d, k, mts); return t && t > x.time; }); if (i >= 0) at = i; }
    p.splice(at, 0, x.key); n++; }
  ROAD.pc.mt[d] = [...seen]; if (n) { await saveRoad("plans"); } await saveRoad("pc"); return n;
}
// ✨ Best order: three ways to sort a day. Miles are straight-line × 1.25 estimates (the same as Mileage without signal).
const est = (a, b) => a && b ? miles(a, b) * 1.25 : 0;
function pathMiles(start, seq, end) { let t = 0, cur = start; for (const x of seq) { if (cur) t += est(cur, x.g); cur = x.g; } if (end && cur) t += est(cur, end); return t; }
function shortest(start, items, end) {
  const left = items.slice(), out = []; let cur = start || (left[0] && left[0].g);
  while (left.length) { let bi = 0; left.forEach((x, i) => { if (est(cur, x.g) < est(cur, left[bi].g)) bi = i; }); const nx = left.splice(bi, 1)[0]; out.push(nx); cur = nx.g; }
  for (let improved = true, guard = 0; improved && guard < 50; guard++) { improved = false;   // 2-opt tidy-up
    for (let i = 0; i < out.length - 1; i++) for (let j = i + 1; j < out.length; j++) {
      const cand = out.slice(0, i).concat(out.slice(i, j + 1).reverse(), out.slice(j + 1));
      if (pathMiles(start, cand, end) < pathMiles(start, out, end) - 0.01) { out.splice(0, out.length, ...cand); improved = true; } } }
  return out;
}
function keepTimes(start, items, end) {
  const route = items.filter(x => x.t).sort((a, b) => a.t.localeCompare(b.t)), free = items.filter(x => !x.t);
  for (const x of free.sort((a, b) => est(start, a.g) - est(start, b.g))) {   // cheapest place to fit each untimed stop
    let best = 0, bestCost = Infinity;
    for (let i = 0; i <= route.length; i++) { const c = pathMiles(start, route.slice(0, i).concat([x], route.slice(i)), end); if (c < bestCost) { bestCost = c; best = i; } }
    route.splice(best, 0, x); }
  return route;
}
function lockFirst(start, items, end, first) { const rest = items.filter(x => x !== first); return [first].concat(shortest(first.g, rest, end)); }
let planDate = null;
function planFor(d) { return ROAD.plans[d] || (ROAD.plans[d] = []); }
async function addToPlan(d, key) { const p = planFor(d); if (!p.includes(String(key))) p.push(String(key)); await saveRoad("plans"); }
function routeUrl(stops, start) {
  const pt = s => s.geo ? `${s.geo.lat},${s.geo.lon}` : encodeURIComponent(s.addr || s.name);
  if (!stops.length) return "";
  const dest = stops[stops.length - 1], mids = stops.slice(0, -1).slice(0, 9);
  return `https://www.google.com/maps/dir/?api=1${start ? `&origin=${start}` : ""}&destination=${pt(dest)}${mids.length ? `&waypoints=${mids.map(pt).join("%7C")}` : ""}&travelmode=driving`;
}
function suggestNear(stopsGeo, exclude) {
  if (!stopsGeo.length) return [];
  const mine = new Set(scope().map(c => c._key)), reasons = new Map();
  const snz = Object.assign({}, (SNAP && SNAP.visit_snoozes) || {}, phoneSnoozes()), snoozed = k => String(k) in snz;  // snoozed on the PC or here
  const add = (k, r) => { if (!mine.has(String(k)) || exclude.has(String(k)) || snoozed(k)) return; if (!reasons.has(String(k))) reasons.set(String(k), []); reasons.get(String(k)).push(r); };
  for (const r of (SNAP && SNAP.today && SNAP.today.reorder_digest) || []) add(r.company_id, r.state === "overdue" ? "film reorder overdue" : r.at_risk ? "reorder at risk" : "reorder due");
  for (const r of (SNAP && SNAP.today && SNAP.today.needs_attention) || []) add(r.company_id, (r.flags || []).includes("overdue_action") ? "dropped follow-up" : "needs a nudge");
  for (const c of scope()) { const n = openActions(c._key).filter(a => a.date && dayDiff(a.date) <= 0).length; if (n) add(c._key, `${n} action${n === 1 ? "" : "s"} due`); }
  const out = [];
  for (const [k, rs] of reasons) { const c = IDX.co.get(String(k)); if (c && isQuiet(c)) continue; const g = geoOf(companyPostcode(k)); if (!g) continue;
    const d = Math.min(...stopsGeo.map(s => miles(s, g))); if (d <= nearRadius()) out.push({key: k, d, rs: [...new Set(rs)]}); }
  // plus a few Lobby leads close to a stop — "while you're there, try these"
  const leads = [];
  for (const c of scope()) { if (!isQuiet(c) || exclude.has(c._key) || snoozed(c._key)) continue; const g = geoOf(companyPostcode(c._key)); if (!g) continue;
    const d = Math.min(...stopsGeo.map(s => miles(s, g))); if (d <= Math.max(3, nearRadius() / 2)) leads.push({key: c._key, d, rs: ["🛋 lead to try" + (leadInfo(c).sector ? ` (${leadInfo(c).sector})` : "")]}); }
  return out.sort((a, b) => a.d - b.d).slice(0, nearRadius() > 10 ? 15 : 8).concat(leads.sort((a, b) => a.d - b.d).slice(0, 3));
}
function nearRadius() { try { return +localStorage.getItem("kempner_near_radius") || 6; } catch (e) { return 6; } }
route(/^#\/plan(?:\/(\d{4}-\d{2}-\d{2}))?$/, async dArg => {
  setHeader("On the road", null, "road");
  const d = planDate = dArg || planDate || localDate();
  await mergeMeetingStops(d);
  const keys = planFor(d).filter(k => IDX.co.get(k)), mts = meetingsOn(d);
  const stops = keys.map(k => { const c = IDX.co.get(k), pc = companyPostcode(k), a = rows("addresses", k)[0];
    return {key: k, name: c.name, pc, geo: geoOf(pc), t: stopTime(d, k, mts), addr: a ? (a.lines || "").replace(/\n/g, ", ") : "", done: ROAD.visits.some(v => v.key === k && v.date === d)}; });
  const dayChip = (dd, l) => `<button class="fchip ${dd === d ? "on" : ""}" data-go="#/plan/${dd}">${l}</button>`;
  const start = homePc() && geoOf(homePc()) ? `${geoOf(homePc()).lat},${geoOf(homePc()).lon}` : "";
  const sugg = suggestNear(stops.filter(s => s.geo).map(s => s.geo), new Set(keys));
  $("#view").innerHTML = `${roadSeg("plan")}
    <div class="scrollx" style="padding-top:0">${dayChip(localDate(), "Today")}${dayChip(nextWorkday(1), "Next work day")}${dayChip(addDays(1) === nextWorkday(1) ? addDays(2) : addDays(1), niceDate(addDays(1) === nextWorkday(1) ? addDays(2) : addDays(1)))}
      <input type="date" class="fchip" id="pdate" value="${d}" style="padding:5px 10px"></div>
    <h2>🗓 ${esc(niceDate(d))} — ${stops.length} stop${stops.length === 1 ? "" : "s"}${homePc() ? ` <span class="r small">from ${esc(homePc())}</span>` : ""}</h2>
    <div class="list" id="stops">${stops.map((s, i) => `<div class="row ${s.done ? "pend" : ""}">
        <div style="width:26px;height:26px;border-radius:50%;background:${s.done ? "var(--green)" : "var(--red)"};color:#fff;font-weight:800;display:flex;align-items:center;justify-content:center;flex:none">${s.done ? "✓" : i + 1}</div>
        <a class="m" href="#/brief/${encodeURIComponent(s.key)}" style="color:inherit"><div class="t">${esc(s.name)}</div><div class="s">${s.t ? `<span class="chip c-amber" style="font-size:10.5px;padding:1px 6px;margin-right:6px">⏰ ${esc(s.t)}</span>` : ""}${fromPc(d, s.key) ? '<span class="chip c-blue" style="font-size:10.5px;padding:1px 6px;margin-right:6px">🖥 from PC</span>' : ""}${s.pc ? esc(s.pc) : "⚠ no postcode"}${i && s.geo && stops[i - 1].geo ? ` · ${miles(stops[i - 1].geo, s.geo).toFixed(1)} mi from last` : ""}${s.done ? " · checked in" : ""}</div>${pcNote(d, s.key) ? `<div class="s" style="white-space:normal">🗒 ${esc(pcNote(d, s.key))}</div>` : ""}</a>
        <div style="display:flex;gap:4px">${s.done ? `<button class="btn sm sec" data-unci="${esc(s.key)}" title="Undo the check-in">↩</button>` : ""}<button class="btn sm sec" data-mv="${i}|-1" ${i ? "" : "disabled"}>↑</button><button class="btn sm sec" data-mv="${i}|1" ${i < stops.length - 1 ? "" : "disabled"}>↓</button><button class="btn sm sec" data-rm="${i}" style="color:var(--red)">✕</button></div></div>`).join("")
      || '<div class="empty">No stops yet. Add the customers you\'re seeing.</div>'}</div>
    <div class="btnrow">
      <button class="btn sm" id="addStop">＋ Add stop</button><a class="btn sm sec" href="#/dropin">📍 Drop-in</a>
      <button class="btn sm sec" id="bestOrder" ${stops.length > 1 ? "" : "disabled"}>✨ Best order</button>
      <button class="btn sm sec" id="daySheet" ${stops.length ? "" : "disabled"} title="The day's stops on one PDF — save it to Files for no-signal days">📄 Day sheet</button></div>
    ${stops.length ? `<div class="btnrow2">
      ${(nx => nx ? `<a class="btn" href="${navUrl(nx.addr, nx.geo)}" target="_blank">🧭 Next: ${esc(nx.name.split(" ").slice(0, 2).join(" "))}<span>${esc(navName())}</span></a>` : "")(stops.find(s => !s.done && (s.addr || s.geo)))}
      <a class="btn green" href="${routeUrl(stops, start)}" target="_blank">🗺 Whole day<span>Google Maps · all stops</span></a></div>
      <div class="small" style="margin:2px 4px 0">Waze and Apple Maps take one stop at a time. <a href="#/settings">Change app ›</a></div>` : ""}
    ${!homePc() ? `<div class="banner soft" style="margin-top:10px">🏠 <span>Set your home postcode in Mileage so routes and miles start from home.</span></div>` : ""}
    <h2>💡 Worth a visit while you're there</h2>
    <div class="chips" style="margin:-2px 2px 8px">${[3, 6, 10, 20, 30].map(r => `<button class="fchip sm ${r === nearRadius() ? "on" : ""}" data-rad="${r}">${r} mi</button>`).join("")}</div>
    ${sugg.length ? `<div class="list">${sugg.map(x => { const c = IDX.co.get(x.key);
      return `<div class="row"><div class="m"><div class="t">${esc(c.name)}</div><div class="s">${x.d.toFixed(1)} mi from a stop · ${esc(x.rs.join(", "))}</div></div><button class="btn sm sec" data-snz="${esc(x.key)}" title="Not now">💤</button><button class="btn sm" data-add="${esc(x.key)}">＋ Add</button></div>`; }).join("")}</div>` : `<div class="empty">${stops.some(s => s.geo) ? `Nobody with something due within ${nearRadius()} miles of your stops — try a wider radius.` : "Add a stop with a postcode to see who's nearby."}</div>`}`;
  const v = $("#view");
  v.querySelector("#pdate").onchange = e => go("#/plan/" + e.target.value);
  v.querySelectorAll("[data-mv]").forEach(b => b.onclick = async () => { const [i, dir] = b.dataset.mv.split("|").map(Number), p = planFor(d), j = i + dir;
    [p[i], p[j]] = [p[j], p[i]]; await saveRoad("plans"); render(); });
  v.querySelectorAll("[data-unci]").forEach(b => b.onclick = async () => { const x = ROAD.visits.find(y => y.key === b.dataset.unci && y.date === d);
    if (!x || !confirm(`Undo the check-in at ${x.name}${x.time ? " (" + x.time + ")" : ""}?\n\nIt comes off this day's mileage. Any note or visit you logged stays.`)) return;
    await removeVisit(x.id); render(); });
  v.querySelectorAll("[data-rm]").forEach(b => b.onclick = async () => { planFor(d).splice(+b.dataset.rm, 1); await saveRoad("plans"); render(); });
  v.querySelectorAll("[data-add]").forEach(b => b.onclick = async () => { await addToPlan(d, b.dataset.add); toast("Added to the plan"); render(); });
  v.querySelectorAll("[data-rad]").forEach(b => b.onclick = () => { try { localStorage.setItem("kempner_near_radius", b.dataset.rad); } catch (e) {} render(); });
  v.querySelectorAll("[data-snz]").forEach(b => b.onclick = () => { const k = b.dataset.snz, c = IDX.co.get(k);
    openSheet(`<b style="font-size:17px">💤 Stop suggesting ${esc(c ? c.name : "")}</b><div class="small" style="margin:4px 0 10px">Only visit suggestions — Today's reminders stay. Goes to the PC's Plan visits at the next sync.</div>
      <div class="qgrid">${[["2 weeks", 14], ["1 month", 30], ["3 months", 91]].map(([l, n]) => `<button class="fchip" data-days="${n}">${l}</button>`).join("")}</div>
      <button class="btn block sec" data-days="0">Don't suggest again</button>`, el => el.querySelectorAll("[data-days]").forEach(x => x.onclick = async () => {
        const days = +x.dataset.days || null; await addEvent("visit_snooze", k, {days, until: days ? addDays(days) : ""}); closeSheet(); toast("Snoozed"); render(); })); });
  v.querySelector("#addStop").onclick = () => pickCompany("Add a stop", async k => { closeSheet(); await addToPlan(d, k); await ensureGeo([companyPostcode(k)]); render(); });
  v.querySelector("#daySheet").onclick = async () => { try { await daySheet(d); } catch (e) { toast(e.message || "Couldn't make the PDF"); } };
  v.querySelector("#bestOrder").onclick = async () => {
    await ensureGeo(stops.map(s => s.pc).concat(homePc(), officePc()), true);
    const cfg = ROAD.mileage[d] || {}, ends = dayEnds(cfg), sp = endPoint(ends.s), ep = endPoint(ends.e);
    let from = sp ? geoOf(sp.pc) : null; if (!from) { try { from = await hereNow(); } catch (e) { from = null; } }
    const to = ep ? geoOf(ep.pc) : null;
    // stops already checked in stay where they are, at the front
    const doneK = stops.filter(s => s.done).map(s => s.key), todo = stops.filter(s => !s.done);
    const items = todo.filter(s => s.geo).map(s => ({k: s.key, g: s.geo, t: s.t, name: s.name})), noG = todo.filter(s => !s.geo).map(s => s.key);
    if (doneK.length) { const last = stops.filter(s => s.done && s.geo).pop(); if (last) from = last.geo; }
    const timed = items.filter(x => x.t).sort((a, b) => a.t.localeCompare(b.t)), cur = items.map(x => x.k);
    const firstLock = timed[0] || items.find(x => x.k === cur[0]) || items[0];
    const opts = [["shortest", "Shortest route", "Ignores the times — see if a time is worth moving", shortest(from, items, to)]];
    if (timed.length) opts.push(["keep", "Keep my times", "Timed visits stay in time order; the rest fit around them", keepTimes(from, items, to)]);
    if (firstLock) opts.push(["lock", `Lock ${firstLock.name} first`, "That stop stays first; everything after it is reordered", lockFirst(from, items, to, firstLock)]);
    const curSeq = cur.map(k => items.find(x => x.k === k)), now = pathMiles(from, curSeq, to);
    const clash = seq => timed.filter((x, i) => { const pos = seq.indexOf(x); return seq.some((y, j) => y.t && j < pos && y.t > x.t); });
    openSheet(`<b style="font-size:17px">✨ Best order</b><div class="small" style="margin:4px 0 10px">Now: about ${now.toFixed(0)} mi${ep ? ` including back to ${ep.label.toLowerCase()}` : ""}. Estimates — straight line × 1.25.${noG.length ? ` ${noG.length} stop(s) with no postcode stay at the end.` : ""}</div>
      ${opts.map(([k, l, sub, seq], i) => { const mi = pathMiles(from, seq, to), cl = clash(seq);
        return `<button class="card" data-ord="${i}" style="display:block;width:100%;text-align:left;border:1px solid var(--bd)"><div style="display:flex;align-items:baseline;gap:8px"><b style="font-size:15.5px">${esc(l)}</b><span style="margin-left:auto;font-weight:800">≈ ${mi.toFixed(0)} mi</span></div>
          <div class="small">${esc(sub)}${now - mi > 0.5 ? ` · saves ≈ ${(now - mi).toFixed(0)} mi` : ""}</div>
          <div class="small" style="margin-top:4px">${seq.map((x, j) => `${j + 1}. ${esc(x.name)}${x.t ? " ⏰" + esc(x.t) : ""}`).join(" → ")}</div>
          ${cl.length ? `<div class="small t-amber" style="margin-top:4px">⚠ ${cl.map(x => `${esc(x.name)} (${esc(x.t)})`).join(", ")} would be out of time order — worth a call to move it?</div>` : ""}</button>`; }).join("")}`, el => {
      el.querySelectorAll("[data-ord]").forEach(b => b.onclick = async () => { const seq = opts[+b.dataset.ord][3];
        ROAD.plans[d] = doneK.concat(seq.map(x => x.k), noG); await saveRoad("plans"); closeSheet(); toast("Re-ordered"); render(); });
    });
  };
  const pcs = stops.map(s => s.pc).concat(homePc());
  if (geoPending(pcs)) { await ensureGeo(pcs); if (location.hash.startsWith("#/plan")) render(); }
});
function pickCompany(title, onPick) {
  openSheet(`<b style="font-size:17px">${esc(title)}</b><input class="search" id="pkS" placeholder="Search companies…" style="margin-top:10px" autocomplete="off">
    <div class="list" id="pkL" style="margin-top:8px;max-height:52vh;overflow:auto"></div>`, el => {
    const draw = () => { const q = el.querySelector("#pkS").value.toLowerCase().trim();
      el.querySelector("#pkL").innerHTML = scope().filter(c => !q || haystack(c).includes(q)).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 40)
        .map(c => `<a class="row" data-pk="${esc(c._key)}"><div class="m"><div class="t">${esc(c.name)}</div><div class="s">${esc(companyPostcode(c._key) || "no postcode")}</div></div><span class="chev">＋</span></a>`).join("") || '<div class="empty">No match</div>'; };
    el.querySelector("#pkS").oninput = draw; draw();
    el.querySelector("#pkL").onclick = e => { const r = e.target.closest("[data-pk]"); if (r) onPick(r.dataset.pk); };
  });
}

// ---------- MILEAGE ----------
let mlMonth = null;
const distKey = (a, b) => [a, b].sort().join("|");
function legMiles(a, b) {
  if (!a || !b || a === b) return {mi: 0, est: false};
  const k = distKey(a, b); if (ROAD.dist[k] != null) return {mi: ROAD.dist[k], est: false};
  const ga = geoOf(a), gb = geoOf(b); if (!ga || !gb) return {mi: null, est: true};
  return {mi: Math.round(miles(ga, gb) * 1.25 * 10) / 10, est: true};
}
async function roadMiles(a, b) {
  const ga = geoOf(a), gb = geoOf(b); if (!ga || !gb) return;
  const r = await fetch(`https://router.project-osrm.org/route/v1/driving/${ga.lon},${ga.lat};${gb.lon},${gb.lat}?overview=false`);
  if (!r.ok) throw new Error("route lookup failed"); const j = await r.json();
  if (j.routes && j.routes[0]) ROAD.dist[distKey(a, b)] = Math.round(j.routes[0].distance / 1609.344 * 10) / 10;
}
function dayLegs(date) {
  const vs = visitsOn(date), cfg = ROAD.mileage[date] || {}, legs = [], {s, e} = dayEnds(cfg);
  const pts = [], st = endPoint(s), en = endPoint(e);
  if (st) pts.push(st);
  for (const v of vs) pts.push({pc: v.kind === "office" ? officePc() : (v.pc || companyPostcode(v.key)), label: v.kind === "office" ? "Office" : v.name, key: v.key, time: v.time, vid: v.id, kind: v.kind || (v.key ? "" : "place")});
  if (en && vs.length) pts.push(en);
  for (let i = 1; i < pts.length; i++) { const k = `${i}`, base = legMiles(pts[i - 1].pc, pts[i].pc), ov = (cfg.over || {})[k];
    legs.push({i: k, from: pts[i - 1], to: pts[i], mi: ov != null ? ov : base.mi, est: ov != null ? false : base.est, edited: ov != null}); }
  return legs;
}
route(/^#\/mileage(?:\/(\d{4}-\d{2}))?$/, mArg => {
  setHeader("On the road", null, "road");
  const m = mlMonth = mArg || mlMonth || localDate().slice(0, 7);
  const [yy, mm] = m.split("-").map(Number), prev = `${mm === 1 ? yy - 1 : yy}-${pad(mm === 1 ? 12 : mm - 1)}`, next = `${mm === 12 ? yy + 1 : yy}-${pad(mm === 12 ? 1 : mm + 1)}`;
  const days = [...new Set(ROAD.visits.filter(v => v.date.startsWith(m)).map(v => v.date))].sort().reverse();
  const rate = mileRateP();
  let total = 0, anyEst = false, missing = 0;
  const dayHtml = days.map(d => { const legs = dayLegs(d), cfg = ROAD.mileage[d] || {};
    const dt = legs.reduce((s, l) => s + (+l.mi || 0), 0); total += dt; if (legs.some(l => l.est && l.mi != null)) anyEst = true; missing += legs.filter(l => l.mi == null).length;
    return `<h2>${esc(niceDate(d))} <span class="r small"><b>${dt.toFixed(1)} mi</b>${rate ? ` · ${gbp(dt * rate / 100)}` : ""}</span></h2><div class="list">${legs.map(l => `<div class="row">
        <div class="m"><div class="t" style="white-space:normal;font-weight:600">${esc(l.from.label)} → ${esc(l.to.label)}</div><div class="s">${esc(l.from.pc || "?")} → ${esc(l.to.pc || "no postcode")}${l.to.time ? " · " + esc(l.to.time) : ""}</div></div>
        ${l.to.vid && l.to.kind === "place" ? `<a class="btn sm sec" href="#/dropin?v=${esc(l.to.vid)}" title="Add to your customers" style="padding:6px 9px">＋🏢</a>` : ""}${l.to.vid ? `<button class="btn sm sec" data-rmv="${esc(l.to.vid)}" title="Remove this stop" style="color:var(--red);padding:6px 9px">✕</button>` : ""}<button class="btn sm sec" data-edit="${d}|${l.i}" style="min-width:78px">${l.mi == null ? "? mi" : `${l.est ? "≈" : ""}${(+l.mi).toFixed(1)} mi`}${l.edited ? " ✎" : ""}</button></div>`).join("") || '<div class="empty">One stop and no home postcode — nothing to measure yet.</div>'}
      <div class="row" style="justify-content:flex-start;gap:8px;font-size:13px;flex-wrap:wrap">${(({s, e}) => `
        <label class="small" style="display:flex;align-items:center;gap:4px">Start <select class="fchip" data-ds="${d}">${[["home", "🏠 Home"], ["office", "🏢 Office"], ["none", "First stop"]].map(([k, l]) => `<option value="${k}" ${s === k ? "selected" : ""}>${l}</option>`).join("")}</select></label>
        <label class="small" style="display:flex;align-items:center;gap:4px">End <select class="fchip" data-de="${d}">${[["home", "🏠 Home"], ["office", "🏢 Office"], ["none", "Last stop"]].map(([k, l]) => `<option value="${k}" ${e === k ? "selected" : ""}>${l}</option>`).join("")}</select></label>`)(dayEnds(cfg))}
        <button class="btn sm sec" data-addv="${d}" style="margin-left:auto">＋ Stop</button></div></div>`; }).join("");
  const claimed = (ROAD.mileage["claimed:" + m] || false);
  $("#view").innerHTML = `${roadSeg("mileage")}
    <div class="card"><div style="display:flex;align-items:center;gap:8px"><button class="btn sm sec" data-go="#/mileage/${prev}">‹</button>
      <b style="flex:1;text-align:center;font-size:17px">${["January","February","March","April","May","June","July","August","September","October","November","December"][mm - 1]} ${yy}</b><button class="btn sm sec" data-go="#/mileage/${next}">›</button></div>
      <div style="text-align:center;margin-top:10px"><div style="font-size:32px;font-weight:800">${total.toFixed(1)} mi</div>
        <div class="small">${days.length} day${days.length === 1 ? "" : "s"} on the road${rate ? ` · ${gbp(total * rate / 100)} at ${rate}p/mile` : ""}${anyEst ? " · ≈ = estimate" : ""}${claimed ? " · ✅ claimed" : ""}</div></div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:12px;justify-content:center">
        <button class="btn sm" id="roadBtn">🛣 Work out road miles</button><button class="btn sm green" id="csvBtn" ${days.length ? "" : "disabled"}>📤 Export CSV</button>
        <button class="btn sm sec" id="claimBtn">${claimed ? "Unmark claimed" : "Mark claimed"}</button></div>
      <div class="small" id="mlMsg" style="text-align:center;margin-top:6px">${missing ? `${missing} leg${missing === 1 ? "" : "s"} missing a postcode — tap the miles to type them.` : "Tap any miles figure to correct it."}</div></div>
    ${dayHtml || '<div class="empty" style="margin-top:10px">No visits this month yet. Visits you log, check-ins and signed sheets appear here automatically.</div>'}
    <a class="card" href="#/settings" style="display:flex;align-items:center;gap:10px;color:inherit;margin-top:14px"><span style="font-size:20px">⚙️</span>
      <div style="flex:1"><b>Mileage settings</b><div class="small">${homePc() ? "Home " + esc(homePc()) : "⚠ No home postcode yet"} · Office ${esc(officePc())} · ${rate ? esc(rate + "p a mile") : "no rate set"}</div></div><span class="chev">›</span></a>
    <p class="small">Road miles come from OpenStreetMap routing (needs signal; only the two postcodes' map points are sent). Without signal you get a straight-line estimate × 1.25, marked ≈.</p>`;
  const v = $("#view");
  v.querySelectorAll("[data-edit]").forEach(b => b.onclick = async () => { const [d, i] = b.dataset.edit.split("|"), cur = (dayLegs(d).find(l => l.i === i) || {}).mi;
    const ans = prompt("Miles for this leg (leave blank to reset):", cur == null ? "" : cur); if (ans === null) return;
    const cfg = ROAD.mileage[d] || (ROAD.mileage[d] = {}); cfg.over = cfg.over || {};
    if (ans.trim() === "") delete cfg.over[i]; else if (!isNaN(+ans)) cfg.over[i] = Math.round(+ans * 10) / 10;
    await saveRoad("mileage"); render(); });
  v.querySelectorAll("[data-ds],[data-de]").forEach(c => c.onchange = async () => { const d = c.dataset.ds || c.dataset.de, cfg = ROAD.mileage[d] || (ROAD.mileage[d] = {});
    cfg[c.dataset.ds ? "start" : "end"] = c.value; if (cfg.over) cfg.over = {}; await saveRoad("mileage"); render(); });
  v.querySelectorAll("[data-addv]").forEach(b => b.onclick = () => addStopSheet(b.dataset.addv));
  v.querySelectorAll("[data-rmv]").forEach(b => b.onclick = async () => { const x = ROAD.visits.find(y => y.id === b.dataset.rmv);
    if (!x || !confirm(`Remove ${x.name} (${niceDate(x.date)}${x.time ? " " + x.time : ""}) from your mileage?\n\nAny note or visit you logged stays in the CRM.`)) return;
    await removeVisit(x.id); render(); });
  v.querySelector("#claimBtn").onclick = async () => { ROAD.mileage["claimed:" + m] = !claimed; await saveRoad("mileage"); render(); };
  v.querySelector("#roadBtn").onclick = async () => {
    const msg = v.querySelector("#mlMsg"); msg.textContent = "Looking up postcodes…";
    await ensureGeo(days.flatMap(d => visitsOn(d).map(x => x.pc || companyPostcode(x.key))).concat(homePc(), officePc()));
    const pairs = []; for (const d of days) for (const l of dayLegs(d)) if (l.est && l.from.pc && l.to.pc && geoOf(l.from.pc) && geoOf(l.to.pc)) pairs.push([l.from.pc, l.to.pc]);
    let n = 0, fail = 0;
    for (const [a, b] of pairs) { try { await roadMiles(a, b); n++; msg.textContent = `Road miles ${n}/${pairs.length}…`; } catch (e) { fail++; } }
    await saveRoad("dist"); render(); toast(fail ? `Got ${n} road distances; ${fail} couldn't be looked up (signal?)` : `✓ Road miles for ${n} leg${n === 1 ? "" : "s"}`);
  };
  v.querySelector("#csvBtn").onclick = () => {
    const q = s => `"${String(s ?? "").replace(/"/g, '""')}"`, lines = [["Date", "From", "To", "From postcode", "To postcode", "Purpose", "Miles", "Estimated"].map(q).join(",")];
    for (const d of days.slice().reverse()) for (const l of dayLegs(d)) lines.push([d, l.from.label, l.to.label, l.from.pc, l.to.pc, l.to.key ? "Customer visit" : l.to.label === "Home" ? "Return home" : l.to.label === "Office" ? "Office" : "Visit (not a customer)", l.mi == null ? "" : (+l.mi).toFixed(1), l.est ? "Yes" : "No"].map(q).join(","));
    lines.push(["", "", "", "", "", "TOTAL", total.toFixed(1), ""].map(q).join(","));
    if (rate) lines.push(["", "", "", "", "", `CLAIM @ ${rate}p`, (total * rate / 100).toFixed(2), ""].map(q).join(","));
    shareFile(new File([lines.join("\r\n")], `Mileage ${m}.csv`, {type: "text/csv"}));
  };
});

// ---------- adding stops: a customer, the office, or somewhere not on your list ----------
function addStopSheet(date) {
  openSheet(`<b style="font-size:17px">＋ Add a stop · ${esc(niceDate(date))}</b>
    <button class="btn block sec" id="asOffice" style="margin-top:10px">🏢 The office (${esc(officePc())})</button>
    <a class="btn block sec" href="#/dropin?date=${date}">📍 Somewhere not on my list</a>
    <button class="btn block" id="asCust">🔎 One of my customers…</button>`, el => {
    el.querySelector("#asOffice").onclick = async () => { const t = prompt("Roughly what time were you at the office? (HH:MM)", "09:00"); if (t === null) return;
      ROAD.visits.push({id: uuid(), date, time: t || "09:00", name: "Office", pc: officePc(), src: "manual", kind: "office"}); await saveRoad("visits"); await ensureGeo([officePc()]); closeSheet(); render(); };
    el.querySelector("#asCust").onclick = () => pickCompany("Add a stop to " + niceDate(date), async k => {
      const t = prompt("Roughly what time were you there? (HH:MM)", "12:00") || "12:00"; closeSheet(); await recordVisit(k, date, t, "manual"); await ensureGeo([companyPostcode(k)]); render(); });
  });
}
// 📍 Drop-in: a stop that isn't one of your customers (mileage still counts), optionally added as a 🛋 Lobby lead or a customer.
route(/^#\/dropin(?:\?(.*))?$/, qs => {
  const p = new URLSearchParams(qs || ""), conv = p.get("v") ? ROAD.visits.find(x => x.id === p.get("v")) : null;
  const date = conv ? conv.date : (p.get("date") || localDate()), when = conv ? conv.time : (date === localDate() ? localTime() : "12:00");
  form(conv ? "Add to your customers" : "📍 Drop-in visit", "#/mileage", `
    ${conv ? `<div class="card small">From your mileage: ${esc(conv.name)} · ${esc(niceDate(conv.date))} ${esc(conv.time || "")}</div>`
      : `<p class="small">Somewhere you've been sent or popped into that isn't on your list. It counts towards ${esc(niceDate(date))}'s mileage.</p>`}
    <label class="f">Company / place name</label><input class="f" name="name" required autocapitalize="words" value="${esc(conv ? conv.name : "")}">
    <div id="dupe"></div>
    <div class="two"><div><label class="f">Postcode</label><input class="f" name="postcode" autocapitalize="characters" value="${esc(conv ? conv.pc || "" : "")}"></div>
      <div><label class="f">Time there</label><input class="f" type="time" name="time" value="${esc(when)}"></div></div>
    <button type="button" class="btn block sec" id="diHere" style="margin-top:8px">📍 I'm here — fill in the postcode</button><div class="small" id="diMsg"></div>
    <label class="f">Save it as</label><select class="f" name="as" id="diAs">
      ${conv ? "" : '<option value="stop">Just a stop for my mileage</option>'}<option value="Lobby" ${conv ? "selected" : ""}>🛋 A lead in the Lobby</option><option value="">A customer (main list)</option></select>
    <div id="diMore" class="${conv ? "" : "hidden"}"><label class="f">Contact name (optional)</label><input class="f" name="contact" autocapitalize="words">
      <label class="f">Phone (optional)</label><input class="f" type="tel" name="phone">
      <label class="f">Note (optional)</label><textarea class="f" name="note" style="min-height:70px" placeholder="e.g. Sent by Sam at Beta — they hand-wrap gift boxes, interested in a sealer"></textarea></div>`,
    conv ? "Add to customers" : "Save drop-in", async fd => {
      const name = (fd.name || "").trim(); if (!name) throw new Error("add a name");
      const m = PC_FULL.exec((fd.postcode || "").replace(/\s/g, "")), pc = m ? (m[1] + " " + m[2]).toUpperCase() : (fd.postcode || "").toUpperCase().trim();
      const time = fd.time || when;
      if (fd.as === "stop") {
        ROAD.visits.push({id: uuid(), date, time, name, pc, src: "dropin", kind: "place"}); await saveRoad("visits");
        if (pc) ensureGeo([pc], true); toast("📍 Added to your mileage"); return;
      }
      const ev = await addEvent("company_new", null, {name, contact_name: fd.contact || "", phone: fd.phone || "", email: "", segment: fd.as || ""});
      const key = evCoKey(ev);
      if (pc) await addEvent("address_new", key, {label: "Main", line1: "", line2: "", city: "", county: "", postcode: pc, lines: pc});
      if (fd.note) await addEvent("note", key, {content: "📍 Drop-in visit: " + fd.note, customer: fd.contact || "", reference: "Drop-in", tags: "", flag: "4NONE"});
      if (conv) { conv.key = key; conv.kind = ""; conv.name = name; conv.pc = pc || conv.pc; await saveRoad("visits"); }
      else await recordVisit(key, date, time, "dropin");
      if (pc) ensureGeo([pc], true);
      toast(fd.as ? "🛋 Added to the Lobby and your mileage" : "🏢 Added to your customers and mileage"); location.replace(coHref(key)); return false;
    }, "road");
  const f = $("#frm");
  $("#diAs").onchange = e => $("#diMore").classList.toggle("hidden", e.target.value === "stop");
  f.name.oninput = () => { const n = norm(f.name.value), box = $("#dupe"); if (n.length < 3) { box.innerHTML = ""; return; }
    const hits = [...IDX.co.values()].filter(c => norm(c.name).includes(n) || n.includes(norm(c.name))).slice(0, 3);
    box.innerHTML = hits.length ? `<div class="banner soft" style="display:block;font-weight:500">Already on your list? ${hits.map(c => `<div><a href="#" data-isco="${esc(c._key)}"><b>${esc(c.name)}</b> — use this one ›</a></div>`).join("")}</div>` : "";
    box.querySelectorAll("[data-isco]").forEach(a => a.onclick = async e => { e.preventDefault(); const k = a.dataset.isco;
      if (conv) { ROAD.visits = ROAD.visits.filter(x => x.id !== conv.id); await saveRoad("visits"); }
      await recordVisit(k, date, f.time.value || when, "dropin"); toast("Added to your mileage"); location.replace(coHref(k)); }); };
  $("#diHere").onclick = () => { const msg = $("#diMsg"); msg.textContent = "Finding where you are…";
    navigator.geolocation.getCurrentPosition(async pos => { try {
        const r = await fetch(`https://api.postcodes.io/postcodes?lon=${pos.coords.longitude}&lat=${pos.coords.latitude}&limit=1&radius=300`), j = await r.json(), x = j.result && j.result[0];
        if (!x) { msg.textContent = "No postcode found right here — type it in."; return; } f.postcode.value = x.postcode; msg.textContent = `✓ ${x.postcode}`;
      } catch (e) { msg.textContent = "Couldn't look it up (no signal?) — type it in."; } },
      () => { msg.textContent = "Couldn't get your location."; }, {enableHighAccuracy: true, timeout: 12000, maximumAge: 60000}); };
});

// ---------- hooks into the rest of the app ----------
// Logged visits and signed sheets count as being on site (feeds mileage).
const _addEventCore = addEvent;
addEvent = async (type, coKey, data) => {
  const ev = await _addEventCore(type, coKey, data);
  try {
    if (type === "meeting" && data.status === "DONE") await recordVisit(evCoKey(ev), data.date || localDate(), data.time || localTime(), "visit");
    if (type === "signoff") await recordVisit(evCoKey(ev), localDate(), localTime(), "signoff");
  } catch (e) {}
  return ev;
};
// Today: today's plan card + "you seem to be at a planned stop" offer.
function todayPlanCard() {
  const d = localDate(), keys = (ROAD.plans[d] || []).filter(k => IDX.co.get(k));
  if (!keys.length) return `<a class="banner soft" href="#/plan">🗓 <span>Plan today's visits — route, briefs and mileage in one place</span><span class="chev">›</span></a>`;
  const done = keys.filter(k => ROAD.visits.some(v => v.key === k && v.date === d)).length;
  return `<h2>🗓 Today's plan <span class="r small">${done}/${keys.length} done · <a href="#/plan">open ›</a></span></h2><div class="list">${keys.map((k, i) => { const c = IDX.co.get(k), dn = ROAD.visits.some(v => v.key === k && v.date === d);
    return `<a class="row ${dn ? "pend" : ""}" href="#/brief/${encodeURIComponent(k)}"><div style="width:24px;height:24px;border-radius:50%;background:${dn ? "var(--green)" : "var(--red)"};color:#fff;font-weight:800;font-size:12px;display:flex;align-items:center;justify-content:center;flex:none">${dn ? "✓" : i + 1}</div><div class="m"><div class="t">${esc(c.name)}</div><div class="s">${dn ? "checked in" : esc(pcNote(d, k)) || "tap for the brief"}</div></div><span class="chev">›</span></a>`; }).join("")}</div>`;
}
async function nearStopCheck() {
  const d = localDate(), keys = (ROAD.plans[d] || []).filter(k => IDX.co.get(k) && !ROAD.visits.some(v => v.key === k && v.date === d));
  if (!keys.length || !navigator.permissions || !navigator.geolocation) return;
  try { const p = await navigator.permissions.query({name: "geolocation"}); if (p.state !== "granted") return; } catch (e) { return; }
  let here; try { here = await hereNow(8000); } catch (e) { return; }
  const near = keys.map(k => ({k, g: geoOf(companyPostcode(k))})).filter(x => x.g).map(x => ({k: x.k, d: miles(here, x.g)})).sort((a, b) => a.d - b.d)[0];
  if (!near || near.d > 0.6 || (location.hash || "#/") !== "#/") return;
  const c = IDX.co.get(near.k), host = $("#nearStop"); if (!host || !c) return;
  host.innerHTML = `<div class="banner green">📍 <span>Looks like you're at <b>${esc(c.name)}</b></span><button class="btn sm" style="margin-left:auto;background:#fff;color:var(--green)" id="nsBtn">Check in</button></div>`;
  $("#nsBtn").onclick = () => { checkIn(near.k); host.innerHTML = ""; };
}
// Nearby: "+🗓" adds a customer to today's plan.
document.addEventListener("click", async e => { const b = e.target.closest("[data-plan]"); if (!b) return; e.preventDefault(); e.stopPropagation();
  await addToPlan(localDate(), b.dataset.plan); toast("Added to today's plan"); });

// ---------- 🌙 wrap up the day ----------
route(/^#\/wrap$/, () => {
  setHeader("Wrap up the day", "#/home", "home");
  const d = localDate(), vs = visitsOn(d).filter(v => v.key), legs = dayLegs(d), mi = legs.reduce((s, l) => s + (+l.mi || 0), 0), rate = mileRateP();
  const unlogged = vs.filter(v => v.kind !== "office" && v.kind !== "place" && !visitLogged(v.key, d));
  const doneToday = PENDING.filter(e => e.type === "action_done" && String(e.created_at).slice(0, 10) === d).length;
  const tom = nextWorkday(1), tomPlan = (ROAD.plans[tom] || []).length, tomDue = scope().reduce((n, c) => n + openActions(c._key).filter(a => a.date === tom).length, 0);
  $("#view").innerHTML = `<div class="card" style="text-align:center"><div style="font-size:30px;font-weight:800">${vs.length} stop${vs.length === 1 ? "" : "s"} · ${mi.toFixed(1)} mi</div>
      <div class="small">${niceDate(d)}${rate ? ` · ${gbp(mi * rate / 100)} mileage` : ""}${doneToday ? ` · ${doneToday} action${doneToday === 1 ? "" : "s"} ticked off` : ""}</div></div>
    <h2>${unlogged.length ? "⚠ Not written up yet" : "✅ Every visit written up"} <span class="r small">${unlogged.length}</span></h2>
    <div class="list">${unlogged.map(v => `<div class="row"><div class="m"><div class="t">${esc(v.name)}</div><div class="s">${esc(v.time || "")}</div></div>
      <button class="btn sm green" data-quick="${esc(v.key)}" data-t="${esc(v.time || "")}" data-n="${esc(v.name)}">👍 Fine</button><a class="btn sm" href="#/add/meeting/${encodeURIComponent(v.key)}">📝</a></div>`).join("") || '<div class="empty">Nothing outstanding.</div>'}</div>
    <h2>📤 To send <span class="r small">${PENDING.length}</span></h2>
    <div class="card">${PENDING.length ? `${PENDING.length} item${PENDING.length === 1 ? "" : "s"} waiting for the CRM.<button class="btn block" id="wrapExp" style="margin-top:8px">📤 Export changes now</button>` : "Nothing waiting — the CRM is up to date."}</div>
    <h2>🌅 Tomorrow · ${esc(niceDate(tom))}</h2><div class="card small">${tomPlan} planned stop${tomPlan === 1 ? "" : "s"} · ${tomDue} action${tomDue === 1 ? "" : "s"} due
      <div style="display:flex;gap:6px;margin-top:8px"><a class="btn sm sec" href="#/plan/${tom}">🗓 Plan tomorrow</a><a class="btn sm sec" href="#/mileage">🚗 Mileage</a></div></div>`;
  $("#view").querySelectorAll("[data-quick]").forEach(b => b.onclick = async () => {
    await addEvent("meeting", b.dataset.quick, {date: d, time: b.dataset.t, location: "", contacts: (mainContact(b.dataset.quick) || {}).name || "", notes: "Visit",
      status: "DONE", meeting_type: "", films_seen: "", machines_seen: "", add_to_equipment: false}); toast(`✓ ${b.dataset.n} logged`); render(); });
  const ex = $("#wrapExp"); if (ex) ex.onclick = () => exportChanges();
});
// ---------- 🧪 samples left with a customer ----------
route(/^#\/samples\/(.+)$/, key => {
  const c = mustCo(key); if (!c) return;
  const usual = (typeof theirUsual === "function" ? theirUsual(key) : []).map(u => u.name);
  const films = catalogue().filter(p => p.section === "Film").map(p => p.name);
  form("Samples · " + c.name, "#/c/" + key, `${pplList(key)}
    <datalist id="spf">${[...new Set(usual.concat(films))].map(n => `<option value="${esc(n)}">`).join("")}</datalist>
    <label class="f">What film?</label><input class="f" name="spec" list="spf" required placeholder="e.g. 19µm · 450mm">
    <div class="two"><div><label class="f">How many</label><input class="f" name="quantity" type="number" inputmode="decimal" value="1"></div>
    <div><label class="f">Left with</label><input class="f" name="contact" list="ppl" value="${esc((mainContact(key) || {}).name || "")}"></div></div>
    <label class="f">Chase on</label><input class="f" type="date" name="chase_date" value="${nextWorkday(10)}">
    <label class="f">Notes</label><textarea class="f" name="notes" placeholder="e.g. trying it on the new tray line"></textarea>
    <div class="small" style="margin:4px">On the PC: a film trial on their Equipment tab, a note, and a chase action on that date.</div>`, "Save samples",
    async fd => { if (!(fd.spec || "").trim()) throw new Error("which film?");
      await addEvent("sample_left", key, {spec: fd.spec.trim(), quantity: +fd.quantity || 1, contact: fd.contact || "", chase_date: fd.chase_date || "", notes: fd.notes || "", date: localDate()}); });
});

// ---------- 📍 ARRIVED? When you open the app close to one of today's stops or meetings, ask once ----------
// Only if location is already allowed (never asks for permission). Postcodes are roughly the middle of a street/estate,
// so "close" defaults to 1 mile — near enough to be right, far enough not to fire at a petrol station on the way.
const arriveMiles = () => +(META.arriveMiles || 1);
let _arrBusy = false, _arrLastRun = 0;
function arrivalTargets() {
  const d = localDate(), out = new Map();
  for (const k of (ROAD.plans[d] || [])) if (IDX.co.get(String(k))) out.set(String(k), {key: String(k), m: null});
  for (const c of scope()) for (const m of meetings(c._key)) {
    if (m.date !== d || m.status === "DONE" || m.status === "CANCELLED" || isRemoteMeeting(m)) continue;
    const cur = out.get(c._key); if (!cur || !cur.m) out.set(c._key, {key: c._key, m});
  }
  const skip = (META.arrSkip && META.arrSkip.date === d) ? META.arrSkip.keys : {};
  return [...out.values()].filter(t => !ROAD.visits.some(v => v.key === t.key && v.date === d) && !(skip[t.key] > Date.now()));
}
async function arrivalCheck(force) {
  if (_arrBusy || !SNAP || document.visibilityState !== "visible" || META.arriveOff) return;
  if (!force && Date.now() - _arrLastRun < 90000) return;
  if ($("#sheet") && $("#sheet").classList.contains("open")) return;
  if (!navigator.permissions || !navigator.geolocation) return;
  try { const p = await navigator.permissions.query({name: "geolocation"}); if (p.state !== "granted") return; } catch (e) { return; }
  const targets = arrivalTargets().map(t => Object.assign(t, {g: geoOf(companyPostcode(t.key))})).filter(t => t.g);
  if (!targets.length) return;
  _arrBusy = true; _arrLastRun = Date.now();
  try {
    let here; try { here = await hereNow(10000); } catch (e) { return; }
    const near = targets.map(t => Object.assign(t, {d: miles(here, t.g)})).filter(t => t.d <= arriveMiles()).sort((a, b) => a.d - b.d)[0];
    if (!near || ($("#sheet") && $("#sheet").classList.contains("open"))) return;
    askArrived(near);
  } finally { _arrBusy = false; }
}
async function arrSkip(key, mins) {
  const d = localDate(); if (!META.arrSkip || META.arrSkip.date !== d) META.arrSkip = {date: d, keys: {}};
  META.arrSkip.keys[key] = mins ? Date.now() + mins * 60000 : Date.now() + 86400000; await saveMeta();
}
function askArrived(t) {
  const c = IDX.co.get(t.key), m = t.m;
  openSheet(`<b style="font-size:19px">📍 Arrived at ${esc(c.name)}?</b>
    <div class="small" style="margin:4px 0 14px">You're about ${t.d < 0.1 ? "right there" : t.d.toFixed(1) + " mi from their postcode"}${m ? ` · ${MEETING_ICON[m.meeting_type || ""] || "🤝"} ${esc(MEETING_TYPES[m.meeting_type || ""] || "Meeting")}${m.time ? " at " + esc(m.time) : ""}` : " · on today's plan"}</div>
    <button class="btn block green" id="arrYes">✓ Yes, I'm here</button>
    <button class="btn block sec" id="arrLater" style="margin-top:8px">Not yet — ask again in 30 min</button>
    <button class="btn block sec" id="arrNo" style="margin-top:8px">Just passing — don't ask today</button>`, el => {
    el.querySelector("#arrYes").onclick = async () => { await recordVisit(t.key, localDate(), localTime(), "checkin"); closeSheet(); setTimeout(() => meetingCard(t.key, m), 250); };
    el.querySelector("#arrLater").onclick = async () => { await arrSkip(t.key, 30); closeSheet(); };
    el.querySelector("#arrNo").onclick = async () => { await arrSkip(t.key, 0); closeSheet(); };
  });
}
// who you're here to see and what it's about — straight from the meeting as booked, plus the main contact and what's open
function meetingCard(key, m) {
  const c = IDX.co.get(String(key)), mc = mainContact(key), open = openActions(key).slice(0, 3);
  const note = typeof pcNote === "function" ? pcNote(localDate(), String(key)) : "";
  const who = (m && m.contacts) || (mc && mc.name) || "";
  openSheet(`<div class="small">📍 Checked in ${esc(localTime())} · added to today's mileage</div>
    <b style="font-size:20px;display:block;margin:4px 0 2px">${esc(c.name)}</b>
    ${m ? `<div style="font-weight:700">${MEETING_ICON[m.meeting_type || ""] || "🤝"} ${esc(MEETING_TYPES[m.meeting_type || ""] || "Meeting")}${m.time ? " · " + esc(m.time) : ""}</div>` : `<div class="small">On today's plan (no meeting booked)</div>`}
    ${siteInfoHtml(key, true)}
    <div class="card" style="margin:10px 0;background:var(--chip)">
      ${who ? `<div><b>👤 Meeting:</b> ${esc(who)}${mc && mc.name === who && mc.role ? ` <span class="small">(${esc(mc.role)})</span>` : ""}</div>` : ""}
      ${m && m.location ? `<div style="margin-top:4px"><b>📌 Where:</b> ${esc(m.location)}</div>` : ""}
      ${m && m.notes ? `<div style="margin-top:6px;white-space:pre-wrap">${esc(m.notes)}</div>` : ""}
      ${note ? `<div style="margin-top:6px"><b>🖥 Your note:</b> ${esc(note)}</div>` : ""}
      ${!who && !(m && (m.location || m.notes)) && !note ? `<div class="small">Nothing was written on the booking.</div>` : ""}</div>
    ${(lt => lt ? `<div class="small" style="margin-bottom:8px">${lt}</div>` : "")(lastTimeLine(key))}
    ${open.length ? `<div class="small" style="font-weight:700;margin-bottom:4px">Open for them</div>${open.map(a => `<div class="small">• ${a.date ? esc(niceDate(a.date)) + " — " : ""}${esc(a.note || "")}</div>`).join("")}` : ""}
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:12px">
      ${mc && dialable(mc.number) ? `<a class="btn sm sec" href="tel:${esc(digits(mc.number))}" data-call="${esc(key)}" data-num="${esc(mc.number)}">📞 ${esc(mc.name.split(" ")[0])}</a>` : ""}
      <a class="btn sm sec" href="#/brief/${encodeURIComponent(key)}" onclick="closeSheet()">📋 Brief</a>
      <a class="btn sm green" href="#/add/meeting/${encodeURIComponent(key)}${m && m.id && !m._pending ? "/" + encodeURIComponent(m.id) : ""}" onclick="closeSheet()">🤝 Log it after</a></div>
    <button class="btn block sec" style="margin-top:10px" onclick="closeSheet()">Close</button>`);
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") setTimeout(() => arrivalCheck(), 1200); });
setTimeout(() => arrivalCheck(true), 2500);
// setting (Settings page): how close counts as arrived, or off
function wireArrivePicker(root) { (root || document).querySelectorAll("[data-arr]").forEach(b => b.onclick = async () => { const v = +b.dataset.arr; META.arriveOff = !v; if (v) META.arriveMiles = v; await saveMeta(); render(); }); }

// ---------- 🚧 ON ARRIVAL: parking, sign-in, PPE — optional, only when it's worth knowing ----------
function siteInfo(key) {
  const ev = PENDING.filter(e => e.type === "site_info" && evCoKey(e) === String(key)).pop();
  if (ev) return String(ev.data.text || "");
  const c = IDX.co.get(String(key)); return String((c && c.site_info) || "");
}
function siteInfoHtml(key, compact) {
  const t = siteInfo(key);
  if (t) return `<div class="banner soft" style="margin:8px 0;align-items:flex-start;font-weight:500" data-site="${esc(key)}">🚧 <span><b>On arrival:</b> ${esc(t).replace(/\n/g, "<br>")}</span><span class="small" style="margin-left:auto">✎</span></div>`;
  return compact ? "" : `<a class="small" href="#" data-site="${esc(key)}" style="display:inline-block;margin:6px 0">＋ Add on-arrival info (parking, sign-in, PPE)</a>`;
}
function editSiteInfo(key) {
  const c = IDX.co.get(String(key)); if (!c) return;
  openSheet(`<b style="font-size:17px">🚧 On arrival · ${esc(c.name)}</b>
    <div class="small" style="margin:4px 0 10px">Anything worth knowing when you (or a colleague) turn up: where to park, gatehouse or sign-in, PPE, who to ask for. Leave it blank if there's nothing to say.</div>
    <textarea class="f" id="siTxt" rows="4" placeholder="e.g. Park in the visitor bays by unit 4, sign in at the gatehouse, safety boots needed">${esc(siteInfo(key))}</textarea>
    <button class="btn block green" id="siSave" style="margin-top:10px">Save</button><button class="btn block sec" onclick="closeSheet()" style="margin-top:8px">Cancel</button>`, el => {
    el.querySelector("#siSave").onclick = async () => {
      const t = el.querySelector("#siTxt").value.trim();
      if (t !== siteInfo(key)) { await addEvent("site_info", key, {text: t}); toast(t ? "Saved — goes to the CRM with your next export" : "Cleared"); }
      closeSheet(); render(); };
  });
}
document.addEventListener("click", e => { const b = e.target.closest("[data-site]"); if (!b) return; e.preventDefault(); editSiteInfo(b.dataset.site); });

// ---------- 💬 LAST TIME: one line at the top of the brief ----------
function lastTimeLine(key) {
  const d0 = localDate();
  const visits = meetings(key).filter(m => m.status === "DONE" && m.date && m.date <= d0).sort((a, b) => (b.date + (b.time || "")).localeCompare(a.date + (a.time || "")));
  const ns = notes(key).filter(n => n.content);
  const v = visits[0], n = ns[0];
  const clip = t => { t = String(t || "").replace(/\s+/g, " ").trim(); return t.length > 140 ? t.slice(0, 137).replace(/\s\S*$/, "") + "…" : t; };
  if (v && (!n || v.date >= n.date)) {
    const txt = clip(v.notes) || clip(n && n.date === v.date ? n.content : "");
    return `🤝 Last visit ${esc(niceDate(v.date))}${v.contacts ? " with " + esc(v.contacts) : ""}${txt ? ": " + esc(txt) : ""}`;
  }
  if (n) return `💬 Last note ${esc(niceDate(n.date))}${n.customer_name ? " with " + esc(n.customer_name) : ""}: ${esc(clip(n.content))}`;
  return "";
}

// ---------- ⏰ RUNNING LATE: big buttons, two taps, opens a text ready to send ----------
const isMobileNo = n => /^(\+?44|0)7\d{9}$/.test(digits(n).replace(/^\+/, "+"));
function lateContact(key, m) {
  const ppl = people(key), want = String((m && m.contacts) || "").split(/[,&/]| and /i)[0].trim().toLowerCase();
  const byName = want ? ppl.find(p => p.name.toLowerCase() === want) || ppl.find(p => p.name.toLowerCase().split(" ")[0] === want.split(" ")[0]) : null;
  const pick = p => p ? (p.numbers.find(x => isMobileNo(x.number)) || null) : null;
  let p = byName, num = pick(byName);
  if (!num) { const mc = ppl.find(x => x.is_main_contact) || ppl[0]; if (mc && pick(mc)) { p = byName || mc; num = pick(mc); } }
  if (!num) for (const x of ppl) { const n = pick(x); if (n) { p = p || x; num = n; break; } }
  const first = ((want && want.split(" ")[0]) || (p && p.name) || "").split(" ")[0];
  return {first: first ? first[0].toUpperCase() + first.slice(1) : "", number: num ? num.number : "", who: p ? p.name : ""};
}
function lateTexts(first, x) {
  const n = first ? " " + first : "";
  return [`Sorry${n}, traffic is heavy, about ${x} mins away. See you shortly!`,
          `Sorry${n}, got held up in the office, about ${x} mins away.`,
          `Hi${n}, my ETA is about ${x} mins, hope that's alright. See you soon.`];
}
function runningLate(key, m) {
  const c = IDX.co.get(String(key)); if (!c) return;
  if (!m) m = meetings(key).filter(x => x.date === localDate() && x.status !== "DONE")[0] || null;
  const lc = lateContact(key, m);
  let mins = META.lateMins || 15;
  const draw = el => {
    const t = lateTexts(lc.first, mins);
    el.querySelector("#lateBody").innerHTML = `
      <div class="small" style="font-weight:700;margin:2px 0 6px">How late?</div>
      <div style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px">${[15, 20, 30, 40].map(x => `<button class="btn" data-lm="${x}" style="min-height:62px;padding:6px 0;flex-direction:column;gap:0;font-size:22px;font-weight:800;${x === mins ? "background:var(--ink,#111827);color:#fff" : "background:var(--chip);color:inherit"}">${x}<div style="font-size:11px;font-weight:600">mins</div></button>`).join("")}</div>
      <div class="small" style="font-weight:700;margin:14px 0 6px">Tap a message to send it${lc.number ? ` to ${esc(lc.who)}` : ""}</div>
      ${t.map((x, i) => `<a class="btn block ${i ? "sec" : "green"}" style="min-height:64px;text-align:left;font-size:16px;line-height:1.3;padding:12px 14px;margin-bottom:8px;white-space:normal;display:flex;align-items:center"
         href="${lc.number ? `sms:${esc(digits(lc.number))}&body=${encodeURIComponent(x)}` : `sms:&body=${encodeURIComponent(x)}`}" data-latesent="1">${esc(x)}</a>`).join("")}
      ${lc.number ? "" : `<div class="banner soft">📵 <span>No mobile number on file for ${esc(c.name)} — the text opens without a recipient; pick them in Messages.</span></div>`}`;
    el.querySelectorAll("[data-lm]").forEach(b => b.onclick = async () => { mins = +b.dataset.lm; META.lateMins = mins; await saveMeta(); draw(el); });
    el.querySelectorAll("[data-latesent]").forEach(a => a.addEventListener("click", () => setTimeout(closeSheet, 300)));
  };
  openSheet(`<b style="font-size:19px">⏰ Running late · ${esc(c.name)}</b>${m && m.time ? `<div class="small">Meeting at ${esc(m.time)}</div>` : ""}<div id="lateBody" style="margin-top:10px"></div>
    <button class="btn block sec" onclick="closeSheet()" style="min-height:52px;margin-top:4px">Cancel</button>`, el => draw(el));
}

// ---------- 📶 READY FOR NO SIGNAL: when a snapshot loads (on Wi-Fi), put every customer on the map now ----------
async function readyForNoSignal() {
  const pcs = [...new Set(scope().map(c => companyPostcode(c._key)).filter(Boolean).concat([homePc(), officePc()].filter(Boolean)))];
  try { await ensureGeo(pcs, true); } catch (e) {}
  try { await prefetchPlanMiles(); } catch (e) {}
  META.readyAt = nowIso(); await saveMeta();
}
// real road miles for the planned days' legs, fetched while there's signal (mileage then needs none)
async function prefetchPlanMiles() {
  if (navigator.onLine === false) return 0;
  const days = [...new Set([localDate(), nextWorkday(1), nextWorkday(2)])], pairs = [];
  for (const d of days) {
    const keys = planFor(d).filter(k => IDX.co.get(k)); if (!keys.length) continue;
    const ends = dayEnds(ROAD.mileage[d] || {}), sp = endPoint(ends.s), ep = endPoint(ends.e);
    const pts = [sp && sp.pc, ...keys.map(k => companyPostcode(k)), ep && ep.pc].filter(Boolean);
    for (let i = 1; i < pts.length; i++) { const a = pts[i - 1], b = pts[i];
      if (a !== b && ROAD.dist[distKey(a, b)] == null && geoOf(a) && geoOf(b)) pairs.push([a, b]); }
  }
  let n = 0;
  for (const [a, b] of pairs.slice(0, 30)) { try { await roadMiles(a, b); n++; } catch (e) { break; } }
  if (n) await saveRoad("dist");
  return n;
}

// ---------- 📄 DAY SHEET: the day's stops on one PDF, to keep in Files for no-signal days ----------
async function daySheet(d) {
  await loadJsPDF();
  const keys = planFor(d).filter(k => IDX.co.get(k)), mts = meetingsOn(d);
  const {jsPDF} = window.jspdf, doc = new jsPDF({unit: "pt", format: "a4"});
  const W = 595.28, L = 40, R = W - 40, CW = R - L; let y = 50;
  const line = (t, size = 9.5, style = "normal", col = [20, 24, 32], gap = 2) => {
    doc.setFont("helvetica", style); doc.setFontSize(size); doc.setTextColor(...col);
    const w = doc.splitTextToSize(pdfSafe(t), CW - 22);
    if (y + w.length * size * 1.25 > 800) { doc.addPage(); y = 50; }
    doc.text(w, L + 22, y); y += w.length * size * 1.25 + gap; };
  doc.setFont("times", "bold"); doc.setFontSize(22); doc.setTextColor(215, 25, 45); doc.text("KEMPNER", L, y);
  doc.setFont("helvetica", "bold"); doc.setFontSize(13); doc.setTextColor(20, 24, 32);
  const [yy, mo, dd] = d.split("-").map(Number), dt = new Date(yy, mo - 1, dd);
  doc.text(pdfSafe(`Day sheet - ${["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"][dt.getDay()]} ${longDate(dt)}`), R, y, {align: "right"}); y += 10;
  doc.setDrawColor(220); doc.line(L, y, R, y); y += 22;
  keys.forEach((k, i) => {
    const c = IDX.co.get(k), a = rows("addresses", k)[0], t = stopTime(d, k, mts);
    if (y > 700) { doc.addPage(); y = 50; }
    doc.setFillColor(215, 25, 45); doc.circle(L + 8, y - 4, 8, "F"); doc.setTextColor(255); doc.setFont("helvetica", "bold"); doc.setFontSize(9);
    doc.text(String(i + 1), L + 8, y - 1, {align: "center"});
    line(`${c.name}${t ? "   " + t : ""}`, 12, "bold", [20, 24, 32], 1);
    const addr = a ? (a.lines || "").replace(/\n/g, ", ") : ""; if (addr) line(addr, 9.5, "normal", [70, 78, 90]);
    const ppl = people(k).slice(0, 3).map(p => `${p.name}${p.numbers && p.numbers[0] ? " " + p.numbers[0].number : ""}`).join("  |  ");
    if (ppl) line(ppl, 9.5);
    const si = siteInfo(k); if (si) line("On arrival: " + si, 9.5, "bold", [150, 90, 0]);
    const lt = lastTimeLine(k).replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/^\S+\s/, "");
    if (lt) line(lt, 9, "italic", [90, 98, 110]);
    const oa = openActions(k).slice(0, 3); if (oa.length) line("To do: " + oa.map(x => x.note).join("; "), 9);
    y += 10; doc.setDrawColor(235); doc.line(L + 22, y - 6, R, y - 6); y += 6;
  });
  if (!keys.length) line("No stops planned.", 11);
  const f = dataUriToFile(doc.output("datauristring"), `Day sheet ${d}.pdf`, "application/pdf");
  await shareFile(f);
}
// stops today / next work day that the phone can't place (no postcode, or a postcode it couldn't find)
function stopsNotReady() {
  const out = [];
  for (const d of [...new Set([localDate(), nextWorkday(1)])]) {
    const keys = new Set((ROAD.plans[d] || []).map(String));
    for (const c of scope()) for (const m of meetings(c._key)) if (m.date === d && m.status !== "DONE" && !isRemoteMeeting(m)) keys.add(c._key);
    for (const k of keys) { const c = IDX.co.get(k); if (!c) continue; const pc = companyPostcode(k);
      if (!pc || (GEO[pc] && GEO[pc].none)) out.push({d, key: k, name: c.name, why: pc ? "postcode not found" : "no postcode"}); }
  }
  return out;
}

// ---------- 🎞 Film check: what they said about a film the tracker thinks is due (same as the PC's Film check) ----------
function filmCheckSuggest(f, outcome, rollsLeft, daysLeft) {
  const add = n => { const d = new Date(); d.setDate(d.getDate() + n); while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1); return localDate(d); };
  const usual = f.last_qty && f.interval_days ? f.last_qty / f.interval_days : 0;
  const since = f.last_order ? Math.round((Date.now() - new Date(f.last_order + "T12:00").getTime()) / 864e5) : 0;
  if (outcome === "stock") {
    let run = null, rate = 0;
    if (daysLeft != null) run = daysLeft;
    else if (rollsLeft != null) {
      rate = (f.last_qty && since >= 7 && f.last_qty - rollsLeft > 0) ? (f.last_qty - rollsLeft) / since : usual;
      if (rate > 0) run = Math.round(rollsLeft / rate);
    }
    if (run != null) {
      const n = Math.min(120, Math.max(2, run - 3));
      let why = `a few days before they run out (~${run}d)`;
      if (rate && usual && rollsLeft != null) why += rate < usual * 0.8 ? " · slower than usual" : rate > usual * 1.2 ? " · quicker than usual" : "";
      return [add(n), why];
    }
    return [add(10), "10 days — no amount given"];
  }
  if (outcome === "order") return [add(3), "chase the PO if it hasn't come in"];
  if (outcome === "no_answer") return [add(2), "try again in a couple of days"];
  if (outcome === "elsewhere") return [add(60), "win-back call in ~2 months"];
  return [add(7), ""];
}
route(/^#\/filmcheck\/([^/]+)(?:\/(\d+))?$/, (key, idx) => {
  const c = mustCo(key); if (!c) return;
  const films = (view(key) || {}).films || [];
  if (!films.length) { form("Film check · " + c.name, "#/c/" + key, `<div class="empty">No tracked film for ${esc(c.name)} yet — it appears here once they've ordered film.</div>`, "OK", async () => true); return; }
  const rank = f => ({overdue: 0, due: 1, checked: 2, ok: 3}[f.state] ?? 4);
  let fi = idx != null ? +idx : films.indexOf([...films].sort((a, b) => rank(a) - rank(b))[0]);
  const stTxt = f => f.state === "overdue" ? `overdue ${-f.days_until}d` : f.state === "due" ? `due in ${f.days_until}d` : f.state === "checked" ? "checked" : f.state === "elsewhere" ? "buying elsewhere" : f.next_due ? "next ~" + niceDate(f.next_due) : "";
  form("Film check · " + c.name, "#/c/" + key, `
    ${films.length > 1 ? `<label class="f">Which film?</label>${opt("film", films.map((f, i) => [i, `${esc(f.name)}<br><span class="small">${esc(stTxt(f))}</span>`]), fi)}` : `<div style="font-weight:700;margin:6px 2px">${esc(films[0].name)} <span class="small">${esc(stTxt(films[0]))}</span></div>`}
    <div class="small" id="fcInfo" style="margin:4px 2px"></div>
    <label class="f">What did they say?</label>${opt("outcome", [["stock", "✓ Has stock"], ["order", "🛒 Wants to order"], ["no_answer", "📵 No answer"], ["elsewhere", "⇄ Elsewhere"]], "")}
    <div id="fcStock" style="display:none">
      <div class="two"><div><label class="f">Rolls left</label><input class="f" name="rolls_left" type="number" inputmode="decimal" min="0" placeholder="e.g. 5"></div>
      <div><label class="f">…or enough for</label><div style="display:flex;gap:6px"><input class="f" name="dur" type="number" inputmode="numeric" min="0" style="flex:1" placeholder="2">
        <select class="f" name="unit" style="flex:1"><option value="7">weeks</option><option value="1">days</option><option value="30">months</option></select></div></div></div>
      <label style="display:flex;gap:8px;align-items:center;margin:8px 2px"><input type="checkbox" name="quiet" value="1"> Quiet spell — don't let it slow their usual pace</label>
    </div>
    <div id="fcElse" style="display:none">
      <label class="f">Who with? (optional)</label><input class="f" name="competitor">
      <label class="f">Why?</label>${opt("reason", [["Price", "Price"], ["Delivery", "Delivery"], ["Quality", "Quality"], ["Other", "Other"]], "")}
      <div class="small" style="margin:4px 2px">Comes off the overdue list on the PC and gets a win-back action instead. Their next order puts it back to normal.</div>
    </div>
    <label class="f" id="fcWhenL">Check again</label><input class="f" type="date" name="next_check">
    <div class="small" id="fcWhy" style="margin:4px 2px"></div>
    <label style="display:flex;gap:8px;align-items:center;margin:8px 2px"><input type="checkbox" name="add_action" value="1" checked> <span id="fcActL">Add a 'Film check' action on that date</span></label>
    <label class="f">Note (optional)</label><textarea class="f" name="note" placeholder="e.g. quiet month, busy again in January"></textarea>`, "Save check",
    async fd => {
      const f = films[fd.film != null ? +fd.film : fi];
      if (!fd.outcome) throw new Error("pick what they said");
      if (!fd.next_check) throw new Error("pick a check-again date");
      const rl = fd.rolls_left !== "" && fd.rolls_left != null ? +fd.rolls_left : null;
      const dl = rl == null && fd.dur ? Math.round(+fd.dur * +(fd.unit || 7)) : null;
      await addEvent("film_check", key, {product_ids: f.product_ids, film_name: f.name, outcome: fd.outcome,
        rolls_left: fd.outcome === "stock" ? rl : null, days_left: fd.outcome === "stock" ? dl : null,
        quiet: fd.outcome === "stock" && !!fd.quiet, next_check: fd.next_check, add_action: !!fd.add_action,
        competitor: fd.outcome === "elsewhere" ? (fd.competitor || "") : "", reason: fd.outcome === "elsewhere" ? (fd.reason || "") : "",
        note: fd.note || "", date: localDate()});
    });
  const frm = $("#frm"); let userDate = false;
  const val = n => { const el = frm.querySelector(`[name="${n}"]:checked`) || frm.querySelector(`[name="${n}"]`); return el ? el.value : ""; };
  const refresh = () => {
    const sel = frm.querySelector('[name="film"]:checked'); if (sel) fi = +sel.value;
    const f = films[fi], o = (frm.querySelector('[name="outcome"]:checked') || {}).value || "";
    const u = f.last_qty && f.interval_days ? f.last_qty / f.interval_days : 0;
    $("#fcInfo").innerHTML = [f.last_order ? `Last order ${esc(niceDate(f.last_order))}${f.last_qty ? " · " + num(f.last_qty) + " rolls" : ""}` : "",
      u ? (u >= 0.95 ? `usually ~${u.toFixed(1)} rolls/day` : `usually ~1 roll every ${(1 / u).toFixed(1)} days`) : "",
      f.last_check ? "Last time: " + esc(f.last_check) : ""].filter(Boolean).join(" · ");
    $("#fcStock").style.display = o === "stock" ? "" : "none";
    $("#fcElse").style.display = o === "elsewhere" ? "" : "none";
    $("#fcWhenL").textContent = o === "elsewhere" ? "Win-back call" : "Check again";
    $("#fcActL").textContent = o === "elsewhere" ? "Add a 'Win back film' action on that date" : "Add a 'Film check' action on that date (moves any open one)";
    const rlv = val("rolls_left"), du = val("dur");
    const [d, why] = filmCheckSuggest(f, o, rlv !== "" ? +rlv : null, rlv === "" && du !== "" ? Math.round(+du * +(val("unit") || 7)) : null);
    if (!userDate && o) frm.querySelector('[name="next_check"]').value = d;
    $("#fcWhy").textContent = o ? `Suggested ${niceDate(d)} — ${why}` : "";
  };
  frm.addEventListener("change", e => { if (e.target.name === "next_check") userDate = true; else if (e.target.name === "outcome" || e.target.name === "film") userDate = false; refresh(); });
  frm.addEventListener("input", e => { if (["rolls_left", "dur"].includes(e.target.name)) { if (e.target.name === "rolls_left" && e.target.value) frm.querySelector('[name="dur"]').value = ""; if (e.target.name === "dur" && e.target.value) frm.querySelector('[name="rolls_left"]').value = ""; refresh(); } });
  refresh();
});
