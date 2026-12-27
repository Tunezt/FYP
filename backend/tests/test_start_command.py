"""The server is started the same way whichever file the host reads.

Railway stops reading `railway.json` on 1 January 2027. If it then falls back to
the Procfile, that one has to bring the database up to date first as well."""
import json
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]


def test_procfile_and_railway_json_start_the_same():
    [web] = [line for line in (BACKEND / "Procfile").read_text(encoding="utf-8").splitlines() if line.strip()]
    start = json.loads((BACKEND / "railway.json").read_text(encoding="utf-8"))["deploy"]["startCommand"]
    assert web.removeprefix("web:").strip() == start
    assert start.startswith("alembic upgrade head && ")
