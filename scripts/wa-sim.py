"""Talk to the WhatsApp assistant locally, without WhatsApp.

Runs the real inbound pipeline (gateway webhook → intent routing → tools → database →
composed reply) in-process and prints the reply that would have been sent back. Needs the
local database up and seeded, and GOOGLE_API_KEY in backend/.env (free tier: ~5 messages
a minute, ~20 a day).

    cd backend
    .venv/Scripts/python.exe ../scripts/wa-sim.py "stok es kopi susu berapa?"
    .venv/Scripts/python.exe ../scripts/wa-sim.py          # interactive: type, Enter; empty line quits

A message that starts with "foto " sends a picture, so the whole road of a nota can be walked:

    .venv/Scripts/python.exe ../scripts/wa-sim.py "foto ../docs/demo-receipt-toko-supply.jpg" "ya"
    .venv/Scripts/python.exe ../scripts/wa-sim.py --together "foto a.jpg" "foto b.jpg"

Several messages are sent one after another; --together sends them at the same moment.
--from <phone> sends as another number (default: the seeded owner, 628120001111).
Nothing is ever sent: the replies are caught here.
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import mimetypes
import os
import sys
import time
from pathlib import Path

BACKEND = Path(__file__).resolve().parent.parent / "backend"
HERE = Path.cwd()
sys.path.insert(0, str(BACKEND))
# The gateway road with no gateway behind it: photos travel inside the message, nothing goes out.
os.environ.update({"WHATSAPP_PROVIDER": "gateway", "WHATSAPP_GATEWAY_URL": "", "WHATSAPP_GATEWAY_TOKEN": "placeholder"})

if sys.platform == "win32":  # asyncpg needs the selector loop on Windows
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())
    sys.stdout.reconfigure(encoding="utf-8")

from app.whatsapp import processor  # noqa: E402
from app.whatsapp.gateway import GatewayMessageIn, to_cloud_payload  # noqa: E402
from app.whatsapp.markup import to_whatsapp  # noqa: E402


async def _print(to: str, body: str, lang: str = "id") -> None:
    print(f"\nAsisten < {to_whatsapp(body, lang)}")  # as the last step before sending writes it


processor.send_text = _print  # the reply is printed instead of sent


async def send(sender: str, text: str) -> None:
    fields: dict = {"type": "text", "text": text}
    if text.lower().startswith("foto "):
        path = HERE / text[5:].strip().strip('"')
        if not path.is_file():
            print(f"(tidak ada file {path})")
            return
        fields = {"type": "image", "mime_type": mimetypes.guess_type(path.name)[0] or "image/jpeg",
                  "media_b64": base64.b64encode(path.read_bytes()).decode()}
    print(f"\nKamu    > {text}")
    started = time.perf_counter()
    await processor.process_webhook_payload(to_cloud_payload(
        GatewayMessageIn.model_validate({"id": f"sim-{time.time_ns()}", "from": sender, **fields})
    ))
    print(f"          ({time.perf_counter() - started:.1f} dtk)")


async def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("message", nargs="*", help='messages, one per argument ("foto <file>" sends a picture); omit for interactive mode')
    ap.add_argument("--from", dest="sender", default="628120001111")
    ap.add_argument("--together", action="store_true", help="send all messages at the same moment")
    args = ap.parse_args()

    if args.together:
        await asyncio.gather(*(send(args.sender, m) for m in args.message))
    else:
        for message in args.message:
            await send(args.sender, message)
    if not args.message:
        print("Simulasi WhatsApp — ketik pesan, Enter untuk kirim. Baris kosong untuk keluar.")
        while text := (await asyncio.to_thread(input, "\nKamu    > ")).strip():
            await send(args.sender, text)
    await asyncio.gather(*processor._running, return_exceptions=True)  # what a saved nota still does afterwards


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except EOFError:
        pass
