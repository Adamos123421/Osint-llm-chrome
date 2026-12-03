// Recherche inversée automatique : l'image est envoyée aux moteurs DEPUIS LEUR PROPRE PAGE (un formulaire
// envoyé depuis une autre origine est refusé), puis on lit la liste des pages qui publient l'image.
//
// Vérification anti-robot ou page de consentement : jamais remplie par l'outil. La fenêtre s'affiche et
// c'est l'utilisateur qui la règle ; sinon le moteur est simplement ignoré.
import { sleep } from "./util.js";

export const ENGINES = {
  lens: {
    name: "Google Lens", home: "https://www.google.com/",
    byUrl: (u) => `https://lens.google.com/uploadbyurl?url=${encodeURIComponent(u)}`,
    // page de résultats Lens -> onglet « Correspondances exactes » (udm=48)
    landed: (u) => /google\.[a-z.]+\/search\?/.test(u) && /[?&]udm=\d+/.test(u),
    pagesTab: (u) => { const x = new URL(u); x.searchParams.set("udm", "48"); return x.href; },
  },
  bing: {
    name: "Bing", home: "https://www.bing.com/images",
    byUrl: (u) => `https://www.bing.com/images/search?view=detailv2&iss=sbi&q=imgurl:${encodeURIComponent(u)}`,
    landed: (u) => /bing\.com\/(images\/)?search\?/.test(u) && !/iss=sbiupload/.test(u),
    // onglet « Pages avec cette image »
    pagesTab: (u) => { const x = new URL(u); x.searchParams.set("vsa", "3"); return x.href; },
  },
  yandex: {
    name: "Yandex", home: "https://yandex.com/images/",
    byUrl: (u) => `https://yandex.com/images/search?rpt=imageview&url=${encodeURIComponent(u)}`,
    landed: (u) => /yandex\.[a-z.]+\/images\/search\?.*cbir_page=sites/.test(u),
    pagesTab: null, // l'envoi mène directement à l'onglet « Sites »
  },
  tineye: {
    name: "TinEye", home: "https://tineye.com/",
    byUrl: (u) => `https://tineye.com/search?url=${encodeURIComponent(u)}`,
    landed: (u) => /tineye\.com\/search\/[0-9a-f]+/.test(u),
    pagesTab: null,
  },
};
export const DEEP_ENGINES = ["lens", "bing", "yandex"];

/**
 * Injectée dans la page d'accueil du moteur : envoie l'image comme le ferait son bouton « importer ».
 * Autonome (aucune variable extérieure). L'image arrive en dataURL : la CSP de certains moteurs interdit
 * de la télécharger ailleurs.
 */
export async function uploadInPage(engine, dataUrl) {
  const [head, b64] = dataUrl.split(",");
  const type = (/data:([^;]+)/.exec(head) || [])[1] || "image/jpeg";
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const file = new File([bytes], "image.jpg", { type });
  const postForm = (action, fields) => {
    const form = Object.assign(document.createElement("form"), { method: "POST", action, enctype: "multipart/form-data" });
    for (const [name, value] of Object.entries(fields)) {
      if (value instanceof File) {
        const input = Object.assign(document.createElement("input"), { type: "file", name });
        const dt = new DataTransfer();
        dt.items.add(value);
        input.files = dt.files;
        form.append(input);
      } else form.append(Object.assign(document.createElement("input"), { type: "hidden", name, value }));
    }
    form.hidden = true;
    document.body.append(form);
    form.submit();
  };
  try {
    if (engine === "lens") {
      postForm(`https://lens.google.com/v3/upload?hl=fr&re=df&st=${Date.now()}&ep=gsbubb`, { encoded_image: file });
    } else if (engine === "bing") {
      postForm("https://www.bing.com/images/search?view=detailv2&iss=sbiupload&FORM=SBIHMP", { imageBin: b64 });
    } else if (engine === "yandex") {
      const fd = new FormData();
      fd.append("upfile", file);
      const req = encodeURIComponent(JSON.stringify({ blocks: [{ block: "b-page_type_search-by-image__link" }] }));
      const r = await fetch(`/images/search?rpt=imageview&format=json&request=${req}`, { method: "POST", body: fd });
      const j = await r.json().catch(() => ({}));
      if (j.type === "captcha" || j.captcha) return { error: "captcha" };
      const p = j.blocks?.[0]?.params || {};
      let next = p.url ? `/images/search?${p.url}` : null;
      if (!next && p.cbirId) next = `/images/search?rpt=imageview&cbir_id=${encodeURIComponent(p.cbirId)}` + (p.originalImageUrl ? `&url=${encodeURIComponent(p.originalImageUrl)}` : "");
      if (!next) return { error: `réponse inattendue (HTTP ${r.status})` };
      location.href = next + (/cbir_page=/.test(next) ? "" : "&cbir_page=sites");
    } else if (engine === "tineye") {
      const fd = new FormData();
      fd.append("image", file);
      const r = await fetch("/api/v1/result_json/?sort=score&order=desc", { method: "POST", body: fd });
      const j = await r.json().catch(() => ({}));
      if (!j.query_hash) return { error: (j.error && j.error[0]) || `réponse inattendue (HTTP ${r.status})` };
      location.href = `/search/${j.query_hash}?sort=score&order=desc`;
    }
    return { ok: true };
  } catch (e) {
    return { error: String(e.message || e) };
  }
}

/** Injectée dans la page de résultats : liens vers les sites qui publient l'image + résumé du moteur. Autonome. */
export function scrapeReverse(engine) {
  const txt = (el) => (el ? el.innerText || el.textContent || "" : "").replace(/\s+/g, " ").trim();
  const loc = location.href;
  const captcha = /\/sorry\/|showcaptcha|captcha|challenge/i.test(loc) ||
    !!document.querySelector('#captcha-form, form[action*="sorry"], iframe[src*="recaptcha"], iframe[src*="challenges.cloudflare"], #b_captcha, .CheckboxCaptcha, .AdvancedCaptcha, form[action*="checkcaptcha"]');
  const consent = /(^https?:\/\/consent\.)|\/consent/i.test(loc);
  if (captcha || consent) return { blocked: captcha ? "captcha" : "consent", results: [], url: loc };

  const ENGINE_HOST = /(^|\.)(google\.[a-z.]+|gstatic\.com|googleusercontent\.com|googleapis\.com|youtube\.com|bing\.com|microsoft\.com|msn\.com|live\.com|yandex\.[a-z.]+|ya\.ru|yastatic\.net|tineye\.com|w3\.org)$/i;
  const IMAGE_FILE = /\.(jpe?g|png|webp|gif|avif|bmp|svg)(\?|$)/i;
  const out = [], seen = new Set();
  for (const a of document.querySelectorAll("a[href]")) {
    let url = a.href;
    let viaGoogle = false;
    try {
      const u = new URL(url);
      const p = u.searchParams.get("u");
      if (/bing\.com$/.test(u.hostname) && p && p.startsWith("a1")) {
        url = decodeURIComponent(escape(atob(p.slice(2).replace(/-/g, "+").replace(/_/g, "/"))));
      } else if (/google\./.test(u.hostname) && u.pathname === "/url") {
        url = u.searchParams.get("q") || u.searchParams.get("url") || url;
      } else if (/google\./.test(u.hostname) && u.pathname === "/goto") {
        viaGoogle = true; // adresse opaque, résolue ensuite par l'extension
      }
    } catch { continue; }
    let host;
    try { host = new URL(url).hostname; } catch { continue; }
    if (!/^https?:/.test(url) || (!viaGoogle && ENGINE_HOST.test(host)) || IMAGE_FILE.test(url)) continue;
    const key = url.split("#")[0];
    if (seen.has(key)) continue;
    const rect = a.getBoundingClientRect();
    if (!rect.width && !rect.height) continue;
    let box = a; // carte du résultat : on remonte tant que le bloc reste court
    while (box.parentElement && box.parentElement !== document.body && txt(box.parentElement).length < 400) box = box.parentElement;
    const title = (a.getAttribute("aria-label") || txt(a.querySelector("h3, [role=heading]")) || txt(a) || a.title || "").slice(0, 220);
    if (/^\d+\s*[×x]\s*\d+$/.test(title)) continue; // vignette seule
    const content = txt(box).replace(title, "").trim().slice(0, 400);
    if ((title + content).length < 15) continue;
    seen.add(key);
    out.push({ url: key, title, content, engine });
    if (out.length >= 30) break;
  }
  // ce que le moteur pense voir (intitulé Bing, aperçu IA de Google/Bing, mots-clés Yandex)
  let guess = "";
  try { guess = new URL(loc).searchParams.get("q") || ""; } catch { /* rien */ }
  const main = document.querySelector("#b_content, #rso, #center_col, main, .CbirSites, body");
  return { blocked: null, results: out, url: loc, guess, overview: txt(main).slice(0, 1200) };
}

/** Attend qu'un onglet ait fini de charger une adresse qui vérifie `test` (ou n'importe laquelle). */
async function waitTab(tabId, test, ms = 45000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    let tab;
    try { tab = await chrome.tabs.get(tabId); } catch { throw new Error("onglet fermé"); }
    if (tab.status === "complete" && (!test || test(tab.url || ""))) return tab;
    await sleep(500);
  }
  throw new Error("délai dépassé");
}
async function go(tabId, url, test) {
  await chrome.tabs.update(tabId, { url });
  await sleep(300);
  return waitTab(tabId, test);
}
const run = async (tabId, func, args) => (await chrome.scripting.executeScript({ target: { tabId }, func, args }))[0]?.result;

/**
 * Recherche approfondie : envoie l'image à plusieurs moteurs en parallèle et rassemble les pages trouvées.
 * @param {object} o  dataUrl (image JPEG), publicUrl (facultatif), engines, onStep(engine, text), show (fenêtre visible)
 * @returns {Promise<{engine, name, ok, error?, results, guess, overview, url}[]>}
 */
export async function deepReverse({ dataUrl, publicUrl = null, engines = DEEP_ENGINES, onStep = () => {}, show = false }) {
  const win = await chrome.windows.create({
    url: "about:blank", focused: show, type: "normal",
    ...(show ? { width: 1100, height: 850 } : { state: "minimized" }), // Chrome refuse une taille si « minimized »
  });
  const blank = win.tabs[0].id;
  const reveal = async () => { try { await chrome.windows.update(win.id, { state: "normal", focused: true }); } catch { /* fermée */ } };

  const one = async (key) => {
    const eng = ENGINES[key];
    const res = { engine: key, name: eng.name, ok: false, results: [], guess: "", overview: "", url: "" };
    let tabId;
    try {
      tabId = (await chrome.tabs.create({ windowId: win.id, url: "about:blank", active: false })).id;
      onStep(key, "envoi de l'image…");
      if (publicUrl) {
        await go(tabId, eng.byUrl(publicUrl));
      } else {
        await go(tabId, eng.home);
        let up = null;
        try { up = await run(tabId, uploadInPage, [key, dataUrl]); } catch { /* la page part déjà vers les résultats */ }
        if (up?.error === "captcha") throw Object.assign(new Error("vérification anti-robot"), { captcha: true });
        if (up?.error) throw new Error(up.error);
      }
      onStep(key, "attente des résultats…");
      let tab = await waitTab(tabId, eng.landed);
      if (eng.pagesTab) tab = await go(tabId, eng.pagesTab(tab.url));
      // les listes se remplissent après le chargement : quelques lectures espacées
      let r = null;
      for (let i = 0; i < 6; i++) {
        await sleep(i ? 1500 : 2000);
        r = await run(tabId, scrapeReverse, [key]);
        if (r?.blocked) break;
        if (r?.results.length >= 5) break;
      }
      if (r?.blocked) {
        onStep(key, "vérification demandée : règle-la dans la fenêtre qui s'ouvre (2 min max)…");
        await chrome.tabs.update(tabId, { active: true });
        await reveal();
        const end = Date.now() + 120000;
        while (Date.now() < end) {
          await sleep(2000);
          try { r = await run(tabId, scrapeReverse, [key]); } catch { continue; }
          if (!r?.blocked) break;
        }
        if (r?.blocked) throw new Error("vérification non réglée");
      }
      Object.assign(res, { ok: true, results: r.results, guess: r.guess, overview: r.overview, url: r.url });
      onStep(key, `${r.results.length} page(s) trouvée(s)`);
    } catch (e) {
      res.error = e.message;
      onStep(key, `échec : ${e.message}`);
    }
    return res;
  };

  try {
    const out = await Promise.all(engines.map(one));
    try { await chrome.tabs.remove(blank); } catch { /* déjà fermé */ }
    return out;
  } finally {
    try { await chrome.windows.remove(win.id); } catch { /* déjà fermée */ }
  }
}

/** Recherche inversée simple, visible : ouvre le moteur dans un onglet et y envoie l'image (sans Ctrl+V). */
export async function openReverse(key, dataUrl) {
  const eng = ENGINES[key];
  const tab = await chrome.tabs.create({ url: eng.home, active: true });
  await sleep(300);
  await waitTab(tab.id);
  let up = null;
  try { up = await run(tab.id, uploadInPage, [key, dataUrl]); } catch { /* la page part déjà vers les résultats */ }
  if (up?.error) throw new Error(up.error === "captcha" ? "le moteur demande une vérification : règle-la dans l'onglet ouvert puis réessaie" : up.error);
}

const SOCIAL = /(^|\.)(pinterest\.[a-z.]+|pinimg\.com|facebook\.com|instagram\.com|x\.com|twitter\.com|tiktok\.com|threads\.net|vk\.com|linkedin\.com)$/i;
export const isSocial = (url) => { try { return SOCIAL.test(new URL(url).hostname); } catch { return false; } };

/** Fusionne les résultats des moteurs : une page trouvée par plusieurs moteurs remonte en tête. */
export function mergeResults(perEngine) {
  const byUrl = new Map();
  perEngine.forEach((e) => e.results.forEach((r, rank) => {
    const k = r.url.replace(/^https?:\/\/(www\.)?/, "").replace(/[?#].*$/, "").replace(/\/$/, "");
    const cur = byUrl.get(k);
    if (cur) { cur.engines.add(e.name); cur.score += 30 - rank; if (r.content.length > cur.content.length) cur.content = r.content; }
    else byUrl.set(k, { ...r, engines: new Set([e.name]), score: 30 - rank + (isSocial(r.url) ? -10 : 0) });
  }));
  return [...byUrl.values()]
    .map((r) => ({ ...r, score: r.score + 40 * (r.engines.size - 1), engines: [...r.engines] }))
    .sort((a, b) => b.score - a.score);
}
