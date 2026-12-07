"""Draw the photographed receipts (nota) of the demo café from backend/app/seed_data.py.

    cd backend && ./.venv/Scripts/python.exe ../scripts/demo_receipt_images.py

Writes frontend/public/demo-receipts/<file>.jpg. The seed stores these as
`image_url = "demo/<file>.jpg"` and the dashboard shows them as thumbnails, so a
cold demo has receipt photos without Supabase Storage and without a live upload.
Generated and invented, not photographs of anything real. Deterministic.
"""
import argparse
import random
import sys
from datetime import datetime
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "backend"))
from app.seed_data import NOTA_ADDRESS, NOTAS  # noqa: E402
from app.seed_data_en import NOTA_ADDRESS_EN, NOTAS_EN, STAGED_RECEIPT_EN  # noqa: E402

OUT = ROOT / "frontend" / "public" / "demo-receipts"
DOCS = ROOT / "docs"
FONTS = Path("C:/Windows/Fonts")
MONTHS = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"]


def rp(n: int, lang: str = "id") -> str:
    return f"{n:,}" if lang == "en" else f"{n:,}".replace(",", ".")


def font(name: str, size: int):
    return ImageFont.truetype(str(FONTS / name), size)


def render(
    fname: str,
    supplier: str,
    date_text: str,
    lines,
    style: str,
    seed: int,
    *,
    lang: str = "id",
    addresses: dict[str, str] | None = None,
) -> Image.Image:
    rng = random.Random(seed)
    mono, mono_b = font("cour.ttf", 30), font("courbd.ttf", 34)
    hand = font("Inkfree.ttf", 34) if style == "hand" else mono
    body = hand if style == "hand" else mono
    total = sum(q * p for _n, q, _u, p in lines)
    addr_map = addresses if addresses is not None else (NOTA_ADDRESS_EN if lang == "en" else NOTA_ADDRESS)
    doc_word = "RECEIPT" if lang == "en" else "NOTA"
    thanks = "Thank you" if lang == "en" else "Terima kasih"
    w, rows = 640, []
    rows.append((supplier.upper(), mono_b, "c"))
    rows.append((addr_map.get(supplier, ""), mono, "c"))
    rows.append(("-" * 30, mono, "l"))
    rows.append((f"{doc_word} {rng.randint(100, 999)}      {date_text}", body, "l"))
    rows.append(("-" * 30, mono, "l"))
    for n, q, u, p in lines:
        rows.append((n, body, "l"))
        rows.append((f"  {q} {u} x {rp(p, lang)}", body, "l"))
        rows.append((rp(q * p, lang).rjust(12), body, "r"))
    rows.append(("-" * 30, mono, "l"))
    rows.append((f"TOTAL        Rp {rp(total, lang)}", mono_b, "l"))
    rows.append((thanks, body, "c"))
    h = 60 + sum(int(f.size * 1.5) for _t, f, _a in rows) + 60
    paper = Image.new("RGB", (w, h), (250, 248, 242))
    d = ImageDraw.Draw(paper)
    y = 40
    for text, f, align in rows:
        tw = d.textlength(text, font=f)
        x = {"c": (w - tw) / 2, "r": w - tw - 50, "l": 40}[align]
        d.text((x, y + rng.randint(-1, 1)), text, font=f, fill=(34, 32, 30))
        y += int(f.size * 1.5)
    table = Image.new("RGB", (w + 260, h + 260), (176, 160, 138))
    table.paste(paper, (130, 130))
    table = table.rotate(rng.uniform(-3, 3), resample=Image.BICUBIC, fillcolor=(176, 160, 138))
    return table.filter(ImageFilter.GaussianBlur(0.6))


def main() -> None:
    parser = argparse.ArgumentParser(description="Draw deterministic demo supplier receipt photos.")
    parser.add_argument("--lang", choices=("id", "en", "all"), default="all")
    args = parser.parse_args()
    OUT.mkdir(parents=True, exist_ok=True)
    if args.lang in ("id", "all"):
        for i, (fname, supplier, nota_date, _hour, lines, style) in enumerate(NOTAS):
            day = datetime.fromisoformat(nota_date)
            img = render(fname, supplier, f"{day.day:02d}/{day.month:02d}/{day.year}", lines, style, seed=100 + i, lang="id")
            img.save(OUT / f"{fname}.jpg", quality=82)
            print("wrote", OUT / f"{fname}.jpg")
    if args.lang in ("en", "all"):
        for i, (fname, supplier, nota_date, _hour, lines, style) in enumerate(NOTAS_EN):
            day = datetime.fromisoformat(nota_date)
            img = render(fname, supplier, f"{day.day:02d}/{day.month:02d}/{day.year}", lines, style, seed=200 + i, lang="en")
            img.save(OUT / f"{fname}.jpg", quality=82)
            print("wrote", OUT / f"{fname}.jpg")
        staged_day = datetime.fromisoformat(STAGED_RECEIPT_EN["date"])
        staged_lines = [
            (item["name"], item["quantity"], item["unit"], item["unit_price"])
            for item in STAGED_RECEIPT_EN["items"]
        ]
        staged_img = render(
            "demo-receipt-roast-supply-en",
            STAGED_RECEIPT_EN["supplier"],
            f"{staged_day.day:02d}/{staged_day.month:02d}/{staged_day.year}",
            staged_lines,
            "thermal",
            seed=250,
            lang="en",
        )
        DOCS.mkdir(parents=True, exist_ok=True)
        staged_img.save(DOCS / "demo-receipt-roast-supply-en.jpg", quality=85)
        staged_img.save(OUT / "demo-receipt-roast-supply-en.jpg", quality=85)
        print("wrote", DOCS / "demo-receipt-roast-supply-en.jpg")
        print("wrote", OUT / "demo-receipt-roast-supply-en.jpg")


if __name__ == "__main__":
    main()
