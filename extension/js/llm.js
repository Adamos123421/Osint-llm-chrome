// Analyse IA : OpenAI (clé saisie dans l'extension) ou Ollama local, sorties JSON contraintes par schéma.
import {
  CLASSIFY_SCHEMA, EXTRACT_SCHEMA, PEOPLE_RELATIONS, PERSON_BIO_SCHEMA, PUB_KINDS, QUERIES_SCHEMA, SYNTH_SCHEMA,
  SYSTEM_CLASSIFY, SYSTEM_EXTRACT, SYSTEM_PERSON_BIO, SYSTEM_QUERIES, SYSTEM_SYNTH,
} from "./prompts.js";
import { sleep } from "./util.js";

/** Les petits modèles sortent parfois 85 au lieu de 0.85. */
const conf = (x) => {
  const c = parseFloat(x);
  if (!Number.isFinite(c)) return 0;
  return Math.min(1, c > 1 ? c / 100 : Math.max(0, c));
};
const ids = (a) => (Array.isArray(a) ? a : []).map(Number).filter((i) => Number.isInteger(i) && i >= 0);
const oneLine = (s) => String(s ?? "").split(/\s+/).filter(Boolean).join(" ");
const knownList = (facts) =>
  facts.map((f) => `- ${f.relation}: ${f.entity} (${f.role || ""}, ${f.period || ""})`).join("\n") || "(aucun)";

export class Analyst {
  constructor({ backend = "openai", model = "", openaiKey = "", ollamaUrl = "http://localhost:11434", numCtx = 6144 }) {
    this.backend = backend;
    this.model = model || (backend === "openai" ? "gpt-4.1-mini" : "qwen2.5:7b");
    this.key = openaiKey;
    this.ollamaUrl = ollamaUrl.replace(/\/+$/, "");
    this.numCtx = numCtx;
    this.outTokens = 0;
  }

  async check() {
    if (this.backend === "openai") {
      if (!this.key) return "clé OpenAI manquante (champ « Clé OpenAI »)";
      let r;
      try {
        r = await fetch("https://api.openai.com/v1/models", { headers: { Authorization: `Bearer ${this.key}` } });
      } catch (e) {
        return `API OpenAI injoignable (${e.message})`;
      }
      if (r.status === 401) return "clé OpenAI refusée (401)";
      if (!r.ok) return `API OpenAI : HTTP ${r.status}`;
      const all = ((await r.json()).data || []).map((m) => m.id).sort();
      if (!all.includes(this.model)) {
        return `modèle « ${this.model} » indisponible avec cette clé. Exemples : ${all.filter((i) => /^(gpt-|o\d)/.test(i)).slice(0, 12).join(", ")}`;
      }
      return null;
    }
    let r;
    try {
      r = await fetch(`${this.ollamaUrl}/api/tags`);
    } catch (e) {
      return `Ollama injoignable sur ${this.ollamaUrl} (${e.message}). Lance « ollama serve ».`;
    }
    if (r.status === 403) {
      return "Ollama refuse l'extension (403). Relance-le avec : $env:OLLAMA_ORIGINS = \"chrome-extension://*\"; ollama serve";
    }
    const names = ((await r.json()).models || []).map((m) => m.name);
    if (!names.includes(this.model) && !names.includes(`${this.model}:latest`)) {
      return `modèle « ${this.model} » absent d'Ollama. Disponibles : ${names.join(", ")} (ou « ollama pull ${this.model} »)`;
    }
    return null;
  }

  /** Appel avec sortie JSON contrainte par un schéma. */
  async call(system, user, schema) {
    return JSON.parse(await this.send([{ role: "system", content: system }, { role: "user", content: user }], schema));
  }

  /** Conversation libre (texte). messages : [{role, content, image?: dataURL}] */
  async chat(system, messages) {
    return this.send([{ role: "system", content: system }, ...messages], null);
  }

  /** Appel brut, avec nouveaux essais sur 429 / 5xx / coupure réseau. Renvoie le texte de la réponse. */
  async send(generic, schema) {
    const messages = generic.map((m) => {
      if (!m.image) return { role: m.role, content: m.content };
      if (this.backend === "openai") {
        return { role: m.role, content: [{ type: "text", text: m.content }, { type: "image_url", image_url: { url: m.image } }] };
      }
      return { role: m.role, content: m.content, images: [m.image.replace(/^data:[^,]+,/, "")] };
    });
    let lastErr;
    for (const wait of [0, 5, 15, 40]) {
      if (wait) await sleep(wait * 1000);
      let r;
      try {
        if (this.backend === "openai") {
          r = await fetch("https://api.openai.com/v1/chat/completions", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.key}` },
            body: JSON.stringify({
              model: this.model, messages,
              ...(schema ? { response_format: { type: "json_schema", json_schema: { name: "osint", schema, strict: true } } } : {}),
            }),
          });
        } else {
          r = await fetch(`${this.ollamaUrl}/api/chat`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              model: this.model, messages, ...(schema ? { format: schema } : {}), stream: false, keep_alive: "30m",
              options: { temperature: schema ? 0 : 0.3, num_ctx: this.numCtx },
            }),
          });
        }
      } catch (e) {
        lastErr = new Error(`IA injoignable : ${e.message}`);
        continue;
      }
      if (r.status === 429 || r.status >= 500) {
        lastErr = new Error(`IA : HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
        continue;
      }
      if (!r.ok) throw new Error(`IA : HTTP ${r.status} ${(await r.text()).slice(0, 300)}`);
      const body = await r.json();
      if (this.backend === "openai") {
        const msg = body.choices[0].message;
        if (msg.refusal) throw new Error(`OpenAI a refusé : ${msg.refusal}`);
        this.outTokens += body.usage?.completion_tokens || 0;
        return msg.content;
      }
      this.outTokens += body.eval_count || 0;
      return body.message.content;
    }
    throw lastErr;
  }

  // --- étape 1 : tri -------------------------------------------------------------------
  async classify(name, profile, block) {
    const wanted = [...block.matchAll(/^\[(\d+)\]/gm)].map((m) => m[1]).join(", ");
    const data = await this.call(SYSTEM_CLASSIFY, `CIBLE : ${name}
PROFIL CONNU : ${profile}

RÉSULTATS :
${block}

Donne un score pour chacun de ces ids : ${wanted}`, CLASSIFY_SCHEMA);
    const out = new Map();
    for (const m of data.scores || []) {
      const id = Number(m.id);
      if (Number.isInteger(id)) out.set(id, conf(m.confidence));
    }
    return out;
  }

  // --- étape 2 : extraction --------------------------------------------------------------
  async extract(name, profile, knownFacts, doneQueries, block, maxQueries, knownPeople = []) {
    const data = await this.call(SYSTEM_EXTRACT, `CIBLE : ${name}
PROFIL ACTUEL : ${profile}

FAITS DÉJÀ ÉTABLIS (ne pas répéter) :
${knownList(knownFacts)}

REQUÊTES DÉJÀ POSÉES (cette recherche et les précédentes — ne pas reposer ni reformuler) :
${doneQueries.map((q) => "- " + q).join("\n") || "(aucune)"}

RÉSULTATS CONCERNANT LA CIBLE :
${block}

PERSONNES PROCHES DÉJÀ CONNUES :
${knownPeople.join(", ") || "(aucune)"}

Extrais les faits et les personnes proches nouveaux, mets à jour le profil, propose au plus
${maxQueries} requêtes (dont, si utile, une pour confirmer le lien avec une personne proche :
nom de la cible + nom de la personne).`, EXTRACT_SCHEMA);
    const tgt = name.toLowerCase().split(/\s+/).join(" ");
    const people = [];
    for (const p of data.people || []) {
      const pname = oneLine(p.name);
      if (pname.split(" ").length < 2 || pname.toLowerCase() === tgt) continue; // prénom + nom, pas la cible
      people.push({
        name: pname, relation: PEOPLE_RELATIONS.includes(p.relation) ? p.relation : "other",
        via: p.via || "", role: p.role || "", source_ids: ids(p.source_ids), confidence: conf(p.confidence),
      });
    }
    const facts = (data.facts || []).map((f) => ({
      ...f, role: f.role || "", period: f.period || "", source_ids: ids(f.source_ids), confidence: conf(f.confidence),
    }));
    return { profile_summary: data.profile_summary || "", facts, people, new_queries: data.new_queries || [] };
  }

  // --- étape 3 : croisement des sources + biographies -------------------------------------
  async synthesize(name, facts, people, evidence) {
    const fl = facts.map((f, i) => `F${i + 1}. ${f.relation} : ${f.entity} | rôle : ${f.role || "-"} | période : ${f.period || "-"} | sources [${f.source_ids}]`).join("\n") || "(aucun)";
    const pl = people.map((p, i) => `P${i + 1}. ${p.name} | lien : ${p.relation} | via : ${p.via || "-"} | fonction : ${p.role || "-"} | sources [${p.source_ids}]`).join("\n") || "(aucune)";
    const data = await this.call(SYSTEM_SYNTH, `CIBLE : ${name}

FAITS :
${fl}

PERSONNES PROCHES :
${pl}

SOURCES :
${evidence}

Croise les sources et rédige les biographies.`, SYNTH_SCHEMA);
    const checks = new Map(), bios = new Map();
    for (const c of data.fact_checks || []) checks.set(Number(c.index), { status: c.status || "unverified", note: c.note || "" });
    for (const b of data.people_bios || []) bios.set(Number(b.index), b.bio || "");
    return { target_bio: data.target_bio || "", contradictions: data.contradictions || [], checks, bios };
  }

  // --- étape 4 : biographie + bibliographie d'une personne liée ---------------------------
  async personBio(person, target, block) {
    const data = await this.call(SYSTEM_PERSON_BIO, `PERSONNE : ${person.name}
LIEN CONNU AVEC ${target} : ${person.relation}${person.via ? " via " + person.via : ""}
FONCTION CONNUE : ${person.role || "(inconnue)"}

RÉSULTATS DE RECHERCHE SUR CETTE PERSONNE :
${block}

Écris sa courte biographie.`, PERSON_BIO_SCHEMA);
    const pubs = [];
    for (const x of (data.publications || []).slice(0, 10)) {
      const title = oneLine(x.title);
      const sid = Number(x.source_id);
      if (title && Number.isInteger(sid)) {
        pubs.push({ title, kind: PUB_KINDS.includes(x.kind) ? x.kind : "other", venue: String(x.venue || ""), year: String(x.year || ""), source_id: sid });
      }
    }
    return { bio: String(data.bio || ""), used_ids: ids(data.used_ids), publications: pubs };
  }

  // --- orchestration des requêtes (plan initial + remplacements) --------------------------
  async proposeQueries(name, profile, knownFacts, history, rejected, n, initial = false) {
    const task = initial
      ? `C'est le DÉBUT de l'enquête. À partir du contexte, planifie les ${n} premières requêtes : commence large (le nom seul, le nom + chaque élément clé du contexte), puis vise directement les sources les plus probables pour ce profil (ex. Journal officiel pour un membre de cabinet, registre d'entreprises pour un dirigeant, site de l'école pour un·e étudiant·e), et ajoute de quoi écarter les homonymes. Ordonne-les de la plus utile à la moins utile.`
      : `Propose ${n} NOUVELLES requêtes, sur des angles pas encore explorés. Ces requêtes viennent d'être écartées car déjà posées ou trop proches de requêtes déjà posées :\n` + rejected.map((q) => "- " + q).join("\n");
    const data = await this.call(SYSTEM_QUERIES, `CIBLE : ${name}
CONTEXTE / PROFIL : ${profile}

FAITS DÉJÀ ÉTABLIS :
${knownList(knownFacts)}

REQUÊTES DÉJÀ POSÉES (toutes recherches confondues — ne pas reposer ni reformuler) :
${history.map((q) => "- " + q).join("\n") || "(aucune)"}

${task}`, QUERIES_SCHEMA);
    return (data.queries || []).map(oneLine).filter(Boolean).slice(0, n * 2);
  }
}
