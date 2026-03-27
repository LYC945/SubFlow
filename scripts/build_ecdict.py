#!/usr/bin/env python3
"""
Build data/ecdict.json from ECDICT SQLite database.

Usage:
  1. Download ecdict-sqlite-28.zip from
     https://github.com/skywind3000/ECDICT/releases
  2. Unzip to get stardict.db
  3. Run: python scripts/build_ecdict.py /path/to/stardict.db

Output: data/ecdict.json — compact {word: chinese_def} lookup.
"""

import json
import os
import re
import sqlite3
import sys


def clean_translation(raw: str) -> str:
    """Extract a concise Chinese definition from ECDICT translation field."""
    if not raw:
        return ""
    # Remove [网络] entries and [地名] entries — keep standard defs
    lines = raw.strip().split("\n")
    parts = []
    for line in lines:
        line = line.strip()
        if line.startswith("[网络]") or line.startswith("[地名]"):
            continue
        # Strip POS prefix like "n. ", "v. ", "adj. ", "a. "
        cleaned = re.sub(r"^(na?\.|v[it]?\.|adj\.|a\.|adv\.|prep\.|conj\.|pron\.|art\.|num\.|int\.|abbr\.)\s*", "", line)
        if cleaned:
            parts.append(cleaned)
    result = "；".join(parts)
    # Cap at 120 chars
    if len(result) > 120:
        result = result[:117] + "…"
    return result


def build(db_path: str, out_path: str):
    conn = sqlite3.connect(db_path)
    c = conn.cursor()

    # Only include words with frequency data (common words) — keeps size manageable
    c.execute("""
        SELECT word, translation FROM stardict
        WHERE translation IS NOT NULL
          AND translation != ''
          AND word GLOB '[a-zA-Z]*'
          AND (oxford = 1 OR collins > 0 OR bnc > 0 OR frq > 0)
    """)

    ecdict = {}
    for word, translation in c:
        cleaned = clean_translation(translation)
        if cleaned:
            ecdict[word.lower()] = cleaned

    conn.close()

    os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(ecdict, f, ensure_ascii=False, separators=(",", ":"))

    print(f"Built {len(ecdict)} entries → {out_path} ({os.path.getsize(out_path) / 1024 / 1024:.1f} MB)")


if __name__ == "__main__":
    db = sys.argv[1] if len(sys.argv) > 1 else "/tmp/ecdict_db/stardict.db"
    out = os.path.join(os.path.dirname(__file__), "..", "data", "ecdict.json")
    build(db, out)
