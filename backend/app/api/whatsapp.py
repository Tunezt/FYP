"""How the WhatsApp assistant is doing, for the owner's dashboard (siap-wa)."""
from datetime import datetime

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from app.core.db import release
from app.core.deps import OwnerCtx
from app.whatsapp import watch

router = APIRouter(prefix="/api/whatsapp", tags=["whatsapp"])


class WhatsAppStatusOut(BaseModel):
    state: str
    since: datetime | None = None
    last_connected_at: datetime | None = None
    pairing_code: str | None = None
    pairing_code_at: datetime | None = None


class PairIn(BaseModel):
    force: bool = False


_REFUSED = {
    "still_linked": (409, "Sambungan lama masih ada dan sedang dicoba lagi sendiri"),
    "no_code": (503, "Kodenya belum keluar. Coba lagi sebentar"),
    "down": (503, "Server WhatsApp belum menjawab. Coba lagi beberapa menit lagi"),
}


@router.get("/status", response_model=WhatsAppStatusOut)
async def whatsapp_status(ctx: OwnerCtx):
    await release(ctx.session, ctx.business_id)  # a silent gateway holds no connection a sale needs
    return await watch.status()


@router.post("/pair", response_model=WhatsAppStatusOut)
async def whatsapp_pair(payload: PairIn, ctx: OwnerCtx):
    """A code to type on the assistant's own phone. Useless to anyone without that phone."""
    await release(ctx.session, ctx.business_id)
    try:
        return await watch.pair(payload.force)
    except watch.PairRefused as exc:
        code, words = _REFUSED[exc.why]
        raise HTTPException(status_code=code, detail=words) from exc
