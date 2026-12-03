"""Mémoire des requêtes, par personne recherchée, conservée d'une exécution à l'autre.

- Chaque requête posée au web est enregistrée avec ses résultats bruts (out/<nom>/memoire.json).
- Une requête déjà posée (ou presque identique) n'est jamais reposée au web : ses résultats sont relus
  depuis la mémoire, et l'IA est invitée à proposer autre chose.
"""
from __future__ import annotations

import json
import re
import unicodedata
from datetime import datetime
from pathlib import Path

STOP = {
    "le", "la", "les", "de", "des", "du", "d", "l", "un", "une", "et", "ou", "or", "a", "au", "aux",
    "en", "sur", "pour", "par", "avec", "dans", "the", "of", "and", "in", "on", "at", "to",
}


def _fold(s: str) -> str:
    return unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode().lower()


def tokens(q: str) -> frozenset[str]:
    """Mots significatifs d'une requête, sans ordre, accents, guillemets ni mots vides.
    Les opérateurs (site:x, filetype:y) restent des mots à part entière."""
    q = _fold(q).replace('"', " ")
    words = re.findall(r"(?:site|filetype):\S+|[a-z0-9]+", q)
    return frozenset(w for w in words if w not in STOP and (len(w) > 1 or w.isdigit()))


def similar(a: frozenset, b: frozenset, threshold: float = 0.8) -> bool:
    """Même ensemble de mots, ou presque (indice de Jaccard ≥ seuil). Les opérateurs doivent être identiques."""
    if not a or not b:
        return False
    ops = lambda t: {w for w in t if ":" in w}
    if ops(a) != ops(b):
        return False
    return len(a & b) / len(a | b) >= threshold


class QueryMemory:
    def __init__(self, path: Path | None, threshold: float = 0.8) -> None:
        self.path = path
        self.threshold = threshold
        self.data: dict = {"queries": {}}
        if path and path.exists():
            try:
                self.data = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                print(f"  ! mémoire illisible ({path}), on repart de zéro")
        self.data.setdefault("queries", {})
        self.past = [v["query"] for v in self.data["queries"].values()]  # requêtes des exécutions précédentes

    @staticmethod
    def key(q: str) -> str:
        return " ".join(sorted(tokens(q)))

    def find(self, q: str) -> dict | None:
        """Entrée mémorisée identique ou presque identique à q, sinon None."""
        k = self.key(q)
        if k in self.data["queries"]:
            return self.data["queries"][k]
        t = tokens(q)
        for v in self.data["queries"].values():
            if similar(t, tokens(v["query"]), self.threshold):
                return v
        return None

    def record(self, q: str, raws: list[dict]) -> None:
        now = datetime.now().isoformat(timespec="seconds")
        k = self.key(q)
        old = self.data["queries"].get(k, {})
        self.data["queries"][k] = {
            "query": q, "first": old.get("first", now), "last": now, "n_results": len(raws),
            "results": [{f: r.get(f, "") for f in ("url", "title", "content", "engine")} for r in raws],
        }
        self.save()

    def history(self, limit: int = 80) -> list[str]:
        """Requêtes déjà posées (toutes exécutions), les plus récentes en dernier, avec leur nombre de résultats."""
        items = sorted(self.data["queries"].values(), key=lambda v: v.get("last", ""))[-limit:]
        return [f'{v["query"]}  ({v.get("n_results", 0)} résultats)' for v in items]

    def save(self) -> None:
        if not self.path:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.data, ensure_ascii=False, indent=1), encoding="utf-8")
        tmp.replace(self.path)
