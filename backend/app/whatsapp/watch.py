"""Is the WhatsApp assistant connected, and who hears it when it is not (siap-wa).

The gateway repairs what it can by itself (gateway/README.md). What is left needs a
person, and that person cannot be told over the WhatsApp that is down. So:
  * the dashboard asks `status()` and says on every page what is wrong and what to do;
  * `watch()` looks every five minutes and, when OWNER_PUSH_URL is set, sends one
    message to the owner's phone outside WhatsApp (an https://ntfy.sh/<secret-topic>
    address: a free app, no account). That message names no cafe and no figure."""
from __future__ import annotations

import asyncio
import logging
import time
from datetime import datetime, timedelta, timezone

import httpx

from app.core.config import get_settings, is_placeholder
from app.whatsapp.client import normalize_phone, to_international_phone

logger = logging.getLogger("whatsapp.watch")

LOOK_EVERY = 300                          # seconds
KEEP = 20                                 # seconds one answer is used again
NEEDS_PERSON = ("needs_link", "blocked")  # does not come back by itself
TELL_AFTER = {"needs_link": timedelta(minutes=4), "blocked": timedelta(minutes=4)}
TELL_AFTER_ELSE = timedelta(minutes=15)   # an update or a short drop is not news
TELL_AGAIN = timedelta(hours=24)
LINK_SETTING = "WHATSAPP_LINK_BUSINESS_IDS"

_NOTHING = {"since": None, "last_connected_at": None, "pairing_code": None, "pairing_code_at": None}
_seen: tuple[float, dict] | None = None
_down_since: str | None = None            # first look that found it down, until it is back
_asking = asyncio.Lock()


class PairRefused(RuntimeError):
    """`why`: still_linked (the old session is still being tried), connected (it works,
    so it is not dropped), no_code, down."""

    def __init__(self, why: str):
        super().__init__(why)
        self.why = why


def _on_gateway() -> bool:
    return get_settings().whatsapp_provider == "gateway"


def _set_up() -> bool:
    s = get_settings()
    if _on_gateway():
        return bool(s.whatsapp_gateway_url) and not is_placeholder(s.whatsapp_gateway_token)
    return not is_placeholder(s.whatsapp_access_token)


def _named() -> set[str]:
    return {x.strip() for x in get_settings().whatsapp_link_business_ids.split(",") if x.strip()}


def missing_setting() -> str | None:
    """The setting without which nobody can link the number again, while it is empty."""
    return LINK_SETTING if _on_gateway() and _set_up() and not _named() else None


def may_link(business_id, owner_phone: str) -> bool:
    """One gateway serves every cafe, so being the owner of some cafe is not enough."""
    return any(
        x == str(business_id) or to_international_phone(normalize_phone(x)) == owner_phone for x in _named()
    )


async def _gateway(method: str, path: str, *, timeout: float, body: dict | None = None) -> httpx.Response:
    s = get_settings()
    async with httpx.AsyncClient(timeout=timeout) as client:
        return await client.request(
            method, f"{s.whatsapp_gateway_url.rstrip('/')}{path}", json=body,
            headers={"Authorization": f"Bearer {s.whatsapp_gateway_token}"},
        )


def _known(answer: dict) -> dict:
    return {"state": answer["state"], **{k: answer.get(k) for k in _NOTHING}}


async def _ask() -> dict:
    if not _set_up():
        return {"state": "off", **_NOTHING}
    if not _on_gateway():
        return {"state": "connected", **_NOTHING}  # Meta's own service: no link of ours that can break
    try:
        res = await _gateway("GET", "/status", timeout=8)
        if res.status_code == 404:
            # The gateway of before this change knows only connected or not.
            res = await _gateway("GET", "/health", timeout=8)
            res.raise_for_status()
            return {"state": "connected" if res.json().get("connected") else "down", **_NOTHING}
        res.raise_for_status()
        return _known(res.json())
    except (httpx.HTTPError, ValueError, KeyError) as exc:
        logger.warning("the WhatsApp gateway does not answer: %s", exc or type(exc).__name__)
        return {"state": "down", **_NOTHING}


async def status() -> dict:
    """state: connected · reconnecting / starting / replaced (tries again by itself) ·
    needs_link / blocked (a person must act) · down (the gateway gives no answer, or is
    the old one and not connected) · off (WhatsApp is not set up)."""
    global _seen, _down_since
    async with _asking:
        if _seen is None or time.monotonic() - _seen[0] > KEEP:
            answer = await _ask()
            if answer["state"] in ("connected", "off"):
                _down_since = None
            else:
                # The gateway's own `since` starts again with every step of its retrying.
                now = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
                _down_since = min(filter(None, (_down_since, answer["since"], now)))
                answer["since"] = _down_since
            _seen = (time.monotonic(), answer)
        return dict(_seen[1])


async def pair(force: bool = False) -> dict:
    """A code to link the assistant's own phone again. `force` drops the saved link first,
    so it is passed on only after the gateway itself has said that the link does not work."""
    global _seen
    if force:
        _seen = None
        state = (await status())["state"]
        if state in ("connected", "down"):
            raise PairRefused(state)
    try:
        res = await _gateway("POST", "/pair", timeout=40, body={"force": force})
        answer = res.json()
    except (httpx.HTTPError, ValueError) as exc:
        logger.warning("no pairing code, the gateway does not answer: %s", exc or type(exc).__name__)
        raise PairRefused("down") from exc
    finally:
        _seen = None
    if res.status_code == 409 and answer.get("error") == "connected":
        return await status()
    if res.status_code == 409:
        raise PairRefused("still_linked")
    if res.status_code == 404:
        raise PairRefused("down")  # the old gateway cannot do this
    if res.status_code != 200 or not answer.get("pairing_code"):
        raise PairRefused("no_code")
    return _known(answer)


# ── telling the owner outside WhatsApp ───────────────────────────────────────

_WORDS = {
    "needs_link": "Asisten WhatsApp terputus dan perlu disambungkan lagi. Buka dasbor: Pengaturan, WhatsApp asisten. Kasir tetap jalan.",
    "blocked": "Nomor asisten WhatsApp ditolak oleh WhatsApp. Buka dasbor: Pengaturan, WhatsApp asisten. Kasir tetap jalan.",
    "else": "Asisten WhatsApp terputus lebih dari 15 menit dan masih dicoba sendiri. Lihat dasbor: Pengaturan, WhatsApp asisten. Kasir tetap jalan.",
    "back": "Asisten WhatsApp sudah tersambung lagi.",
}


async def push(words: str, urgent: bool) -> bool:
    url = get_settings().owner_push_url
    if not url:
        return False
    try:
        async with httpx.AsyncClient(timeout=15) as client:
            res = await client.post(url, content=words.encode(), headers={
                "Title": "Asisten WhatsApp", "Priority": "high" if urgent else "default",
            })
            res.raise_for_status()
        return True
    except httpx.HTTPError as exc:
        logger.error("could not reach the owner's phone outside WhatsApp: %s", exc or type(exc).__name__)
        return False


class Watcher:
    """What was seen and said. A restart of the server forgets it: at worst one message twice."""

    def __init__(self) -> None:
        self.down_since: datetime | None = None
        self.told_at: datetime | None = None

    async def look(self, now: datetime | None = None) -> None:
        now = now or datetime.now(timezone.utc)
        state = (await status())["state"]
        if state in ("connected", "off"):
            if self.told_at is not None and state == "connected":
                await push(_WORDS["back"], urgent=False)
            self.down_since = self.told_at = None
            return
        self.down_since = self.down_since or now
        logger.warning("WhatsApp assistant %s, seen since %s", state, self.down_since.isoformat(timespec="minutes"))
        if now - self.down_since < TELL_AFTER.get(state, TELL_AFTER_ELSE):
            return
        if self.told_at is not None and now - self.told_at < TELL_AGAIN:
            return
        if await push(_WORDS.get(state, _WORDS["else"]), urgent=True):
            self.told_at = now


async def watch() -> None:
    watcher = Watcher()
    while True:
        await asyncio.sleep(LOOK_EVERY)
        try:
            await watcher.look()
        except Exception:  # the watch never ends because one look went wrong
            logger.exception("the WhatsApp watch failed once")


def start() -> asyncio.Task | None:
    if missing := missing_setting():
        logger.warning("%s is not set: nobody can link the WhatsApp assistant again from the dashboard. "
                       "Set it to the business id or owner phone of the cafe that may.", missing)
    return asyncio.create_task(watch()) if _on_gateway() and _set_up() else None
