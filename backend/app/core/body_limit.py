"""How much one request may send (siap-aman).

Without this a stranger could post gigabytes to the login page: the whole body
is read into memory before anything looks at who is asking. Photos and
spreadsheets are large, so whoever proves to be an owner, or the WhatsApp
gateway, may send more; everybody else sends an order at most.
"""
import hmac

import jwt as pyjwt
from fastapi import HTTPException
from fastapi.responses import JSONResponse

from app.core.config import get_settings, is_placeholder
from app.core.security import decode_token

SMALL = 256 * 1024          # a bill of a hundred lines with notes is about 50 KB
LARGE = 24 * 1024 * 1024    # the gateway passes files up to 15 MB on, as base64
TOO_LARGE = "Kiriman terlalu besar — coba kirim dalam bagian yang lebih kecil"


def _limit(headers: dict[bytes, bytes], path: str) -> int:
    if path == "/webhooks/whatsapp":
        return 2 * 1024 * 1024      # Meta sends text only; its files are fetched separately
    if path == "/webhooks/gateway":
        token = get_settings().whatsapp_gateway_token
        given = headers.get(b"x-gateway-token", b"")
        return LARGE if not is_placeholder(token) and hmac.compare_digest(given, token.encode()) else SMALL
    if path.startswith("/api/"):
        try:
            claims = decode_token(headers.get(b"authorization", b"").decode("latin-1").removeprefix("Bearer "))
        except pyjwt.PyJWTError:
            return SMALL
        return LARGE if claims.get("scope") == "owner" else SMALL
    return SMALL


class BodyLimit:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope["method"] in ("GET", "HEAD", "OPTIONS"):
            return await self.app(scope, receive, send)
        headers = dict(scope["headers"])
        limit = _limit(headers, scope["path"])
        declared = headers.get(b"content-length", b"")
        if declared.isdigit() and int(declared) > limit:
            return await JSONResponse({"detail": TOO_LARGE}, status_code=413)(scope, receive, send)
        seen = 0

        async def counted():
            nonlocal seen
            message = await receive()
            seen += len(message.get("body", b""))
            if seen > limit:   # sent in pieces, with no length up front
                raise HTTPException(status_code=413, detail=TOO_LARGE)
            return message

        await self.app(scope, counted, send)
