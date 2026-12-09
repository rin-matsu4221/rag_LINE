"""Create independent development settings once. Never import any Web credentials."""

import secrets
from pathlib import Path

root = Path(__file__).resolve().parents[1]
destinations = [root / ".env", root / "services/rag/.env"]
if any(path.exists() for path in destinations):
    raise SystemExit("ENV_ALREADY_EXISTS; edit the existing LINE files without overwriting")
tokens = {
    name: secrets.token_hex(32)
    for name in ("RAG_SERVICE_TOKEN", "ADMIN_API_TOKEN", "EVALUATION_API_TOKEN")
}
for destination, template in zip(
    destinations, [root / ".env.example", root / "services/rag/.env.example"], strict=True
):
    lines = []
    for line in template.read_text("utf-8").splitlines():
        key = line.split("=", 1)[0]
        lines.append(f"{key}={tokens[key]}" if key in tokens else line)
    with destination.open("x", encoding="utf-8", newline="\n") as stream:
        stream.write("\n".join(lines) + "\n")
print("Independent development .env files created; local service tokens generated without display")
print("External LINE/DB/AI credentials remain blank; experiment intake remains closed")
