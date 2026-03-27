"""
Translation module — EN → ZH translation for refined transcriptions.
Uses deep-translator (Google Translate, free, no API key).
"""
import logging

from .config import settings

logger = logging.getLogger(__name__)

_translator = None


def _get_translator():
    global _translator
    if _translator is None:
        from deep_translator import GoogleTranslator
        _translator = GoogleTranslator(source="en", target="zh-CN")
        logger.info("Google Translator initialized (EN → ZH-CN)")
    return _translator


def translate_text(text: str) -> str:
    """Translate English text to Chinese. Returns empty string on failure."""
    if not text or not settings.TRANSLATE_ENABLED:
        return ""
    try:
        t = _get_translator()
        result = t.translate(text)
        return result or ""
    except Exception as e:
        logger.warning(f"Translation error: {e}")
        return ""
