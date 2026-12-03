// Recherche dans le navigateur lui-même : un onglet dédié ouvre la page de résultats du moteur
// (Google, Bing ou DuckDuckGo), puis on lit les résultats affichés. Même interface que l'ancien client
// SearXNG : search(q) -> [{url, title, content, engine}], fetchText(url) -> texte brut.
//
// Vérification anti-robot (CAPTCHA) ou page de consentement : l'outil ne la remplit jamais. Il affiche
// la fenêtre de recherche et attend que TU la règles, ou passe à un autre moteur.
import { sleep } from "./util.js";

const enc = encodeURIComponent;
export const ENGINES = {
  google: { label: "Google", url: (q, lang) => `https://www.google.com/search?q=${enc(q)}&hl=${lang}&num=10&pws=0` },
  bing: { label: "Bing", url: (q, lang) => `https://www.bing.com/search?q=${enc(q)}&setlang=${lang}` },
  duckduckgo: {
    label: "DuckDuckGo",
    url: (q, lang) => `https://html.duckduckgo.com/html/?q=${enc(q)}&kl=${lang === "fr" ? "fr-fr" : "wt-wt"}`,
  },
};

/** Injectée dans la page de résultats : doit rester autonome (aucune variable extérieure). */
export function scrapeSerp(engine) {
  const txt = (el) => (el ? el.innerText || el.textContent || "" : "").replace(/\s+/g, " ").trim();
  const loc = location.href;
  const captcha = /\/sorry\/|captcha|challenge/i.test(loc) ||
    !!document.querySelector('#captcha-form, form[action*="sorry"], iframe[src*="recaptcha"], iframe[src*="challenges.cloudflare"], #b_captcha, .anomaly-modal__title, form[action*="anomaly"]');
  const consent = /(^https?:\/\/consent\.)|\/consent/i.test(loc);
  if (captcha || consent) return { blocked: captcha ? "captcha" : "consent", results: [], url: loc };

  const out = [], seen = new Set();
  const push = (url, title, content) => {
    if (!url || !/^https?:/i.test(url) || seen.has(url)) return;
    seen.add(url);
    out.push({ url, title, content: content.slice(0, 500), engine });
  };
  if (engine === "google") {
    for (const h3 of document.querySelectorAll("#search a h3, #rso a h3, #botstuff a h3")) {
      const a = h3.closest("a");
      if (!a) continue;
      let url = a.href;
      try {
        const u = new URL(url);
        if (/google\./.test(u.hostname) && u.pathname === "/url") {
          const q = u.searchParams.get("q") || u.searchParams.get("url") || "";
          if (/^https?:/.test(q)) url = q;
        }
      } catch { /* lien relatif */ }
      const box = a.closest("div.g, div.MjjYud, div[data-hveid]") || a.parentElement;
      const isGoogle = /^https?:\/\/([a-z]+\.)?google\.[a-z.]+\//i.test(url);
      // Nouveau format : lien opaque /goto?url=… (adresse réelle obtenue ensuite en suivant la redirection)
      if (isGoogle && !/\/(goto|url)\?/.test(url)) continue;
      const snip = box && box.querySelector('[data-sncf], .VwiC3b, [style*="-webkit-line-clamp"]');
      let content = txt(snip);
      if (!content && box) {
        content = txt(box).replace(txt(h3), "");
        const cite = box.querySelector("cite");
        if (cite) content = content.slice(content.indexOf(txt(cite)) + txt(cite).length).trim();
      }
      push(url, txt(h3), content);
    }
  } else if (engine === "bing") {
    for (const li of document.querySelectorAll("#b_results > li.b_algo")) {
      const a = li.querySelector("h2 a");
      if (!a) continue;
      let url = a.href;
      try {
        const u = new URL(url);
        const p = u.searchParams.get("u");
        if (/bing\.com$/.test(u.hostname) && p && p.startsWith("a1")) {
          url = decodeURIComponent(escape(atob(p.slice(2).replace(/-/g, "+").replace(/_/g, "/"))));
        }
      } catch { /* garde l'URL telle quelle */ }
      push(url, txt(a), txt(li.querySelector(".b_caption p, .b_lineclamp2, .b_lineclamp3, .b_algoSlug, p")));
    }
  } else {
    for (const r of document.querySelectorAll(".result")) {
      const a = r.querySelector("a.result__a");
      if (!a || r.classList.contains("result--ad")) continue;
      let url = a.href;
      try {
        const d = new URL(url).searchParams.get("uddg");
        if (d) url = d;
      } catch { /* idem */ }
      if (/duckduckgo\.com\/y\.js/.test(url)) continue; // publicité
      push(url, txt(a), txt(r.querySelector(".result__snippet")));
    }
  }
  return { blocked: null, results: out, url: loc };
}

export class BrowserSearch {
  /**
   * @param {object} o  engine, lang, delay (s), fallback (bool), showWindow (bool), retries
   * @param {object} ui log(msg, cls), blocked(info|null), skipRequested() -> bool, stopped() -> bool
   */
  constructor(o, ui) {
    this.engine = o.engine || "google";
    this.lang = o.lang || "fr";
    this.baseDelay = (o.delay ?? 4) * 1000;
    this.delay = this.baseDelay;
    this.fallback = o.fallback !== false;
    this.showWindow = !!o.showWindow;
    this.retries = o.retries ?? 2;
    this.ui = ui;
    this.windowId = null;
    this.tabId = null;
    this.lastAt = 0;
    this.blockedUntil = {}; // moteur -> horodatage : moteur mis de côté après une vérification non réglée
    this.allDown = false;
    this.label = ENGINES[this.engine].label;
  }

  async open() {
    if (this.tabId != null) {
      try { await chrome.tabs.get(this.tabId); return; } catch { this.tabId = null; }
    }
    const w = await chrome.windows.create({
      url: "about:blank", focused: this.showWindow, type: "normal",
      // Chrome refuse une taille avec l'état « minimized »
      ...(this.showWindow ? { width: 1100, height: 850 } : { state: "minimized" }),
    });
    this.windowId = w.id;
    this.tabId = w.tabs[0].id;
  }

  async close() {
    if (this.windowId != null) {
      try { await chrome.windows.remove(this.windowId); } catch { /* déjà fermée */ }
    }
    this.windowId = this.tabId = null;
  }

  async load(url) {
    await this.open();
    const tabId = this.tabId;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { chrome.tabs.onUpdated.removeListener(fn); reject(new Error("délai de chargement dépassé")); }, 30000);
      const fn = (id, info) => {
        if (id === tabId && info.status === "complete") {
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(fn);
          resolve();
        }
      };
      chrome.tabs.onUpdated.addListener(fn);
      chrome.tabs.update(tabId, { url }).catch((e) => { clearTimeout(timer); chrome.tabs.onUpdated.removeListener(fn); reject(e); });
    });
    await sleep(800); // laisse les résultats s'afficher
  }

  async scrape(engine) {
    const [res] = await chrome.scripting.executeScript({ target: { tabId: this.tabId }, func: scrapeSerp, args: [engine] });
    return res.result;
  }

  /** Attend que l'utilisateur règle la vérification lui-même (3 min max). */
  async waitForHuman(engine, kind) {
    this.ui.blocked({ engine: ENGINES[engine].label, kind });
    try {
      await chrome.windows.update(this.windowId, { state: "normal", focused: true });
    } catch { /* fenêtre fermée */ }
    const end = Date.now() + 180000;
    let r = null;
    while (Date.now() < end && !this.ui.stopped() && !this.ui.skipRequested()) {
      await sleep(2000);
      try { r = await this.scrape(engine); } catch { continue; }
      if (!r.blocked) break;
    }
    this.ui.blocked(null);
    if (!this.showWindow) {
      try { await chrome.windows.update(this.windowId, { state: "minimized" }); } catch { /* idem */ }
    }
    return r && !r.blocked ? r : null;
  }

  async politeWait() {
    const jitter = Math.random() * 0.5 * this.delay;
    const wait = this.lastAt + this.delay + jitter - Date.now();
    if (wait > 0) await sleep(wait);
    this.lastAt = Date.now();
  }

  engineOrder() {
    const all = [this.engine, ...Object.keys(ENGINES).filter((e) => e !== this.engine)];
    const usable = all.filter((e) => !(this.blockedUntil[e] > Date.now()));
    return this.fallback ? usable : usable.filter((e) => e === this.engine);
  }

  async search(query) {
    this.allDown = false;
    for (const engine of this.engineOrder()) {
      if (engine !== this.engine) this.ui.log(`  · bascule sur ${ENGINES[engine].label} pour cette requête`, "warn");
      for (let attempt = 0; attempt <= this.retries; attempt++) {
        if (this.ui.stopped()) return [];
        await this.politeWait();
        let r;
        try {
          await this.load(ENGINES[engine].url(query, this.lang));
          r = await this.scrape(engine);
        } catch (e) {
          const wait = [5, 20, 60][attempt] || 60;
          this.ui.log(`  ! ${ENGINES[engine].label} : ${e.message}` + (attempt < this.retries ? ` → nouvel essai dans ${wait} s` : ""), "warn");
          if (attempt < this.retries) await sleep(wait * 1000);
          continue;
        }
        if (r.blocked) {
          this.ui.log(`  ! ${ENGINES[engine].label} demande une vérification (${r.blocked === "captcha" ? "anti-robot" : "consentement"}) : à toi de la régler dans la fenêtre de recherche`, "warn");
          this.delay = Math.min(this.delay * 2, 30000); // on ralentit pour la suite
          r = await this.waitForHuman(engine, r.blocked);
          if (!r) {
            this.blockedUntil[engine] = Date.now() + 15 * 60000;
            this.ui.log(`  · ${ENGINES[engine].label} mis de côté pendant 15 min`, "warn");
            break;
          }
        }
        this.delay = Math.max(this.baseDelay, this.delay * 0.8);
        return await this.resolveRedirects(r.results);
      }
    }
    this.allDown = true;
    return [];
  }

  /** Liens Google opaques (/goto?url=…) : on suit la redirection pour connaître l'adresse réelle. */
  async resolveRedirects(results) {
    const isRedirect = (u) => /^https?:\/\/([a-z]+\.)?google\.[a-z.]+\/(goto|url)\?/i.test(u);
    const resolve = async (url) => {
      for (const method of ["HEAD", "GET"]) {
        const ctl = new AbortController();
        const t = setTimeout(() => ctl.abort(), 10000);
        try {
          const r = await fetch(url, { method, signal: ctl.signal, credentials: "omit", redirect: "follow" });
          ctl.abort(); // seule l'adresse finale nous intéresse, pas le contenu
          if (!isRedirect(r.url)) return r.url;
        } catch { /* on réessaie en GET */ } finally { clearTimeout(t); }
      }
      return "";
    };
    const out = await Promise.all(results.map(async (r) => (isRedirect(r.url) ? { ...r, url: await resolve(r.url) } : r)));
    return out.filter((r) => r.url);
  }

  /** Texte brut d'une page (HTML seulement, sans cookies), sans ouvrir d'onglet. */
  async fetchText(url, limit = 4000) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 12000);
    try {
      const r = await fetch(url, { signal: ctl.signal, credentials: "omit", redirect: "follow" });
      if (!(r.headers.get("content-type") || "").includes("html")) return "";
      const doc = new DOMParser().parseFromString(await r.text(), "text/html");
      doc.querySelectorAll("script,style,noscript,svg,nav,footer,header,template,iframe").forEach((n) => n.remove());
      return (doc.body?.textContent || "").replace(/\s+/g, " ").trim().slice(0, limit);
    } catch {
      return ""; // une page illisible ne doit jamais arrêter l'enquête
    } finally {
      clearTimeout(t);
    }
  }
}
