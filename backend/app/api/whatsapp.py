"""How the WhatsApp assistant is doing, for the owner's dashboard (siap-wa).

Every cafe on this server shares the one gateway, and anybody can register a cafe. So only
the cafes named in WHATSAPP_LINK_BUSINESS_IDS see the code and may link again; every other
owner is told whether the assistant works, and nothing else (siap-wa2)."""
import logging
from datetime import datetime

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel
from sqlalchemy import select

from app.core.db import release
from app.core.deps import OwnerCtx
from app.models import Business
from app.whatsapp import watch

logger = logging.getLogger("whatsapp.link")

router = APIRouter(prefix="/api/whatsapp", tags=["whatsapp"])


class WhatsAppStatusOut(BaseModel):
    state: str
    since: datetime | None = None
    last_connected_at: datetime | None = None
    pairing_code: str | None = None
    pairing_code_at: datetime | None = None
    can_link: bool = False
    link_setting: str | None = None  # the server setting still missing before anybody can link
    link_setting_wrong: str | None = None  # the same setting, filled in with something that is no cafe here


class PairIn(BaseModel):
    force: bool = False


_REFUSED = {
    "still_linked": (409, "Sambungan lama masih ada dan sedang dicoba lagi sendiri"),
    "connected": (409, "WhatsApp sedang tersambung, jadi sambungannya tidak dibuang"),
    "no_code": (503, "Kodenya belum keluar. Coba lagi sebentar"),
    "down": (503, "Server WhatsApp belum menjawab. Coba lagi beberapa menit lagi"),
}


async def _may_link(ctx: OwnerCtx) -> bool:
    phone = (await ctx.session.execute(select(Business.owner_phone).where(Business.id == ctx.business_id))).scalar_one()
    await release(ctx.session, ctx.business_id)  # a silent gateway holds no connection a sale needs
    return watch.may_link(ctx.business_id, phone)


async def _for(can_link: bool, answer: dict) -> dict:
    if not can_link:
        works = answer["state"] in ("connected", "off")
        answer = {"state": answer["state"] if works else "down", "since": answer["since"]}
    return {**answer, "can_link": can_link, "link_setting": watch.missing_setting(),
            "link_setting_wrong": None if can_link else await watch.wrong_setting()}


@router.get("/status", response_model=WhatsAppStatusOut)
async def whatsapp_status(ctx: OwnerCtx):
    can_link = await _may_link(ctx)
    return await _for(can_link, await watch.status())


@router.post("/pair", response_model=WhatsAppStatusOut)
async def whatsapp_pair(payload: PairIn, ctx: OwnerCtx):
    """A code to type on the assistant's own phone. Useless to anyone without that phone."""
    if not await _may_link(ctx):
        missing, wrong = watch.missing_setting(), await watch.wrong_setting()
        logger.warning("business %s asked to link WhatsApp and was refused: %s", ctx.business_id,
                       f"{missing} is not set" if missing else f"{watch.LINK_SETTING} does not name it")
        raise HTTPException(status_code=403, detail=(
            f"Belum bisa disambungkan dari sini: setelan {missing} di server belum diisi" if missing
            else f"Belum bisa disambungkan dari sini: ada isi setelan {wrong} di server yang tidak cocok dengan kafe mana pun" if wrong
            else "Asisten WhatsApp ini hanya bisa disambungkan oleh pengelolanya"
        ))
    try:
        return await _for(True, await watch.pair(payload.force))
    except watch.PairRefused as exc:
        code, words = _REFUSED[exc.why]
        raise HTTPException(status_code=code, detail=words) from exc
