# Extension Chrome — OSINT Parcours

Même enquête que la version Python (`python -m osint`), mais les recherches se font **dans ton navigateur**
(Google, Bing ou DuckDuckGo), sans SearXNG ni Bright Data.

## Installation

1. Ouvre `chrome://extensions`, active le **Mode développeur** (en haut à droite).
2. **Charger l'extension non empaquetée** → choisis le dossier `C:\Users\adams\projet\extension`.
3. Clique sur l'icône de l'extension (menu puzzle → épingle-la) : la page d'enquête s'ouvre.

Après une modification du code : bouton ↻ de l'extension dans `chrome://extensions`, puis recharge la page.

## Deux modes

Clic sur l'icône de l'extension → choix du mode :

- **Mode OSINT** (pleine page) : enquête sur le parcours public d'une personne, graphe sourcé.
  Dans le graphe : survol = la bulle et ses liens ressortent ; clic = fiche à droite ; recherche par nom
  (Entrée pour centrer) ; pastilles de types pour masquer/afficher ; « Ajuster », zoom à la molette ;
  glisser une bulle pour la fixer, double-clic pour la libérer.
- **Mode photo** (panneau latéral) : métadonnées d'une image et analyse en dialogue avec l'IA.
  Pour ouvrir une image : la **glisser depuis une page web** (ou ton ordinateur) dans le panneau, Ctrl+V,
  coller son adresse, « Images de cette page », ou **clic droit sur une image → « Analyser les métadonnées
  de cette image »**. Le site affiche souvent une copie (miniature, WebP sans métadonnées) : l'extension part
  de l'adresse de l'image et cherche la version la plus proche de l'original (fichier source d'une miniature
  Wikimedia/WordPress/Shopify, `name=orig` sur X, `=d` chez Google, paramètres de redimensionnement retirés,
  JPEG demandé plutôt que WebP), puis garde celle qui porte le plus de métadonnées. Lit EXIF (appareil, dates, GPS, vignette intégrée),
  XMP, IPTC, textes PNG, et repère Content Credentials (C2PA), retouches, recadrages, marqueurs d'IA.
  **Recherche inversée** (Google Lens, Bing, Yandex, TinEye) sur l'image entière ou sur une zone tracée à
  la souris : image publique → envoyée par son adresse ; fichier local ou zone → envoyée automatiquement
  depuis la page du moteur, qui affiche ses résultats (plus besoin de Ctrl+V).
  **Recherche approfondie** : l'image (ou la zone) part vers Lens, Bing et Yandex en même temps (fenêtre réduite),
  l'extension lit les pages qui la publient, puis l'IA (qui voit l'image) liste seulement les personnalités publiques
  que des pages de presse ou officielles nomment avec cette image, avec leurs sources et un bouton « Enquêter sur ce
  nom » (« Utiliser ce nom »), plus des contextes et des questions proposés à cliquer (rien n'est rempli d'office). Pour un portrait, aucune personne n'est suggérée, et aucun
  particulier ne l'est jamais. Le nom ne se remplit qu'au clic.
  **Enquêter sur un nom** : tu tapes toi-même le nom et ta question ; l'IA en tire des requêtes et fait 2 tours
  de recherche (même moteur que le mode OSINT), puis répond avec ses sources. L'enquête est enregistrée dans
  l'historique du mode OSINT (bouton « Voir le graphe »).
  Pas de reconnaissance faciale : l'outil n'identifie personne à partir d'un visage et ne nomme pas les particuliers.

## IA

- **OpenAI** : colle ta clé dans le champ « Clé OpenAI ». Elle reste dans le stockage de l'extension,
  sur cet ordinateur (en clair : n'installe pas l'extension sur un poste partagé).
- **Ollama** : Ollama refuse par défaut les appels venant d'une extension. Lance-le ainsi :
  ```powershell
  $env:OLLAMA_ORIGINS = "chrome-extension://*"; ollama serve
  ```

## Fonctionnement

- Une fenêtre de recherche dédiée s'ouvre (réduite) ; chaque requête y charge la page de résultats du moteur,
  et l'extension lit les résultats affichés. Elle se ferme à la fin.
- Les pages retenues sont lues sans cookies, en arrière-plan (sans ouvrir d'onglet).
- **Vérification anti-robot / page de consentement** : l'extension ne la remplit jamais. Elle affiche la fenêtre
  et un bandeau ; règle-la toi-même et l'enquête reprend, ou clique « Passer à un autre moteur ».
  Après une vérification, la pause entre recherches est doublée.
- Pause entre recherches (défaut 4 s) : l'augmenter réduit les vérifications.
- Mémoire des requêtes par personne (une requête déjà posée n'est jamais reposée), plan IA au départ,
  pivots officiels (Légifrance, Pappers, HATVP, PDF), croisement des sources, bios et bibliographies
  des personnes liées : comme la version Python.
- Résultats : graphe cliquable, enquêtes précédentes dans la colonne de gauche, exports `rapport.md`,
  `graph.json`, `resultats.json`, `requetes.txt`.

## Garde-fous

Mêmes règles que la version Python : uniquement le parcours public et professionnel, rien sur la vie privée
(adresse, téléphone, santé, religion, orientation, opinions privées, mineurs, proches sans rôle public),
aucun fait sans source, sites de « people search » exclus. Outil de piste, pas de preuve : recoupe avant publication.
