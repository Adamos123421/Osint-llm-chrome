"""OSINT journalistique : SearXNG + Claude -> parcours d'une personne en graphe.

Usage :
    python -m osint "Prénom Nom" --context "journaliste, Lyon, ancien de Sciences Po" --depth 3
"""
from __future__ import annotations

import argparse
import atexit
import shutil
import subprocess
import json
import os
import re
import sys
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

from .graph import build_graph, write_html, write_report
from .llm import Analyst
from .memory import QueryMemory, similar, tokens
from .brightdata import BrightData
from .searx import Result, Searx


def slug(s: str) -> str:
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode()
    return re.sub(r"[^a-zA-Z0-9]+", "-", s).strip("-").lower() or "cible"


# Sites de « people search » / courtiers de données : données personnelles agrégées, pas des sources.
BLOCKED_DOMAINS = (
    "mylife.com", "nationalpublicdata.com", "spokeo.com", "whitepages.com", "radaris.com",
    "beenverified.com", "truepeoplesearch.com", "fastpeoplesearch.com", "peoplefinders.com",
    "intelius.com", "instantcheckmate.com", "truthfinder.com", "thatsthem.com", "clustrmaps.com",
    "peekyou.com", "zabasearch.com", "usphonebook.com", "searchpeoplefree.com", "411.com",
    "addresses.com", "anywho.com", "familytreenow.com", "nuwber.com", "pipl.com", "rocketreach.co",
    "contactout.com", "lusha.com", "signalhire.com", "pagesjaunes.fr", "118712.fr", "annuaire.118712.fr",
)


def blocked(url: str) -> bool:
    host = re.sub(r"^https?://", "", url.lower()).split("/")[0].split(":")[0]
    return any(host == d or host.endswith("." + d) for d in BLOCKED_DOMAINS)


def domain(url: str) -> str:
    host = re.sub(r"^https?://", "", url.lower()).split("/")[0].split(":")[0]
    host = re.sub(r"^(www|m|fr|en|mobile)\.", "", host)
    # sous-domaines d'un même site (fr.linkedin.com / ma.linkedin.com) = une seule source
    parts = host.split(".")
    return ".".join(parts[-3:]) if len(parts) > 2 and parts[-2] in ("gouv", "co", "com") else ".".join(parts[-2:])


def norm_url(u: str) -> str:
    return re.sub(r"[#?].*$", "", u).rstrip("/").lower()


def seed_queries(name: str, context: str) -> list[str]:
    q = [f'"{name}"', f'"{name}" {context}']
    for part in [p.strip() for p in re.split(r"[,;]", context) if p.strip()][:4]:
        q.append(f'"{name}" {part}')
    q += [f'"{name}" linkedin', f'"{name}" parcours']
    return list(dict.fromkeys(q))


def keep_wsl_alive(distro: str) -> None:
    """Garde la distribution WSL allumée pendant l'exécution (sinon WSL l'éteint, et SearXNG avec)."""
    if not distro or os.name != "nt" or not shutil.which("wsl"):
        return
    try:
        proc = subprocess.Popen(["wsl", "-d", distro, "--exec", "sleep", "infinity"],
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except OSError:
        return
    atexit.register(proc.terminate)


def fold(s: str) -> str:
    """Minuscules sans accents, pour comparer des noms."""
    return unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode().lower()


def pivot_queries(name: str) -> list[str]:
    """Recherches systématiques dans les sources publiques officielles (lancées une fois, au tour 1)."""
    q = [
        f'site:legifrance.gouv.fr "{name}"',      # nominations au Journal officiel (cabinets, fonctions publiques)
        f'site:pappers.fr "{name}"',              # mandats de dirigeant d'entreprise
        f'site:hatvp.fr "{name}"',                # déclarations d'intérêts / registre des représentants d'intérêts
        f'"{name}" filetype:pdf',                 # rapports, programmes, CV publics
        f'"{name}" tribune OR interview',
    ]
    return q


def clean_queries(raw: list[str], name: str, done: list[str]) -> tuple[list[str], list[str]]:
    """Nettoie les requêtes de l'IA : retire les exclusions (-x), garde site:/filetype:/guillemets,
    force le nom entre guillemets. Écarte celles déjà posées OU presque identiques (mêmes mots, autre
    ordre, accents…). Renvoie (gardées, écartées)."""
    seen = [tokens(q) for q in done]
    out, rejected = [], []
    for q in raw:
        q = re.sub(r"(^|\s)[-+]{1,2}(?=\S)", " ", q)          # "--Gruppu" -> "Gruppu"
        q = re.sub(r'"?\s*' + re.escape(name) + r'\s*"?', " ", q, flags=re.I)
        q = re.sub(r"\s+", " ", q).strip(" ,;:-")
        if q.count('"') % 2:                                    # guillemet orphelin
            q = q.replace('"', "")
        ops = " ".join(re.findall(r"\b(?:site|filetype):\S+", q))
        q = re.sub(r"\b(?:site|filetype):\S+", "", q).strip()
        full = " ".join(x for x in (ops, f'"{name}"', q) if x)
        tk = tokens(full)
        if any(similar(tk, s) for s in seen):
            rejected.append(full)
        else:
            seen.append(tk)
            out.append(full)
    return out, rejected


def fact_key(f: dict) -> tuple:
    return (f["relation"], " ".join(f["entity"].lower().split()), f.get("role", "").lower().strip())


def main() -> None:
    ap = argparse.ArgumentParser(description="OSINT journalistique (SearXNG + Claude)")
    ap.add_argument("name", help="Nom complet de la personne")
    ap.add_argument("--context", default="", help="Contexte connu : métier, ville, employeur, école…")
    ap.add_argument("--depth", type=int, default=3, help="Nombre de tours d'expansion IA après la recherche initiale")
    ap.add_argument("--queries", type=int, default=6, help="Requêtes max générées par tour")
    ap.add_argument("--search", default=os.environ.get("OSINT_SEARCH", "auto"), choices=["auto", "searx", "brightdata"],
                    help="Moteur de recherche (auto = Bright Data si BRIGHTDATA_API_KEY est définie, sinon SearXNG)")
    ap.add_argument("--bd-zone", default=os.environ.get("BRIGHTDATA_ZONE", "serp_api1"), help="Zone SERP API Bright Data")
    ap.add_argument("--bd-country", default="fr", help="Pays des résultats Google (gl=)")
    ap.add_argument("--no-fallback", dest="fallback", action="store_false",
                    help="Avec Bright Data : ne pas basculer sur SearXNG quand une requête échoue")
    ap.add_argument("--searx", default=os.environ.get("SEARX_URL", "http://localhost:5021"))
    ap.add_argument("--engines", default=os.environ.get("SEARX_ENGINES", "brave,yahoo,yandex,gmx,seznam,bing news,wikinews,mwmbl"),
                    help="Moteurs SearXNG à utiliser (liste séparée par des virgules ; vide = moteurs par défaut de l'instance)")
    ap.add_argument("--wsl", default=os.environ.get("SEARX_WSL", "Ubuntu"),
                    help="Distribution WSL qui héberge SearXNG, démarrée et gardée allumée automatiquement (vide = désactivé)")
    ap.add_argument("--no-pivots", dest="pivots", action="store_false",
                    help="Désactive les recherches automatiques dans les sources officielles (Légifrance, Pappers, HATVP, PDF)")
    ap.add_argument("--no-synth", dest="synth", action="store_false",
                    help="Désactive l'étape finale de croisement des sources et de biographies")
    ap.add_argument("--synth-sources", type=int, default=None,
                    help="Sources max relues pour le croisement (défaut : 20 Ollama, 60 sinon)")
    ap.add_argument("--people-bios", type=int, default=8,
                    help="Nombre de personnes liées qui reçoivent une recherche biographique dédiée (0 = aucune)")
    ap.add_argument("--retries", type=int, default=3,
                    help="Nouveaux essais (pauses 5 s, 20 s, 60 s) quand une requête échoue à cause des moteurs")
    ap.add_argument("--no-plan", dest="plan", action="store_false",
                    help="Requêtes de départ fixes au lieu d'un plan de recherche établi par l'IA")
    ap.add_argument("--first-queries", type=int, default=8, help="Nombre de requêtes planifiées par l'IA au tour 0")
    ap.add_argument("--no-memory", dest="memory", action="store_false",
                    help="N'utilise pas la mémoire des requêtes (out/<nom>/memoire.json)")
    ap.add_argument("--refresh", action="store_true",
                    help="Repose au web les requêtes déjà en mémoire (pour rafraîchir les résultats)")
    ap.add_argument("--lang", default="fr")
    ap.add_argument("--delay", type=float, default=3.0, help="Pause (s) entre deux requêtes SearXNG, pour éviter les suspensions")
    ap.add_argument("--pages", type=int, default=1, help="Pages SearXNG par requête")
    ap.add_argument("--fetch", type=int, default=5, help="Pages à lire en entier par tour (meilleurs matchs)")
    ap.add_argument("--batch", type=int, default=None, help="Résultats par appel de tri IA (défaut : 15 Ollama, 40 Claude)")
    ap.add_argument("--extract-batch", type=int, default=None, help="Résultats retenus par appel d'extraction (défaut : 4 Ollama, 15 Claude)")
    ap.add_argument("--llm", default="ollama", choices=["ollama", "claude", "openai"])
    ap.add_argument("--model", default=os.environ.get("OSINT_MODEL", ""), help="Défaut : qwen2.5:7b (Ollama) / claude-opus-5-5 / gpt-4.1-mini (OpenAI)")
    ap.add_argument("--ollama", default=os.environ.get("OLLAMA_URL", "http://localhost:11434"))
    ap.add_argument("--num-ctx", type=int, default=6144,
                    help="Fenêtre de contexte Ollama (plus petit = tient mieux dans la carte graphique)")
    ap.add_argument("--page-chars", type=int, default=1000, help="Caractères max de chaque page lue envoyés à l'IA")
    ap.add_argument("--min-conf", type=float, default=0.5, help="Confiance min. pour qu'un résultat compte comme match")
    ap.add_argument("--effort", default="medium", choices=["low", "medium", "high", "xhigh", "max"])
    ap.add_argument("--out", default="out")
    a = ap.parse_args()
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    if a.llm == "claude" and not (os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN")):
        sys.exit("Clé API manquante : $env:ANTHROPIC_API_KEY = \"sk-ant-...\" (ou utilise --llm ollama)")
    if a.llm == "openai" and not os.environ.get("OPENAI_API_KEY"):
        sys.exit("Clé manquante : $env:OPENAI_API_KEY = \"sk-proj-...\"")
    if a.batch is None:
        a.batch = 15 if a.llm == "ollama" else 40
    if a.synth_sources is None:
        a.synth_sources = 20 if a.llm == "ollama" else 60
    if a.extract_batch is None:
        a.extract_batch = 4 if a.llm == "ollama" else 15
    ai = Analyst(backend=a.llm, model=a.model, effort=a.effort, ollama_url=a.ollama, num_ctx=a.num_ctx)
    problem = ai.check()
    if problem:
        sys.exit(f"IA inutilisable : {problem}")
    print(f"IA : {a.llm} / {ai.model}")

    backend = a.search
    if backend == "auto":
        backend = "brightdata" if os.environ.get("BRIGHTDATA_API_KEY") else "searx"
    if backend == "brightdata":
        # Google via Bright Data : pas de suspension de moteurs, une petite pause suffit
        searx = BrightData("https://api.brightdata.com", language=a.lang, pages=a.pages, zone=a.bd_zone,
                           country=a.bd_country, delay=min(a.delay, 1.0), retries=a.retries)
        problem = searx.check()
        if problem:
            sys.exit(f"Bright Data inutilisable : {problem}")
        print(f"Recherche : Google via Bright Data (zone {a.bd_zone}) — chaque requête est facturée, "
              "la mémoire évite de payer deux fois la même")
        if a.fallback:  # secours : SearXNG prend le relais quand Bright Data abandonne une requête
            sx = Searx(a.searx, language=a.lang, pages=a.pages, engines=a.engines, delay=a.delay, retries=1,
                       backoff=(10,))
            keep_wsl_alive(a.wsl)
            for _ in range(10):
                p2 = sx.check()
                if not p2 or "10061" not in p2:
                    break
                time.sleep(2)
            if p2:
                print(f"  (pas de secours SearXNG : {p2[:120]})")
            else:
                searx.fallback = sx
                print(f"  secours : SearXNG ({a.searx}) si Bright Data échoue")
    else:
        searx = Searx(a.searx, language=a.lang, pages=a.pages, engines=a.engines, delay=a.delay, retries=a.retries)
        keep_wsl_alive(a.wsl)  # SearXNG tourne dans Ubuntu (WSL), qui s'éteint quand il est inactif
        problem = searx.check()
        if problem and a.wsl and "10061" in problem:
            print(f"SearXNG ne répond pas : démarrage d'Ubuntu (WSL « {a.wsl} »)…")
            for _ in range(30):
                time.sleep(2)
                problem = searx.check()
                if not problem or "10061" not in problem:
                    break
        if problem:
            sys.exit(f"SearXNG ({a.searx}) inutilisable : {problem}")
        print(f"Recherche : SearXNG ({a.searx})")

    mem = QueryMemory(Path(a.out) / slug(a.name) / "memoire.json" if a.memory else None)
    if mem.past:
        print(f"Mémoire : {len(mem.past)} requêtes déjà posées lors des recherches précédentes sur {a.name}")

    def ask_web(q: str) -> list[dict]:
        """Pose la requête au web, sauf si elle (ou une quasi-identique) est déjà en mémoire."""
        hit = None if a.refresh else mem.find(q)
        if hit is not None:
            print(f"  > {q}   [mémoire : déjà posée le {hit['last'][:10]}, {hit['n_results']} résultats réutilisés]")
            return hit["results"]
        print(f"  > {q}")
        raws = searx.search(q)
        if raws or not searx.all_down:  # on ne mémorise pas une panne des moteurs
            mem.record(q, raws)
        return raws

    results: list[Result] = []
    seen_urls: set[str] = set()
    facts: dict[tuple, dict] = {}
    people: dict[str, dict] = {}  # clé = nom normalisé
    done_queries: list[str] = []
    profile = a.context or "(pas de contexte fourni)"
    # Tour 0 : l'IA orchestre les premières recherches à partir du contexte (et de la mémoire)
    queries = [f'"{a.name}"']  # toujours : le nom seul
    if a.plan:
        print("\n== Planification IA des premières recherches à partir du contexte…", end="", flush=True)
        t0 = time.time()
        try:
            planned = ai.propose_queries(a.name, profile, [], mem.history(), [], a.first_queries, initial=True)
            planned, rej = clean_queries(planned, a.name, queries + mem.past)
            planned = planned[: a.first_queries]
            print(f" {time.time() - t0:.0f} s" + (f" ({len(rej)} déjà posées écartées)" if rej else ""))
            for q in planned:
                print(f"    · {q}")
            queries += planned
        except Exception as e:  # noqa: BLE001 - on retombe sur les requêtes fixes
            print(f" échec ({e}) : requêtes de départ par défaut")
            queries = seed_queries(a.name, a.context)
    else:
        queries = seed_queries(a.name, a.context)

    t_start = time.time()
    try:
        for depth in range(0, a.depth + 1):
            queries = [q for q in queries if q not in done_queries]
            if depth > 0:
                queries = queries[: a.queries]
            if depth == 1 and a.pivots:
                queries = [q for q in pivot_queries(a.name) if q not in done_queries] + queries
            if not queries:
                print(f"\n== Tour {depth} : plus de nouvelles requêtes, arrêt.")
                break
            print(f"\n== Tour {depth} ({'recherche initiale' if depth == 0 else 'expansion IA'}) : {len(queries)} requêtes")

            new: list[Result] = []
            for q in queries:
                done_queries.append(q)
                for raw in ask_web(q):
                    u = raw.get("url", "")
                    if not re.match(r"^https?://[^/\s]+\.[^/\s]+", u) or norm_url(u) in seen_urls or blocked(u):
                        continue
                    seen_urls.add(norm_url(u))
                    new.append(Result(id=len(results) + len(new) + 1, url=u, title=raw.get("title", ""),
                                      snippet=raw.get("content", "") or "", engine=raw.get("engine", ""),
                                      query=q, depth=depth))
            print(f"  {len(new)} nouveaux résultats")
            if not new:
                if searx.all_down:
                    print("  ! Tous les moteurs SearXNG sont en panne ou suspendus : arrêt. Réessaie plus tard "
                          "ou change --engines (voir http://localhost:5021/preferences).")
                    break
                queries = []
                continue

            # Pré-filtre sans IA : un résultat qui ne cite pas le nom de famille ne part pas au LLM
            last = fold(a.name.split()[-1])
            to_ai = [r for r in new if last in fold(r.title + " " + r.snippet + " " + r.url)]
            for r in new:
                if r not in to_ai:
                    r.match, r.reason = False, "nom absent du titre/extrait (pré-filtre)"
            print(f"  {len(to_ai)} citent le nom ({len(new) - len(to_ai)} écartés d'office)")

            # Étape 1 : tri rapide par l'IA, sur les titres/extraits seulement (sortie très courte)
            t0 = time.time()
            for i in range(0, len(to_ai), a.batch):
                chunk = to_ai[i:i + a.batch]
                print(f"  · tri IA {i + len(chunk)}/{len(to_ai)}…", end="\r", flush=True)
                try:
                    scores = ai.classify(a.name, profile, "\n\n".join(r.as_prompt() for r in chunk))
                except Exception as e:  # noqa: BLE001 - on garde les autres lots
                    print(f"  ! tri IA échoué : {e}")
                    continue
                for r in chunk:
                    c = scores.get(r.id)
                    r.confidence = c or 0.0
                    r.match = c is not None and c >= a.min_conf
                    r.reason = "retenu par l'IA" if r.match else "non retenu par l'IA (homonyme ou hors sujet)"
            matched = sorted((r for r in to_ai if r.match), key=lambda r: -r.confidence)
            print(f"  · tri IA : {len(matched)}/{len(to_ai)} retenus ({time.time() - t0:.0f} s)      ")
            if not matched:
                results += new
                queries = []
                continue

            # Lecture des pages retenues, en parallèle
            top = matched[: a.fetch]
            with ThreadPoolExecutor(max_workers=6) as ex:
                for r, txt in zip(top, ex.map(searx.fetch_text, [r.url for r in top])):
                    r.page_text = txt

            # Étape 2 : extraction des faits, uniquement sur les résultats retenus
            next_queries: list[str] = []
            for i in range(0, len(matched), a.extract_batch):
                chunk = matched[i:i + a.extract_batch]
                block = "\n\n".join(r.as_prompt(max_text=a.page_chars) for r in chunk)
                t0 = time.time()
                print(f"  · extraction IA {i + len(chunk)}/{len(matched)}…", end="", flush=True)
                try:
                    out = ai.extract(a.name, profile, list(facts.values()), mem.history(), block, a.queries,
                                     known_people=[p["name"] for p in people.values()])
                except Exception as e:  # noqa: BLE001
                    print(f" échec : {e}")
                    continue
                print(f" {time.time() - t0:.0f} s")
                profile = out["profile_summary"] or profile
                matched_ids = {r.id for r in chunk}
                for f in out["facts"]:
                    f["source_ids"] = [i for i in f["source_ids"] if i in matched_ids]
                    if not f["source_ids"]:
                        continue
                    k = fact_key(f)
                    if k in facts:
                        old = facts[k]
                        old["source_ids"] = sorted(set(old["source_ids"]) | set(f["source_ids"]))
                        old["confidence"] = max(old["confidence"], f["confidence"])
                        old["period"] = old["period"] or f["period"]
                    else:
                        facts[k] = f
                for p in out.get("people", []):
                    p["source_ids"] = [i for i in p["source_ids"] if i in matched_ids]
                    # source obligatoire, prénom + nom, et pas la cible elle-même
                    if not p["source_ids"] or len(p["name"].split()) < 2 or fold(p["name"]) == fold(a.name):
                        continue
                    k = fold(p["name"])
                    if k in people:
                        old = people[k]
                        old["source_ids"] = sorted(set(old["source_ids"]) | set(p["source_ids"]))
                        old["confidence"] = max(old["confidence"], p["confidence"])
                        old["via"] = old["via"] or p["via"]
                        old["role"] = old["role"] or p["role"]
                    else:
                        people[k] = p
                next_queries += out["new_queries"]

            results += new
            m = sum(1 for r in new if r.match)
            print(f"  {m} résultats correspondent à la cible · {len(facts)} faits · {len(people)} personnes proches")
            print(f"  profil : {profile[:200]}")
            queries, rejected = clean_queries(next_queries, a.name, done_queries + mem.past)
            missing = a.queries - len(queries)
            if rejected:
                print(f"  · {len(rejected)} requête(s) proposée(s) déjà posée(s), écartée(s) : " + " | ".join(rejected[:4]))
            if missing > 0 and rejected and depth < a.depth:
                try:  # l'IA a reproposé du déjà-vu : on lui demande d'autres angles
                    more = ai.more_queries(a.name, profile, list(facts.values()), mem.history(), rejected, missing)
                    extra, _ = clean_queries(more, a.name, done_queries + mem.past + queries)
                    queries += extra[:missing]
                    print(f"  · requête(s) de remplacement : " + " | ".join(extra[:missing]) if extra
                          else "  · l'IA n'a pas trouvé de nouvel angle")
                except Exception as e:  # noqa: BLE001
                    print(f"  ! remplacement des requêtes échoué : {e}")
    except KeyboardInterrupt:
        results += [r for r in locals().get("new", []) if r not in results]
        print("\n  ! Interrompu (Ctrl+C) : sauvegarde de ce qui a été trouvé…")

    # Sorties
    outdir = Path(a.out) / f"{slug(a.name)}-{datetime.now():%Y%m%d-%H%M}"
    outdir.mkdir(parents=True, exist_ok=True)
    sources = {r.id: r.url for r in results}
    titles = {r.id: r.title for r in results}
    fl = sorted(facts.values(), key=lambda f: -f["confidence"])
    pl = sorted(people.values(), key=lambda p: -p["confidence"])

    # Croisement 1 (sans IA) : combien de sites indépendants soutiennent chaque fait / lien
    for x in fl + pl:
        x["domains"] = sorted({domain(sources[i]) for i in x["source_ids"] if i in sources})
        x["status"] = "confirmed" if len(x["domains"]) >= 2 else "single_source"
        x["note"] = ""
        x.setdefault("bio", "")

    # Croisement 2 (IA) : confrontation de toutes les sources + biographies
    target_bio, contradictions = "", []
    if a.synth and (fl or pl):
        cited = {i for x in fl + pl for i in x["source_ids"]}
        ev = sorted((r for r in results if r.match), key=lambda r: (r.id not in cited, -r.confidence))
        ev = ev[: a.synth_sources]
        evidence = "\n\n".join(
            f"[{r.id}] ({domain(r.url)}) {r.title}\n{(r.snippet + ' ' + r.page_text[:400]).strip()}" for r in ev)
        print(f"\n== Croisement des sources et biographies ({len(fl)} faits, {len(pl)} personnes, "
              f"{len(ev)} sources)…", end="", flush=True)
        t0 = time.time()
        try:
            s = ai.synthesize(a.name, fl, pl, evidence)
            print(f" {time.time() - t0:.0f} s")
            for i, f in enumerate(fl, 1):
                if i in s["fact_checks"]:
                    f["status"], f["note"] = s["fact_checks"][i]["status"], s["fact_checks"][i]["note"]
            for i, p in enumerate(pl, 1):
                p["bio"] = s["people_bios"].get(i, "")
            target_bio, contradictions = s["target_bio"], s["contradictions"]
            n = {st: sum(f["status"] == st for f in fl) for st in ("confirmed", "single_source", "contradicted")}
            print(f"  {n['confirmed']} faits confirmés · {n['single_source']} à source unique · "
                  f"{n['contradicted']} contradictoires · {len(contradictions)} incohérences signalées")
        except KeyboardInterrupt:
            print(" interrompu")
        except Exception as e:  # noqa: BLE001 - on écrit quand même les résultats
            print(f" échec : {e}")

    # Biographies des personnes liées : une recherche dédiée par personne (rôle public uniquement)
    todo = pl[: a.people_bios]
    if todo:
        print(f"\n== Biographies des personnes liées ({len(todo)})")
    for p in todo:
        try:
            last = fold(p["name"].split()[-1])
            found: list[Result] = []
            # 1) qui est-ce ? (nom + organisation commune)  2) qu'a-t-elle publié ?
            for q, cap in ((f'"{p["name"]}" {p.get("via") or p.get("role") or ""}'.strip(), 8),
                           (f'"{p["name"]}" tribune OR article OR rapport OR livre OR interview', 8)):
                n = 0
                for raw in ask_web(q):
                    u = raw.get("url", "")
                    if (not re.match(r"^https?://[^/\s]+\.[^/\s]+", u) or blocked(u)
                            or norm_url(u) in {norm_url(r.url) for r in found}
                            or last not in fold(raw.get("title", "") + " " + (raw.get("content") or "") + " " + u)):
                        continue
                    r = Result(id=len(results) + 1, url=u, title=raw.get("title", ""),
                               snippet=raw.get("content") or "", engine=raw.get("engine", ""), query=q, depth=-1,
                               reason=f"recherche biographique sur {p['name']}")
                    results.append(r)
                    sources[r.id], titles[r.id] = r.url, r.title
                    found.append(r)
                    n += 1
                    if n >= cap:
                        break
            if not found:
                print("    aucun résultat exploitable, biographie issue des sources de la cible")
                continue
            t0 = time.time()
            out = ai.person_bio(p, a.name, "\n\n".join(r.as_prompt() for r in found))
            if out["bio"]:
                p["bio"] = out["bio"]
                p["bio_ids"] = [i for i in out["used_ids"] if i in sources]
            found_ids = {r.id for r in found}
            p["publications"] = [x for x in out["publications"] if x["source_id"] in found_ids]
            print(f"    {len(found)} résultats, {len(p.get('bio_ids', []))} retenus, "
                  f"{len(p['publications'])} publications ({time.time() - t0:.0f} s)")
        except KeyboardInterrupt:
            print("  interrompu")
            break
        except Exception as e:  # noqa: BLE001 - une bio ratée ne bloque pas les autres
            print(f"    échec : {e}")

    cites = {i: {"url": sources[i], "title": titles[i]} for i in sources}
    graph = build_graph(a.name, fl, sources, pl, target_bio=target_bio or profile)
    (outdir / "graph.json").write_text(json.dumps(graph, ensure_ascii=False, indent=2), encoding="utf-8")
    write_html(graph, outdir / "graph.html", f"Parcours public — {a.name}", cites)
    write_report(a.name, a.context, profile, fl, sources, results, outdir / "rapport.md", pl,
                 target_bio=target_bio, contradictions=contradictions)
    (outdir / "resultats.json").write_text(json.dumps(
        [{k: v for k, v in r.__dict__.items() if k != "page_text"} for r in results],
        ensure_ascii=False, indent=2), encoding="utf-8")
    (outdir / "requetes.txt").write_text("\n".join(mem.history(limit=100000)), encoding="utf-8")
    print(f"\nTerminé en {(time.time() - t_start) / 60:.1f} min ({ai.out_tokens} tokens écrits par l'IA) : "
          f"{outdir.resolve()}\n  graph.html · rapport.md · graph.json · resultats.json")


if __name__ == "__main__":
    main()
