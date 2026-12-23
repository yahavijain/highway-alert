import io
import os
import tempfile

os.environ.setdefault(
    "DATABASE_URL",
    "sqlite:///" + os.path.join(tempfile.mkdtemp(), "test.db").replace("\\", "/"),
)

import pytest
from fastapi.testclient import TestClient
from PIL import Image

import main
import security
from database import Base, engine

client = TestClient(main.app)
ADMIN = {"X-API-Key": "test-admin-key"}


class FakeConf:
    def __init__(self, vals):
        self.vals = vals

    def max(self):
        return max(self.vals)


class FakeBoxes(list):
    def __init__(self, vals):
        super().__init__(vals)
        self.conf = FakeConf(vals)


class FakeResult:
    def __init__(self, vals):
        self.boxes = FakeBoxes(vals)


def use_model(monkeypatch, vals):
    monkeypatch.setattr(
        main, "get_model", lambda: (lambda img, verbose=False: [FakeResult(vals)])
    )


def png_bytes():
    buf = io.BytesIO()
    Image.new("RGB", (64, 64), "gray").save(buf, "PNG")
    return buf.getvalue()


def send_report(lat=28.81, lon=77.2):
    return client.post(
        "/report",
        files={"file": ("a.png", png_bytes(), "image/png")},
        data={"lat": lat, "lon": lon},
    )


def set_location(lat, heading, lon=77.2, vid="car1"):
    return client.post(
        "/location",
        data={"vehicle_id": vid, "lat": lat, "lon": lon, "heading": heading},
    )


@pytest.fixture(autouse=True)
def fresh_db(tmp_path, monkeypatch):
    monkeypatch.setenv("ADMIN_API_KEY", "test-admin-key")
    security.reset_limits()
    Base.metadata.drop_all(engine)
    Base.metadata.create_all(engine)
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)


def test_health():
    assert client.get("/health").json() == {"status": "ok"}


def test_haversine_known_distance():
    assert main.haversine(28.78, 77.2, 28.81, 77.2) == pytest.approx(3.34, abs=0.05)


def test_low_confidence_rejected(monkeypatch):
    use_model(monkeypatch, [0.2])
    assert send_report().json()["verified"] is False
    assert client.get("/accidents").json() == []


def test_no_detection_rejected(monkeypatch):
    use_model(monkeypatch, [])
    assert send_report().json()["verified"] is False


def test_verified_report_creates_accident(monkeypatch):
    use_model(monkeypatch, [0.9])
    r = send_report().json()
    assert r["verified"] is True
    assert len(client.get("/accidents").json()) == 1


def test_duplicate_reports_merge(monkeypatch):
    use_model(monkeypatch, [0.8])
    send_report()
    send_report()
    accidents = client.get("/accidents").json()
    assert len(accidents) == 1
    assert accidents[0]["reports"] == 2


def test_far_reports_are_separate_accidents(monkeypatch):
    use_model(monkeypatch, [0.8])
    send_report(lat=28.81)
    send_report(lat=28.90)
    assert len(client.get("/accidents").json()) == 2


def test_alert_when_approaching(monkeypatch):
    use_model(monkeypatch, [0.9])
    send_report()
    set_location(28.78, heading=0)
    alerts = client.get("/alerts/car1").json()["alerts"]
    assert len(alerts) == 1
    assert alerts[0]["distance_km"] == pytest.approx(3.34, abs=0.05)


def test_no_alert_when_driving_away(monkeypatch):
    use_model(monkeypatch, [0.9])
    send_report()
    set_location(28.78, heading=180)
    assert client.get("/alerts/car1").json()["alerts"] == []


def test_no_alert_outside_radius(monkeypatch):
    use_model(monkeypatch, [0.9])
    send_report()
    set_location(28.60, heading=0)
    assert client.get("/alerts/car1").json()["alerts"] == []


def test_non_image_rejected(monkeypatch):
    use_model(monkeypatch, [0.9])
    r = client.post(
        "/report",
        files={"file": ("a.txt", b"hello", "text/plain")},
        data={"lat": 28.81, "lon": 77.2},
    )
    assert r.status_code == 400


def test_close_accident_stops_alerts(monkeypatch):
    use_model(monkeypatch, [0.9])
    send_report()
    set_location(28.78, heading=0)
    acc_id = client.get("/accidents").json()[0]["id"]
    assert client.post(f"/accidents/{acc_id}/close", headers=ADMIN).status_code == 200
    assert client.get("/alerts/car1").json()["alerts"] == []


def test_close_missing_accident_404():
    assert client.post("/accidents/999/close", headers=ADMIN).status_code == 404
def test_close_requires_api_key(monkeypatch):
    use_model(monkeypatch, [0.9])
    acc_id = send_report().json()["accident"]["id"]
    assert client.post(f"/accidents/{acc_id}/close").status_code == 401
    bad = {"X-API-Key": "wrong"}
    assert client.post(f"/accidents/{acc_id}/close", headers=bad).status_code == 401
    assert client.get("/accidents").json()  # still open


def test_close_disabled_without_server_key(monkeypatch):
    monkeypatch.delenv("ADMIN_API_KEY")
    assert client.post("/accidents/1/close", headers=ADMIN).status_code == 503


def test_report_rate_limited(monkeypatch):
    use_model(monkeypatch, [0.9])
    monkeypatch.setenv("RATE_LIMIT_REPORT", "2")
    assert send_report().status_code == 200
    assert send_report().status_code == 200
    r = send_report()
    assert r.status_code == 429
    assert int(r.headers["Retry-After"]) >= 1


def test_location_rate_limited(monkeypatch):
    monkeypatch.setenv("RATE_LIMIT_LOCATION", "3")
    codes = [set_location(28.8, 0).status_code for _ in range(4)]
    assert codes == [200, 200, 200, 429]


def test_limits_are_separate_per_endpoint(monkeypatch):
    monkeypatch.setenv("RATE_LIMIT_LOCATION", "1")
    assert set_location(28.8, 0).status_code == 200
    assert set_location(28.8, 0).status_code == 429
    assert client.get("/accidents").status_code == 200

def test_home_page_is_served():
    r = client.get("/")
    assert r.status_code == 200
    assert "Highway Alert" in r.text


def test_static_assets_are_served():
    assert client.get("/static/app.js").status_code == 200
    assert client.get("/static/style.css").status_code == 200


def test_accident_list_has_created_at(monkeypatch):
    use_model(monkeypatch, [0.9])
    send_report()
    item = client.get("/accidents").json()[0]
    assert item["created_at"].endswith("Z")

def test_admin_endpoints_need_key():
    for path in ("/admin/check", "/admin/stats", "/admin/accidents"):
        assert client.get(path).status_code == 401
        assert client.get(path, headers={"X-API-Key": "wrong"}).status_code == 401
        assert client.get(path, headers=ADMIN).status_code == 200
    assert client.post("/admin/test-accident").status_code == 401


def test_admin_disabled_without_server_key(monkeypatch):
    monkeypatch.delenv("ADMIN_API_KEY")
    assert client.get("/admin/check", headers=ADMIN).status_code == 503


def test_admin_stats_and_list(monkeypatch):
    use_model(monkeypatch, [0.9])
    send_report()
    set_location(28.78, heading=0)
    stats = client.get("/admin/stats", headers=ADMIN).json()
    assert stats["active_accidents"] == 1
    assert stats["total_reports"] == 1
    assert stats["vehicles_online"] == 1
    assert stats["avg_confidence"] == pytest.approx(0.9)
    item = client.get("/admin/accidents", headers=ADMIN).json()[0]
    assert item["status"] == "active"
    assert len(item["reports"]) == 1
    client.post(f"/accidents/{item['id']}/close", headers=ADMIN)
    stats = client.get("/admin/stats", headers=ADMIN).json()
    assert stats["active_accidents"] == 0 and stats["closed_accidents"] == 1
    assert client.get("/admin/accidents", headers=ADMIN).json()[0]["status"] == "closed"


def test_admin_report_photo(monkeypatch):
    use_model(monkeypatch, [0.9])
    send_report()
    rid = client.get("/admin/accidents", headers=ADMIN).json()[0]["reports"][0]["id"]
    assert client.get(f"/admin/reports/{rid}/photo").status_code == 401
    r = client.get(f"/admin/reports/{rid}/photo", headers=ADMIN)
    assert r.status_code == 200 and r.headers["content-type"] == "image/jpeg"
    assert client.get("/admin/reports/999/photo", headers=ADMIN).status_code == 404


def test_admin_test_accident_triggers_alert():
    r = client.post("/admin/test-accident", headers=ADMIN)
    assert r.status_code == 200
    a = r.json()
    set_location(a["lat"] - 0.03, heading=0, lon=a["lon"])
    assert len(client.get("/alerts/car1").json()["alerts"]) == 1
    assert client.get("/accidents").json()[0]["reports"] == 0


def test_admin_and_about_pages_are_served():
    assert "Admin" in client.get("/admin").text
    assert "How it works" in client.get("/about").text
    assert client.get("/static/admin.js").status_code == 200
    assert client.get("/static/pages.css").status_code == 200

def test_static_files_are_not_cached():
    assert client.get("/static/app.js").headers["cache-control"] == "no-store"