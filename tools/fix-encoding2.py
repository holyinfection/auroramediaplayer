"""Second pass of the index.html repair.

The first pass used Python's cp1251 codec, which refuses byte 0x98. Windows
maps that byte to U+0098 instead, so every line containing the letter "И"
failed to round-trip and stayed broken. This pass builds the reverse table for
all 256 bytes explicitly, with the Windows fallback for unassigned ones.
"""

import sys
from pathlib import Path

path = Path(sys.argv[1] if len(sys.argv) > 1 else "ui/index.html")
raw = path.read_bytes()
if raw.startswith(b"\xef\xbb\xbf"):
    raw = raw[3:]
text = raw.decode("utf-8")

# byte -> character, exactly as Windows-1251 decodes it.
to_char = {}
for value in range(256):
    try:
        to_char[value] = bytes([value]).decode("cp1251")
    except UnicodeDecodeError:
        # Unassigned bytes come back as the matching control character.
        to_char[value] = chr(value)

to_byte = {}
for value, char in to_char.items():
    to_byte.setdefault(char, value)


def undo(line: str):
    """Map the line back to the bytes it came from, then decode as UTF-8."""
    out = bytearray()
    for char in line:
        byte = to_byte.get(char)
        if byte is None:
            return None
        out.append(byte)
    try:
        return out.decode("utf-8")
    except UnicodeDecodeError:
        return None


repaired = 0
kept = 0
result = []
for line in text.split("\n"):
    if not any("\u0400" <= ch <= "\u04ff" for ch in line):
        result.append(line)
        continue
    candidate = undo(line)
    if candidate is None:
        result.append(line)
        kept += 1
        continue
    result.append(candidate)
    repaired += 1

path.write_text("\n".join(result), encoding="utf-8", newline="")
print(f"repaired: {repaired}, kept: {kept}")
print("bytes:", path.stat().st_size)