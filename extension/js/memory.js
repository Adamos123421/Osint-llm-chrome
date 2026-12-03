// Mémoire des requêtes, par personne recherchée, conservée d'une enquête à l'autre (chrome.storage.local).
// Une requête déjà posée (ou presque identique) n'est jamais reposée au web : ses résultats sont relus
// depuis la mémoire, et l'IA est invitée à proposer autre chose.
import { similar, tokens } from "./util.js";

export class QueryMemory {
  constructor(storageKey, data) {
    this.storageKey = storageKey; // null = mémoire désactivée (rien n'est enregistré)
    this.data = data && data.queries ? data : { queries: {} };
    this.past = Object.values(this.data.queries).map((v) => v.query);
  }

  static async load(slugName, enabled = true) {
    if (!enabled) return new QueryMemory(null, null);
    const key = "mem:" + slugName;
    const got = await chrome.storage.local.get(key);
    return new QueryMemory(key, got[key]);
  }

  static key(q) {
    return [...tokens(q)].sort().join(" ");
  }

  find(q) {
    const k = QueryMemory.key(q);
    if (this.data.queries[k]) return this.data.queries[k];
    const t = tokens(q);
    return Object.values(this.data.queries).find((v) => similar(t, tokens(v.query))) || null;
  }

  async record(q, raws) {
    const now = new Date().toISOString().slice(0, 19);
    const k = QueryMemory.key(q);
    const old = this.data.queries[k] || {};
    this.data.queries[k] = {
      query: q, first: old.first || now, last: now, n_results: raws.length,
      results: raws.map((r) => ({ url: r.url || "", title: r.title || "", content: r.content || "", engine: r.engine || "" })),
    };
    if (this.storageKey) await chrome.storage.local.set({ [this.storageKey]: this.data });
  }

  /** Requêtes déjà posées (toutes enquêtes), les plus récentes en dernier, avec leur nombre de résultats. */
  history(limit = 80) {
    return Object.values(this.data.queries)
      .sort((a, b) => (a.last || "").localeCompare(b.last || ""))
      .slice(-limit)
      .map((v) => `${v.query}  (${v.n_results || 0} résultats)`);
  }
}
