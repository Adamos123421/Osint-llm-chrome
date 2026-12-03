// Graphe (construction + rendu SVG à forces, sans bibliothèque externe), fiche latérale, rapport Markdown.
import { esc, fold } from "./util.js";

export const COLORS = {
  person_target: "#e5484d", person: "#8e6bd8", organization: "#2f80c9", school: "#f0a03c",
  publication: "#c2416a", event: "#d9b23a", place: "#3f9b7a", other: "#8a8f98",
};
const KIND_FR = {
  person_target: "cible", organization: "organisation", school: "école", person: "personne",
  place: "lieu", publication: "média / publication", event: "événement", other: "autre",
};
export const LABELS_FR = {
  worked_at: "a travaillé à", studied_at: "a étudié à", position_held: "fonction", founded: "a fondé",
  member_of: "membre de", board_member: "administrateur", associated_with: "lié à", published_in: "publié dans",
  quoted_in: "cité dans", award: "distinction", located_in: "basé à", other: "autre",
  colleague: "collègue", manager: "supérieur·e", subordinate: "subordonné·e",
  supervisor_or_teacher: "encadrant·e / prof", student_or_mentee: "étudiant·e / mentoré·e",
  co_author: "co-auteur·e", co_founder: "co-fondateur·rice", classmate: "camarade de promo",
  same_organization: "même organisation", interviewed_or_quoted_with: "cité·e avec",
  public_family: "famille (publique)", via: "via",
};
const PUB_FR = {
  article: "article", op_ed: "tribune", report: "rapport", book: "livre", study: "étude",
  interview: "interview", talk: "intervention", other: "autre",
};
export const STATUS = { // statut de recoupement -> [libellé, couleur, pointillé]
  confirmed: ["confirmé", "#1f9d74", false],
  single_source: ["source unique", "#9aa0a6", true],
  contradicted: ["contradictoire", "#e5484d", false],
  unverified: ["non vérifié", "#c7cbd1", true],
};
const RANK = { contradicted: 3, confirmed: 2, single_source: 1, unverified: 0 };
const key = (s) => String(s).toLowerCase().split(/\s+/).filter(Boolean).join(" ");
const initials = (s) => String(s).split(/[\s-]+/).filter((w) => /^[A-Za-zÀ-ÿ]/.test(w)).slice(0, 2).map((w) => w[0].toUpperCase()).join("");

// ---------------------------------------------------------------- construction
export function buildGraph(run) {
  const nodes = new Map([["__target__", {
    id: "__target__", name: run.name, kind: "person_target", bio: run.targetBio || run.profile || "",
    contradictions: run.contradictions || [],
  }]]);
  const edges = new Map();
  const sources = Object.fromEntries(Object.entries(run.cites).map(([i, c]) => [i, c.url]));
  const edge = (from, to, relation) => {
    const k = `${from}\u0000${to}\u0000${relation}`;
    if (!edges.has(k)) edges.set(k, { from, to, relation, roles: new Set(), periods: new Set(), ids: new Set(), notes: new Set(), domains: new Set(), confidence: 0, status: "single_source" });
    return edges.get(k);
  };
  const absorb = (e, x) => {
    x.source_ids.filter((i) => sources[i]).forEach((i) => e.ids.add(i));
    e.confidence = Math.max(e.confidence, Number(x.confidence || 0));
    (x.domains || []).forEach((d) => e.domains.add(d));
    const st = x.status || "single_source";
    if ((RANK[st] ?? 0) > (RANK[e.status] ?? 0)) e.status = st;
    if (x.note) e.notes.add(x.note);
  };
  for (const f of run.facts) {
    const k = key(f.entity);
    if (!k || k === key(run.name)) continue;
    if (!nodes.has(k)) nodes.set(k, { id: k, name: f.entity, kind: f.entity_kind in COLORS ? f.entity_kind : "other", bio: "" });
    const e = edge("__target__", k, f.relation);
    if (f.role) e.roles.add(f.role);
    if (f.period) e.periods.add(f.period);
    absorb(e, f);
  }
  for (const p of run.people) {
    const pk = "person:" + key(p.name);
    if (!nodes.has(pk)) nodes.set(pk, { id: pk, name: p.name, role: p.role || "", kind: "person", bio: p.bio || "", pubs: p.publications || [], bioIds: p.bio_ids || [] });
    const e = edge("__target__", pk, p.relation);
    if (p.via) e.roles.add("via " + p.via);
    absorb(e, p);
    if (p.via) { // relie la personne à l'organisation commune (créée si besoin)
      const vk = key(p.via);
      if (!nodes.has(vk)) nodes.set(vk, { id: vk, name: p.via, kind: "organization", bio: "" });
      absorb(edge(pk, vk, "via"), p);
    }
  }
  return {
    nodes: [...nodes.values()],
    edges: [...edges.values()].map((e, i) => ({
      ...e, id: "e" + i, roles: [...e.roles], periods: [...e.periods], ids: [...e.ids].map(Number).sort((a, b) => a - b),
      notes: [...e.notes], domains: [...e.domains].sort(),
    })),
  };
}

// ---------------------------------------------------------------- rendu
const SVGNS = "http://www.w3.org/2000/svg";
const el = (tag, attrs = {}, parent) => {
  const n = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (parent) parent.append(n);
  return n;
};
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/**
 * Dessine le graphe. ui = {svg, panel, toolbar, stats}. Renvoie une fonction d'arrêt.
 */
export function renderGraph(ui, graph, cites) {
  const { svg, panel, toolbar, stats } = ui;
  svg.replaceChildren();
  const W = svg.clientWidth || 900, H = svg.clientHeight || 700;

  // --- marqueurs de flèche, un par statut
  const defs = el("defs", {}, svg);
  for (const [k, [, col]] of Object.entries(STATUS)) {
    const m = el("marker", { id: "arr-" + k, viewBox: "0 0 10 10", refX: 8, refY: 5, markerWidth: 6, markerHeight: 6, orient: "auto-start-reverse" }, defs);
    el("path", { d: "M0,1 L9,5 L0,9 z", fill: col }, m);
  }
  const vp = el("g", {}, svg);
  const gE = el("g", { class: "edges" }, vp), gN = el("g", { class: "nodes" }, vp);

  // --- données : degré, taille, voisins
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const edges = graph.edges.filter((e) => byId.has(e.from) && byId.has(e.to));
  const nbrs = new Map(graph.nodes.map((n) => [n.id, new Set([n.id])]));
  for (const e of edges) { nbrs.get(e.from).add(e.to); nbrs.get(e.to).add(e.from); }
  for (const n of graph.nodes) {
    const deg = nbrs.get(n.id).size - 1;
    const base = n.kind === "person_target" ? 30 : n.kind === "person" ? 17 : 12;
    n.r = base + (n.kind === "person_target" ? 0 : Math.min(8, 2.5 * Math.sqrt(Math.max(0, deg - 1))));
    n.ids = new Set(edges.filter((e) => e.from === n.id || e.to === n.id).flatMap((e) => e.ids));
  }
  // position de départ : la cible au centre, le reste en cercle groupé par type
  const order = ["person", "organization", "school", "publication", "event", "place", "other"];
  const others = graph.nodes.filter((n) => n.id !== "__target__")
    .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  others.forEach((n, i) => {
    const a = (i / Math.max(1, others.length)) * 2 * Math.PI;
    const r = 200 + (i % 3) * 40;
    Object.assign(n, { x: W / 2 + r * Math.cos(a), y: H / 2 + r * Math.sin(a), vx: 0, vy: 0, fixed: false });
  });
  Object.assign(byId.get("__target__"), { x: W / 2, y: H / 2, vx: 0, vy: 0, fixed: true });

  // liens multiples entre deux mêmes bulles : courbes décalées
  const pairs = new Map();
  for (const e of edges) {
    const k = [e.from, e.to].sort().join("\u0000");
    if (!pairs.has(k)) pairs.set(k, []);
    pairs.get(k).push(e);
  }
  for (const list of pairs.values()) list.forEach((e, i) => { e.curve = (i - (list.length - 1) / 2) * 34; });

  let drag = null; // {node} | {edge} | {pan}
  let selected = null;
  const hiddenKinds = new Set();

  // --- éléments SVG
  for (const e of edges) {
    const [, col, dash] = STATUS[e.status] || STATUS.single_source;
    e.g = el("g", { class: "edge" }, gE);
    e.path = el("path", {
      class: "line", stroke: col, "stroke-width": (1.2 + 2.6 * e.confidence).toFixed(1), fill: "none",
      "marker-end": `url(#arr-${e.status in STATUS ? e.status : "single_source"})`, ...(dash ? { "stroke-dasharray": "5 4" } : {}),
    }, e.g);
    e.hit = el("path", { class: "hit", fill: "none" }, e.g);
    e.lbl = el("text", { class: "elabel", "text-anchor": "middle" }, e.g);
    e.lbl.textContent = LABELS_FR[e.relation] || e.relation;
    e.hit.addEventListener("pointerdown", (ev) => {
      ev.stopPropagation();
      drag = { edge: e, start: { x: ev.clientX, y: ev.clientY }, moved: false };
      svg.setPointerCapture(ev.pointerId);
    });
    e.hit.addEventListener("pointerenter", () => focus(null, e, true));
    e.hit.addEventListener("pointerleave", () => focus(selected));
  }
  for (const n of graph.nodes) {
    const col = COLORS[n.kind] || COLORS.other;
    n.g = el("g", { class: "node k-" + n.kind }, gN);
    el("title", {}, n.g).textContent = n.name + (n.role ? ` (${n.role})` : "");
    if (n.kind === "person_target") el("circle", { class: "halo", r: n.r + 9, fill: col }, n.g);
    el("circle", { class: "dot", r: n.r, fill: col }, n.g);
    if (/person/.test(n.kind)) {
      const t = el("text", { class: "ini", "text-anchor": "middle", dy: "0.35em", "font-size": Math.round(n.r * 0.75) }, n.g);
      t.textContent = initials(n.name);
    }
    if (n.bio && /person/.test(n.kind)) el("circle", { class: "biomark", r: 4, cx: n.r * 0.72, cy: -n.r * 0.72 }, n.g);
    const t = el("text", { class: "name", "text-anchor": "middle", y: n.r + 15 }, n.g);
    t.textContent = clip(n.name, 34);
    if (n.role) {
      const r = el("tspan", { class: "role", x: 0, dy: 13 }, t);
      r.textContent = clip(n.role, 36);
    }
    n.g.addEventListener("pointerdown", (ev) => {
      ev.stopPropagation();
      drag = { node: n, start: { x: ev.clientX, y: ev.clientY }, moved: false };
      svg.setPointerCapture(ev.pointerId);
    });
    n.g.addEventListener("pointerenter", () => { if (!drag) focus(n.id, null, true); });
    n.g.addEventListener("pointerleave", () => { if (!drag) focus(selected); });
  }

  // --- simulation de forces (avec anti-chevauchement)
  let alpha = 1, raf = 0, userMoved = false, fitted = false;
  const L = 170;
  function step() {
    const ns = graph.nodes;
    for (let i = 0; i < ns.length; i++) {
      for (let j = i + 1; j < ns.length; j++) {
        const a = ns[i], b = ns[j];
        let dx = b.x - a.x, dy = b.y - a.y;
        const d2 = Math.max(dx * dx + dy * dy, 25), d = Math.sqrt(d2);
        dx /= d; dy /= d;
        let f = (3400 * alpha) / d2;
        const min = a.r + b.r + 26; // place pour les noms
        if (d < min) f += (min - d) * 0.25;
        a.vx -= dx * f; a.vy -= dy * f; b.vx += dx * f; b.vy += dy * f;
      }
    }
    for (const e of edges) {
      const a = byId.get(e.from), b = byId.get(e.to);
      const dx = b.x - a.x, dy = b.y - a.y, d = Math.max(Math.hypot(dx, dy), 1);
      const len = L + (a.r + b.r) * 0.8;
      const k = ((d - len) * 0.035 * alpha) / d;
      a.vx += dx * k; a.vy += dy * k; b.vx -= dx * k; b.vy -= dy * k;
    }
    for (const n of ns) {
      if (n.fixed) { n.vx = n.vy = 0; continue; }
      n.vx += (W / 2 - n.x) * 0.0035 * alpha;
      n.vy += (H / 2 - n.y) * 0.0035 * alpha;
      n.vx *= 0.58; n.vy *= 0.58;
      n.x += Math.max(-25, Math.min(25, n.vx));
      n.y += Math.max(-25, Math.min(25, n.vy));
    }
    alpha *= 0.982;
  }
  function tick() {
    step();
    draw();
    if (!fitted && alpha < 0.08 && !userMoved) { fitted = true; fit(true); }
    raf = alpha > 0.015 ? requestAnimationFrame(tick) : 0;
  }
  function reheat(a = 0.25) {
    alpha = Math.max(alpha, a);
    if (!raf) raf = requestAnimationFrame(tick);
  }
  const geom = (e) => {
    const a = byId.get(e.from), b = byId.get(e.to);
    const dx = b.x - a.x, dy = b.y - a.y, d = Math.max(Math.hypot(dx, dy), 1);
    const nx = -dy / d, ny = dx / d;
    const cx = (a.x + b.x) / 2 + nx * e.curve, cy = (a.y + b.y) / 2 + ny * e.curve;
    // extrémités raccourcies au bord des bulles, dans la direction du point de contrôle
    const sa = Math.max(Math.hypot(cx - a.x, cy - a.y), 1), sb = Math.max(Math.hypot(cx - b.x, cy - b.y), 1);
    const x1 = a.x + ((cx - a.x) / sa) * (a.r + 2), y1 = a.y + ((cy - a.y) / sa) * (a.r + 2);
    const x2 = b.x + ((cx - b.x) / sb) * (b.r + 5), y2 = b.y + ((cy - b.y) / sb) * (b.r + 5);
    return { d: `M${x1.toFixed(1)},${y1.toFixed(1)} Q${cx.toFixed(1)},${cy.toFixed(1)} ${x2.toFixed(1)},${y2.toFixed(1)}`,
      lx: (x1 + 2 * cx + x2) / 4, ly: (y1 + 2 * cy + y2) / 4 };
  };
  function draw() {
    for (const e of edges) {
      const g = geom(e);
      e.path.setAttribute("d", g.d);
      e.hit.setAttribute("d", g.d);
      e.lbl.setAttribute("x", g.lx.toFixed(1));
      e.lbl.setAttribute("y", (g.ly - 4).toFixed(1));
    }
    for (const n of graph.nodes) n.g.setAttribute("transform", `translate(${n.x.toFixed(1)},${n.y.toFixed(1)})`);
  }

  // --- vue : zoom, déplacement, ajustement
  let view = { x: 0, y: 0, k: 1 }, anim = 0;
  const apply = () => vp.setAttribute("transform", `translate(${view.x},${view.y}) scale(${view.k})`);
  const toGraph = (ev) => {
    const r = svg.getBoundingClientRect();
    return { x: (ev.clientX - r.left - view.x) / view.k, y: (ev.clientY - r.top - view.y) / view.k };
  };
  function animateTo(target) {
    cancelAnimationFrame(anim);
    const from = { ...view }, t0 = performance.now();
    const ease = (t) => 1 - Math.pow(1 - t, 3);
    const stepV = (now) => {
      const t = Math.min(1, (now - t0) / 350), e = ease(t);
      view = { x: from.x + (target.x - from.x) * e, y: from.y + (target.y - from.y) * e, k: from.k + (target.k - from.k) * e };
      apply();
      if (t < 1) anim = requestAnimationFrame(stepV);
    };
    anim = requestAnimationFrame(stepV);
  }
  function fit(smooth = true) {
    const vis = graph.nodes.filter((n) => !n.hidden);
    if (!vis.length) return;
    const w = svg.clientWidth || W, h = svg.clientHeight || H;
    const x0 = Math.min(...vis.map((n) => n.x - n.r - 60)), x1 = Math.max(...vis.map((n) => n.x + n.r + 60));
    const y0 = Math.min(...vis.map((n) => n.y - n.r - 20)), y1 = Math.max(...vis.map((n) => n.y + n.r + 40));
    const k = Math.min(1.6, Math.max(0.25, Math.min((w - 40) / (x1 - x0), (h - 90) / (y1 - y0))));
    const target = { k, x: w / 2 - ((x0 + x1) / 2) * k, y: (h + 40) / 2 - ((y0 + y1) / 2) * k };
    if (smooth) animateTo(target); else { view = target; apply(); }
  }
  function centerOn(n) {
    const w = svg.clientWidth || W, h = svg.clientHeight || H;
    const k = Math.max(view.k, 1);
    animateTo({ k, x: w / 2 - n.x * k, y: h / 2 - n.y * k });
  }
  svg.onwheel = (ev) => {
    ev.preventDefault();
    userMoved = true;
    const r = svg.getBoundingClientRect(), mx = ev.clientX - r.left, my = ev.clientY - r.top;
    const k = Math.min(4, Math.max(0.2, view.k * Math.exp(-ev.deltaY * 0.0015)));
    view = { x: mx - ((mx - view.x) * k) / view.k, y: my - ((my - view.y) * k) / view.k, k };
    apply();
  };
  svg.onpointerdown = (ev) => {
    drag = { pan: true, start: { x: ev.clientX, y: ev.clientY }, view: { ...view }, moved: false };
    svg.setPointerCapture(ev.pointerId);
    svg.classList.add("panning");
  };
  svg.onpointermove = (ev) => {
    if (!drag) return;
    if (Math.hypot(ev.clientX - drag.start.x, ev.clientY - drag.start.y) > 3) drag.moved = true;
    if (!drag.moved) return;
    userMoved = true;
    if (drag.pan) {
      view = { ...drag.view, x: drag.view.x + ev.clientX - drag.start.x, y: drag.view.y + ev.clientY - drag.start.y };
      apply();
    } else if (drag.node) {
      Object.assign(drag.node, toGraph(ev), { fixed: true });
      reheat(0.15);
      draw();
    }
  };
  let lastClick = { id: null, t: 0 };
  svg.onpointerup = () => {
    svg.classList.remove("panning");
    if (drag && !drag.moved) {
      if (drag.node) {
        const n = drag.node, now = performance.now();
        // double-clic sur une bulle déplacée à la main : elle redevient libre
        if (lastClick.id === n.id && now - lastClick.t < 350 && n.id !== "__target__") { n.fixed = false; reheat(0.2); }
        lastClick = { id: n.id, t: now };
        showNode(n.id);
      } else if (drag.edge) showEdge(drag.edge);
      else if (drag.pan) { selected = null; focus(null); }
    }
    drag = null;
  };

  // --- mise en valeur : une bulle et ses voisins, le reste estompé
  // labels : libellés des liens mis en valeur (survol, ou bulle choisie autre que la cible, sinon trop chargé)
  function focus(id, edgeOnly, labels = !!id && id !== "__target__") {
    const keep = edgeOnly ? new Set([edgeOnly.from, edgeOnly.to]) : id ? nbrs.get(id) : null;
    for (const n of graph.nodes) {
      n.g.classList.toggle("dim", !!keep && !keep.has(n.id));
      n.g.classList.toggle("sel", n.id === selected);
    }
    for (const e of edges) {
      const on = edgeOnly ? e === edgeOnly : id ? e.from === id || e.to === id : false;
      e.g.classList.toggle("dim", !!keep && !on);
      e.g.classList.toggle("hl", on);
      e.g.classList.toggle("lbl", on && labels);
    }
  }
  function applyFilters() {
    for (const n of graph.nodes) {
      n.hidden = n.id !== "__target__" && hiddenKinds.has(n.kind);
      n.g.style.display = n.hidden ? "none" : "";
    }
    for (const e of edges) e.g.style.display = byId.get(e.from).hidden || byId.get(e.to).hidden ? "none" : "";
  }

  // --- barre d'outils : recherche, filtres par type, ajuster, libellés
  const counts = {};
  for (const n of graph.nodes) if (n.id !== "__target__") counts[n.kind] = (counts[n.kind] || 0) + 1;
  toolbar.innerHTML = `
    <input class="gsearch" type="search" placeholder="Chercher une bulle…">
    <div class="chips">${Object.keys(COLORS).filter((k) => counts[k]).map((k) =>
      `<button class="chip" data-kind="${k}" title="Masquer / afficher"><i style="background:${COLORS[k]}"></i>${esc(KIND_FR[k])} <span>${counts[k]}</span></button>`).join("")}</div>
    <div class="tools">
      <button data-act="labels" title="Afficher tous les libellés des liens">Libellés</button>
      <button data-act="fit" title="Tout afficher">Ajuster</button>
      <button data-act="in" title="Zoomer">+</button><button data-act="out" title="Dézoomer">−</button>
    </div>
    <div class="status-legend">${Object.values(STATUS).map(([l, c, d]) =>
      `<span><b style="border-top:2.5px ${d ? "dashed" : "solid"} ${c}"></b>${esc(l)}</span>`).join("")}</div>`;
  toolbar.onclick = (ev) => {
    const chip = ev.target.closest(".chip");
    if (chip) {
      const k = chip.dataset.kind;
      hiddenKinds.has(k) ? hiddenKinds.delete(k) : hiddenKinds.add(k);
      chip.classList.toggle("off", hiddenKinds.has(k));
      applyFilters();
      return;
    }
    const act = ev.target.closest("[data-act]")?.dataset.act;
    const w = svg.clientWidth || W, h = svg.clientHeight || H;
    const zoom = (f) => { const k = Math.min(4, Math.max(0.2, view.k * f)); animateTo({ k, x: w / 2 - ((w / 2 - view.x) * k) / view.k, y: h / 2 - ((h / 2 - view.y) * k) / view.k }); };
    if (act === "fit") fit();
    if (act === "in") zoom(1.3);
    if (act === "out") zoom(1 / 1.3);
    if (act === "labels") { svg.classList.toggle("show-labels"); ev.target.classList.toggle("on"); }
  };
  const search = toolbar.querySelector(".gsearch");
  const matches = () => {
    const q = fold(search.value.trim());
    return q ? graph.nodes.filter((n) => !n.hidden && fold(n.name + " " + (n.role || "")).includes(q)) : [];
  };
  search.oninput = () => {
    const m = new Set(matches());
    for (const n of graph.nodes) n.g.classList.toggle("match", m.has(n));
  };
  search.onkeydown = (ev) => {
    if (ev.key !== "Enter") return;
    const [n] = matches();
    if (n) { showNode(n.id); centerOn(n); }
  };

  // --- chiffres clés
  if (stats) {
    const people = graph.nodes.filter((n) => n.kind === "person").length;
    const srcs = new Set(edges.flatMap((e) => e.ids)).size;
    const conf = edges.filter((e) => e.status === "confirmed").length;
    const contra = edges.filter((e) => e.status === "contradicted").length;
    stats.innerHTML = [[graph.nodes.length - 1 - people, "entités"], [people, "personnes"], [edges.length, "liens"],
      [conf, "confirmés"], [contra, "contradictoires"], [srcs, "sources"]]
      .map(([v, l]) => `<div><b>${v}</b><span>${l}</span></div>`).join("");
  }

  // --- fiche latérale
  const safeUrl = (u) => (/^https?:\/\//i.test(u) ? u : "#");
  const host = (u) => String(u).replace(/^https?:\/\/(www\.)?/, "").split("/")[0];
  const cite = (t) => esc(t).replace(/\[(\d+(?:\s*,\s*\d+)*)\]/g, (m, list) => "<sup>" + list.split(/\s*,\s*/).map((i) => cites[i]
    ? `<a target="_blank" rel="noopener" title="${esc(cites[i].title)}" href="${esc(safeUrl(cites[i].url))}">${i}</a>` : i).join(",") + "</sup>");
  const srcList = (list) => list.filter((i) => cites[i]).map((i) =>
    `<a class="srcrow" target="_blank" rel="noopener" href="${esc(safeUrl(cites[i].url))}"><span class="sid">${i}</span><span class="st">${esc(cites[i].title || cites[i].url)}</span><span class="sh">${esc(host(cites[i].url))}</span></a>`).join("");
  const linkCard = (e, other) => {
    const [st, col] = STATUS[e.status] || STATUS.single_source;
    const oc = COLORS[other.kind] || COLORS.other;
    let h = `<div class="link" style="--st:${col}">
      <div class="lh"><span class="rel">${esc(LABELS_FR[e.relation] || e.relation)}</span><span class="badge" style="background:${col}">${esc(st)}</span></div>
      <div class="go" data-id="${esc(other.id)}"><i style="background:${oc}"></i>${esc(other.name)}</div>`;
    if (e.roles.length) h += `<div class="meta">${esc(e.roles.join(" · "))}</div>`;
    if (e.periods.length) h += `<div class="meta">Période : ${esc(e.periods.join(" · "))}</div>`;
    e.notes.forEach((n) => { h += `<div class="note">${cite(n)}</div>`; });
    h += `<div class="doms">${e.domains.map((d) => `<span>${esc(d)}</span>`).join("")}<em>confiance ${Math.round(e.confidence * 100)} %</em></div>`;
    if (e.ids.length) h += `<details><summary>${e.ids.length} source(s)</summary>${srcList(e.ids)}</details>`;
    return h + "</div>";
  };
  function header(n) {
    const col = COLORS[n.kind] || COLORS.other;
    const linked = edges.filter((e) => e.from === n.id || e.to === n.id);
    const conf = linked.filter((e) => e.status === "confirmed").length;
    return `<div class="ph">
        <div class="avatar" style="background:${col}">${esc(/person/.test(n.kind) ? initials(n.name) : (KIND_FR[n.kind] || "?")[0].toUpperCase())}</div>
        <div><span class="pill" style="--c:${col}">${esc(KIND_FR[n.kind] || n.kind)}</span><h2>${esc(n.name)}</h2>${n.role ? `<div class="sub">${esc(n.role)}</div>` : ""}</div>
      </div>
      <div class="kpis"><div><b>${linked.length}</b><span>liens</span></div><div><b>${n.ids.size}</b><span>sources</span></div><div><b>${conf}</b><span>confirmés</span></div></div>`;
  }
  function showNode(id) {
    const n = byId.get(id);
    selected = id;
    focus(id);
    let h = header(n);
    if (n.contradictions?.length) h += `<div class="warnbox"><b>Incohérences entre sources</b><ul>${n.contradictions.map((c) => `<li>${cite(c)}</li>`).join("")}</ul></div>`;
    if (n.bio) h += `<h3>Biographie</h3><div class="bio">${cite(n.bio)}</div>`;
    else if (/person/.test(n.kind)) h += `<h3>Biographie</h3><p class="empty">Pas de biographie : sources insuffisantes.</p>`;
    if (n.bioIds?.length) h += `<details><summary>Sources de la biographie (${n.bioIds.length})</summary>${srcList(n.bioIds)}</details>`;
    if (n.pubs?.length) {
      h += `<h3>Bibliographie · ${n.pubs.length}</h3><ul class="pubs">`;
      for (const x of n.pubs) {
        const c = cites[x.source_id];
        const t = c ? `<a target="_blank" rel="noopener" href="${esc(safeUrl(c.url))}">${esc(x.title)}</a>` : esc(x.title);
        const meta = [x.venue, x.year].filter(Boolean).join(" · ");
        h += `<li><span class="pk">${esc(PUB_FR[x.kind] || x.kind)}</span><div>${t}${meta ? `<div class="pv">${esc(meta)}</div>` : ""}</div></li>`;
      }
      h += "</ul>";
    } else if (n.kind === "person") h += `<h3>Bibliographie</h3><p class="empty">Aucune publication trouvée.</p>`;
    const linked = edges.filter((e) => e.from === id || e.to === id)
      .sort((a, b) => (RANK[b.status] ?? 0) - (RANK[a.status] ?? 0) || b.confidence - a.confidence);
    if (linked.length) {
      h += `<h3>Liens · ${linked.length}</h3>`;
      for (const e of linked) h += linkCard(e, byId.get(e.from === id ? e.to : e.from));
    }
    panel.innerHTML = h;
    panel.scrollTop = 0;
  }
  function showEdge(e) {
    selected = null;
    focus(null, e);
    const a = byId.get(e.from), b = byId.get(e.to);
    panel.innerHTML = `<div class="ph"><div class="avatar" style="background:${(STATUS[e.status] || STATUS.single_source)[1]}">↔</div>
      <div><span class="pill" style="--c:#666">lien</span><h2>${esc(a.name)} → ${esc(b.name)}</h2></div></div>` + linkCard(e, b);
  }
  panel.onclick = (ev) => {
    const id = ev.target.closest?.(".go")?.dataset.id;
    if (id && byId.has(id)) { showNode(id); centerOn(byId.get(id)); }
  };

  // pré-calcul silencieux : le graphe apparaît déjà presque en place
  for (let i = 0; i < 160; i++) step();
  draw();
  fit(false);
  showNode("__target__");
  raf = requestAnimationFrame(tick);
  return () => { cancelAnimationFrame(raf); cancelAnimationFrame(anim); };
}

// ---------------------------------------------------------------- rapport Markdown
export function buildReport(run) {
  const sources = Object.fromEntries(Object.entries(run.cites).map(([i, c]) => [i, c.url]));
  const md = (s) => String(s ?? "").replace(/</g, "&lt;").replace(/>/g, "&gt;"); // texte du web : pas de HTML actif
  const cell = (s) => md(s).replace(/\|/g, "/").replace(/\n/g, " ");
  const st = (x) => (STATUS[x.status] || ["?"])[0];
  const links = (list) => list.filter((i) => sources[i]).map((i) => `[${i}](${sources[i]})`).join(" ");
  const L = [`# Dossier OSINT — ${md(run.name)}`, "", `**Contexte initial :** ${md(run.context)}`, "",
    "> Généré automatiquement à partir de sources publiques. Chaque fait doit être",
    "> vérifié et recoupé avant publication (risque d'homonymie).", "",
    "## Biographie (IA, d'après les sources)", "", md(run.targetBio || run.profile), ""];
  if (run.contradictions?.length) L.push("## ⚠️ Incohérences entre sources", "", ...run.contradictions.map((c) => `- ${md(c)}`), "");
  L.push("## Faits extraits et recoupement", "",
    "| Relation | Entité | Rôle | Période | Recoupement | Sites | Sources | Note |", "|---|---|---|---|---|---|---|---|");
  for (const f of run.facts) {
    L.push(`| ${f.relation} | ${cell(f.entity)} | ${cell(f.role)} | ${cell(f.period)} | ${st(f)} | ${(f.domains || []).length} | ${links(f.source_ids)} | ${cell(f.note)} |`);
  }
  L.push("", "## Personnes proches", "", "> Liens professionnels / publics relevés dans les sources. Un lien n'est pas une",
    "> accusation : vérifie sa nature et sa date avant toute utilisation.", "");
  for (const p of run.people) {
    L.push(`### ${md(p.name)}${p.role ? ` — ${md(p.role)}` : ""}`, "",
      `*${LABELS_FR[p.relation] || p.relation}*${p.via ? ` via ${md(p.via)}` : ""} · ${st(p)} · ${(p.domains || []).length} site(s) · confiance ${Number(p.confidence || 0).toFixed(2)}`, "");
    if (p.bio) L.push(md(p.bio), "");
    L.push(`Sources du lien : ${links(p.source_ids)}`, "");
    if (p.bio_ids?.length) L.push(`Sources de la biographie : ${links(p.bio_ids)}`, "");
    if (p.publications?.length) {
      L.push("**Bibliographie :**", "");
      for (const x of p.publications) {
        const meta = md([x.venue, x.year].filter(Boolean).join(", "));
        const url = sources[x.source_id];
        L.push(`- *${PUB_FR[x.kind] || x.kind}* — ${url ? `[${cell(x.title)}](${url})` : cell(x.title)}${meta ? ` — ${meta}` : ""}`);
      }
      L.push("");
    }
  }
  L.push("## Résultats retenus (match)", "");
  for (const r of run.results.filter((r) => r.match).sort((a, b) => b.confidence - a.confidence)) {
    L.push(`- [${r.id}] (${r.confidence.toFixed(2)}, tour ${r.depth}) [${cell(r.title)}](${r.url}) — ${md(r.reason)}`);
  }
  L.push("", "## Résultats écartés (homonymes / hors sujet)", "");
  for (const r of run.results.filter((r) => r.match === false)) L.push(`- [${r.id}] [${cell(r.title)}](${r.url}) — ${md(r.reason)}`);
  return L.join("\n");
}
