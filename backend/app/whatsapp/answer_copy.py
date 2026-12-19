"""Plain-text fallbacks for clients without a language-specific renderer.

The raw router and photo prompts remain bilingual. WhatsApp already selects
a language, so present each warning and its action only once there. Match
only these complete, fixed paragraphs, never arbitrary italic or English text.
"""

QUOTA_HELP = "_Today's free AI usage limit has been reached. Please try again after the reset time above._"
LOOKUP_HELP = "_I can't check receipts right now. Please try again in a minute._"
DUPLICATE_HELP = (
    "Balas *YA* untuk mencatat hanya jika ini pembelian baru.\n"
    "_This receipt may be one you've already saved. Reply YA only for a new purchase, or BATAL to cancel._"
)


def localize_answer(text: str) -> str:
    for help_text in (QUOTA_HELP, LOOKUP_HELP):
        text = text.removesuffix("\n\n" + help_text)
    return text.replace("\n\n" + DUPLICATE_HELP + "\n\n", "\n\n")
