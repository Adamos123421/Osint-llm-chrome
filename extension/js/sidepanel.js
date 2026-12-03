// Panneau latéral « Analyse photo » : métadonnées d'une image + conversation avec l'IA.
import { analyzeImage, cameraName, summaryForAi } from "./exif.js";
import { Analyst } from "./llm.js";
import { LEADS_SCHEMA, SYSTEM_ANSWER, SYSTEM_LEADS } from "./prompts.js";
import { runInvestigation } from "./pipeline.js";
import { DEEP_ENGINES, ENGINES as REV, deepReverse, isSocial, mergeResults, openReverse } from "./reverse.js";
import { BrowserSearch } from "./search.js";
import { esc } from "./util.js";
import { fetchBest, largestFromSrcset } from "./original.js";

const $ = (s) => document.querySelector(s);
let current = null;   // { analysis, blob, objectUrl }
let messages = [];    // historique de la conversation
let settings = {};
let deepContext = ""; // sources de la recherche approfondie, gardées pour la suite de la conversation

// ---------------------------------------------------------------- réglages IA (partagés avec le mode OSINT)
async function loadSettings() {
  ({ settings = {} } = await chrome.storage.local.get("settings"));
  const llm = settings.llm || "openai";
  const ok = llm === "ollama" || !!settings.openaiKey;
  $("#ai-status").innerHTML = ok
    ? `IA : ${esc(llm)} / ${esc(settings.model || (llm === "openai" ? "gpt-4.1-mini" : "qwen2.5:7b"))}`
    : `Pas de clé OpenAI : renseigne-la dans le <a href="#" id="go-settings">mode OSINT</a> (cadre IA).`;
  $("#go-settings")?.addEventListener("click", (e) => { e.preventDefault(); openOsint(); });
  $("#deep").title = ok ? "" : "Renseigne d'abord l'IA dans le mode OSINT (cadre IA)";
}
chrome.storage.onChanged.addListener((ch, area) => {
  if (area === "local" && ch.settings) loadSettings();
  if (area === "session" && ch.pendingImage?.newValue) takePending();
});

async function openOsint() {
  const url = chrome.runtime.getURL("app.html");
  const [tab] = await chrome.tabs.query({ url });
  if (tab) { await chrome.tabs.update(tab.id, { active: true }); await chrome.windows.update(tab.windowId, { focused: true }); }
  else await chrome.tabs.create({ url });
}
$("#open-osint").onclick = openOsint;

// ---------------------------------------------------------------- chargement d'une image
function showError(msg) {
  $("#loading").hidden = true;
  $("#error").hidden = !msg;
  $("#error").textContent = msg || "";
}

/** Récupère les octets dans la page elle-même (images blob:, ou protégées par la session du site). */
async function fetchInPage(tabId, src) {
  const [r] = await chrome.scripting.executeScript({
    target: { tabId },
    func: async (u) => {
      const res = await fetch(u);
      if (!res.ok) throw new Error("HTTP " + res.status);
      const b = await res.blob();
      return await new Promise((ok) => { const fr = new FileReader(); fr.onload = () => ok(fr.result); fr.readAsDataURL(b); });
    },
    args: [src],
  });
  if (!r?.result) throw new Error("lecture dans la page impossible");
  return await (await fetch(r.result)).blob();
}

/**
 * Charge une image à partir de son adresse, en cherchant la version la plus proche de l'original
 * (le site affiche souvent une copie WebP réduite sans métadonnées). fallbackFile : copie déposée par
 * le navigateur, utilisée si aucune adresse ne répond.
 */
async function loadFromUrl(src, tabId, page, fallbackFile = null) {
  showError("");
  $("#loading").hidden = false;
  $("#loading").textContent = "Recherche de la version originale de l'image…";
  let best = null, err = "";
  if (!/^blob:/.test(src)) {
    try { best = await fetchBest(src); } catch (e) { err = e.message; }
  }
  if (!best && tabId != null) {
    try { best = { blob: await fetchInPage(tabId, src), url: src, upgraded: false }; } catch (e) { err = e.message; }
  }
  if (!best && fallbackFile) best = { blob: fallbackFile, url: src, upgraded: false, copy: true };
  if (!best) { showError(`Impossible de récupérer l'image (${err || "le site refuse"}). Essaie « Images de cette page » ou télécharge-la.`); return; }
  const name = decodeURIComponent((best.url.split(/[?#]/)[0].split("/").pop() || "image").slice(0, 120));
  const notes = [];
  if (best.upgraded) notes.push(`version plus proche de l'original trouvée : ${best.url}\n(au lieu de ${src})`);
  if (best.copy) notes.push("copie fournie par le navigateur (l'adresse ne répond pas) : métadonnées probablement perdues");
  await analyze(best.blob, { name, source: [best.upgraded ? best.url : src, page && `page : ${page}`, ...notes].filter(Boolean).join("\n") }, best);
}

async function analyze(blob, meta, origin = null) {
  showError("");
  $("#loading").hidden = false;
  $("#loading").textContent = "Lecture de l'image…";
  $("#result").hidden = true;
  try {
    const analysis = await analyzeImage(await blob.arrayBuffer(), { ...meta, mime: blob.type });
    if (current?.objectUrl) URL.revokeObjectURL(current.objectUrl);
    current = { analysis, blob, objectUrl: URL.createObjectURL(blob), origin };
    messages = [];
    deepContext = "";
    $("#deep-steps").hidden = $("#deep-result").hidden = true;
    $("#deep").disabled = false;
    render();
  } catch (e) {
    showError(`Analyse impossible : ${e.message}`);
  } finally {
    $("#loading").hidden = true;
  }
}

async function takePending() {
  const { pendingImage } = await chrome.storage.session.get("pendingImage");
  if (!pendingImage) return;
  await chrome.storage.session.remove("pendingImage");
  if (Date.now() - pendingImage.at > 10 * 60000) return;
  $("#gallery").hidden = true;
  try { await loadFromUrl(pendingImage.src, pendingImage.tabId, pendingImage.page); } catch (e) { showError(e.message); }
}

// fichier local / glisser-déposer
$("#choose").onclick = () => $("#file").click();
$("#file").onchange = () => { const f = $("#file").files[0]; if (f) analyze(f, { name: f.name, source: "fichier local" }); };
const drop = $("#drop");
drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
/** Adresse de l'image glissée depuis une page : <img> du HTML (plus grande taille du srcset), sinon l'URL. */
function imageUrlFromTransfer(dt) {
  const html = dt.getData("text/html");
  if (html) {
    const img = new DOMParser().parseFromString(html, "text/html").querySelector("img");
    if (img) {
      const src = img.getAttribute("src") || "";
      const big = largestFromSrcset(img.getAttribute("srcset"), src.startsWith("http") ? src : undefined);
      if (big && /^https?:/.test(big)) return big;
      if (/^(https?|data):/.test(src)) return src;
    }
  }
  const uri = (dt.getData("text/uri-list") || dt.getData("text/plain") || "").split(/\r?\n/).find((l) => l && !l.startsWith("#"));
  return uri && /^(https?|data):/.test(uri.trim()) ? uri.trim() : null;
}

/** Glissé depuis une page web : on part de l'adresse (le fichier fourni par Chrome n'est qu'une copie). */
async function takeTransfer(dt, fromPaste = false) {
  const url = imageUrlFromTransfer(dt);
  const f = [...(dt.files || [])].find((x) => x.type.startsWith("image/") || /\.(heic|heif|tiff?)$/i.test(x.name));
  $("#gallery").hidden = true;
  if (url) return loadFromUrl(url, null, "", f || null);
  if (f) return analyze(f, { name: f.name, source: fromPaste ? "image collée" : "fichier local" });
  return showError("Ce n'est pas une image. Glisse l'image elle-même, ou colle son adresse.");
}
drop.addEventListener("drop", (e) => {
  e.preventDefault();
  drop.classList.remove("over");
  takeTransfer(e.dataTransfer);
});
// on accepte aussi le dépôt n'importe où dans le panneau
document.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
document.addEventListener("drop", (e) => {
  if (drop.contains(e.target)) return;
  e.preventDefault();
  drop.classList.remove("over");
  takeTransfer(e.dataTransfer);
});
// Ctrl+V : image copiée (« Copier l'image ») ou adresse d'image
document.addEventListener("paste", (e) => {
  if (e.target.closest?.("textarea, #ask")) return; // coller dans la question
  e.preventDefault();
  takeTransfer(e.clipboardData, true);
});
$("#url-form").onsubmit = (e) => {
  e.preventDefault();
  const u = $("#url").value.trim();
  if (/^(https?|data):/.test(u)) { $("#gallery").hidden = true; loadFromUrl(u, null, ""); }
  else showError("Adresse invalide : elle doit commencer par https://");
};

// images de l'onglet actif
$("#page-images").onclick = async () => {
  const g = $("#gallery");
  g.hidden = false;
  g.innerHTML = `<p class="muted">Recherche des images…</p>`;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  let imgs = [];
  try {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const seen = new Set();
        return [...document.images]
          .filter((i) => i.naturalWidth >= 120 && i.naturalHeight >= 120)
          .map((i) => {
            // plus grande version proposée par le srcset (ou <picture>), plutôt que celle affichée
            let best = i.currentSrc || i.src, bw = 0;
            const sets = [i.srcset, ...[...(i.closest("picture")?.querySelectorAll("source") || [])].map((s) => s.srcset)];
            for (const set of sets) for (const part of String(set || "").split(/,\s+(?=\S)/)) {
              const [u, d] = part.trim().split(/\s+/);
              const w = d ? parseFloat(d) * (d.endsWith("x") ? 1000 : 1) : 0;
              if (u && w > bw) { bw = w; try { best = new URL(u, location.href).href; } catch { /* ignore */ } }
            }
            return { src: best, thumb: i.currentSrc || i.src, w: i.naturalWidth, h: i.naturalHeight, alt: i.alt || "" };
          })
          .filter((i) => i.src && !seen.has(i.src) && seen.add(i.src))
          .sort((a, b) => b.w * b.h - a.w * a.h)
          .slice(0, 45);
      },
    });
    imgs = r.result || [];
  } catch {
    g.innerHTML = `<p class="muted">Impossible de lire cette page (page interne de Chrome ou protégée).</p>`;
    return;
  }
  if (!imgs.length) { g.innerHTML = `<p class="muted">Aucune image assez grande sur cette page.</p>`; return; }
  g.innerHTML = imgs.map((i, k) => `<button data-k="${k}" title="${esc(i.alt || i.src)}"><img src="${esc(i.thumb)}" alt=""><small>${i.w}×${i.h}</small></button>`).join("");
  g.onclick = async (e) => {
    const b = e.target.closest("button[data-k]");
    if (!b) return;
    g.hidden = true;
    try { await loadFromUrl(imgs[+b.dataset.k].src, tab.id, tab.url); } catch (err) { showError(err.message); }
  };
};

// ---------------------------------------------------------------- affichage
const ICON = { info: "i", warn: "!", alert: "!!" };
const card = (k, v, s = "", wide = false) =>
  `<div class="card${wide ? " wide" : ""}"><div class="k">${esc(k)}</div><div class="v">${v}</div>${s ? `<div class="s">${s}</div>` : ""}</div>`;

function render() {
  const a = current.analysis;
  $("#result").hidden = false;
  $("#img").src = current.objectUrl;
  resetZone();
  $("#thumb-fig").hidden = !a.thumbnail;
  if (a.thumbnail) $("#thumb").src = a.thumbnail.url;
  const kb = a.file.size > 1048576 ? (a.file.size / 1048576).toFixed(1) + " Mo" : Math.round(a.file.size / 1024) + " Ko";
  $("#fileinfo").innerHTML = `<b>${esc(a.file.name || "image")}</b> · ${esc(a.file.format)} · ${a.file.width || "?"}×${a.file.height || "?"} px · ${kb}<br>SHA-256 <code>${esc(a.file.sha256)}</code>`;

  const o = current.origin, og = $("#origin");
  og.hidden = !(o?.upgraded || o?.copy || /WebP|AVIF/.test(a.file.format));
  og.className = o?.upgraded ? "up" : "copy";
  og.innerHTML = o?.upgraded
    ? `✓ Version plus proche de l'original récupérée (le site affichait une copie) :<br><a href="${esc(o.url)}" target="_blank" rel="noopener">${esc(o.url)}</a>`
    : o?.copy
      ? "Copie fournie par le navigateur (l'adresse de l'image ne répond pas) : les métadonnées ont probablement été perdues."
      : `Format ${esc(a.file.format)} : c'est presque toujours une copie réencodée par le site, sans les métadonnées d'origine. Cherche le fichier original (auteur, agence, version téléchargeable).`;
  $("#findings").innerHTML = a.findings.map((f) => `<div class="f ${f.level}"><i>${ICON[f.level]}</i><span>${esc(f.text)}</span></div>`).join("")
    || `<div class="f info"><i>i</i><span>Rien de particulier relevé automatiquement.</span></div>`;

  const c = [];
  if (a.camera.make || a.camera.model) c.push(card("Appareil", esc(cameraName(a.camera.make, a.camera.model)), esc([a.camera.lens, a.camera.serial && "n° " + a.camera.serial].filter(Boolean).join(" · "))));
  if (a.dates.original || a.dates.modified) {
    c.push(card("Prise de vue", esc(a.dates.original || "—"), esc([a.dates.offset && "UTC" + a.dates.offset, a.dates.modified && a.dates.modified !== a.dates.original && "modifiée " + a.dates.modified].filter(Boolean).join(" · "))));
  }
  if (a.software) c.push(card("Logiciel", esc(a.software)));
  if (a.gps) {
    const { lat, lon } = a.gps;
    const osm = `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=16/${lat}/${lon}`;
    c.push(card("Position GPS", `${lat}, ${lon}`,
      `${a.gps.alt != null ? "altitude " + a.gps.alt + " m · " : ""}${a.gps.direction != null ? "orientation " + a.gps.direction + "° · " : ""}<a href="${esc(osm)}" target="_blank" rel="noopener">voir sur la carte</a><br>Donnée sensible : ne publie pas un lieu privé.`, true));
  }
  if (a.dates.gps) c.push(card("Heure GPS", esc(a.dates.gps), "horloge satellite, plus fiable que celle de l'appareil"));
  c.push(card("Content Credentials", a.c2pa ? "présents" : "absents", a.c2pa ? `<a href="https://contentcredentials.org/verify" target="_blank" rel="noopener">vérifier</a>` : ""));
  $("#cards").innerHTML = c.join("");

  const groups = {};
  for (const r of a.rows) (groups[r.group] ||= []).push(r);
  $("#all summary").textContent = `Toutes les métadonnées (${a.rows.length})`;
  $("#table").innerHTML = Object.entries(groups).map(([g, rows]) =>
    `<div class="g">${esc(g)}</div>` + rows.map((r) => `<div class="r"><span>${esc(r.tag)}</span><span>${esc(r.value)}</span></div>`).join("")).join("")
    || `<p class="muted">Aucune.</p>`;

  renderChat();
  $("#result").scrollIntoView({ behavior: "smooth", block: "start" });
}

$("#reset").onclick = () => {
  $("#result").hidden = true;
  window.scrollTo({ top: 0, behavior: "smooth" });
};
$("#copy-report").onclick = async () => {
  const a = current.analysis;
  const md = [`# Analyse de métadonnées — ${a.file.name || "image"}`, "", a.file.source ? `Provenance : ${a.file.source}` : "", `SHA-256 : ${a.file.sha256}`, "",
    "## Indices", ...a.findings.map((f) => `- ${f.level === "alert" ? "⚠️ " : ""}${f.text}`), "",
    "## Métadonnées", "| Groupe | Champ | Valeur |", "|---|---|---|",
    ...a.rows.map((r) => `| ${r.group} | ${r.tag} | ${r.value.replace(/\|/g, "/").replace(/\n/g, " ").slice(0, 300)} |`),
    ...(messages.length ? ["", "## Échange avec l'IA", ...messages.map((m) => `**${m.role === "user" ? "Question" : "IA"} :** ${m.content}`)] : [])]
    .filter((l, i, arr) => l !== "" || arr[i - 1] !== "").join("\n");
  await navigator.clipboard.writeText(md);
  $("#copy-report").textContent = "Copié ✓";
  setTimeout(() => { $("#copy-report").textContent = "Copier le rapport"; }, 1500);
};

// ---------------------------------------------------------------- conversation avec l'IA
function mdLite(t) {
  const lines = esc(t).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/`([^`]+)`/g, "<code>$1</code>").split("\n");
  let html = "", inList = false;
  for (const l of lines) {
    const m = /^\s*(?:[-*•]|\d+[.)])\s+(.*)/.exec(l);
    if (m) { if (!inList) { html += "<ul>"; inList = true; } html += `<li>${m[1]}</li>`; continue; }
    if (inList) { html += "</ul>"; inList = false; }
    html += l.trim() ? (/^#+\s/.test(l) ? `<b>${l.replace(/^#+\s/, "")}</b><br>` : l + "<br>") : "";
  }
  return html + (inList ? "</ul>" : "");
}
function renderChat(pending = false) {
  if (!$("#chat")) return; // section de conversation retirée du panneau
  $("#chat").innerHTML = messages.filter((m) => !m.hidden).map((m) => m.role === "user"
    ? `<div class="msg user">${esc(m.content)}${m.image ? `<div class="att">🖼 image jointe</div>` : ""}</div>`
    : `<div class="msg assistant">${m.sources ? linkCites(mdLite(m.content), m.sources) : mdLite(m.content)}${m.queries ? `<details class="qs"><summary>Recherches Google (${m.queries.length})</summary><ul>${m.queries.map((q) => `<li><a href="https://www.google.com/search?q=${encodeURIComponent(q)}" target="_blank" rel="noopener">${esc(q)}</a></li>`).join("")}</ul></details>` : ""}${m.sources ? sourcesHtml(m.sources) : ""}</div>`).join("")
    + (pending ? `<div class="msg assistant pending">${esc(typeof pending === "string" ? pending : "L'IA analyse…")}</div>` : "");
  $("#chat").lastElementChild?.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

/** Image réduite (1024 px max) pour l'IA : moins coûteux, et sans les métadonnées. */
async function imageForAi(blob) {
  const bmp = await createImageBitmap(blob);
  const k = Math.min(1, 1024 / Math.max(bmp.width, bmp.height));
  const c = new OffscreenCanvas(Math.round(bmp.width * k), Math.round(bmp.height * k));
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  const out = await c.convertToBlob({ type: "image/jpeg", quality: 0.85 });
  return await new Promise((ok) => { const fr = new FileReader(); fr.onload = () => ok(fr.result); fr.readAsDataURL(out); });
}


// ---------------------------------------------------------------- recherche inversée (+ zone)
// Recherche d'image inversée = vérification de provenance (où et quand l'image a déjà circulé).
// Pas de détection automatique de visages envoyés aux moteurs : ce serait de l'identification de personnes.
const ENGINES = {
  lens: { name: "Google Lens", byUrl: (u) => `https://lens.google.com/uploadbyurl?url=${encodeURIComponent(u)}`, paste: "https://lens.google.com/" },
  bing: { name: "Bing", byUrl: (u) => `https://www.bing.com/images/search?view=detailv2&iss=sbi&q=imgurl:${encodeURIComponent(u)}`, paste: "https://www.bing.com/visualsearch" },
  yandex: { name: "Yandex", byUrl: (u) => `https://yandex.com/images/search?rpt=imageview&url=${encodeURIComponent(u)}`, paste: "https://yandex.com/images/" },
  tineye: { name: "TinEye", byUrl: (u) => `https://tineye.com/search?url=${encodeURIComponent(u)}`, paste: "https://tineye.com/" },
};
let zone = null;      // zone choisie, en pixels de l'image : {x, y, w, h}
let cropping = false;

function resetZone() {
  zone = null;
  cropping = false;
  $("#sel").hidden = true;
  $("#img-fig").classList.remove("cropping");
  $("#crop-mode").classList.remove("on");
  $("#crop-mode").textContent = "Sélectionner une zone";
  $("#crop-info").textContent = "Recherche sur l'image entière";
  $("#reverse-note").hidden = true;
}

/** Adresse web publique de l'image analysée, si elle en a une (sinon : fichier local, collage…). */
function publicUrl() {
  const u = current?.origin?.url || "";
  return /^https?:\/\//.test(u) && !current?.origin?.copy ? u : null;
}

/** Image (ou zone) en JPEG pour l'envoi au moteur (2400 px max : assez pour la recherche, léger à envoyer). */
async function jpegOf(blob, z) {
  const bmp = z ? await createImageBitmap(blob, z.x, z.y, z.w, z.h) : await createImageBitmap(blob);
  const k = Math.min(1, 2400 / Math.max(bmp.width, bmp.height));
  const c = new OffscreenCanvas(Math.max(1, Math.round(bmp.width * k)), Math.max(1, Math.round(bmp.height * k)));
  const g = c.getContext("2d");
  g.fillStyle = "#fff"; // fond blanc pour les PNG transparents
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  const out = await c.convertToBlob({ type: "image/jpeg", quality: 0.92 });
  return await new Promise((ok) => { const fr = new FileReader(); fr.onload = () => ok(fr.result); fr.readAsDataURL(out); });
}

$("#reverse").onclick = async (e) => {
  const key = e.target.closest("button")?.dataset.eng;
  const eng = ENGINES[key];
  if (!eng || !current) return;
  const note = $("#reverse-note");
  note.hidden = true;
  const url = publicUrl();
  if (url && !zone) { // image publique entière : le moteur la télécharge lui-même
    chrome.tabs.create({ url: eng.byUrl(url) });
    return;
  }
  // fichier local ou zone : l'image est envoyée depuis la page du moteur, qui affiche ses résultats (sans Ctrl+V)
  try {
    await openReverse(key, await jpegOf(current.blob, zone));
  } catch (err) {
    note.hidden = false;
    note.textContent = `Envoi automatique à ${eng.name} impossible (${err.message}).`;
  }
};

$("#crop-mode").onclick = () => {
  if (zone || cropping) return resetZone();
  cropping = true;
  $("#img-fig").classList.add("cropping");
  $("#crop-mode").classList.add("on");
  $("#crop-mode").textContent = "Annuler la zone";
  $("#crop-info").textContent = "Trace un rectangle sur l'image";
};

// conversion écran -> pixels de l'image (l'aperçu est en « object-fit: contain »)
function imgMap() {
  const img = $("#img"), r = img.getBoundingClientRect();
  const k = Math.min(r.width / img.naturalWidth, r.height / img.naturalHeight);
  return { r, k, ox: (r.width - img.naturalWidth * k) / 2, oy: (r.height - img.naturalHeight * k) / 2, nw: img.naturalWidth, nh: img.naturalHeight };
}
let dragStart = null;
$("#img").addEventListener("pointerdown", (e) => {
  if (!cropping) return;
  e.preventDefault();
  $("#img").setPointerCapture(e.pointerId);
  const m = imgMap();
  dragStart = { x: e.clientX - m.r.left, y: e.clientY - m.r.top, m };
});
$("#img").addEventListener("pointermove", (e) => {
  if (!dragStart) return;
  const { m } = dragStart;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const x = clamp(e.clientX - m.r.left, m.ox, m.ox + m.nw * m.k), y = clamp(e.clientY - m.r.top, m.oy, m.oy + m.nh * m.k);
  const x0 = clamp(dragStart.x, m.ox, m.ox + m.nw * m.k), y0 = clamp(dragStart.y, m.oy, m.oy + m.nh * m.k);
  const box = { left: Math.min(x, x0), top: Math.min(y, y0), width: Math.abs(x - x0), height: Math.abs(y - y0) };
  Object.assign($("#sel").style, { left: box.left + "px", top: box.top + "px", width: box.width + "px", height: box.height + "px" });
  $("#sel").hidden = false;
  dragStart.box = box;
});
$("#img").addEventListener("pointerup", () => {
  if (!dragStart) return;
  const { m, box } = dragStart;
  dragStart = null;
  if (!box || box.width < 8 || box.height < 8) { $("#sel").hidden = true; return; }
  zone = {
    x: Math.round((box.left - m.ox) / m.k), y: Math.round((box.top - m.oy) / m.k),
    w: Math.max(1, Math.round(box.width / m.k)), h: Math.max(1, Math.round(box.height / m.k)),
  };
  cropping = false;
  $("#img-fig").classList.remove("cropping");
  $("#crop-info").textContent = `Zone ${zone.w}×${zone.h} px sélectionnée : les boutons cherchent cette zone`;
});

loadSettings();
takePending();

// ---------------------------------------------------------------- recherche approfondie
// Lens + Bing + Yandex en parallèle (fenêtre réduite), lecture des pages trouvées, synthèse par l'IA avec l'image.
const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };
const newAnalyst = () => new Analyst({ backend: settings.llm || "openai", model: settings.model, openaiKey: settings.openaiKey,
  ollamaUrl: settings.ollamaUrl || "http://localhost:11434", numCtx: Math.max(settings.numCtx || 6144, 12288) });

function step(key, text, cls = "run") {
  let li = document.querySelector(`#deep-steps li[data-k="${key}"]`);
  if (!li) {
    li = document.createElement("li");
    li.dataset.k = key;
    li.innerHTML = `<b></b><span></span>`;
    $("#deep-steps").append(li);
  }
  li.className = cls;
  li.querySelector("b").textContent = REV[key]?.name || (key === "ai" ? "IA" : "Pages");
  li.querySelector("span").textContent = text;
}

/**
 * Recherche inversée (Lens + Bing + Yandex) sur l'image ou la zone choisie, avec lecture des pages trouvées.
 * Gardée en cache pour l'image et la zone courantes : la recherche approfondie et le chat la réutilisent.
 */
async function gatherReverse(onStep = () => {}) {
  const zkey = zone ? `${zone.x},${zone.y},${zone.w},${zone.h}` : "";
  if (current.reverse && current.reverse.zkey === zkey) return current.reverse;
  const searched = await jpegOf(current.blob, zone);
  const per = await deepReverse({ dataUrl: searched, onStep });
  onStep("pages", "lecture des pages trouvées…");
  const bs = new BrowserSearch({}, {});
  for (const e of per) e.results = await bs.resolveRedirects(e.results); // Google /goto -> adresse réelle
  const sources = mergeResults(per).slice(0, 20);
  const readable = sources.filter((x) => !isSocial(x.url)).slice(0, 8);
  const texts = await Promise.all(readable.map((x) => bs.fetchText(x.url, 2500)));
  onStep("pages", `${sources.length} page(s), ${texts.filter(Boolean).length} lue(s)`, sources.length ? "ok" : "ko");
  const list = sources.map((x, i) => `[${i + 1}] ${x.title || "(sans titre)"} — ${host(x.url)} — trouvée par ${x.engines.join(", ")}\n    ${x.url}\n    ${x.content.slice(0, 220)}`).join("\n");
  const extracts = readable.map((x, i) => texts[i] ? `[${sources.indexOf(x) + 1}] ${texts[i]}` : "").filter(Boolean).join("\n\n");
  const seen = per.map((e) => e.ok
    ? `${e.name} : ${e.guess ? `intitulé proposé « ${e.guess} » ; ` : ""}${e.results.length} page(s). Aperçu de la page de résultats : ${e.overview.slice(0, 600)}`
    : `${e.name} : échec (${e.error}).`).join("\n");
  const empty = !sources.length && !per.some((e) => e.guess || e.overview);
  current.reverse = { zkey, searched, per, sources, list, extracts, seen, empty };
  deepContext = list;
  return current.reverse;
}
const reverseBlock = (r) => [
  zone ? "La recherche porte sur une ZONE recadrée de l'image (c'est elle qui est jointe)." : "L'image entière est jointe.",
  "", "=== MÉTADONNÉES ===", summaryForAi(current.analysis),
  "", "=== RECHERCHE INVERSÉE : CE QUE DISENT LES MOTEURS ===", r.seen,
  "", "=== RECHERCHE INVERSÉE : PAGES QUI PUBLIENT L'IMAGE ===", r.list || "(aucune)",
  "", "=== TEXTE DE CERTAINES DE CES PAGES ===", r.extracts || "(aucun texte lisible)",
].join("\n");

/** Remplace [n] par un lien vers la source n (liste numérotée à partir de 1). */
const linkCites = (html, sources) => html.replace(/\[(\d+(?:\s*[,;]\s*\d+)*)\]/g, (m, g) => g.split(/[,;]/).map((n) => {
  const x = sources[Number(n) - 1];
  return x ? `<sup><a href="${esc(x.url)}" target="_blank" rel="noopener" title="${esc(x.title || x.url)}">${Number(n)}</a></sup>` : m;
}).join(""));
const sourcesHtml = (sources) => `<details><summary>Sources (${sources.length})</summary>${sources.map((x, i) =>
  `<a class="src" href="${esc(x.url)}" target="_blank" rel="noopener"><span class="sn">${i + 1}</span><span class="st">${esc(x.title || x.url)}</span> <span class="sh">${esc(host(x.url))}</span>${(x.engines || []).map((e) => `<span class="se">${esc(e)}</span>`).join("")}</a>`).join("")}</details>`;
const aiReady = () => (settings.llm || "openai") === "ollama" || !!settings.openaiKey;

$("#deep").onclick = async () => {
  if (!current) return;
  const btn = $("#deep");
  const out = $("#deep-result");
  if (!aiReady()) {
    out.hidden = false;
    out.innerHTML = `Configure d'abord l'IA (clé OpenAI) dans le <a href="#" id="deep-settings">mode OSINT</a>, cadre IA.`;
    $("#deep-settings").onclick = (e) => { e.preventDefault(); openOsint(); };
    return;
  }
  btn.disabled = true;
  out.hidden = true;
  $("#deep-steps").replaceChildren();
  $("#deep-steps").hidden = false;
  try {
    if (!current.reverse) for (const k of DEEP_ENGINES) step(k, "en attente…");
    const r = await gatherReverse((k, t, cls) => step(k, t, cls || (/^échec/.test(t) ? "ko" : /trouvée/.test(t) ? "ok" : "run")));
    if (r.empty) throw new Error("aucun moteur n'a renvoyé de résultat (image trop petite, trop générique, ou vérifications non réglées)");
    // une seule demande à l'IA : contexte, question et personnalités publiques suggérées (rien d'autre n'est affiché)
    step("ai", "recherche des personnalités publiques citées…");
    const blob = await (await fetch(r.searched)).blob();
    const leads = JSON.parse(await newAnalyst().send([
      { role: "system", content: SYSTEM_LEADS },
      { role: "user", content: reverseBlock(r), image: await imageForAi(blob) },
    ], LEADS_SCHEMA));
    step("ai", "terminé", "ok");
    out.replaceChildren();
    showLeads(leads, r.sources);
    out.hidden = false;
    out.scrollIntoView({ behavior: "smooth", block: "nearest" });
  } catch (e) {
    out.hidden = false;
    out.innerHTML = `<span class="error" style="display:block">Recherche approfondie impossible : ${esc(e.message)}</span>`;
  } finally {
    btn.disabled = false;
  }
};

// Questions proposées pour un portrait : écrites ici, pas par l'IA, pour qu'aucun nom suggéré par les moteurs n'y passe.
const PORTRAIT_QUESTIONS = [
  "Quel est son parcours professionnel ?",
  "Quelles fonctions publiques a-t-elle occupées, et quand ?",
  "Pour quels employeurs ou organisations a-t-elle travaillé ?",
  "D'où vient cette photo : site officiel, presse, profil professionnel ?",
];

/**
 * Propositions pour « Enquêter sur un nom » : personnalités publiques nommées par les sources, contextes et questions.
 * Rien n'est rempli d'office : chaque proposition se clique. Le nom n'est jamais déduit d'un visage.
 */
function showLeads(leads, sources) {
  
  // Portrait : les noms que les moteurs proposent pour un visage viennent de la ressemblance (reconnaissance
  // faciale). Ils ne passent ni par la liste, ni par les contextes, ni par les questions.
 
  const clean = (a, n) => [...new Set((a || []).map((x) => String(x).trim()).filter(Boolean))].slice(0, n);
  const contexts = clean(leads.contexts, 3), questions = clean(leads.questions, 4);
  const people = (leads.people || [])
    .map((p) => ({ ...p, name: String(p.name || "").trim(), ids: (p.source_ids || []).filter((i) => sources[i - 1]) }))
    .filter((p) => p.name && p.ids.length);
  const chips = (kind, list) => list.map((t, k) => `<button type="button" class="chip-prop" data-${kind}="${k}" title="Cliquer pour l'utiliser">${esc(t)}</button>`).join("");

  const box = document.createElement("div");
  box.className = "leads only";
  box.innerHTML = `<div class="lh">Personnalités publiques suggérées</div>` + (people.length
    ? people.map((p, k) => `<div class="lead"><div><b>${esc(p.name)}</b>${p.role ? ` <span class="muted">· ${esc(p.role)}</span>` : ""}
        <div class="muted">source${p.ids.length > 1 ? "s" : ""} : ${p.ids.map((i) => `<a href="${esc(sources[i - 1].url)}" target="_blank" rel="noopener">[${i}] ${esc(host(sources[i - 1].url))}</a>`).join(" ")}</div></div>
        <button data-k="${k}" title="Vérifie d'abord la source : c'est bien la même personne ?">Utiliser ce nom</button></div>`).join("")
    : `<div class="muted">${leads.portrait
      ? "Aucune : c'est un portrait. Les noms que les moteurs proposent pour un visage ne viennent que de la ressemblance, l'outil ne les reprend pas."
      : "Aucune : les sources ne nomment aucune personnalité publique (les particuliers ne sont jamais proposés)."}</div>`)
    + (contexts.length ? `<div class="lh">Contextes proposés</div><div class="props">${chips("c", contexts)}</div>` : "")
    + (questions.length ? `<div class="lh">Questions proposées</div><div class="props">${chips("q", questions)}</div>` : "")
    + `<div class="muted filled">Clique une proposition pour la mettre dans « Enquêter sur un nom ».</div>`;

  const goInquiry = () => $("#inquiry").scrollIntoView({ behavior: "smooth", block: "start" });
  box.onclick = (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.k != null) {
      const p = people[Number(b.dataset.k)];
      $("#inq-name").value = p.name;
      if (p.role && !$("#inq-context").value.trim()) $("#inq-context").value = p.role;
      goInquiry();
      $("#inq-go").focus({ preventScroll: true });
      return;
    } else if (b.dataset.c != null) {
      $("#inq-context").value = contexts[Number(b.dataset.c)];
    } else if (b.dataset.q != null) {
      $("#inq-q").value = questions[Number(b.dataset.q)];
    } else return;
    box.querySelectorAll(`.chip-prop[data-${b.dataset.c != null ? "c" : "q"}]`).forEach((x) => x.classList.toggle("on", x === b));
  };
  $("#deep-result").append(box);
}

// ---------------------------------------------------------------- enquête sur un nom (saisi par l'utilisateur)
// Le nom vient TOUJOURS de l'utilisateur : rien n'est déduit d'un visage. 2 tours de recherche (profondeur 1)
// avec le pipeline du mode OSINT, requêtes orientées par la question, puis réponse sourcée de l'IA.
let inqStop = false, inqSkip = false;
const inqLog = (msg, cls = "") => {
  const d = document.createElement("div");
  if (cls) d.className = cls;
  d.textContent = msg;
  const box = $("#inq-log");
  const stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 20;
  box.append(d);
  if (stick) box.scrollTop = box.scrollHeight;
};
const inqStatus = (t) => { $("#inq-status").textContent = t; };
function inqBlocked(info) {
  const b = $("#inq-banner");
  if (!info) { b.hidden = true; return; }
  inqSkip = false;
  b.hidden = false;
  b.innerHTML = `<b>${esc(info.engine)}</b> demande une ${info.kind === "captcha" ? "vérification anti-robot" : "page de consentement"} :
    règle-la toi-même dans la fenêtre de recherche qui vient de s'ouvrir, l'enquête reprend toute seule.<br><button id="inq-skip">Passer à un autre moteur</button>`;
  $("#inq-skip").onclick = () => { inqSkip = true; };
}

const STATUS_FR = { confirmed: "confirmé", single_source: "source unique", contradicted: "contradictoire", unverified: "non vérifié" };
function factsForAnswer(run) {
  const src = (ids) => (ids || []).filter((i) => run.cites[i]).map((i) => `[${i}]`).join("");
  const facts = run.facts.map((f) => `- ${f.relation} : ${f.entity}${f.role ? ` (${f.role})` : ""}${f.period ? `, ${f.period}` : ""} — ${STATUS_FR[f.status] || f.status || "source unique"} ${src(f.source_ids)}${f.note ? ` — note : ${f.note}` : ""}`);
  const people = run.people.map((p) => `- ${p.relation} : ${p.name}${p.role ? ` (${p.role})` : ""}${p.via ? `, via ${p.via}` : ""} ${src(p.source_ids)}`);
  const used = new Set([...run.facts, ...run.people].flatMap((x) => x.source_ids || []));
  const cites = [...used].filter((i) => run.cites[i]).sort((a, b) => a - b).map((i) => `[${i}] ${run.cites[i].title || ""} — ${run.cites[i].url}`);
  return [`PERSONNE : ${run.name}`, `CONTEXTE : ${run.context || "(aucun)"}`, `PROFIL : ${run.targetBio || run.profile || "(inconnu)"}`,
    run.contradictions?.length ? `INCOHÉRENCES : ${run.contradictions.join(" | ")}` : "",
    "", "FAITS :", ...(facts.length ? facts : ["(aucun)"]), "", "PERSONNES LIÉES :", ...(people.length ? people : ["(aucune)"]),
    "", "SOURCES :", ...(cites.length ? cites : ["(aucune)"])].filter((l) => l !== null).join("\n");
}

$("#inq-stop").onclick = () => { inqStop = true; inqStatus("arrêt demandé : fin de l'étape en cours…"); };
$("#inq-form").onsubmit = async (ev) => {
  ev.preventDefault();
  const name = $("#inq-name").value.trim(), question = $("#inq-q").value.trim();
  if (!name || !question) return;
  await loadSettings();
  const llm = settings.llm || "openai";
  if (llm === "openai" && !settings.openaiKey) {
    $("#inq-result").hidden = false;
    $("#inq-result").innerHTML = `Configure d'abord l'IA (clé OpenAI) dans le <a href="#" id="inq-settings">mode OSINT</a>, cadre IA.`;
    $("#inq-settings").onclick = (e) => { e.preventDefault(); openOsint(); };
    return;
  }
  const o = {
    // réglages du mode OSINT, avec des valeurs par défaut si le formulaire n'a jamais été enregistré
    engine: "google", delay: 4, fallback: true, queries: 6, firstQueries: 8, minConf: 0.5, fetch: 5, peopleBios: 4,
    lang: "fr", numCtx: 6144, plan: true, pivots: true, synth: true, memory: true, refresh: false, showWindow: false,
    ...settings, llm, name, context: $("#inq-context").value.trim(), question,
    depth: 1, // 2 tours : recherche initiale + 1 tour d'expansion récursive
  };
  inqStop = false;
  $("#inq-go").disabled = true;
  $("#inq-stop").hidden = false;
  $("#inq-result").hidden = true;
  $("#inq-log").replaceChildren();
  $("#inq-log-box").hidden = false;
  inqLog(`Enquête : ${name} — question : ${question}`, "h");
  try {
    const run = await runInvestigation(o, {
      log: inqLog, status: inqStatus, stopped: () => inqStop, skipRequested: () => inqSkip, blocked: inqBlocked,
    });
    // enregistrée dans l'historique du mode OSINT (graphe, exports)
    const { runs = [] } = await chrome.storage.local.get("runs");
    runs.unshift({ id: run.id, name: run.name, date: run.date, facts: run.facts.length, people: run.people.length });
    await chrome.storage.local.set({ runs, ["run:" + run.id]: run });

    inqStatus("réponse de l'IA…");
    const ai = newAnalyst();
    const answer = await ai.chat(SYSTEM_ANSWER, [{ role: "user", content: `QUESTION : ${question}\n\n${factsForAnswer(run)}` }]);
    const linked = mdLite(answer || "(réponse vide)").replace(/\[(\d+)\]/g, (m, n) => {
      const c = run.cites[n];
      return c ? `<sup><a href="${esc(c.url)}" target="_blank" rel="noopener" title="${esc(c.title || c.url)}">${n}</a></sup>` : m;
    });
    const used = [...new Set([...run.facts, ...run.people].flatMap((x) => x.source_ids || []))].filter((i) => run.cites[i]).sort((a, b) => a - b);
    $("#inq-result").innerHTML = linked
      + `<details><summary>Sources (${used.length})</summary>${used.map((i) =>
        `<a class="src" href="${esc(run.cites[i].url)}" target="_blank" rel="noopener"><span class="sn">${i}</span><span class="st">${esc(run.cites[i].title || run.cites[i].url)}</span> <span class="sh">${esc(host(run.cites[i].url))}</span></a>`).join("")}</details>`
      + `<div class="row"><button id="inq-graph" class="ghost">Voir le graphe dans le mode OSINT ↗</button></div>`;
    $("#inq-result").hidden = false;
    $("#inq-graph").onclick = async () => {
      const url = chrome.runtime.getURL(`app.html#run=${encodeURIComponent(run.id)}`);
      const [tab] = await chrome.tabs.query({ url: chrome.runtime.getURL("app.html") + "*" });
      if (tab) { await chrome.tabs.update(tab.id, { url, active: true }); await chrome.windows.update(tab.windowId, { focused: true }); }
      else await chrome.tabs.create({ url });
    };
    inqStatus(`${run.facts.length} faits · ${run.people.length} personnes · ${Object.keys(run.cites).length} sources`);
  } catch (e) {
    inqLog(`Erreur : ${e.message}`, "err");
    inqStatus("");
    $("#inq-result").hidden = false;
    $("#inq-result").innerHTML = `<span class="error" style="display:block">Enquête impossible : ${esc(e.message)}</span>`;
  } finally {
    inqBlocked(null);
    $("#inq-go").disabled = false;
    $("#inq-stop").hidden = true;
  }
};
