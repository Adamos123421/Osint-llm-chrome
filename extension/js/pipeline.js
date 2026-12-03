// Déroulé d'une enquête (port de osint/__main__.py) :
// plan IA -> recherches (mémoire) -> pré-filtre -> tri IA -> lecture des pages -> extraction IA
// -> nouvelles requêtes (sans doublons) -> … -> croisement des sources -> bios des personnes liées.
import { Analyst } from "./llm.js";
import { QueryMemory } from "./memory.js";
import { BrowserSearch } from "./search.js";
import {
  blocked, cleanQueries, domain, factKey, fold, normUrl, pivotQueries, seedQueries, slug, validUrl,
} from "./util.js";

const asPrompt = (r, maxText = 1500) =>
  `[${r.id}] ${r.title}\nURL: ${r.url}\n${r.snippet}${r.page_text ? "\n[extrait page] " + r.page_text.slice(0, maxText) : ""}`;

/**
 * @param {object} o  options du formulaire
 * @param {object} ui log(msg, cls), status(text), stopped(), skipRequested(), blocked(info)
 */
export async function runInvestigation(o, ui) {
  const log = ui.log;
  const t0all = Date.now();
  const secs = (t) => `${Math.round((Date.now() - t) / 1000)} s`;
  const name = o.name.trim().split(/\s+/).join(" ");
  const ollama = o.llm === "ollama";
  const batch = ollama ? 15 : 40, extractBatch = ollama ? 4 : 15, synthSources = ollama ? 20 : 60;

  const ai = new Analyst({ backend: o.llm, model: o.model, openaiKey: o.openaiKey, ollamaUrl: o.ollamaUrl, numCtx: o.numCtx });
  ui.status("vérification de l'IA…");
  const problem = await ai.check();
  if (problem) throw new Error(`IA inutilisable : ${problem}`);
  log(`IA : ${o.llm} / ${ai.model}`);

  const web = new BrowserSearch(o, ui);
  log(`Recherche : ${web.label} dans ton navigateur (fenêtre dédiée${o.showWindow ? "" : ", réduite"})` +
      (o.fallback ? ", autre moteur si celui-ci bloque" : ""));

  const mem = await QueryMemory.load(slug(name), o.memory);
  if (mem.past.length) log(`Mémoire : ${mem.past.length} requêtes déjà posées lors des enquêtes précédentes sur ${name}`, "mem");

  async function askWeb(q) {
    const hit = o.refresh ? null : mem.find(q);
    if (hit) {
      log(`  > ${q}   [mémoire : déjà posée le ${hit.last.slice(0, 10)}, ${hit.n_results} résultats réutilisés]`, "mem");
      return hit.results;
    }
    log(`  > ${q}`);
    ui.status(`recherche : ${q}`);
    const raws = await web.search(q);
    if (raws.length || !web.allDown) await mem.record(q, raws); // on ne mémorise pas un blocage
    return raws;
  }

  const results = [];
  const seenUrls = new Set();
  const facts = new Map();
  const people = new Map(); // clé = nom normalisé
  const doneQueries = [];
  let profile = o.context || "(pas de contexte fourni)";
  // question posée par l'utilisateur (panneau photo) : oriente toutes les requêtes générées par l'IA
  const focus = o.question ? `
QUESTION DE L'ENQUÊTEUR (oriente les requêtes vers ce qui permet d'y répondre, dans le cadre du parcours public) : ${o.question}` : "";
  let stoppedEarly = false;

  try {
    // Tour 0 : l'IA orchestre les premières recherches à partir du contexte (et de la mémoire)
    let queries = [`"${name}"`];
    if (o.plan) {
      ui.status("planification des recherches…");
      const t = Date.now();
      try {
        const planned = await ai.proposeQueries(name, profile + focus, [], mem.history(), [], o.firstQueries, true);
        const [kept, rej] = cleanQueries(planned, name, [...queries, ...mem.past]);
        log(`\n== Planification IA des premières recherches : ${secs(t)}` + (rej.length ? ` (${rej.length} déjà posées écartées)` : ""), "h");
        kept.slice(0, o.firstQueries).forEach((q) => log(`    · ${q}`, "dim"));
        queries.push(...kept.slice(0, o.firstQueries));
      } catch (e) {
        log(`Planification IA échouée (${e.message}) : requêtes de départ par défaut`, "warn");
        queries = seedQueries(name, o.context);
      }
    } else {
      queries = seedQueries(name, o.context);
    }

    for (let depth = 0; depth <= o.depth; depth++) {
      queries = queries.filter((q) => !doneQueries.includes(q));
      if (depth > 0) queries = queries.slice(0, o.queries);
      if (depth === 1 && o.pivots) queries = [...pivotQueries(name).filter((q) => !doneQueries.includes(q)), ...queries];
      if (!queries.length) { log(`\n== Tour ${depth} : plus de nouvelles requêtes, arrêt.`, "h"); break; }
      log(`\n== Tour ${depth} (${depth === 0 ? "recherche initiale" : "expansion IA"}) : ${queries.length} requêtes`, "h");

      const fresh = [];
      for (const q of queries) {
        if (ui.stopped()) break;
        doneQueries.push(q);
        for (const raw of await askWeb(q)) {
          const u = raw.url || "";
          if (!validUrl(u) || seenUrls.has(normUrl(u)) || blocked(u)) continue;
          seenUrls.add(normUrl(u));
          fresh.push({
            id: results.length + fresh.length + 1, url: u, title: raw.title || "", snippet: raw.content || "",
            engine: raw.engine || "", query: q, depth, page_text: "", match: null, confidence: 0, reason: "",
          });
        }
      }
      if (ui.stopped()) { results.push(...fresh); stoppedEarly = true; break; }
      log(`  ${fresh.length} nouveaux résultats`);
      if (!fresh.length) {
        if (web.allDown) { log("  ! Tous les moteurs bloquent pour l'instant : arrêt. Réessaie plus tard.", "err"); break; }
        queries = [];
        continue;
      }

      // Pré-filtre sans IA : un résultat qui ne cite pas le nom de famille ne part pas à l'IA
      const last = fold(name.split(" ").at(-1));
      const toAi = fresh.filter((r) => fold(`${r.title} ${r.snippet} ${r.url}`).includes(last));
      for (const r of fresh) if (!toAi.includes(r)) Object.assign(r, { match: false, reason: "nom absent du titre/extrait (pré-filtre)" });
      log(`  ${toAi.length} citent le nom (${fresh.length - toAi.length} écartés d'office)`);

      // Étape 1 : tri rapide par l'IA sur titres/extraits
      let t = Date.now();
      for (let i = 0; i < toAi.length; i += batch) {
        const chunk = toAi.slice(i, i + batch);
        ui.status(`tri IA ${i + chunk.length}/${toAi.length}`);
        let scores;
        try {
          scores = await ai.classify(name, profile, chunk.map((r) => asPrompt(r)).join("\n\n"));
        } catch (e) { log(`  ! tri IA échoué : ${e.message}`, "warn"); continue; }
        for (const r of chunk) {
          const c = scores.get(r.id);
          r.confidence = c || 0;
          r.match = c != null && c >= o.minConf;
          r.reason = r.match ? "retenu par l'IA" : "non retenu par l'IA (homonyme ou hors sujet)";
        }
      }
      const matched = toAi.filter((r) => r.match).sort((a, b) => b.confidence - a.confidence);
      log(`  · tri IA : ${matched.length}/${toAi.length} retenus (${secs(t)})`);
      if (!matched.length) { results.push(...fresh); queries = []; continue; }

      // Lecture des meilleures pages, en parallèle
      ui.status("lecture des pages retenues…");
      const top = matched.slice(0, o.fetch);
      const texts = await Promise.all(top.map((r) => web.fetchText(r.url)));
      top.forEach((r, i) => { r.page_text = texts[i]; });

      // Étape 2 : extraction des faits sur les résultats retenus
      const next = [];
      for (let i = 0; i < matched.length; i += extractBatch) {
        if (ui.stopped()) break;
        const chunk = matched.slice(i, i + extractBatch);
        ui.status(`extraction IA ${i + chunk.length}/${matched.length}`);
        t = Date.now();
        let out;
        try {
          out = await ai.extract(name, profile, [...facts.values()], mem.history(),
            chunk.map((r) => asPrompt(r, 1000)).join("\n\n"), o.queries, [...people.values()].map((p) => p.name));
        } catch (e) { log(`  ! extraction IA échouée : ${e.message}`, "warn"); continue; }
        log(`  · extraction IA ${i + chunk.length}/${matched.length} : ${secs(t)}`, "dim");
        profile = out.profile_summary || profile;
        const ok = new Set(chunk.map((r) => r.id));
        for (const f of out.facts) {
          f.source_ids = f.source_ids.filter((x) => ok.has(x));
          if (!f.source_ids.length || !f.entity) continue;
          const k = factKey(f);
          const old = facts.get(k);
          if (old) {
            old.source_ids = [...new Set([...old.source_ids, ...f.source_ids])].sort((a, b) => a - b);
            old.confidence = Math.max(old.confidence, f.confidence);
            old.period ||= f.period;
          } else facts.set(k, f);
        }
        for (const p of out.people) {
          p.source_ids = p.source_ids.filter((x) => ok.has(x));
          if (!p.source_ids.length || fold(p.name) === fold(name)) continue;
          const k = fold(p.name);
          const old = people.get(k);
          if (old) {
            old.source_ids = [...new Set([...old.source_ids, ...p.source_ids])].sort((a, b) => a - b);
            old.confidence = Math.max(old.confidence, p.confidence);
            old.via ||= p.via;
            old.role ||= p.role;
          } else people.set(k, p);
        }
        next.push(...out.new_queries);
      }

      results.push(...fresh);
      log(`  ${fresh.filter((r) => r.match).length} résultats correspondent à la cible · ${facts.size} faits · ${people.size} personnes proches`);
      log(`  profil : ${profile.slice(0, 220)}`, "dim");
      if (ui.stopped()) { stoppedEarly = true; break; }

      let rejected;
      [queries, rejected] = cleanQueries(next, name, [...doneQueries, ...mem.past]);
      const missing = o.queries - queries.length;
      if (rejected.length) log(`  · ${rejected.length} requête(s) proposée(s) déjà posée(s), écartée(s) : ${rejected.slice(0, 4).join(" | ")}`, "mem");
      if (missing > 0 && rejected.length && depth < o.depth) {
        try { // l'IA a reproposé du déjà-vu : on lui demande d'autres angles
          const more = await ai.proposeQueries(name, profile + focus, [...facts.values()], mem.history(), rejected, missing);
          const [extra] = cleanQueries(more, name, [...doneQueries, ...mem.past, ...queries]);
          queries.push(...extra.slice(0, missing));
          log(extra.length ? `  · requête(s) de remplacement : ${extra.slice(0, missing).join(" | ")}` : "  · l'IA n'a pas trouvé de nouvel angle", "mem");
        } catch (e) { log(`  ! remplacement des requêtes échoué : ${e.message}`, "warn"); }
      }
    }

    // ---------- Croisement des sources ----------
    const sources = Object.fromEntries(results.map((r) => [r.id, r.url]));
    const fl = [...facts.values()].sort((a, b) => b.confidence - a.confidence);
    const pl = [...people.values()].sort((a, b) => b.confidence - a.confidence);
    for (const x of [...fl, ...pl]) { // 1) sans IA : nombre de sites indépendants
      x.domains = [...new Set(x.source_ids.filter((i) => sources[i]).map((i) => domain(sources[i])))].sort();
      x.status = x.domains.length >= 2 ? "confirmed" : "single_source";
      x.note = "";
      x.bio ||= "";
    }
    let targetBio = "", contradictions = [];
    if (o.synth && !stoppedEarly && (fl.length || pl.length)) { // 2) IA : confrontation de toutes les sources
      const cited = new Set([...fl, ...pl].flatMap((x) => x.source_ids));
      const ev = results.filter((r) => r.match)
        .sort((a, b) => (cited.has(a.id) === cited.has(b.id) ? b.confidence - a.confidence : cited.has(a.id) ? -1 : 1))
        .slice(0, synthSources);
      const evidence = ev.map((r) => `[${r.id}] (${domain(r.url)}) ${r.title}\n${(r.snippet + " " + r.page_text.slice(0, 400)).trim()}`).join("\n\n");
      log(`\n== Croisement des sources et biographies (${fl.length} faits, ${pl.length} personnes, ${ev.length} sources)`, "h");
      ui.status("croisement des sources…");
      const t = Date.now();
      try {
        const s = await ai.synthesize(name, fl, pl, evidence);
        fl.forEach((f, i) => { const c = s.checks.get(i + 1); if (c) Object.assign(f, c); });
        pl.forEach((p, i) => { p.bio = s.bios.get(i + 1) || ""; });
        targetBio = s.target_bio;
        contradictions = s.contradictions;
        const n = (st) => fl.filter((f) => f.status === st).length;
        log(`  ${secs(t)} · ${n("confirmed")} faits confirmés · ${n("single_source")} à source unique · ${n("contradicted")} contradictoires · ${contradictions.length} incohérences signalées`);
      } catch (e) { log(`  ! croisement échoué : ${e.message}`, "warn"); }
    }

    // ---------- Biographies + bibliographies des personnes liées (rôle public uniquement) ----------
    const todo = stoppedEarly ? [] : pl.slice(0, o.peopleBios);
    if (todo.length) log(`\n== Biographies des personnes liées (${todo.length})`, "h");
    for (const p of todo) {
      if (ui.stopped()) break;
      try {
        const last = fold(p.name.split(" ").at(-1));
        const found = [];
        for (const [q, cap] of [[`"${p.name}" ${p.via || p.role || ""}`.trim(), 8],
                                [`"${p.name}" tribune OR article OR rapport OR livre OR interview`, 8]]) {
          let n = 0;
          for (const raw of await askWeb(q)) {
            const u = raw.url || "";
            if (!validUrl(u) || blocked(u) || found.some((r) => normUrl(r.url) === normUrl(u)) ||
                !fold(`${raw.title} ${raw.content} ${u}`).includes(last)) continue;
            const r = { id: results.length + 1, url: u, title: raw.title || "", snippet: raw.content || "", engine: raw.engine || "",
                        query: q, depth: -1, page_text: "", match: null, confidence: 0, reason: `recherche biographique sur ${p.name}` };
            results.push(r);
            sources[r.id] = r.url;
            found.push(r);
            if (++n >= cap) break;
          }
        }
        if (!found.length) { log(`    ${p.name} : aucun résultat exploitable, biographie issue des sources de la cible`, "dim"); continue; }
        ui.status(`biographie : ${p.name}`);
        const t = Date.now();
        const out = await ai.personBio(p, name, found.map((r) => asPrompt(r)).join("\n\n"));
        if (out.bio) { p.bio = out.bio; p.bio_ids = out.used_ids.filter((i) => sources[i]); }
        const fids = new Set(found.map((r) => r.id));
        p.publications = out.publications.filter((x) => fids.has(x.source_id));
        log(`    ${p.name} : ${found.length} résultats, ${(p.bio_ids || []).length} retenus, ${p.publications.length} publications (${secs(t)})`);
      } catch (e) { log(`    ${p.name} : échec (${e.message})`, "warn"); }
    }

    if (stoppedEarly) log("\n! Arrêté : enregistrement de ce qui a été trouvé (sans croisement ni biographies).", "warn");
    log(`\nTerminé en ${((Date.now() - t0all) / 60000).toFixed(1)} min (${ai.outTokens} tokens écrits par l'IA).`, "h");
    return {
      id: `${slug(name)}-${Date.now()}`, name, context: o.context, question: o.question || "", date: new Date().toISOString(),
      profile, targetBio, contradictions, facts: fl, people: pl,
      results: results.map(({ page_text, ...r }) => r),
      cites: Object.fromEntries(results.map((r) => [r.id, { url: r.url, title: r.title }])),
      queries: mem.history(1e6),
    };
  } finally {
    await web.close();
  }
}
