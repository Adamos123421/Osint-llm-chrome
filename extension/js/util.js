// Outils partagés : normalisation, comparaison de requêtes, domaines, nettoyage des requêtes IA.

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Minuscules sans accents (équivalent de NFKD + ascii). */
export const fold = (s) =>
  String(s ?? "").normalize("NFKD").replace(/[^\x00-\x7f]/g, "").toLowerCase();

export const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const slug = (s) =>
  fold(s).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "cible";

const STOP = new Set([
  "le", "la", "les", "de", "des", "du", "d", "l", "un", "une", "et", "ou", "or", "a", "au", "aux",
  "en", "sur", "pour", "par", "avec", "dans", "the", "of", "and", "in", "on", "at", "to",
]);

/** Mots significatifs d'une requête, sans ordre, accents, guillemets ni mots vides.
 *  Les opérateurs (site:x, filetype:y) restent des mots à part entière. */
export function tokens(q) {
  const words = fold(q).replace(/"/g, " ").match(/(?:site|filetype):\S+|[a-z0-9]+/g) || [];
  return new Set(words.filter((w) => !STOP.has(w) && (w.length > 1 || /^\d+$/.test(w))));
}

/** Même ensemble de mots, ou presque (Jaccard ≥ seuil). Les opérateurs doivent être identiques. */
export function similar(a, b, threshold = 0.8) {
  if (!a.size || !b.size) return false;
  const ops = (t) => [...t].filter((w) => w.includes(":")).sort().join(" ");
  if (ops(a) !== ops(b)) return false;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / (a.size + b.size - inter) >= threshold;
}

// Sites de « people search » / courtiers de données : données personnelles agrégées, pas des sources.
const BLOCKED_DOMAINS = [
  "mylife.com", "nationalpublicdata.com", "spokeo.com", "whitepages.com", "radaris.com",
  "beenverified.com", "truepeoplesearch.com", "fastpeoplesearch.com", "peoplefinders.com",
  "intelius.com", "instantcheckmate.com", "truthfinder.com", "thatsthem.com", "clustrmaps.com",
  "peekyou.com", "zabasearch.com", "usphonebook.com", "searchpeoplefree.com", "411.com",
  "addresses.com", "anywho.com", "familytreenow.com", "nuwber.com", "pipl.com", "rocketreach.co",
  "contactout.com", "lusha.com", "signalhire.com", "pagesjaunes.fr", "118712.fr",
];

const host = (url) => String(url).toLowerCase().replace(/^https?:\/\//, "").split("/")[0].split(":")[0];

export const blocked = (url) => {
  const h = host(url);
  return BLOCKED_DOMAINS.some((d) => h === d || h.endsWith("." + d));
};

/** Site d'origine (fr.linkedin.com et ma.linkedin.com = une seule source). */
export function domain(url) {
  const h = host(url).replace(/^(www|m|fr|en|mobile)\./, "");
  const parts = h.split(".");
  return parts.length > 2 && ["gouv", "co", "com"].includes(parts.at(-2))
    ? parts.slice(-3).join(".") : parts.slice(-2).join(".");
}

export const normUrl = (u) => String(u).replace(/[#?].*$/, "").replace(/\/+$/, "").toLowerCase();
export const validUrl = (u) => /^https?:\/\/[^/\s]+\.[^/\s]+/.test(u || "");

export function seedQueries(name, context) {
  const q = [`"${name}"`, `"${name}" ${context}`.trim()];
  for (const part of context.split(/[,;]/).map((p) => p.trim()).filter(Boolean).slice(0, 4)) q.push(`"${name}" ${part}`);
  q.push(`"${name}" linkedin`, `"${name}" parcours`);
  return [...new Set(q)];
}

/** Recherches systématiques dans les sources publiques officielles (lancées une fois, au tour 1). */
export const pivotQueries = (name) => [
  `site:legifrance.gouv.fr "${name}"`,   // nominations au Journal officiel
  `site:pappers.fr "${name}"`,           // mandats de dirigeant d'entreprise
  `site:hatvp.fr "${name}"`,             // déclarations d'intérêts, représentants d'intérêts
  `"${name}" filetype:pdf`,              // rapports, programmes, CV publics
  `"${name}" tribune OR interview`,
];

/** Nettoie les requêtes de l'IA et écarte celles déjà posées ou presque identiques.
 *  Renvoie [gardées, écartées]. */
export function cleanQueries(raw, name, done) {
  const seen = done.map(tokens);
  const out = [], rejected = [];
  for (let q of raw) {
    q = String(q).replace(/(^|\s)[-+]{1,2}(?=\S)/g, " ");
    q = q.replace(new RegExp('"?\\s*' + escRe(name) + '\\s*"?', "gi"), " ");
    q = q.replace(/\s+/g, " ").replace(/^[ ,;:-]+|[ ,;:-]+$/g, "");
    if ((q.match(/"/g) || []).length % 2) q = q.replace(/"/g, "");
    const ops = (q.match(/\b(?:site|filetype):\S+/g) || []).join(" ");
    q = q.replace(/\b(?:site|filetype):\S+/g, "").trim();
    const full = [ops, `"${name}"`, q].filter(Boolean).join(" ");
    const tk = tokens(full);
    if (seen.some((s) => similar(tk, s))) rejected.push(full);
    else { seen.push(tk); out.push(full); }
  }
  return [out, rejected];
}

export const factKey = (f) =>
  [f.relation, f.entity.toLowerCase().split(/\s+/).join(" "), (f.role || "").toLowerCase().trim()].join("|");

export function download(filename, text, type = "text/plain") {
  const url = URL.createObjectURL(new Blob([text], { type: type + ";charset=utf-8" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
