import csv, platform, sys, time
from pathlib import Path
import httpx
import numpy as np

BASE = "http://127.0.0.1:8000"
ROOT = Path("latency_images")
OUT = Path("results")
OUT.mkdir(exist_ok=True)
EXT = {".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png"}
LAT, LON = 28.81, 77.2
N = 50
E2E_TRIALS = 20

def load(folder):
    files = sorted(p for p in (ROOT / folder).glob("*") if p.suffix.lower() in EXT)
    assert files, f"No images found in {ROOT / folder}"
    return [(p.name, p.read_bytes(), EXT[p.suffix.lower()]) for p in files]

acc, nor = load("accident"), load("normal")
client = httpx.Client(base_url=BASE, timeout=120)

def post_report(img, lat=LAT, lon=LON):
    name, data, ctype = img
    return client.post("/report", files={"file": (name, data, ctype)},
                       data={"lat": lat, "lon": lon})

def set_vehicle():
    client.post("/location", data={"vehicle_id": "lat-test", "lat": 28.78,
                                   "lon": 77.2, "heading": 0}).raise_for_status()

print("Python", sys.version.split()[0], "|", platform.platform(), "|", platform.processor())
assert client.get("/health").json() == {"status": "ok"}, "Server not running"
set_vehicle()

t0 = time.perf_counter()
post_report(acc[0]).raise_for_status()
cold_ms = (time.perf_counter() - t0) * 1000
print(f"Cold start (first report, includes model load): {cold_ms:.0f} ms")

for i in range(5):
    post_report(acc[i % len(acc)]).raise_for_status()

raw = []
for kind, imgs in [("accident_photo", acc), ("normal_photo", nor)]:
    for i in range(N):
        t0 = time.perf_counter()
        r = post_report(imgs[i % len(imgs)])
        ms = (time.perf_counter() - t0) * 1000
        r.raise_for_status()
        raw.append(("report_" + ("accepted" if r.json()["verified"] else "rejected"), ms))

set_vehicle()
for _ in range(100):
    t0 = time.perf_counter()
    client.get("/alerts/lat-test").raise_for_status()
    raw.append(("alert_check", (time.perf_counter() - t0) * 1000))

for a in client.get("/accidents").json():
    client.post(f"/accidents/{a['id']}/close")
set_vehicle()
for k in range(E2E_TRIALS):
    t0 = time.perf_counter()
    js = post_report(acc[k % len(acc)]).json()
    if not js["verified"]:
        continue
    aid = js["accident"]["id"]
    while time.perf_counter() - t0 < 10:
        if any(x["accident_id"] == aid
               for x in client.get("/alerts/lat-test").json()["alerts"]):
            raw.append(("end_to_end", (time.perf_counter() - t0) * 1000))
            break
    client.post(f"/accidents/{aid}/close")

with open(OUT / "07_latency_raw.csv", "w", newline="") as f:
    w = csv.writer(f)
    w.writerow(["measure", "ms"])
    w.writerow(["cold_start", round(cold_ms, 1)])
    w.writerows([(m, round(v, 1)) for m, v in raw])

rows = [["measure", "n", "mean_ms", "median_ms", "p95_ms", "max_ms"]]
for m in ["report_accepted", "report_rejected", "alert_check", "end_to_end"]:
    v = np.array([x for k, x in raw if k == m])
    if len(v):
        rows.append([m, len(v), round(v.mean(), 1), round(np.median(v), 1),
                     round(np.percentile(v, 95), 1), round(v.max(), 1)])
rows.append(["cold_start", 1, round(cold_ms, 1), "", "", ""])
with open(OUT / "07_latency_summary.csv", "w", newline="") as f:
    csv.writer(f).writerows(rows)
print()
for r in rows:
    print("{:<18}{:>5}{:>10}{:>11}{:>9}{:>9}".format(*[str(x) for x in r]))