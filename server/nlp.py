"""
NLP pipeline — spaCy lemmatization + CEFR word-level classification.

Uses cefrpy to assign CEFR levels (A1–C2) to each token.
Returns only content words (nouns, verbs, adjectives, adverbs) above a
given difficulty threshold.
"""
import logging
from typing import List, Optional

import spacy
from cefrpy import CEFRSpaCyAnalyzer

logger = logging.getLogger(__name__)

# CEFR float → label mapping (cefrpy uses 1.0–6.0)
_LEVEL_MAP = {1: "A1", 2: "A2", 3: "B1", 4: "B2", 5: "C1", 6: "C2"}
CEFR_LEVELS = ["A1", "A2", "B1", "B2", "C1", "C2"]

# POS tags that carry vocabulary meaning
_CONTENT_POS = {"NN", "NNS", "NNP", "NNPS", "VB", "VBD", "VBG", "VBN",
                "VBP", "VBZ", "JJ", "JJR", "JJS", "RB", "RBR", "RBS"}

# Singleton instances
_nlp = None
_cefr = None


def _ensure_loaded():
    global _nlp, _cefr
    if _nlp is None:
        logger.info("Loading spaCy en_core_web_sm…")
        _nlp = spacy.load("en_core_web_sm")
        _cefr = CEFRSpaCyAnalyzer()
        logger.info("NLP pipeline ready.")


def analyze_text(text: str, threshold: int = 2) -> List[dict]:
    """Analyze text and return vocabulary items at or above threshold.

    Args:
        text: English text to analyze.
        threshold: Minimum CEFR index (0=A1 … 5=C2). Words below are skipped.

    Returns:
        List of dicts: {"word": str, "lemma": str, "level": str, "level_idx": int}
        Deduplicated by lemma, sorted by level descending.
    """
    _ensure_loaded()

    doc = _nlp(text)
    tokens = _cefr.analize_doc(doc)

    seen_lemmas = set()
    results = []

    for i, (word, pos, is_entity, level_float, _start, _end) in enumerate(tokens):
        if is_entity:
            continue
        if pos not in _CONTENT_POS:
            continue

        level_idx = max(0, min(5, int(level_float) - 1))
        if level_idx < threshold:
            continue

        # Get lemma from spaCy token
        lemma = doc[i].lemma_.lower() if i < len(doc) else word.lower()
        if lemma in seen_lemmas:
            continue
        seen_lemmas.add(lemma)

        level_label = _LEVEL_MAP.get(int(level_float), "B1")
        results.append({
            "word": word,
            "lemma": lemma,
            "level": level_label,
            "level_idx": level_idx,
        })

    # Sort by difficulty descending (hardest first)
    results.sort(key=lambda x: -x["level_idx"])
    return results
