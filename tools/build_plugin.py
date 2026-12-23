#!/usr/bin/env python3
"""Check plugin/ against OpenAI's submission limits and zip it.

    python3 tools/build_plugin.py out.zip           # refuses while required links are missing
    python3 tools/build_plugin.py out.zip --draft   # zips anyway, leaving the empty fields out

Limits: https://developers.openai.com/plugins/deploy/submission and .../submission-errors (checked 23 Dec 2026).
"""
import json
import re
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent / "plugin"
LINKS = ["websiteURL", "supportURL", "privacyPolicyURL", "termsOfServiceURL"]

CATEGORIES = ["Productivity", "Creativity", "Developer Tools", "Business & Operations", "Data & Analytics", "Communication",
              "Education & Research", "Security", "Finance", "Healthcare", "Travel", "Entertainment", "Other"]


def contrast(a: str, b: str) -> float:
    """WCAG contrast ratio of two #RRGGBB colours; 0 if either is malformed."""
    if not all(re.fullmatch(r"#[0-9A-Fa-f]{6}", c) for c in (a, b)):
        return 0
    def luminance(c):
        rgb = [int(c[i:i + 2], 16) / 255 for i in (1, 3, 5)]
        r, g, b = [v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4 for v in rgb]
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
    high, low = sorted([luminance(a), luminance(b)], reverse=True)
    return (high + 0.05) / (low + 0.05)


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
    for kind, fields in [("positive", ["description", "prompt", "tools_triggered", "expected_behavior"]), ("negative", ["description", "prompt"])]:
        for i, case in enumerate(cases[kind]):
            for field in fields:  # tools_triggered is one comma-separated string, not a list
                check(isinstance(case.get(field), str) and case[field].strip(), f"test_cases.{kind}.{i}.{field} must be a non-empty string")
    check(ui["category"] in CATEGORIES, f"category: {ui['category']} is not on OpenAI's list")
    check(len(ui["capabilities"]) <= 20 and all(isinstance(c, str) and 0 < len(c) <= 120 for c in ui["capabilities"]), "capabilities")
    check(not any("@" in p for p in ui["defaultPrompt"]), "defaultPrompt must not contain @mentions")
    check(contrast(ui["brandColor"], "#FFFFFF") >= 2, "brandColor needs 2:1 contrast against white")
    check(contrast(ui["brandColorDark"], "#212121") >= 2, "brandColorDark needs 2:1 contrast against #212121")
    check(isinstance(review["commerce"], bool), "commerce must be true or false")
    check(openai["publication"].get("release_notes"), "release_notes")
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
