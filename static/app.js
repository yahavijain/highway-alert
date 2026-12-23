"use strict";
/* Highway Alert - driver app. Talks to the FastAPI backend on the same origin. */

const $ = s => document.querySelector(s);
const rnd = () => Math.floor(Math.random() * 100000);
const q = new URLSearchParams(location.search);

const ALERT_KM = 5;
const DIRS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

let realId = localStorage.getItem("vid") || "car" + rnd();
localStorage.setItem("vid", realId);
let vid = realId;
let mode = "idle";                 // idle | gps | fixed | sim
let pos = null, prev = null, firstFix = true, lastSent = 0;
let watchId = null, simTimer = null, alertTimer = null;
let accidents = [];
const spoken = new Set();

/* ---------------- map ---------------- */
const map = L.map("map", { zoomControl: false }).setView([28.6139, 77.2090], 11);
L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19,
  attribution: "&copy; OpenStreetMap contributors"
}).addTo(map);

const meIcon = L.divIcon({
  className: "", iconSize: [26, 26], iconAnchor: [13, 13],
  html: '<div class="me-marker"><span class="halo"></span><span class="arrow"></span><span class="core"></span></div>'
});
const accIcon = L.divIcon({
  className: "", iconSize: [26, 26], iconAnchor: [13, 13],
  html: '<div class="acc-marker"><i></i><span></span></div>'
});
const meMarker = L.marker([0, 0], { icon: meIcon, zIndexOffset: 1000 });
const accLayer = L.layerGroup().addTo(map);

/* ---------------- helpers ---------------- */
function toast(msg, kind = "") {
  const t = $("#toast");
  t.textContent = msg; t.className = "toast " + kind; t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (t.hidden = true), 4200);
}
const rad = d => d * Math.PI / 180;
function metres(a, b) {
  const dp = rad(b.lat - a.lat), dl = rad(b.lon - a.lon);
  const h = Math.sin(dp / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dl / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}
function bearing(a, b) {
  const dl = rad(b.lon - a.lon);
  const y = Math.sin(dl) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(dl);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}
function ago(iso) {
  const m = Math.max(0, Math.round((Date.now() - new Date(iso)) / 60000));
  return m < 1 ? "just now" : m < 60 ? m + " min ago" : Math.round(m / 60) + " h ago";
}
function setStatus(text, cls = "") {
  $("#gpsText").textContent = text;
  $("#gps").className = "pill " + cls;
}
function setTrackButton(on) {
  const b = $("#trackBtn");
  b.classList.toggle("on", on);
  b.querySelector("span").textContent = on ? "Stop tracking" : "Start tracking";
  b.querySelector("use").setAttribute("href", on ? "#i-stop" : "#i-nav");
}

/* ---------------- position ---------------- */
function setPos(lat, lon, heading) {
  const now = { lat, lon };
  // GPS has no heading when standing still, so work it out from the last movement
  if (heading == null || isNaN(heading)) {
    heading = pos ? pos.heading : 0;
    if (prev && metres(prev, now) > 10) { heading = bearing(prev, now); prev = now; }
    else if (!prev) prev = now;
  } else prev = now;
  pos = { lat, lon, heading };

  meMarker.setLatLng([lat, lon]).addTo(map);
  const el = meMarker.getElement();
  if (el) el.querySelector(".me-marker").style.setProperty("--h", heading + "deg");
  $("#hdg").textContent = Math.round(heading) + "° " + DIRS[Math.round(heading / 45) % 8];
  if (firstFix && mode !== "sim") { map.setView([lat, lon], 14); firstFix = false; }
  if (mode === "sim") map.panTo([lat, lon], { animate: true, duration: 1.5 });
  renderList();
  sendLocation();
}
function sendLocation(force = false) {
  if (!pos || (!force && Date.now() - lastSent < 3000)) return;   // server allows 60 updates / minute
  lastSent = Date.now();
  const f = new FormData();
  f.append("vehicle_id", vid); f.append("lat", pos.lat); f.append("lon", pos.lon); f.append("heading", pos.heading);
  fetch("/location", { method: "POST", body: f }).catch(() => {});
}

/* ---------------- tracking modes ---------------- */
function stopTracking() {
  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  clearInterval(simTimer); clearInterval(alertTimer);
  watchId = simTimer = alertTimer = null;
  mode = "idle"; vid = realId;
  spoken.clear();
  if (wake) { wake.release().catch(() => {}); wake = null; }
  hideAlert(); setTrackButton(false); setStatus("Not tracking");
  $("#simBtn").lastChild.textContent = "Simulate a drive";
}
function startAlerts() {
  clearInterval(alertTimer);
  alertTimer = setInterval(checkAlerts, 3000);
  checkAlerts();
}
function startGps() {
  if (!navigator.geolocation) return toast("This browser has no GPS.", "warn");
  mode = "gps"; setTrackButton(true); setStatus("Tracking as " + vid, "on");
  watchId = navigator.geolocation.watchPosition(
    p => setPos(p.coords.latitude, p.coords.longitude, p.coords.heading),
    e => { toast("Location error: " + e.message, "warn"); stopTracking(); },
    { enableHighAccuracy: true, maximumAge: 1000 });
  startAlerts();
}
function startFixed() {                       // ?lat=..&lon=..&heading=.. in the address bar
  mode = "fixed"; vid = "demo" + rnd(); setTrackButton(true); setStatus("Fixed position", "on");
  const go = () => setPos(+q.get("lat"), +q.get("lon"), +(q.get("heading") || 0));
  go(); simTimer = setInterval(go, 5000); startAlerts();
}
function startSim() {
  if (mode === "sim") return stopTracking();
  if (!accidents.length) return toast("No active accident to drive towards. Report a photo first.", "warn");
  stopTracking();
  const target = accidents[0];
  mode = "sim"; vid = "sim" + rnd(); firstFix = false;
  let lat = target.lat - 6 / 111.32;          // start 6 km south of the accident, driving north
  const lon = target.lon;
  map.fitBounds([[lat, lon], [target.lat, target.lon]], { padding: [80, 80] });
  setTrackButton(true); setStatus("Simulated drive", "sim");
  $("#simBtn").lastChild.textContent = "Stop simulation";
  setPos(lat, lon, 0); sendLocation(true);
  simTimer = setInterval(() => {
    lat += 0.2 / 111.32;                       // 200 m every 2 s (sped up for the demo)
    setPos(lat, lon, 0); sendLocation(true);
    if (lat > target.lat + 2 / 111.32) { toast("Drive finished: you passed the accident.", "ok"); stopTracking(); }
  }, 2000);
  startAlerts();
  toast("Driving north towards the accident. The alert appears inside 5 km.");
}
$("#trackBtn").addEventListener("click", () => {
  unlockSound();
  if (mode === "idle") { startGps(); keepAwake(); } else stopTracking();
});
$("#simBtn").addEventListener("click", () => { unlockSound(); startSim(); if (mode !== "idle") keepAwake(); });
$("#soundBtn").addEventListener("click", () =>
  unlockSound().then(() => announce("Accident alert test. Slow down and keep a safe distance.")));

/* ---------------- sound: beep + voice ---------------- */
function makeBeep() {                         // builds a short two-tone beep (a WAV file) in memory
  const rate = 22050, tones = [[880, 0.18], [0, 0.06], [880, 0.18], [0, 0.06], [1175, 0.3]];
  const n = tones.reduce((s, t) => s + Math.floor(rate * t[1]), 0);
  const buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const str = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVEfmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, n * 2, true);
  let o = 44;
  tones.forEach(([f, d]) => {
    const m = Math.floor(rate * d);
    for (let i = 0; i < m; i++, o += 2) {
      const env = Math.min(1, i / 200, (m - i) / 200);          // fade in and out, no clicks
      v.setInt16(o, f ? Math.sin(2 * Math.PI * f * i / rate) * 0.8 * env * 32767 : 0, true);
    }
  });
  return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
}
const beep = new Audio(makeBeep());
beep.preload = "auto";
let unlocking = null;
function unlockSound() {                      // run inside a tap: phones block sound until the user touches the page
  if (unlocking) return unlocking;
  try { const u = new SpeechSynthesisUtterance(" "); u.volume = 0; speechSynthesis.speak(u); } catch (e) {}
  beep.muted = true;
  unlocking = Promise.resolve(beep.play())
    .then(() => { beep.pause(); beep.currentTime = 0; })
    .catch(() => { unlocking = null; })
    .finally(() => { beep.muted = false; });
  return unlocking;
}
function announce(text) {                     // beep first (takes over the audio from music), then speak
  const speak = () => {
    try {
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = "en-IN"; u.rate = 0.95; u.volume = 1;
      speechSynthesis.speak(u);
    } catch (e) {}
  };
  beep.currentTime = 0;
  Promise.resolve(beep.play()).then(() => setTimeout(speak, 850)).catch(speak);
}
let wake = null;                              // keep the screen on while tracking, so the phone keeps sending GPS
async function keepAwake() { try { wake = await navigator.wakeLock.request("screen"); } catch (e) {} }
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && mode !== "idle") keepAwake();
});

/* ---------------- alerts ---------------- */
function showAlert(a) {
  $("#alertTitle").textContent = "Accident " + a.distance_km.toFixed(1) + " km ahead";
  $("#alertBar").style.width = Math.max(4, Math.min(100, 100 * (1 - a.distance_km / ALERT_KM))) + "%";
  $("#alert").hidden = false; document.body.classList.add("alerting");
  if (!spoken.has(a.accident_id)) {
    spoken.add(a.accident_id);
    announce(a.message);
    if (navigator.vibrate) navigator.vibrate([250, 120, 250]);
  }
}
function hideAlert() { $("#alert").hidden = true; document.body.classList.remove("alerting"); }
async function checkAlerts() {
  try {
    const res = await fetch("/alerts/" + vid);
    if (!res.ok) return;
    const r = await res.json();
    if (r.alerts.length) showAlert(r.alerts.sort((x, y) => x.distance_km - y.distance_km)[0]);
    else { hideAlert(); }
  } catch (e) { /* try again in 3 s */ }
}

/* ---------------- accidents on the map ---------------- */
async function loadAccidents() {
  try {
    const res = await fetch("/accidents");
    if (!res.ok) return;
    accidents = await res.json();
    accLayer.clearLayers();
    for (const a of accidents) {
      L.circle([a.lat, a.lon], { radius: ALERT_KM * 1000, color: "#ff4d4f", weight: 1, dashArray: "4 6",
        fillColor: "#ff4d4f", fillOpacity: 0.07, interactive: false }).addTo(accLayer);
      L.marker([a.lat, a.lon], { icon: accIcon })
        .bindPopup("<b>Accident #" + a.id + "</b><br>" + Math.round(a.confidence * 100) + "% confidence · " +
                   a.reports + " report" + (a.reports === 1 ? "" : "s") + "<br>" + ago(a.created_at))
        .addTo(accLayer);
    }
    $("#count").textContent = accidents.length;
    renderList();
  } catch (e) { /* ignore */ }
}

/* ---------------- sheets ---------------- */
function openSheet(id) { $(id).hidden = false; }
function closeSheets() { document.querySelectorAll(".sheet").forEach(s => (s.hidden = true)); }
document.querySelectorAll("[data-close]").forEach(b => b.addEventListener("click", closeSheets));
document.querySelectorAll(".sheet").forEach(s => s.addEventListener("click", e => { if (e.target === s) closeSheets(); }));
document.addEventListener("keydown", e => { if (e.key === "Escape") closeSheets(); });

function renderList() {
  const box = $("#accList");
  if (!accidents.length) { box.innerHTML = '<div class="empty">No verified accidents right now. Roads look clear.</div>'; return; }
  box.innerHTML = "";
  const rows = accidents.map(a => ({ a, d: pos ? metres(pos, a) / 1000 : null }))
                        .sort((x, y) => (x.d ?? 0) - (y.d ?? 0));
  for (const { a, d } of rows) {
    const el = document.createElement("div");
    el.className = "acc-item";
    el.innerHTML = '<span class="badge"><svg class="ic"><use href="#i-alert"/></svg></span><div><b></b><small></small></div><button>Show</button>';
    el.querySelector("b").textContent = "Accident #" + a.id + (d != null ? " · " + d.toFixed(1) + " km away" : "");
    el.querySelector("small").textContent = Math.round(a.confidence * 100) + "% confidence · " + a.reports +
      " report" + (a.reports === 1 ? "" : "s") + " · " + ago(a.created_at);
    el.querySelector("button").addEventListener("click", () => { closeSheets(); map.flyTo([a.lat, a.lon], 14); });
    box.appendChild(el);
  }
}
$("#listBtn").addEventListener("click", () => { renderList(); openSheet("#listSheet"); });

/* ---------------- report a photo ---------------- */
function ensureLocation() {
  if (pos) return Promise.resolve(pos);
  return new Promise(resolve => {
    if (!navigator.geolocation) { toast("This browser has no GPS.", "warn"); return resolve(null); }
    navigator.geolocation.getCurrentPosition(
      p => { setPos(p.coords.latitude, p.coords.longitude, p.coords.heading); resolve(pos); },
      () => { toast("Allow location access so the report has a position.", "warn"); resolve(null); },
      { enableHighAccuracy: true, timeout: 8000 });
  });
}
function ring(pct, cls) {
  const c = 2 * Math.PI * 37;
  return '<div class="ring"><svg viewBox="0 0 90 90"><circle class="bg" cx="45" cy="45" r="37"/>' +
    '<circle class="fg" cx="45" cy="45" r="37" stroke-dasharray="' + c + '" stroke-dashoffset="' + c +
    '" data-to="' + c * (1 - pct / 100) + '"/></svg><b>' + pct + '%</b></div>';
}
function showResult(html, cls) {
  const body = $("#reportBody");
  body.innerHTML = '<div class="result ' + cls + '">' + html + "</div>";
  const fg = body.querySelector(".fg");
  if (fg) requestAnimationFrame(() => requestAnimationFrame(() => (fg.style.strokeDashoffset = fg.dataset.to)));
}
$("#photo").addEventListener("change", async e => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  const loc = await ensureLocation();
  if (!loc) return;
  $("#preview").src = URL.createObjectURL(file);
  $("#reportBody").innerHTML = '<div class="analysing"><span class="spinner"></span>Analysing the photo with the YOLO26 detector…</div>';
  openSheet("#reportSheet");
  const f = new FormData();
  f.append("file", file); f.append("lat", loc.lat); f.append("lon", loc.lon);
  try {
    const res = await fetch("/report", { method: "POST", body: f });
    if (res.status === 429) return showResult("<div><h3>Slow down</h3><p>Too many reports from this device. Please wait a minute and try again.</p></div>", "err");
    const r = await res.json();
    if (!res.ok) return showResult("<div><h3>Could not use this photo</h3><p>" + (r.detail || "Upload failed.") + "</p></div>", "err");
    if (r.verified) {
      const n = r.accident.reports;
      showResult(ring(Math.round(r.accident.confidence * 100), "ok") +
        "<div><h3>Accident verified</h3><p>" + n + " report" + (n === 1 ? "" : "s") +
        " merged into this accident. Drivers within 5 km who are heading towards it are being alerted.</p></div>", "ok");
      loadAccidents();
    } else {
      showResult(ring(Math.round(r.confidence * 100), "no") +
        "<div><h3>Not verified</h3><p>The detector is not sure this shows an accident. Try a closer, clearer photo.</p></div>", "no");
    }
    $("#reportBody").insertAdjacentHTML("beforeend", '<div class="thresh">A photo is accepted when the detector confidence is at least 50%.</div>');
  } catch (err) {
    showResult("<div><h3>Network error</h3><p>Check your connection and try again.</p></div>", "err");
  }
});

/* ---------------- start ---------------- */
loadAccidents();
setInterval(loadAccidents, 5000);
if (q.has("lat") && q.has("lon")) startFixed();