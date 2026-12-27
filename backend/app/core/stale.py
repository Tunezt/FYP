"""A form saved over somebody else's change says so first.

The owner opens a price on the phone, somebody changes it on the laptop, the
phone still shows the old one and saves. The page sends along what each field
said when the form opened (`was`); a field that says something else by now is
refused once, with its present value. Saving again is then a choice.

An old page sends no `was`, and its last save wins as before.
"""
from datetime import datetime
from decimal import Decimal, InvalidOperation
from typing import Any

from fastapi import Request
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse

from app.core.validation import FIELD_LABELS

LABELS = FIELD_LABELS | {
    "price_delta": "tambahan harga", "tax_rate": "pajak", "service_charge_rate": "service", "tax_label": "nama pajak",
    "delivery_fee": "ongkir", "rounding_unit": "pembulatan", "rupiah_per_point": "belanja per poin", "point_value": "nilai poin",
    "min_redeem_points": "minimal tukar poin", "address": "alamat", "contact_phone": "nomor telepon", "instagram": "Instagram",
    "birthday": "ulang tahun", "conditions": "syarat promo", "max_per_order": "batas per pesanan", "bonus_quantity": "jumlah bonus",
    "prep_station": "tempat disiapkan", "day_start_hour": "jam mulai hari", "expires_at": "tanggal berakhir", "max_uses": "batas pemakaian",
}
RUPIAH = {"sell_price", "cost_price", "price_delta", "delivery_fee", "rounding_unit", "rupiah_per_point", "point_value"}
RATES = {"tax_rate", "service_charge_rate"}


class ChangedElsewhere(Exception):
    def __init__(self, detail: str, now: dict[str, Any]):
        super().__init__(detail)
        self.detail, self.now = detail, now


async def changed_elsewhere_handler(_request: Request, exc: ChangedElsewhere) -> JSONResponse:
    return JSONResponse({"detail": exc.detail, "now": jsonable_encoder(exc.now)}, status_code=409)


def _same(a: Any, b: Any) -> bool:
    if isinstance(a, bool) or isinstance(b, bool):
        return bool(a) == bool(b)
    if isinstance(a, (int, float, Decimal)) and b is not None:
        try:
            return Decimal(str(a)) == Decimal(str(b))
        except InvalidOperation:
            return False
    if isinstance(a, datetime) and isinstance(b, str):
        try:
            return a == datetime.fromisoformat(b)
        except (ValueError, TypeError):
            return False
    if isinstance(a, list) and isinstance(b, list):
        return sorted(map(str, a)) == sorted(map(str, b))
    return str(a if a is not None else "").strip() == str(b if b is not None else "").strip()


def _said(field: str, value: Any) -> str:
    """The present value, in words, when it fits in a sentence."""
    if value is None or value == "":
        return "kosong"
    if field in RUPIAH:
        return "Rp" + f"{Decimal(value):,.0f}".replace(",", ".")
    if field in RATES:
        return f"{(Decimal(value) * 100).normalize():f}%".replace(".", ",")
    if isinstance(value, bool) or isinstance(value, (list, datetime)):
        return ""
    if isinstance(value, Decimal):
        return f"{value.normalize():f}".replace(".", ",")
    return str(value)[:40]


def refuse_if_changed(was: dict[str, Any] | None, changes: dict[str, Any], now: dict[str, Any]) -> None:
    """`now` holds the stored value of every field that can be compared."""
    if not was:
        return
    moved = {
        f: now[f] for f in changes
        if f in was and f in now and not _same(now[f], was[f]) and not _same(now[f], changes[f])
    }
    if not moved:
        return
    parts = []
    for field, value in moved.items():
        said = _said(field, value)
        parts.append(LABELS.get(field, field.replace("_", " ")) + (f" sekarang {said}" if said else ""))
    raise ChangedElsewhere(
        f"Sudah diubah di layar lain: {', '.join(parts)}. Tekan Simpan sekali lagi kalau tetap mau memakai isianmu.", moved)


async def locked(session, row) -> dict[str, Any]:
    """The row as it is stored now, held until this save is over, so two saves
    at the same moment cannot both think they were first."""
    await session.refresh(row, with_for_update=True)
    return {c.key: getattr(row, c.key) for c in row.__mapper__.column_attrs}
