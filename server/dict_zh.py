"""
English → Chinese dictionary lookup using ECDICT data.
Loads data/ecdict.json lazily on first call.
"""

import json
import logging
import os
from pathlib import Path
from typing import Optional

logger = logging.getLogger(__name__)

_dict: Optional[dict] = None
_DATA_PATH = Path(__file__).parent.parent / "data" / "ecdict.json"


def _ensure():
    global _dict
    if _dict is not None:
        return
    if not _DATA_PATH.exists():
        logger.warning(f"Chinese dictionary not found at {_DATA_PATH}")
        _dict = {}
        return
    with open(_DATA_PATH, "r", encoding="utf-8") as f:
        _dict = json.load(f)
    logger.info(f"Chinese dictionary loaded: {len(_dict)} entries.")


def lookup_zh(word: str) -> Optional[str]:
    """Return Chinese definition for an English word, or None."""
    _ensure()
    return _dict.get(word) or _dict.get(word.lower())
