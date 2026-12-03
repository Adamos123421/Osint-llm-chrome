"""Moteur de recherche Bright Data (SERP API : résultats Google analysés), même interface que Searx.

Clé : variable d'environnement BRIGHTDATA_API_KEY (jamais dans un fichier).
Chaque requête est facturée par Bright Data : la mémoire des requêtes évite de payer deux fois la même.
"""
from __future__ import annotations

import json
import os
import time
from dataclasses import dataclass, field
from urllib.parse import urlencode

import httpx

from .searx import FatalSearchError, Searx

API = "https://api.brightdata.com/request"


@dataclass
class BrightData(Searx):
    zone: str = "serp_api1"
    country: str = "fr"
    last_raw: object = field(default=None, repr=False)

    def __post_init__(self) -> None:
        super().__post_init__()
        self.label = "Bright Data"
        key = os.environ.get("BRIGHTDATA_API_KEY", "")
        self._bd = httpx.Client(timeout=90, headers={"Authorization": f"Bearer {key}",
                                                     "Content-Type": "application/json"})

    def active_engines(self) -> str:
        return "google"

    def _google_url(self, query: str, page: int) -> str:
        params = {"q": query, "hl": self.language, "gl": self.country}
        if page > 1:
            params["start"] = (page - 1) * 10
        return "https://www.google.com/search?" + urlencode(params)

    def _get(self, query: str, page: int = 1) -> dict:
        r = self._bd.post(API, json={"zone": self.zone, "url": self._google_url(query, page),
                                     "format": "json", "data_format": "parsed"})
        if r.status_code in (401, 403):
            raise FatalSearchError(f"Bright Data HTTP {r.status_code} : clé refusée ou zone « {self.zone} » inaccessible "
                               "(vérifie $env:BRIGHTDATA_API_KEY et --bd-zone)")
        r.raise_for_status()  # 429 / 5xx -> nouvel essai géré par Searx.search
        data = r.json()
        self.last_raw = data
        # format "json" : la réponse peut être enveloppée {status_code, headers, body}
        if isinstance(data, dict) and "body" in data:
            if int(data.get("status_code", 200) or 200) >= 400:
                raise RuntimeError(f"Bright Data : Google a répondu {data.get('status_code')}")
            body = data["body"]
            data = json.loads(body) if isinstance(body, str) else body
        organic = []
        if isinstance(data, dict):
            organic = data.get("organic") or data.get("organic_results") or []
        results = []
        for o in organic:
            url = o.get("link") or o.get("url") or ""
            if url:
                results.append({"url": url, "title": o.get("title", ""), "engine": "google",
                                "content": o.get("description") or o.get("snippet") or ""})
        return {"results": results, "unresponsive_engines": []}

    def check(self) -> str | None:
        """None si utilisable. N'échoue que sur une erreur définitive (clé absente/refusée, format inconnu) :
        un 429 ou un 502 passager au démarrage ne doit pas arrêter l'enquête."""
        if not os.environ.get("BRIGHTDATA_API_KEY"):
            return "clé manquante : $env:BRIGHTDATA_API_KEY = \"...\""
        err = ""
        for wait in (0, 5, 15):
            time.sleep(wait)
            try:
                d = self._get("wikipedia")
                break
            except FatalSearchError as e:
                return str(e)
            except (httpx.HTTPError, ValueError, RuntimeError) as e:
                err = str(e).splitlines()[0]
                print(f"  ! test Bright Data : {err}" + (" → nouvel essai" if wait < 15 else ""))
        else:
            print(f"  ! Bright Data ne répond pas correctement pour l'instant ({err}) : on continue, "
                  "avec nouveaux essais et secours SearXNG")
            return None
        if d["results"]:
            return None
        keys = list(self.last_raw.keys())[:15] if isinstance(self.last_raw, dict) else type(self.last_raw).__name__
        return f"réponse reçue mais aucun résultat Google reconnu (clés : {keys})"
