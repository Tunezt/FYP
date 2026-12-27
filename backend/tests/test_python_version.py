"""The server's code must be readable by every Python the builder may hand us.

Railway builds with the Python named in backend/.python-version. When that name is not
read or not offered, the builder quietly falls back to its own default (3.11 by its
documentation). One file with 3.12-only text once passed every test here and would have
silenced the WhatsApp assistant there, because it was only loaded at the first message.
"""
import ast
import io
import re
import subprocess
import sys
import tokenize
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
OLDEST = (3, 11)
FILES = [p for folder in (BACKEND / "app", BACKEND / "alembic", BACKEND.parent / "scripts") for p in sorted(folder.rglob("*.py"))]


def too_new(source: str) -> list[str]:
    """What Python 3.11 cannot read. `ast` knows new statements but accepts every f-string,
    so the f-strings that only work since 3.12 are found by their tokens."""
    try:
        ast.parse(source, feature_version=OLDEST)
    except SyntaxError as exc:
        return [f"{exc.lineno}: {exc.msg}"]
    if sys.version_info < (3, 12):
        return []   # this Python read the file itself
    found, open_strings = [], []
    for token in tokenize.generate_tokens(io.StringIO(source).readline):
        kind = tokenize.tok_name[token.type]
        quote = token.string.lstrip("rRbBfFuU")
        if kind == "FSTRING_START":
            if any(quote[0] == outer[0] and len(outer) >= len(quote) for outer in open_strings):
                found.append(f"{token.start[0]}: same quotes inside an f-string")
            open_strings.append(quote)
        elif kind == "FSTRING_END":
            open_strings.pop()
        elif open_strings and kind == "COMMENT":
            found.append(f"{token.start[0]}: comment inside an f-string")
        elif open_strings and kind == "STRING":
            if "\\" in token.string or any(outer in token.string for outer in open_strings):
                found.append(f"{token.start[0]}: {token.string[:30]} inside an f-string")
    return found


def test_the_check_sees_what_is_too_new():
    assert too_new("x = f\"{'\\n'.join(a)}\"\n")
    assert too_new('x = f"{a["b"]}"\n')
    assert too_new("def f[T](x: T): ...\n")
    assert too_new("type A = int\n")
    assert not too_new("x = f\"{a['b']}\\n\"\nmatch x:\n    case 1: ...\n")


def test_python_3_11_can_read_every_file_that_runs_on_the_server():
    assert len(FILES) > 150
    bad = {str(p.relative_to(BACKEND.parent)): why for p in FILES if (why := too_new(p.read_text(encoding="utf-8")))}
    assert not bad


def test_the_builder_is_told_which_python():
    named = (BACKEND / ".python-version").read_text(encoding="utf-8")
    assert named == "3.13\n"   # major.minor only: Nixpacks reads no further than that


def test_what_a_message_needs_is_loaded_at_the_start():
    """A file that cannot be loaded must stop the start (the old version keeps running),
    not the first message of the evening."""
    wanted = set()
    for folder in ("ai", "api", "core", "metrics", "services", "whatsapp"):
        for path in (BACKEND / "app" / folder).rglob("*.py"):
            for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
                if isinstance(node, ast.ImportFrom) and (node.module or "").startswith("app."):
                    wanted.add(node.module)
    code = "import sys, app.main; print(*sorted(m for m in sys.modules if m.startswith('app.')))"
    out = subprocess.run([sys.executable, "-c", code], cwd=BACKEND, capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, re.sub(r"://\S+", "://…", out.stderr[-1500:])
    loaded = set(out.stdout.split())
    assert "app.ai.reply_format.core" in loaded
    assert not wanted - loaded
