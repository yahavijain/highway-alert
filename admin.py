"""Admin-only API: dashboard statistics, accident list, report photos, test accidents.

Every route needs the X-API-Key header (same ADMIN_API_KEY as closing an accident).
"""
import random
from datetime import timedelta
from pathlib import Path

from fastapi import APIRouter, Depends, Form, HTTPException
from fastapi.responses import FileResponse
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from database import get_db
from models import Accident, Report, Vehicle, utcnow
from security import rate_limit, require_admin

limit_admin = rate_limit("admin", "RATE_LIMIT_ADMIN", 120)


def admin_guard(_: None = Depends(limit_admin), __: None = Depends(require_admin)):
    """Rate limit first (so wrong keys are counted), then check the key."""


router = APIRouter(prefix="/admin", dependencies=[Depends(admin_guard)])

ACCIDENT_TTL = timedelta(hours=3)
VEHICLE_FRESH = timedelta(minutes=5)


def _iso(dt):
    return dt.isoformat() + "Z"


@router.get("/check")
def check():
    return {"ok": True}


@router.get("/stats")
def stats(db: Session = Depends(get_db)):
    now = utcnow()
    live = Accident.status == "active", Accident.created_at >= now - ACCIDENT_TTL
    return {
        "active_accidents": db.scalar(select(func.count(Accident.id)).where(*live)),
        "total_accidents": db.scalar(select(func.count(Accident.id))),
        "closed_accidents": db.scalar(
            select(func.count(Accident.id)).where(Accident.status == "closed")
        ),
        "total_reports": db.scalar(select(func.count(Report.id))),
        "vehicles_online": db.scalar(
            select(func.count(Vehicle.id)).where(Vehicle.updated_at >= now - VEHICLE_FRESH)
        ),
        "avg_confidence": db.scalar(select(func.avg(Accident.confidence)).where(*live)),
    }


@router.get("/accidents")
def accidents(db: Session = Depends(get_db)):
    now = utcnow()
    rows = db.scalars(select(Accident).order_by(Accident.id.desc()).limit(100)).all()
    return [
        {
            "id": a.id,
            "lat": a.lat,
            "lon": a.lon,
            "confidence": round(a.confidence, 3),
            "status": "expired"
            if a.status == "active" and a.created_at < now - ACCIDENT_TTL
            else a.status,
            "created_at": _iso(a.created_at),
            "reports": [
                {"id": r.id, "confidence": round(r.confidence, 3), "created_at": _iso(r.created_at)}
                for r in a.reports
            ],
        }
        for a in rows
    ]


@router.get("/reports/{report_id}/photo")
def report_photo(report_id: int, db: Session = Depends(get_db)):
    r = db.get(Report, report_id)
    if not r:
        raise HTTPException(404, "Report not found")
    path = Path(r.image_path)  # written by the server itself, never by a client
    if not path.is_file():
        raise HTTPException(404, "Photo not available")
    return FileResponse(path, media_type="image/jpeg")


@router.post("/test-accident")
def test_accident(
    lat: float = Form(28.81, ge=-90, le=90),
    lon: float = Form(77.20, ge=-180, le=180),
    db: Session = Depends(get_db),
):
    """Create an accident without a photo, for demos and testing."""
    a = Accident(
        lat=lat + random.uniform(-0.01, 0.01),
        lon=lon + random.uniform(-0.01, 0.01),
        confidence=round(random.uniform(0.82, 0.96), 3),
    )
    db.add(a)
    db.commit()
    return {"id": a.id, "lat": a.lat, "lon": a.lon, "confidence": a.confidence}