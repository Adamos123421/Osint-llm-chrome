"""Client SearXNG minimal (API JSON) + récupération optionnelle du texte des pages."""
from __future__ import annotations

import html
import re
import time
from dataclasses import dataclass, field

import httpx

UA = "Mozilla/5.0 (OSINT-journalism research tool)"


class FatalSearchError(RuntimeError):
    """Erreur qu'un nouvel essai ne corrigera pas (clé refusée, mauvaise configuration)."""


@dataclass
class Result:
    id: int
    url: str
    title: str
    snippet: str
    engine: str
    query: str
    depth: int
    page_text: str = ""
    match: bool | None = None
    confidence: float = 0.0
    reason: str = ""

    def as_prompt(self, max_text: int = 1500) -> str:
        body = self.snippet
        if self.page_text:
            body += "\n[extrait page] " + self.page_text[:max_text]
        return f"[{self.id}] {self.title}\nURL: {self.url}\n{body}"


@dataclass
class Searx:
    base_url: str
    language: str = "fr"
    delay: float = 1.0
    pages: int = 1
    engines: str = ""
    retries: int = 3                      # nouveaux essais quand une requête échoue à cause des moteurs
    backoff: tuple = (5, 20, 60)          # pauses (s) avant chaque nouvel essai
    suspended: set = field(default_factory=set)  # moteurs suspendus par SearXNG : on ne les sollicite plus
    fallback: "Searx | None" = field(default=None, repr=False)  # moteur de secours si celui-ci abandonne
    label: str = "SearXNG"
    max_fails: int = 3      # après N requêtes abandonnées d'affilée, on passe au secours pour toute la suite
    _fails: int = field(default=0, init=False, repr=False)
    _client: httpx.Client = field(init=False, repr=False)

    def __post_init__(self) -> None:
        self.base_url = self.base_url.rstrip("/")
        self._base_delay = self.delay
        self._client = httpx.Client(timeout=20, headers={"User-Agent": UA}, follow_redirects=True)

    def active_engines(self) -> str:
        """Moteurs demandés moins ceux suspendus (s'ils le sont tous, on les garde tous : SearXNG les réessaiera)."""
        wanted = [e.strip() for e in self.engines.split(",") if e.strip()]
        alive = [e for e in wanted if e not in self.suspended]
        return ",".join(alive or wanted)

    def _get(self, query: str, page: int = 1) -> dict:
        params = {"q": query, "format": "json", "language": self.language, "pageno": page}
        if self.engines:
            params["engines"] = self.active_engines()
        r = self._client.get(f"{self.base_url}/search", params=params)
        if r.status_code in (401, 403):
            raise FatalSearchError(f"HTTP {r.status_code} : ce n'est pas SearXNG, ou le format JSON est désactivé "
                               "(ajoute « json » dans search.formats de settings.yml)")
        r.raise_for_status()
        return r.json()

    def check(self) -> str | None:
        """Renvoie un message d'erreur lisible si l'instance ne peut pas servir, sinon None."""
        try:
            d = self._get("wikipedia")
        except (httpx.HTTPError, ValueError, RuntimeError) as e:
            return str(e)
        if d.get("results"):
            return None
        down = ", ".join(f"{e} ({why})" for e, why in d.get("unresponsive_engines", []))
        return ("la recherche test ne renvoie aucun résultat."
                + (f" Moteurs en panne : {down}." if down else "")
                + " Active d'autres moteurs dans settings.yml (bing, brave, qwant, mojeek, wikipedia…) "
                  "ou choisis-les avec --engines.")

    all_down: bool = False  # vrai si la dernière requête n'a rien donné à cause de moteurs en panne

    def search(self, query: str) -> list[dict]:
        """Résultats bruts. Si la requête ne donne rien PARCE QUE des moteurs sont en panne (ou si SearXNG
        ne répond pas), on réessaie après une pause croissante, sans les moteurs suspendus."""
        out: list[dict] = []
        self.all_down = False
        if self.fallback is not None and self._fails >= self.max_fails:
            return self._use_fallback(query)  # ce moteur échoue en continu : le secours a pris le relais
        for page in range(1, self.pages + 1):
            for attempt in range(self.retries + 1):
                try:
                    d = self._get(query, page)
                except FatalSearchError as e:
                    print(f"  ! erreur de recherche (sans nouvel essai) : {e}")
                    self.all_down = True
                    break
                except (httpx.HTTPError, ValueError, RuntimeError) as e:
                    d, problem = None, f"erreur de recherche : {e}"
                if d is not None:
                    res, down = d.get("results", []), d.get("unresponsive_engines", [])
                    # SearXNG suspend ces moteurs pour longtemps (de 1 h à 1 jour) : inutile de les réessayer
                    newly = {e for e, why in down if any(k in str(why).lower() for k in
                             ("suspend", "too many requests", "captcha", "access denied"))} - self.suspended
                    if newly:
                        self.suspended |= newly
                        print(f"  · moteurs suspendus, mis de côté pour la suite : {', '.join(sorted(newly))}")
                    if res or not down:  # des résultats, ou une vraie absence de résultat (aucun moteur en panne)
                        out.extend(res)
                        self.all_down = False
                        self.delay = max(self._base_delay, self.delay * 0.7)  # ça repasse : on ré-accélère peu à peu
                        break
                    problem = "0 résultat, moteurs en panne : " + ", ".join(f"{e} ({w})" for e, w in down)
                if "429" in problem or "too many" in problem.lower():
                    # « trop de requêtes » : on ralentit pour toute la suite (pause doublée, 15 s max)
                    new_delay = min(max(self.delay * 2, 2.0), 15.0)
                    if new_delay > self.delay:
                        self.delay = new_delay
                        print(f"  · trop de requêtes : pause entre recherches portée à {self.delay:.0f} s")
                if attempt < self.retries:
                    wait = self.backoff[min(attempt, len(self.backoff) - 1)]
                    print(f"  ! {problem} → nouvel essai {attempt + 1}/{self.retries} dans {wait} s")
                    time.sleep(wait)
                else:
                    print(f"  ! {problem} → abandon après {self.retries} nouveaux essais")
                    self.all_down = True
            if self.all_down:
                break
            time.sleep(self.delay)
        if self.all_down and not out:
            self._fails += 1
            if self.fallback is not None:
                if self._fails >= self.max_fails:
                    print(f"  · {self.label} a échoué sur {self._fails} requêtes d'affilée : "
                          f"{self.fallback.label} prend le relais pour la suite")
                else:
                    print(f"  · bascule sur le moteur de secours ({self.fallback.label}) pour cette requête")
                return self._use_fallback(query)
        else:
            self._fails = 0
        return out

    def _use_fallback(self, query: str) -> list[dict]:
        out = self.fallback.search(query)
        self.all_down = self.fallback.all_down
        return out

    def fetch_text(self, url: str, limit: int = 4000) -> str:
        """Texte brut d'une page (best effort, HTML seulement)."""
        try:
            r = self._client.get(url, timeout=12)
            if "html" not in r.headers.get("content-type", ""):
                return ""
            t = re.sub(r"(?is)<(script|style|noscript|svg|nav|footer|header).*?</\1>", " ", r.text)
            t = re.sub(r"(?s)<[^>]+>", " ", t)
            t = re.sub(r"\s+", " ", html.unescape(t)).strip()
            return t[:limit]
        except Exception:  # noqa: BLE001 - une page illisible ne doit jamais arrêter l'enquête
            return ""
