"""Repair index.html after it was read as cp1251 and written back as UTF-8.

PowerShell read the UTF-8 file as cp1251 and re-encoded the result, so every
Cyrillic character became two garbage ones. The inverse is exact: encode each
line back to cp1251, then decode those bytes as UTF-8. Lines that are already
correct (added later by a proper UTF-8 editor) fail that decode and are left
untouched.
"""

import sys
from pathlib import Path

path = Path(sys.argv[1] if len(sys.argv) > 1 else "ui/index.html")
raw = path.read_bytes()

# The bad write also prepended a BOM that the file did not have.
if raw.startswith(b"\xef\xbb\xbf"):
    raw = raw[3:]

text = raw.decode("utf-8")
lines = text.split("\n")

repaired = 0
kept = 0
out = []
for line in lines:
    if not any("\u0400" <= ch <= "\u04ff" for ch in line):
        out.append(line)
        continue
    try:
        candidate = line.encode("cp1251").decode("utf-8")
    except (UnicodeEncodeError, UnicodeDecodeError):
        # Already valid Russian, or not a clean cp1251 round-trip.
        out.append(line)
        kept += 1
        continue
    out.append(candidate)
    repaired += 1

result = "\n".join(out)
path.write_text(result, encoding="utf-8", newline="")
print(f"repaired lines: {repaired}, kept lines: {kept}")
print("sample:", result[result.index("data-goto=\"likes\"") :][:150])