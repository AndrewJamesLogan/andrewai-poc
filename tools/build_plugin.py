#!/usr/bin/env python3
"""Check plugin/ against OpenAI's submission limits and zip it.

    python3 tools/build_plugin.py out.zip           # refuses while required links are missing
    python3 tools/build_plugin.py out.zip --draft   # zips anyway, leaving the empty fields out

Limits: https://developers.openai.com/plugins/deploy/submission (checked 22 Dec 2026).
"""
import json
import re
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent / "plugin"
LINKS = ["websiteURL", "supportURL", "privacyPolicyURL", "termsOfServiceURL"]


def main() -> int:
    args = [a for a in sys.argv[1:] if a != "--draft"]
    draft = "--draft" in sys.argv
    if len(args) != 1:
        print(__doc__)
        return 2

    plugin = json.loads((ROOT / "plugin.json").read_text())
    mcp = json.loads((ROOT / "mcp.json").read_text())
    openai = plugin["extensions"]["com.openai"]
    ui, review = openai["interface"], openai["review"]
    errors, missing = [], []

    def check(ok, message):
        if not ok:
            errors.append(message)

    check(re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", plugin["name"]) and len(plugin["name"]) <= 64, "name")
    check(re.fullmatch(r"\d+\.\d+\.\d+", plugin["version"]), "version must be x.y.z")
    check(len(plugin["keywords"]) <= 25, "more than 25 keywords")
    for field, limit in [("displayName", 30), ("shortDescription", 30), ("longDescription", 4000), ("developerName", 80)]:
        check(0 < len(ui[field]) <= limit, f"{field}: {len(ui[field])} characters, limit {limit}")
    check(len(ui["defaultPrompt"]) <= 3 and all(len(p) <= 128 for p in ui["defaultPrompt"]), "defaultPrompt")
    for field in ["composerIcon", "logo"]:
        check((ROOT / ui[field]).is_file(), f"{field}: file not found")
    cases = review["test_cases"]
    check(len(cases["positive"]) == 5 and len(cases["negative"]) == 3, "need exactly 5 positive and 3 negative test cases")
    check(len(mcp["mcpServers"]) == 1, "exactly one MCP server")

    for holder, field in [(ui, f) for f in LINKS] + [(review, "demo_recording_url")]:
        if not holder.get(field):
            missing.append(field)
            holder.pop(field, None)
        else:
            check(holder[field].startswith("https://"), f"{field} must be https")

    for e in errors:
        print("ERROR  ", e)
    for m in missing:
        print("MISSING", m)
    if errors or (missing and not draft):
        return 1

    out = Path(args[0])
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for f in sorted(p for p in ROOT.rglob("*") if p.is_file()):
            name = f.relative_to(ROOT).as_posix()
            z.writestr(name, json.dumps(plugin, indent=2, ensure_ascii=False)) if name == "plugin.json" else z.write(f, name)
    print("Wrote", out, "(draft, not ready to submit)" if missing else "")
    return 0


if __name__ == "__main__":
    sys.exit(main())
