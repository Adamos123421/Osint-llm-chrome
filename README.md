# OSINT Parcours

Outil d'enquête open source pour journalistes : il reconstitue le **parcours public et professionnel** d'une
personne (employeurs, études, fonctions, organisations, publications, liens professionnels) et le dessine en
graphe, **chaque lien étant rattaché aux pages qui le prouvent**. Il aide aussi à vérifier l'origine d'une
image (métadonnées, recherche d'image inversée).

Deux versions, même logique d'enquête :

| | Extension Chrome (`extension/`) | Ligne de commande Python (`osint/`) |
|---|---|---|
| Recherche web | dans ton navigateur (Google, Bing, DuckDuckGo) | SearXNG auto-hébergé ou Bright Data (SERP API) |
| IA | OpenAI ou Ollama (local) | Ollama, OpenAI ou Claude |
| Résultat | graphe interactif, historique, exports | `graph.html`, `rapport.md`, JSON |
| En plus | mode photo : métadonnées, recherche inversée | — |

> **Outil de piste, pas de preuve.** Recoupe chaque fait avant publication (homonymes, pages obsolètes) et
> respecte le RGPD (art. 85, exception journalistique) et la charte de ta rédaction. Voir [Garde-fous](#garde-fous).

---

## Comment ça marche

1. **Planification** : l'IA propose les premières recherches à partir du nom et du contexte connu
   (métier, ville, employeur, école…).
2. **Recherche et tri** : chaque résultat est évalué (bonne personne ou homonyme ?) en tenant compte du contexte.
3. **Extraction** : les faits sont extraits des pages retenues, chacun avec ses sources.
4. **Expansion récursive** : l'IA génère de nouvelles requêtes en croisant le nom avec les entités découvertes,
   sur plusieurs tours (`depth`), plus des sources officielles (Légifrance, Pappers, HATVP, PDF).
5. **Croisement** : les faits confirmés par plusieurs sources, ceux qui n'en ont qu'une et les contradictions sont signalés ;
   biographie sourcée de la personne et des personnes liées.
6. **Mémoire des requêtes** : une requête déjà posée (ou presque identique) n'est jamais reposée d'une enquête à l'autre.

---

## Extension Chrome

### Installation

1. Clone le dépôt.
2. Ouvre `chrome://extensions` et active le **Mode développeur**.
3. **Charger l'extension non empaquetée** → choisis le dossier `extension/`.
4. Épingle l'icône (menu puzzle), puis clique dessus pour choisir un mode.

Après une modification du code : bouton ↻ de l'extension dans `chrome://extensions`, puis recharge la page.

### IA

- **OpenAI** : colle ta clé dans le champ « Clé OpenAI » du mode OSINT (cadre IA). Elle reste dans le stockage
  local de l'extension, en clair : n'installe pas l'extension sur un poste partagé.
- **Ollama** : Ollama refuse par défaut les appels d'une extension. Lance-le avec :
  ```powershell
  $env:OLLAMA_ORIGINS = "chrome-extension://*"; ollama serve
  ```

### Mode OSINT (pleine page)

- Formulaire : nom, contexte, profondeur, moteur, pause entre recherches, IA, options avancées.
- Les recherches s'ouvrent dans une fenêtre dédiée (réduite) ; l'extension lit les résultats affichés.
  Les pages retenues sont lues en arrière-plan, sans cookies.
- **Vérification anti-robot ou page de consentement** : l'extension ne la remplit jamais. Elle affiche la fenêtre
  et un bandeau ; tu la règles toi-même, ou tu passes à un autre moteur.
- Graphe : survol pour faire ressortir une bulle et ses liens, clic pour la fiche sourcée, recherche, filtres par
  type, zoom, bulles déplaçables. Historique des enquêtes, exports `rapport.md`, `graph.json`, `resultats.json`,
  `requetes.txt`.

### Mode photo (panneau latéral)

- Ouvrir une image : la glisser depuis une page ou l'ordinateur, Ctrl+V, coller son adresse, « Images de cette
  page », ou clic droit sur une image → « Analyser les métadonnées de cette image ».
- **Original** : un site affiche souvent une copie (miniature, WebP sans métadonnées). L'extension essaie les
  adresses de la version d'origine (Wikimedia, WordPress, Shopify, X `name=orig`, Google `=d`, paramètres de
  redimensionnement retirés…) et garde celle qui porte le plus de métadonnées.
- **Métadonnées** : EXIF (appareil, dates, GPS, vignette intégrée), XMP, IPTC, textes PNG, Content Credentials
  (C2PA), avec des indices calculés : logiciel de retouche, dates incohérentes, recadrage, marqueurs d'IA, empreinte SHA-256.
- **Recherche inversée** (Google Lens, Bing, Yandex, TinEye) sur l'image entière ou une zone tracée à la souris.
  Un fichier local ou une zone est envoyé automatiquement depuis la page du moteur.
- **Recherche approfondie** : l'image part vers Lens, Bing et Yandex en même temps ; l'extension lit les pages qui
  la publient, puis propose des contextes (lieu, événement, date, média) et des questions à cliquer, et les
  personnalités publiques qu'une légende de presse ou officielle de la même image nomme.
- **Enquêter sur un nom** : tu saisis le nom et ta question ; l'IA en tire des requêtes, fait 2 tours de recherche,
  puis répond avec ses sources. L'enquête rejoint l'historique du mode OSINT.

---

## Ligne de commande Python

### Installation

```powershell
pip install -r requirements.txt   # httpx ; anthropic seulement pour --llm claude
```

- **Recherche** : une instance SearXNG avec le format JSON activé (`search.formats: [html, json]`), par défaut
  `http://localhost:5021` (`--searx URL` ou `$env:SEARX_URL`). Un `docker-compose.yml` est fourni :
  copie `searxng/settings.example.yml` en `searxng/settings.yml`, mets-y ta propre `secret_key`, puis
  `docker compose up -d` et `--searx http://localhost:8080`.
  Ou **Bright Data** (résultats Google, payant) : `$env:BRIGHTDATA_API_KEY`, `--bd-zone`, `--bd-country fr`.
- **IA** : Ollama (`ollama pull qwen2.5:7b`, par défaut), ou `$env:OPENAI_API_KEY` + `--llm openai`,
  ou `$env:ANTHROPIC_API_KEY` + `--llm claude`.

Les clés se passent uniquement par variables d'environnement, jamais dans le code.

### Utilisation

```powershell
python -m osint "Prénom Nom" --context "journaliste, Lyon, Sciences Po" --depth 3
```

Options utiles :

| Option | Rôle |
|---|---|
| `--llm ollama\|openai\|claude`, `--model`, `--num-ctx` | choix de l'IA |
| `--search auto\|searx\|brightdata` | moteur (auto : Bright Data si la clé existe, sinon SearXNG) |
| `--depth 3`, `--queries 6`, `--first-queries 8` | tours d'expansion, requêtes par tour, plan initial |
| `--fetch 5`, `--pages 1`, `--min-conf 0.5` | pages lues par tour, pages de résultats, seuil de confiance |
| `--delay 3` | pause entre requêtes (évite les blocages) |
| `--no-plan`, `--no-pivots`, `--no-synth` | désactiver plan IA, sources officielles, croisement |
| `--no-memory`, `--refresh` | désactiver la mémoire, ou reposer quand même les requêtes |
| `--lang fr`, `--out out` | langue, dossier de sortie |

Sorties dans `out/<nom>-<date>/` : `graph.html` (graphe interactif), `rapport.md` (faits, sources, personnes
liées, résultats retenus et écartés), `graph.json`, `resultats.json`, `requetes.txt`.

---

## Garde-fous

Ces limites font partie de l'outil ; elles sont dans les consignes données à l'IA et, quand c'est possible, dans le code.

- **Parcours public et professionnel uniquement.** Rien sur la vie privée : adresse personnelle, téléphone,
  e-mail privé, santé, religion, orientation, opinions privées, mineurs, proches sans rôle public.
- **Aucun fait sans source.** Les faits à source unique, non vérifiés ou contradictoires sont signalés comme tels.
- **Sites de « people search » / courtiers en données exclus** des résultats.
- **Pas de reconnaissance faciale.** L'outil n'identifie personne à partir d'un visage : pour une image qui est
  surtout un portrait, aucun nom n'est proposé (les noms que les moteurs associent à un visage ne viennent que de
  la ressemblance). Le nom d'une enquête est toujours saisi par l'utilisateur.
- **Pas de contournement** des vérifications anti-robot : c'est l'utilisateur qui les règle.
- **Coordonnées GPS** d'une photo : utiles pour vérifier un lieu public, jamais pour localiser un domicile.

## Structure

```
extension/          Extension Chrome (Manifest V3)
  app.html, js/app.js         mode OSINT pleine page
  sidepanel.html, js/sidepanel.js   mode photo
  js/pipeline.js     déroulé de l'enquête
  js/search.js       recherches dans le navigateur
  js/reverse.js      recherche d'image inversée
  js/exif.js         lecture des métadonnées
  js/original.js     recherche de l'image d'origine
  js/llm.js, js/prompts.js   appels et consignes IA
  js/graph.js        graphe et rapport
osint/              Version Python (python -m osint)
searxng/            Configuration SearXNG (docker-compose.yml à la racine)
```
