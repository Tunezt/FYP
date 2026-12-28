"""The same answer is not sent twice (siap-cepat).

The till and the kitchen ask every few seconds what is open. On a busy evening
that is over a hundred kilobytes each time, and almost always word for word what
the tablet already shows. The answer now carries its fingerprint (`ETag`); a page
that sends it back as `If-None-Match` hears 304, nothing changed, without a body.

The question itself is still asked in full, so nothing old can be shown. Only
`/pos`: a guest's answers are small, and the print bridge stays as it is.
"""
import hashlib
import re

# The kitchen board says what time it is, which is never the same twice.
_CLOCK = re.compile(rb'"server_time":"[^"]*"')


class Unchanged:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope["method"] != "GET" or not scope["path"].startswith("/pos/"):
            return await self.app(scope, receive, send)
        known = dict(scope["headers"]).get(b"if-none-match")
        start = None

        async def once(message):
            nonlocal start
            if message["type"] == "http.response.start":
                start = message
                return
            if start is not None:
                if start["status"] == 200 and not message.get("more_body"):
                    tag = b'"' + hashlib.blake2b(_CLOCK.sub(b"", message.get("body", b"")), digest_size=12).hexdigest().encode() + b'"'
                    if tag == known:
                        kept = [(k, v) for k, v in start["headers"] if k not in (b"content-length", b"content-type")]
                        start, message = {**start, "status": 304, "headers": kept}, {"type": "http.response.body", "body": b""}
                    start = {**start, "headers": [*start["headers"], (b"etag", tag)]}
                await send(start)
                start = None
            await send(message)

        await self.app(scope, receive, once)
