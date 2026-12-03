"""Analyse IA (Ollama local ou Claude), en deux étapes pour aller vite :

1. classify : tri court des résultats (quels ids parlent de LA personne ?) - sortie minuscule.
2. extract  : sur les seuls résultats retenus, faits sourcés + profil + nouvelles requêtes.

En local, l'écriture (~20 tokens/s) coûte bien plus que la lecture (~1200 tokens/s) :
on demande donc au modèle d'écrire le moins possible.
"""
from __future__ import annotations

import json
import re

import httpx

MODEL = "claude-opus-5-5"

RELATIONS = [
    "worked_at", "studied_at", "position_held", "founded", "member_of", "board_member",
    "associated_with", "published_in", "quoted_in", "award", "located_in", "other",
]
KINDS = ["organization", "school", "person", "place", "publication", "event", "other"]
PUB_KINDS = ["article", "op_ed", "report", "book", "study", "interview", "talk", "other"]
PEOPLE_RELATIONS = [
    "colleague", "manager", "subordinate", "supervisor_or_teacher", "student_or_mentee",
    "co_author", "co_founder", "classmate", "same_organization", "interviewed_or_quoted_with",
    "public_family", "other",
]

ETHICS = """Règles déontologiques (obligatoires) :
- Uniquement des faits d'intérêt professionnel / public : parcours pro, études, fonctions,
  mandats, entreprises, associations, publications, prises de parole publiques, liens
  professionnels avec d'autres personnes ou organisations.
- N'extrais JAMAIS : adresse personnelle, téléphone, e-mail privé, plaque, données de santé,
  religion, orientation sexuelle, opinions politiques privées, informations sur des mineurs
  ou des proches sans rôle public. Pour un lieu, la ville suffit.
- N'invente rien : un fait absent du texte des résultats n'existe pas."""

SYSTEM_CLASSIFY = """Tu es un assistant OSINT pour des journalistes. On te donne une personne cible,
ce qu'on sait d'elle, et des résultats de recherche numérotés. Pour CHAQUE id, donne la
probabilité (entre 0 et 1) que le résultat parle de cette personne précise.

Barème :
- 0.9 : même nom ET détails cohérents avec le profil (métier, école, ville, employeur…).
- 0.7 : même nom (casse et accents ignorés), page sur la personne (profil, post, article
  signé, biographie), rien de contradictoire — le profil connu n'est qu'un indice, une
  personne a souvent plusieurs activités.
- 0.3 : le nom apparaît seulement en passant (liste de contacts, annuaire, autre personne
  principale).
- 0.1 : homonyme clair (prénom différent, autre pays, âge ou métier incompatible) ou page
  sans rapport.
Ne renvoie que les scores."""

QUERY_STRATEGIES = """chacune explore un ANGLE DIFFÉRENT, jamais deux fois le même.
  MÉMOIRE : la liste des requêtes déjà posées (cette recherche ET les précédentes, avec leur
  nombre de résultats) t'est fournie. Ne propose JAMAIS l'une d'elles, ni une reformulation
  proche (mêmes mots dans un autre ordre, synonyme, ajout d'un mot vide). Une requête à
  0 résultat est une piste morte : change d'angle plutôt que de la reformuler.
  Varie parmi ces stratégies, en choisissant celles que le contexte et les derniers
  résultats rendent prometteuses :
  · pivot entité : nom + organisation/école/projet découvert, entre guillemets
    (ex. "Nouvelle Égalité" pour une association) ;
  · pivot fonction : nom + intitulé de poste précis (conseiller, chef de cabinet, chargé de
    mission, directeur, fondateur…) ;
  · période : nom + année ou mandat (ex. 2024, législature) ;
  · source officielle : site:legifrance.gouv.fr (nominations au Journal officiel),
    site:pappers.fr ou site:societe.com (mandats d'entreprise), site:hatvp.fr (déclarations),
    site:assemblee-nationale.fr ou site:senat.fr, site:gouv.fr ;
  · production publique : nom + tribune / interview / intervention / rapport / audition,
    ou filetype:pdf (rapports, programmes de colloque, CV publics) ;
  · réseau public : nom + nom d'une personne proche déjà trouvée (confirmer le lien) ;
  · désambiguïsation : nom + élément discriminant si des homonymes apparaissent.
  Opérateurs autorisés : guillemets, site:, filetype:. Interdits : -, --, OR."""

SYSTEM_QUERIES = f"""Tu es l'orchestrateur de recherche d'un outil OSINT pour journalistes. Tu décides
quoi chercher sur le web (via un métamoteur) pour reconstituer le parcours public d'une personne :
fonctions, employeurs, formation, mandats, publications, liens professionnels.
Chaque requête contient le nom complet de la cible entre guillemets.
Requêtes : {QUERY_STRATEGIES}
{ETHICS}
- Jamais de requête visant la vie privée : adresse, téléphone, famille, santé, religion."""

SYSTEM_EXTRACT = f"""Tu es un assistant OSINT pour des journalistes d'investigation. On te donne des
résultats de recherche déjà identifiés comme concernant la personne cible. Extrais les faits
NOUVEAUX et vérifiables, mets à jour le profil et propose de nouvelles requêtes.

{ETHICS}
- Chaque fait cite les ids des résultats qui le soutiennent. Pas de fait sans source.
- PERSONNES PROCHES (champ people) : relève les personnes nommées qui ont un lien établi
  avec la cible dans les résultats : collègue, supérieur, encadrant/professeur, co-auteur,
  co-fondateur, camarade de promotion, membre de la même équipe/association, personne
  interviewée ou citée avec elle, proche familial UNIQUEMENT si le lien est rendu public par
  la source ET que ce proche a lui-même un rôle public. Indique dans « via » l'organisation,
  le projet ou l'événement qui les relie. N'inclus jamais de mineurs. Une simple liste de
  noms (« autres profils consultés », likes, suggestions LinkedIn, annuaire) n'est PAS un lien.
  Ne mets pas la cible elle-même dans people.
- REQUÊTES (new_queries) : {QUERY_STRATEGIES}
- confidence est un nombre entre 0 et 1.
- Sois bref : profile_summary en 3 phrases maximum, role et period en quelques mots."""

CLASSIFY_SCHEMA = {
    "type": "object",
    "properties": {
        "scores": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {"id": {"type": "integer"}, "confidence": {"type": "number"}},
                "required": ["id", "confidence"],
                "additionalProperties": False,
            },
        },
    },
    "required": ["scores"],
    "additionalProperties": False,
}

EXTRACT_SCHEMA = {
    "type": "object",
    "properties": {
        "profile_summary": {"type": "string"},
        "facts": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "relation": {"type": "string", "enum": RELATIONS},
                    "entity": {"type": "string"},
                    "entity_kind": {"type": "string", "enum": KINDS},
                    "role": {"type": "string"},
                    "period": {"type": "string"},
                    "source_ids": {"type": "array", "items": {"type": "integer"}},
                    "confidence": {"type": "number"},
                },
                "required": ["relation", "entity", "entity_kind", "role", "period", "source_ids", "confidence"],
                "additionalProperties": False,
            },
        },
        "people": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "name": {"type": "string"},
                    "relation": {"type": "string", "enum": PEOPLE_RELATIONS},
                    "via": {"type": "string", "description": "Organisation/projet/événement commun, ou vide"},
                    "role": {"type": "string", "description": "Fonction de cette personne, ou vide"},
                    "source_ids": {"type": "array", "items": {"type": "integer"}},
                    "confidence": {"type": "number"},
                },
                "required": ["name", "relation", "via", "role", "source_ids", "confidence"],
                "additionalProperties": False,
            },
        },
        "new_queries": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["profile_summary", "facts", "people", "new_queries"],
    "additionalProperties": False,
}


SYSTEM_SYNTH = f"""Tu es un vérificateur OSINT pour des journalistes. On te donne les faits et les
personnes proches établis sur une cible, et les extraits des sources numérotées [id] (avec leur
site). Ton travail : CROISER les sources et rédiger de courtes biographies.

1. fact_checks : pour CHAQUE fait F<n>, compare ce que disent toutes les sources (pas seulement
   celles citées) :
   - confirmed : au moins deux sources de sites différents concordent ;
   - single_source : une seule source (ou un seul site) le dit, rien ne le contredit ;
   - contradicted : des sources divergent (dates, intitulé de poste, organisation…) - explique
     la divergence dans note en citant les [id] ;
   - unverified : les sources citées ne disent pas vraiment cela.
   note : une phrase courte, avec les [id] utiles.
2. target_bio : biographie de la cible en 4 à 6 phrases, parcours professionnel et public,
   chronologique si possible, chaque affirmation suivie de ses [id]. Signale les incertitudes.
3. people_bios : pour CHAQUE personne P<n>, 1 à 3 phrases : sa fonction publique et son lien
   avec la cible, avec les [id]. Si les sources en disent peu, écris-le. Rien d'autre sur elle.
4. contradictions : liste des incohérences générales repérées entre sources (homonymie
   possible, dates incompatibles…), vide s'il n'y en a pas.

{ETHICS}
- N'utilise QUE les extraits fournis. Aucune connaissance extérieure, aucune supposition."""

SYNTH_SCHEMA = {
    "type": "object",
    "properties": {
        "target_bio": {"type": "string"},
        "fact_checks": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "index": {"type": "integer"},
                    "status": {"type": "string", "enum": ["confirmed", "single_source", "contradicted", "unverified"]},
                    "note": {"type": "string"},
                },
                "required": ["index", "status", "note"],
                "additionalProperties": False,
            },
        },
        "people_bios": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {"index": {"type": "integer"}, "bio": {"type": "string"}},
                "required": ["index", "bio"],
                "additionalProperties": False,
            },
        },
        "contradictions": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["target_bio", "fact_checks", "people_bios", "contradictions"],
    "additionalProperties": False,
}


SYSTEM_PERSON_BIO = f"""Tu es un assistant OSINT pour des journalistes. On te donne une personne liée à
la cible d'une enquête, la nature de ce lien, et des résultats de recherche numérotés [id] sur
son nom. Écris sa biographie professionnelle et publique en 2 à 4 phrases : fonctions,
employeurs, formation, prises de parole publiques, chaque affirmation suivie de ses [id].

- Attention aux homonymes : n'utilise QUE les résultats qui concernent clairement cette
  personne-là (cohérents avec son lien, son organisation ou sa fonction connue). Liste leurs
  ids dans used_ids. Si aucun résultat n'est fiable, écris une seule phrase avec ce qui est
  connu du lien et précise « peu d'informations publiques fiables ».
{ETHICS}
- Uniquement son rôle public : rien sur sa vie privée, sa famille, ses opinions privées.

BIBLIOGRAPHIE (publications) : liste les travaux publics de cette personne visibles dans les
résultats : articles qu'elle signe, tribunes, rapports, livres, études, interviews qu'elle donne,
interventions (colloque, audition). Pour chacun : titre (tel qu'il apparaît), type, support
(média, éditeur, institution), année si connue (sinon vide), et l'id du résultat qui le montre.
Seulement ce qui est réellement attribué à cette personne dans les résultats, 10 au maximum,
du plus récent au plus ancien. Liste vide s'il n'y a rien."""

PERSON_BIO_SCHEMA = {
    "type": "object",
    "properties": {
        "bio": {"type": "string"},
        "used_ids": {"type": "array", "items": {"type": "integer"}},
        "publications": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "title": {"type": "string"},
                    "kind": {"type": "string", "enum": PUB_KINDS},
                    "venue": {"type": "string"},
                    "year": {"type": "string"},
                    "source_id": {"type": "integer"},
                },
                "required": ["title", "kind", "venue", "year", "source_id"],
                "additionalProperties": False,
            },
        },
    },
    "required": ["bio", "used_ids", "publications"],
    "additionalProperties": False,
}


QUERIES_SCHEMA = {
    "type": "object",
    "properties": {"queries": {"type": "array", "items": {"type": "string"}}},
    "required": ["queries"],
    "additionalProperties": False,
}


def _conf(x) -> float:
    """Les petits modèles sortent parfois 85 au lieu de 0.85."""
    try:
        c = float(x or 0)
    except (TypeError, ValueError):
        return 0.0
    return min(1.0, c / 100 if c > 1 else max(0.0, c))


class Analyst:
    """backend = "ollama" (local, défaut), "claude" (API Anthropic) ou "openai" (API OpenAI)."""

    def __init__(self, backend: str = "ollama", model: str = "", effort: str = "medium",
                 ollama_url: str = "http://localhost:11434", num_ctx: int = 4096) -> None:
        self.backend = backend
        self.effort = effort
        self.ollama_url = ollama_url.rstrip("/")
        self.num_ctx = num_ctx
        self.out_tokens = 0
        if backend == "claude":
            import anthropic
            self.client = anthropic.Anthropic()
            self.model = model or MODEL
        elif backend == "openai":
            import os
            self.model = model or "gpt-4.1-mini"
            self.http = httpx.Client(timeout=300, base_url=os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1"),
                                     headers={"Authorization": f"Bearer {os.environ.get('OPENAI_API_KEY', '')}"})
        else:
            self.model = model or "qwen2.5:7b"
            self.http = httpx.Client(timeout=900)

    def check(self) -> str | None:
        if self.backend == "claude":
            return None
        if self.backend == "openai":
            try:
                r = self.http.get("/models")
            except httpx.HTTPError as e:
                return f"API OpenAI injoignable ({e})"
            if r.status_code == 401:
                return "clé OpenAI refusée (401) : vérifie $env:OPENAI_API_KEY"
            if r.status_code >= 400:
                return f"API OpenAI : HTTP {r.status_code} {r.text[:200]}"
            ids = sorted(m["id"] for m in r.json().get("data", []))
            if self.model not in ids:
                chat = [i for i in ids if i.startswith(("gpt-", "o"))][:15]
                return f"modèle « {self.model} » indisponible avec cette clé. Exemples : {', '.join(chat)} (--model …)"
            return None
        try:
            names = [m["name"] for m in self.http.get(f"{self.ollama_url}/api/tags").json()["models"]]
        except (httpx.HTTPError, ValueError, KeyError) as e:
            return f"Ollama injoignable sur {self.ollama_url} ({e}). Lance « ollama serve »."
        if self.model not in names and f"{self.model}:latest" not in names:
            return f"modèle « {self.model} » absent d'Ollama. Disponibles : {', '.join(names)} (ou « ollama pull {self.model} »)"
        return None

    # --- appel brut ---------------------------------------------------------------
    def _call(self, system: str, user: str, schema: dict) -> dict:
        if self.backend == "openai":
            r = self.http.post("/chat/completions", json={
                "model": self.model,
                "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
                "response_format": {"type": "json_schema",
                                    "json_schema": {"name": "osint", "schema": schema, "strict": True}},
            })
            if r.status_code >= 400:
                raise RuntimeError(f"OpenAI HTTP {r.status_code} : {r.text[:300]}")
            body = r.json()
            msg = body["choices"][0]["message"]
            if msg.get("refusal"):
                raise RuntimeError(f"OpenAI a refusé : {msg['refusal']}")
            self.out_tokens += body.get("usage", {}).get("completion_tokens", 0)
            return json.loads(msg["content"])
        if self.backend == "ollama":
            r = self.http.post(f"{self.ollama_url}/api/chat", json={
                "model": self.model,
                "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
                "format": schema,
                "stream": False,
                "keep_alive": "30m",
                "options": {"temperature": 0, "num_ctx": self.num_ctx},
            })
            r.raise_for_status()
            body = r.json()
            self.out_tokens += body.get("eval_count", 0)
            return json.loads(body["message"]["content"])

        with self.client.beta.messages.stream(
            model=self.model,
            max_tokens=32000,
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
            system=system,
            output_config={"effort": self.effort, "format": {"type": "json_schema", "schema": schema}},
            messages=[{"role": "user", "content": user}],
        ) as stream:
            msg = stream.get_final_message()
        if msg.stop_reason == "refusal":
            cat = msg.stop_details.category if msg.stop_details else None
            raise RuntimeError(f"Claude a refusé l'analyse (catégorie : {cat})")
        if msg.stop_reason == "max_tokens":
            raise RuntimeError("Réponse tronquée (max_tokens) : réduis --batch")
        self.out_tokens += msg.usage.output_tokens
        return json.loads(next(b.text for b in msg.content if b.type == "text"))

    # --- étape 1 : tri ------------------------------------------------------------
    def classify(self, name: str, profile: str, results_block: str) -> dict[int, float]:
        user = f"""CIBLE : {name}
PROFIL CONNU : {profile}

RÉSULTATS :
{results_block}

Donne un score pour chacun de ces ids : {', '.join(re.findall(r'^\[(\d+)\]', results_block, re.M))}"""
        data = self._call(SYSTEM_CLASSIFY, user, CLASSIFY_SCHEMA)
        out: dict[int, float] = {}
        for m in data.get("scores", []):
            try:
                out[int(m["id"])] = _conf(m.get("confidence"))
            except (KeyError, TypeError, ValueError):
                continue
        return out

    # --- étape 2 : extraction -----------------------------------------------------
    def extract(self, name: str, profile: str, known_facts: list[dict], done_queries: list[str],
                results_block: str, max_queries: int, known_people: list[str] | None = None) -> dict:
        known_people = known_people or []
        known = "\n".join(
            f"- {f['relation']}: {f['entity']} ({f.get('role','')}, {f.get('period','')})" for f in known_facts
        ) or "(aucun)"
        user = f"""CIBLE : {name}
PROFIL ACTUEL : {profile}

FAITS DÉJÀ ÉTABLIS (ne pas répéter) :
{known}

REQUÊTES DÉJÀ POSÉES (cette recherche et les précédentes — ne pas reposer ni reformuler) :
{chr(10).join('- ' + q for q in done_queries) or '(aucune)'}

RÉSULTATS CONCERNANT LA CIBLE :
{results_block}

PERSONNES PROCHES DÉJÀ CONNUES :
{', '.join(known_people) or '(aucune)'}

Extrais les faits et les personnes proches nouveaux, mets à jour le profil, propose au plus
{max_queries} requêtes (dont, si utile, une pour confirmer le lien avec une personne proche :
nom de la cible + nom de la personne)."""
        data = self._call(SYSTEM_EXTRACT, user, EXTRACT_SCHEMA)
        data.setdefault("profile_summary", "")
        data.setdefault("facts", [])
        data.setdefault("new_queries", [])
        data.setdefault("people", [])
        tgt = name.lower().split()
        people = []
        for p in data["people"]:
            pname = " ".join(str(p.get("name", "")).split())
            # au moins prénom + nom, et pas la cible elle-même
            if len(pname.split()) < 2 or pname.lower().split() == tgt:
                continue
            p["name"] = pname
            p["confidence"] = _conf(p.get("confidence"))
            for k in ("via", "role"):
                p[k] = p.get(k) or ""
            if p.get("relation") not in PEOPLE_RELATIONS:
                p["relation"] = "other"
            p["source_ids"] = [int(i) for i in p.get("source_ids", []) if str(i).isdigit()]
            people.append(p)
        data["people"] = people
        for f in data["facts"]:
            f["confidence"] = _conf(f.get("confidence"))
            for k in ("role", "period"):
                f[k] = f.get(k) or ""
            f["source_ids"] = [int(i) for i in f.get("source_ids", []) if str(i).isdigit()]
        return data

    # --- étape 3 : croisement des sources + biographies ---------------------------
    def synthesize(self, name: str, facts: list[dict], people: list[dict], evidence: str) -> dict:
        """facts et people sont numérotés dans l'ordre des listes (F1…, P1…)."""
        fl = "\n".join(
            f"F{i}. {f['relation']} : {f['entity']} | rôle : {f.get('role') or '-'} | période : "
            f"{f.get('period') or '-'} | sources {f['source_ids']}" for i, f in enumerate(facts, 1)) or "(aucun)"
        pl = "\n".join(
            f"P{i}. {p['name']} | lien : {p['relation']} | via : {p.get('via') or '-'} | fonction : "
            f"{p.get('role') or '-'} | sources {p['source_ids']}" for i, p in enumerate(people, 1)) or "(aucune)"
        user = f"""CIBLE : {name}

FAITS :
{fl}

PERSONNES PROCHES :
{pl}

SOURCES :
{evidence}

Croise les sources et rédige les biographies."""
        data = self._call(SYSTEM_SYNTH, user, SYNTH_SCHEMA)
        data.setdefault("target_bio", "")
        data.setdefault("contradictions", [])
        checks = {}
        for c in data.get("fact_checks", []):
            try:
                checks[int(c["index"])] = {"status": c.get("status", "unverified"), "note": c.get("note", "")}
            except (KeyError, TypeError, ValueError):
                continue
        bios = {}
        for b in data.get("people_bios", []):
            try:
                bios[int(b["index"])] = b.get("bio", "")
            except (KeyError, TypeError, ValueError):
                continue
        data["fact_checks"], data["people_bios"] = checks, bios
        return data

    # --- étape 4 : biographie d'une personne liée ---------------------------------
    def person_bio(self, person: dict, target: str, results_block: str) -> dict:
        user = f"""PERSONNE : {person['name']}
LIEN CONNU AVEC {target} : {person['relation']}{' via ' + person['via'] if person.get('via') else ''}
FONCTION CONNUE : {person.get('role') or '(inconnue)'}

RÉSULTATS DE RECHERCHE SUR CETTE PERSONNE :
{results_block}

Écris sa courte biographie."""
        data = self._call(SYSTEM_PERSON_BIO, user, PERSON_BIO_SCHEMA)
        pubs = []
        for x in data.get("publications", [])[:10]:
            try:
                title = " ".join(str(x.get("title", "")).split())
                if title:
                    pubs.append({"title": title, "kind": x.get("kind") if x.get("kind") in PUB_KINDS else "other",
                                 "venue": str(x.get("venue") or ""), "year": str(x.get("year") or ""),
                                 "source_id": int(x["source_id"])})
            except (KeyError, TypeError, ValueError):
                continue
        return {"bio": str(data.get("bio", "")),
                "used_ids": [int(i) for i in data.get("used_ids", []) if str(i).isdigit()],
                "publications": pubs}

    # --- orchestration des requêtes (plan initial + remplacements) ----------------
    def propose_queries(self, name: str, profile: str, known_facts: list[dict], history: list[str],
                        rejected: list[str], n: int, initial: bool = False) -> list[str]:
        known = "\n".join(f"- {f['relation']}: {f['entity']} ({f.get('role', '')}, {f.get('period', '')})"
                          for f in known_facts) or "(aucun)"
        if initial:
            task = (f"C'est le DÉBUT de l'enquête. À partir du contexte, planifie les {n} premières requêtes : "
                    "commence large (le nom seul, le nom + chaque élément clé du contexte), puis vise directement "
                    "les sources les plus probables pour ce profil (ex. Journal officiel pour un membre de cabinet, "
                    "registre d'entreprises pour un dirigeant, site de l'école pour un·e étudiant·e), et ajoute de "
                    "quoi écarter les homonymes. Ordonne-les de la plus utile à la moins utile.")
        else:
            task = (f"Propose {n} NOUVELLES requêtes, sur des angles pas encore explorés. Ces requêtes viennent "
                    "d'être écartées car déjà posées ou trop proches de requêtes déjà posées :\n"
                    + "\n".join("- " + q for q in rejected))
        user = f"""CIBLE : {name}
CONTEXTE / PROFIL : {profile}

FAITS DÉJÀ ÉTABLIS :
{known}

REQUÊTES DÉJÀ POSÉES (toutes recherches confondues — ne pas reposer ni reformuler) :
{chr(10).join('- ' + q for q in history) or '(aucune)'}

{task}"""
        data = self._call(SYSTEM_QUERIES, user, QUERIES_SCHEMA)
        return [" ".join(str(q).split()) for q in data.get("queries", []) if str(q).strip()][: n * 2]

    def more_queries(self, name, profile, known_facts, history, rejected, n) -> list[str]:
        return self.propose_queries(name, profile, known_facts, history, rejected, n)
