"""
Dictionary lookup — WordNet definitions.

Provides concise English definitions for vocabulary words.
"""
import logging
from typing import Optional

import nltk
from nltk.corpus import wordnet as wn

logger = logging.getLogger(__name__)

_initialized = False


def _ensure_data():
    global _initialized
    if not _initialized:
        nltk.download("wordnet", quiet=True)
        nltk.download("omw-1.4", quiet=True)
        _initialized = True
        logger.info("WordNet data ready.")


def lookup(word: str) -> Optional[str]:
    """Return a short definition for a word, or None if not found.

    Tries the word as-is first, then lowercased.
    Returns the first (most common) synset's definition.
    """
    _ensure_data()

    synsets = wn.synsets(word) or wn.synsets(word.lower())
    if not synsets:
        return None

    definition = synsets[0].definition()
    # Cap length for UI display
    if len(definition) > 120:
        definition = definition[:117] + "…"
    return definition


_POS_LABELS = {"n": "noun", "v": "verb", "a": "adj", "s": "adj", "r": "adv"}


def lookup_full(word: str) -> Optional[dict]:
    """Return full dictionary data: all synsets with POS, definitions, examples."""
    _ensure_data()

    synsets = wn.synsets(word) or wn.synsets(word.lower())
    if not synsets:
        return None

    entries = []
    for ss in synsets:
        entries.append({
            "pos": _POS_LABELS.get(ss.pos(), ss.pos()),
            "definition": ss.definition(),
            "examples": ss.examples()[:2],
        })
    return {"word": word, "entries": entries}
