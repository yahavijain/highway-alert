"use strict";
const $ = (s) => document.querySelector(s);
const POLL_MS = 5000;

let key = "";
try { key = sessionStorage.getItem("adminKey") || ""; } catch (e) {}
let timer = null, filter = "all", lastSig = "", accidents = [];
const photoCache = new Map();           // report id -> object URL (or "" if unavailable)
let map, layer;

/* ---------- helpers ---------- */
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 2600);
}
function ago(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return Math.floor(s / 60) + " min ago";
  if (s < 86400) return Math.floor(s / 3600) + " h ago";
  return Math.floor(s / 86400) + " d ago";
}

async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { ...(opts.headers || {}), "X-API-Key": key } });
  if (r.status === 401) { signOut("Session expired. Please sign in again."); throw new Error("unauthorised"); }
  if (!r.ok) {
    let msg = "Request failed (" + r.status + ")";
    try { msg = (await r.json()).detail || msg; } catch (e) {}
    const err = new Error(msg); err.status = r.status; throw err;
  }
  return r;
}

/* ---------- login ---------- */
function showLogin(msg) {
  $("#dashView").hidden = true; $("#signOut").hidden = true;
  $("#loginView").hidden = false;
  $("#loginErr").textContent = msg || "";
  $("#keyInput").value = ""; $("#keyInput").focus();
}
function signOut(msg) {
  clearInterval(timer);
  key = ""; try { sessionStorage.removeItem("adminKey"); } catch (e) {}
  showLogin(msg);
}
$("#signOut").addEventListener("click", () => signOut());

$("#loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  key = $("#keyInput").value.trim();
  try {
    await api("/admin/check");
  } catch (err) {
    if (err.message === "unauthorised") { $("#loginErr").textContent = "Wrong key. Try again."; }
    else if (err.status === 503) { $("#loginErr").textContent = "The server has no ADMIN_API_KEY set."; }
    else if (err.status === 429) { $("#loginErr").textContent = "Too many attempts. Wait a minute."; }
    else { $("#loginErr").textContent = err.message; }
    key = ""; return;
  }
  try { sessionStorage.setItem("adminKey", key); } catch (e) {}
  startDashboard();
});

/* ---------- dashboard ---------- */
function startDashboard() {
  $("#loginView").hidden = true; $("#dashView").hidden = false; $("#signOut").hidden = false;
  if (!map) {
    map = L.map("adminMap", { zoomControl: true }).setView([28.81, 77.2], 10);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19, attribution: "&copy; OpenStreetMap contributors",
    }).addTo(map);
    layer = L.layerGroup().addTo(map);
  }
  setTimeout(() => map.invalidateSize(), 50);
  refresh(true);
  clearInterval(timer);
  timer = setInterval(refresh, POLL_MS);
}

async function refresh(first) {
  try {
    const [s, a] = await Promise.all([
      api("/admin/stats").then((r) => r.json()),
      api("/admin/accidents").then((r) => r.json()),
    ]);
    renderStats(s);
    accidents = a;
    const sig = JSON.stringify(a);
    if (sig !== lastSig) { lastSig = sig; renderList(); renderMap(first === true); }
    $("#updated").textContent = "Live · updated " + new Date().toLocaleTimeString();
  } catch (err) {
    if (err.message !== "unauthorised") $("#updated").textContent = "Connection problem: " + err.message;
  }
}

function renderStats(s) {
  $("#sActive").textContent = s.active_accidents;
  $("#sReports").textContent = s.total_reports;
  $("#sVehicles").textContent = s.vehicles_online;
  $("#sConf").textContent = s.avg_confidence == null ? "–" : Math.round(s.avg_confidence * 100) + "%";
  $("#sClosed").textContent = s.closed_accidents;
}

function renderMap(fit) {
  layer.clearLayers();
  const pts = [];
  accidents.forEach((a) => {
    if (a.status === "expired") return;
    const live = a.status === "active";
    L.circleMarker([a.lat, a.lon], {
      radius: live ? 9 : 6, color: "#fff", weight: 2,
      fillColor: live ? "#ff4d4f" : "#8fa3c7", fillOpacity: live ? 0.95 : 0.7,
    }).bindPopup("Accident #" + a.id + " · " + Math.round(a.confidence * 100) + "% · " + a.status).addTo(layer);
    if (live) {
      L.circle([a.lat, a.lon], { radius: 5000, color: "#ff4d4f", weight: 1, fillOpacity: 0.05, interactive: false }).addTo(layer);
      pts.push([a.lat, a.lon]);
    }
  });
  if (fit && pts.length) map.fitBounds(L.latLngBounds(pts).pad(0.5), { maxZoom: 12 });
}

function visible() {
  return accidents.filter((a) =>
    filter === "all" ? true : filter === "active" ? a.status === "active" : a.status !== "active");
}

function renderList() {
  const box = $("#accList");
  box.replaceChildren();
  const rows = visible();
  if (!rows.length) {
    const e = el("div", "empty");
    e.append("Nothing here yet.", document.createElement("br"),
      "Send a photo report from the driver app, or press “Create test accident”.");
    box.append(e); return;
  }
  rows.forEach((a) => box.append(card(a)));
}

function card(a) {
  const c = el("div", "acc " + a.status);
  const top = el("div", "acc-top");
  top.append(el("h3", "", "Accident #" + a.id), el("span", "badge " + a.status, a.status));

  const meta = el("div", "acc-meta");
  const conf = el("span"); conf.append("Confidence ", el("b", "", Math.round(a.confidence * 100) + "%"));
  const rep = el("span"); rep.append("Reports ", el("b", "", String(a.reports.length)));
  const when = el("span", "", ago(a.created_at)); when.dataset.ts = a.created_at;
  const loc = el("a", "", a.lat.toFixed(4) + ", " + a.lon.toFixed(4));
  loc.href = "https://www.openstreetmap.org/?mlat=" + a.lat + "&mlon=" + a.lon + "#map=15/" + a.lat + "/" + a.lon;
  loc.target = "_blank"; loc.rel = "noopener";
  meta.append(conf, rep, when, loc);

  const thumbs = el("div", "thumbs");
  if (!a.reports.length) {
    thumbs.append(el("div", "thumb none", "No photo"));
  } else {
    a.reports.slice(0, 6).forEach((r) => thumbs.append(thumb(r)));
  }

  c.append(top, meta, thumbs);
  if (a.status === "active") {
    const act = el("div", "acc-actions");
    const b = el("button", "btn danger sm", "Close accident");
    let armed = false, t;
    b.addEventListener("click", async () => {
      if (!armed) {
        armed = true; b.textContent = "Tap again to confirm";
        t = setTimeout(() => { armed = false; b.textContent = "Close accident"; }, 3000); return;
      }
      clearTimeout(t); b.disabled = true;
      try {
        await api("/accidents/" + a.id + "/close", { method: "POST" });
        toast("Accident #" + a.id + " closed. Drivers are no longer alerted.");
        refresh();
      } catch (err) { b.disabled = false; toast(err.message); }
    });
    act.append(b); c.append(act);
  }
  return c;
}

function thumb(r) {
  const img = el("img", "thumb");
  img.alt = "Report photo"; img.loading = "lazy";
  loadPhoto(r.id).then((url) => {
    if (url) { img.src = url; img.addEventListener("click", () => lightbox(url)); }
    else { img.replaceWith(el("div", "thumb none", "Photo missing")); }
  });
  return img;
}
async function loadPhoto(id) {
  if (photoCache.has(id)) return photoCache.get(id);
  let url = "";
  try {
    const blob = await (await api("/admin/reports/" + id + "/photo")).blob();
    url = URL.createObjectURL(blob);
  } catch (e) {}
  photoCache.set(id, url);
  return url;
}
function lightbox(url) {
  const box = el("div", "lightbox");
  const img = el("img"); img.src = url; img.alt = "Report photo (full size)";
  box.append(img); box.addEventListener("click", () => box.remove());
  document.body.append(box);
}

/* ---------- controls ---------- */
$("#filters").addEventListener("click", (e) => {
  const b = e.target.closest(".chip"); if (!b) return;
  filter = b.dataset.f;
  document.querySelectorAll("#filters .chip").forEach((c) => c.classList.toggle("on", c === b));
  renderList();
});
$("#testBtn").addEventListener("click", async () => {
  const b = $("#testBtn"); b.disabled = true;
  try {
    const r = await (await api("/admin/test-accident", { method: "POST" })).json();
    toast("Test accident #" + r.id + " created");
    lastSig = ""; await refresh(true);
  } catch (err) { toast(err.message); }
  b.disabled = false;
});
setInterval(() => {   // keep “x min ago” fresh between polls
  document.querySelectorAll("[data-ts]").forEach((n) => (n.textContent = ago(n.dataset.ts)));
}, 30000);

/* ---------- start ---------- */
(async function init() {
  if (!key) return showLogin();
  try { await api("/admin/check"); startDashboard(); }
  catch (e) { if (e.message !== "unauthorised") showLogin(e.message); }
})();