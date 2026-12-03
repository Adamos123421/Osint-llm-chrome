// Page d'enquête : formulaire, journal, graphe, historique, exports.
import { buildGraph, buildReport, renderGraph } from "./graph.js";
import { runInvestigation } from "./pipeline.js";
import { download, esc, slug } from "./util.js";

const $ = (s) => document.querySelector(s);
const form = $("#form");
const NUM = ["depth", "queries", "delay", "firstQueries", "minConf", "fetch", "peopleBios", "numCtx"];
const BOOL = ["fallback", "plan", "pivots", "synth", "memory", "refresh", "showWindow"];

// ---------- réglages (enregistrés dans l'extension, sur cet ordinateur uniquement)
function readForm() {
  const o = {};
  for (const el of form.elements) {
    if (!el.name) continue;
    o[el.name] = BOOL.includes(el.name) ? el.checked : NUM.includes(el.name) ? Number(el.value) : el.value.trim();
  }
  return o;
}
async function loadSettings() {
  const { settings = {} } = await chrome.storage.local.get("settings");
  for (const [k, v] of Object.entries(settings)) {
    const el = form.elements[k];
    if (!el || k === "name" || k === "context") continue;
    if (BOOL.includes(k)) el.checked = v; else el.value = v;
  }
  toggleLlm();
}
const saveSettings = () => {
  const { name, context, ...rest } = readForm();
  return chrome.storage.local.set({ settings: rest });
};
function toggleLlm() {
  const llm = form.elements.llm.value;
  document.querySelectorAll(".only-openai").forEach((e) => { e.hidden = llm !== "openai"; });
  document.querySelectorAll(".only-ollama").forEach((e) => { e.hidden = llm !== "ollama"; });
  form.elements.model.placeholder = llm === "openai" ? "gpt-4.1-mini" : "qwen2.5:7b";
}
form.elements.llm.addEventListener("change", toggleLlm);
form.addEventListener("change", saveSettings);

// ---------- vues
function show(view) {
  document.querySelectorAll("nav button[data-view]").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === "view-" + view));
  if (view === "graph" && current && !stopGraph) drawGraph(current);
}
document.querySelectorAll("nav button[data-view]").forEach((b) => b.addEventListener("click", () => show(b.dataset.view)));

// ---------- colonne du formulaire repliable (plus de place pour le graphe)
function sideOpen(open) {
  document.body.classList.toggle("side-closed", !open);
  if (current && $("#view-graph").classList.contains("active")) drawGraph(current); // recalcule la taille du graphe
}
$("#toggle-side").addEventListener("click", () => sideOpen(document.body.classList.contains("side-closed")));

// ---------- journal
const logEl = $("#log");
function log(msg, cls = "") {
  const d = document.createElement("div");
  if (cls) d.className = cls;
  d.textContent = msg;
  const stick = logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 30;
  logEl.append(d);
  if (stick) logEl.scrollTop = logEl.scrollHeight;
}
const status = (t) => { $("#status").textContent = t; };

// ---------- vérification anti-robot : l'utilisateur la règle lui-même
let skip = false, stopped = false;
function blockedBanner(info) {
  const b = $("#banner");
  if (!info) { b.hidden = true; return; }
  skip = false;
  b.hidden = false;
  b.innerHTML = `<b>${esc(info.engine)}</b> demande une ${info.kind === "captcha" ? "vérification anti-robot" : "page de consentement"}.
    Règle-la toi-même dans la fenêtre de recherche qui vient de s'ouvrir : l'enquête reprend toute seule.
    <button id="skip">Passer à un autre moteur</button>`;
  $("#skip").onclick = () => { skip = true; };
}

// ---------- enquête
let current = null, stopGraph = null;
form.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const o = readForm();
  if (!o.name) return;
  await saveSettings();
  stopped = false;
  $("#start").disabled = true;
  $("#stop").disabled = false;
  logEl.replaceChildren();
  show("log");
  log(`Enquête : ${o.name}${o.context ? " — " + o.context : ""}`, "h");
  try {
    const run = await runInvestigation(o, {
      log, status, stopped: () => stopped, skipRequested: () => skip, blocked: blockedBanner,
    });
    await saveRun(run);
    openRun(run);
  } catch (e) {
    log(`\nErreur : ${e.message}`, "err");
  } finally {
    blockedBanner(null);
    status("");
    $("#start").disabled = false;
    $("#stop").disabled = true;
  }
});
$("#stop").addEventListener("click", () => {
  stopped = true;
  status("arrêt demandé : fin de l'étape en cours…");
});

// ---------- historique (stocké dans l'extension)
async function saveRun(run) {
  const { runs = [] } = await chrome.storage.local.get("runs");
  runs.unshift({ id: run.id, name: run.name, date: run.date, facts: run.facts.length, people: run.people.length });
  await chrome.storage.local.set({ runs, ["run:" + run.id]: run });
  renderHistory();
}
async function renderHistory() {
  const { runs = [] } = await chrome.storage.local.get("runs");
  const ul = $("#history");
  ul.replaceChildren();
  if (!runs.length) ul.innerHTML = `<li class="meta">Aucune pour l'instant.</li>`;
  for (const r of runs) {
    const li = document.createElement("li");
    li.innerHTML = `<div><div>${esc(r.name)}</div><div class="meta">${esc(new Date(r.date).toLocaleString("fr-FR"))} · ${r.facts} faits · ${r.people} personnes</div></div><button class="del" title="Supprimer cette enquête">✕</button>`;
    li.addEventListener("click", async () => {
      const got = await chrome.storage.local.get("run:" + r.id);
      if (got["run:" + r.id]) openRun(got["run:" + r.id]);
    });
    li.querySelector(".del").addEventListener("click", async (ev) => {
      ev.stopPropagation();
      if (!confirm(`Supprimer l'enquête « ${r.name} » du ${new Date(r.date).toLocaleString("fr-FR")} ? (la mémoire des requêtes est conservée)`)) return;
      const { runs: all = [] } = await chrome.storage.local.get("runs");
      await chrome.storage.local.set({ runs: all.filter((x) => x.id !== r.id) });
      await chrome.storage.local.remove("run:" + r.id);
      renderHistory();
    });
    ul.append(li);
  }
}

function drawGraph(run) {
  stopGraph?.();
  stopGraph = renderGraph({ svg: $("#net"), panel: $("#panel"), toolbar: $("#gtoolbar"), stats: $("#gstats") }, buildGraph(run), run.cites);
}
function openRun(run) {
  current = run;
  if (innerWidth < 1280) document.body.classList.add("side-closed"); // écran étroit : le graphe prend la place
  stopGraph?.();
  stopGraph = null;
  show("graph");
  const base = `${slug(run.name)}-${run.date.slice(0, 16).replace(/[-:T]/g, "")}`;
  const ex = $("#exports");
  ex.innerHTML = `<a href="#" data-x="md">rapport.md</a><a href="#" data-x="graph">graph.json</a><a href="#" data-x="res">resultats.json</a><a href="#" data-x="q">requetes.txt</a>`;
  ex.onclick = (ev) => {
    const x = ev.target.dataset.x;
    if (!x) return;
    ev.preventDefault();
    if (x === "md") download(`${base}-rapport.md`, buildReport(run), "text/markdown");
    if (x === "graph") download(`${base}-graph.json`, JSON.stringify(buildGraph(run), (k, v) => (k === "g" || k === "line" || k === "hit" || k === "label" ? undefined : v), 2), "application/json");
    if (x === "res") download(`${base}-resultats.json`, JSON.stringify(run.results, null, 2), "application/json");
    if (x === "q") download(`${base}-requetes.txt`, run.queries.join("\n"));
  };
}

loadSettings();
renderHistory();

// app.html#run=<id> : ouvre directement une enquête (lancée depuis le panneau photo)
async function openFromHash() {
  const id = decodeURIComponent((/#run=(.+)$/.exec(location.hash) || [])[1] || "");
  if (!id) return;
  const got = await chrome.storage.local.get("run:" + id);
  if (got["run:" + id]) { renderHistory(); openRun(got["run:" + id]); }
}
addEventListener("hashchange", openFromHash);
openFromHash();
