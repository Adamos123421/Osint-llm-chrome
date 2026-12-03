"""Construction du graphe (JSON + HTML interactif vis-network) et du rapport Markdown."""
from __future__ import annotations

import html
import json
from pathlib import Path

COLORS = {
    "person_target": "#d1495b",
    "organization": "#2e86ab",
    "school": "#f4a259",
    "person": "#8e7dbe",
    "place": "#5b8e7d",
    "publication": "#bc4b51",
    "event": "#e9c46a",
    "other": "#9a9a9a",
}
KIND_FR = {
    "person_target": "cible", "organization": "organisation", "school": "école", "person": "personne",
    "place": "lieu", "publication": "média / publication", "event": "événement", "other": "autre",
}

LABELS_FR = {
    "worked_at": "a travaillé à", "studied_at": "a étudié à", "position_held": "fonction",
    "founded": "a fondé", "member_of": "membre de", "board_member": "administrateur",
    "associated_with": "lié à", "published_in": "publié dans", "quoted_in": "cité dans",
    "award": "distinction", "located_in": "basé à", "other": "autre",
    # personnes proches
    "colleague": "collègue", "manager": "supérieur·e", "subordinate": "subordonné·e",
    "supervisor_or_teacher": "encadrant·e / prof", "student_or_mentee": "étudiant·e / mentoré·e",
    "co_author": "co-auteur·e", "co_founder": "co-fondateur·rice", "classmate": "camarade de promo",
    "same_organization": "même organisation", "interviewed_or_quoted_with": "cité·e avec",
    "public_family": "famille (publique)", "via": "via",
}

PUB_FR = {
    "article": "article", "op_ed": "tribune", "report": "rapport", "book": "livre", "study": "étude",
    "interview": "interview", "talk": "intervention", "other": "autre",
}

STATUS = {  # statut de recoupement -> (libellé, couleur du trait, pointillé)
    "confirmed": ("confirmé (plusieurs sources)", "#2a9d8f", False),
    "single_source": ("source unique", "#9a9a9a", True),
    "contradicted": ("contradictoire", "#e63946", False),
    "unverified": ("non vérifié", "#c9c9c9", True),
}


def _key(s: str) -> str:
    return " ".join(s.lower().split())


def _edge(edges: dict, frm: str, to: str, rel: str) -> dict:
    return edges.setdefault((frm, to, rel), {
        "from": frm, "to": to, "relation": rel, "roles": set(), "periods": set(), "sources": set(),
        "source_ids": set(), "confidence": 0.0, "status": "single_source", "notes": set(), "domains": set()})


_RANK = {"contradicted": 3, "confirmed": 2, "single_source": 1, "unverified": 0}


def _absorb(e: dict, x: dict, sources: dict[int, str]) -> None:
    e["source_ids"].update(i for i in x["source_ids"] if i in sources)
    e["sources"].update(sources[i] for i in x["source_ids"] if i in sources)
    e["confidence"] = max(e["confidence"], float(x.get("confidence", 0)))
    e["domains"].update(x.get("domains", []))
    st = x.get("status", "single_source")
    if _RANK.get(st, 0) > _RANK.get(e["status"], 0):
        e["status"] = st
    if x.get("note"):
        e["notes"].add(x["note"])


def build_graph(name: str, facts: list[dict], sources: dict[int, str], people: list[dict] | None = None,
                target_bio: str = "") -> dict:
    nodes = {"__target__": {"id": "__target__", "label": name, "name": name, "kind": "person_target",
                            "bio": target_bio}}
    edges: dict[tuple, dict] = {}
    for f in facts:
        k = _key(f["entity"])
        if not k or k == _key(name):
            continue
        nodes.setdefault(k, {"id": k, "label": f["entity"], "name": f["entity"], "kind": f["entity_kind"], "bio": ""})
        e = _edge(edges, "__target__", k, f["relation"])
        if f.get("role"):
            e["roles"].add(f["role"])
        if f.get("period"):
            e["periods"].add(f["period"])
        _absorb(e, f, sources)
    for p in people or []:
        pk = "person:" + _key(p["name"])
        nodes.setdefault(pk, {"id": pk, "label": p["name"] + (f"\n({p['role']})" if p.get("role") else ""),
                              "name": p["name"], "kind": "person", "bio": p.get("bio", ""), "role": p.get("role", ""),
                              "pubs": p.get("publications", [])})
        e = _edge(edges, "__target__", pk, p["relation"])
        if p.get("via"):
            e["roles"].add("via " + p["via"])
        _absorb(e, p, sources)
        if p.get("via"):  # relie la personne à l'organisation commune (créée si besoin)
            vk = _key(p["via"])
            nodes.setdefault(vk, {"id": vk, "label": p["via"], "name": p["via"], "kind": "organization", "bio": ""})
            _absorb(_edge(edges, pk, vk, "via"), p, sources)
    return {
        "nodes": list(nodes.values()),
        "edges": [{**e, **{k: sorted(e[k]) for k in ("roles", "periods", "sources", "source_ids", "notes", "domains")}}
                  for e in edges.values()],
    }


def write_html(graph: dict, path: Path, title: str, cites: dict[int, dict] | None = None) -> None:
    cites = cites or {}
    vn = [{
        "id": n["id"], "label": n["label"], "group": n["kind"],
        "color": COLORS.get(n["kind"], COLORS["other"]),
        "size": 32 if n["kind"] == "person_target" else (22 if n["kind"] == "person" else 16),
        "font": {"size": 18 if n["kind"] == "person_target" else 13},
        "borderWidth": 3 if n["kind"] in ("person", "person_target") and n.get("bio") else 1,
        "name": n.get("name", n["label"]), "kind": KIND_FR.get(n["kind"], n["kind"]), "bio": n.get("bio", ""),
        "pubs": [{**x, "kind": PUB_FR.get(x["kind"], x["kind"])} for x in n.get("pubs", [])],
    } for n in graph["nodes"]]
    ve = []
    for i, e in enumerate(graph["edges"]):
        lab = LABELS_FR.get(e["relation"], e["relation"])
        st_lab, st_col, st_dash = STATUS.get(e["status"], STATUS["single_source"])
        ve.append({
            "id": f"e{i}", "from": e["from"], "to": e["to"], "label": lab,
            "color": {"color": st_col}, "dashes": st_dash, "width": 1 + 3 * e["confidence"],
            "title": f"{lab} — {st_lab} — {len(e['domains'])} site(s)",
            "rel": lab, "status": st_lab, "statusKey": e["status"], "roles": e["roles"], "periods": e["periods"],
            "notes": e["notes"], "ids": e["source_ids"], "domains": e["domains"], "conf": round(e["confidence"], 2),
        })
    legend = "".join(f'<span><i style="background:{c}"></i>{html.escape(KIND_FR[k])}</span>' for k, c in COLORS.items())
    legend += " &nbsp;|&nbsp; " + "".join(
        f'<span><b style="border-top:3px {"dashed" if d else "solid"} {c}"></b>{html.escape(l)}</span>'
        for l, c, d in STATUS.values())
    data = json.dumps({"nodes": vn, "edges": ve, "cites": {str(k): v for k, v in cites.items()}}, ensure_ascii=False)
    data = data.replace("</", "<\\/")  # pas de fermeture de <script> possible depuis les données
    path.write_text(f"""<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><title>{html.escape(title)}</title>
<script src="https://unpkg.com/vis-network@9.1.9/standalone/umd/vis-network.min.js"></script>
<style>
 :root{{--bg:#fafafa;--card:#fff;--ink:#222;--muted:#666;--line:#ddd}}
 *{{box-sizing:border-box}}
 body{{margin:0;font-family:system-ui,sans-serif;background:var(--bg);color:var(--ink);height:100vh;display:flex;flex-direction:column}}
 header{{padding:10px 16px;border-bottom:1px solid var(--line);background:var(--card)}}
 h1{{font-size:18px;margin:0 0 6px}}
 .legend{{font-size:12px;color:var(--muted)}} .legend span{{margin-right:12px;white-space:nowrap}}
 .legend i{{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:4px;vertical-align:middle}}
 .legend b{{display:inline-block;width:18px;margin-right:4px;vertical-align:middle}}
 main{{flex:1;display:flex;min-height:0}}
 #net{{flex:1}}
 aside{{width:380px;border-left:1px solid var(--line);background:var(--card);overflow:auto;padding:16px;font-size:14px;line-height:1.45}}
 aside h2{{font-size:17px;margin:0 0 2px}} aside .kind{{color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.04em}}
 aside h3{{font-size:13px;margin:16px 0 6px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}}
 .bio{{margin:10px 0;padding:10px;background:#f4f1fa;border-radius:6px}}
 .empty{{color:var(--muted);font-style:italic}}
 .link{{border:1px solid var(--line);border-radius:6px;padding:8px;margin:6px 0}}
 .badge{{display:inline-block;font-size:11px;padding:1px 6px;border-radius:10px;color:#fff;margin-left:4px}}
 .note{{font-size:12px;color:#9b2226;margin-top:4px}}
 .pubs{{padding-left:18px;margin:6px 0}} .pubs li{{margin:4px 0}}
 .pk{{font-size:11px;background:#eee;border-radius:8px;padding:0 6px;color:#444}} .pv{{color:var(--muted);font-size:12px}}
 .src{{font-size:12px;margin-top:4px}} a{{color:#2e86ab}} sup a{{text-decoration:none}}
</style></head><body>
<header><h1>{html.escape(title)}</h1><div class="legend">{legend}</div></header>
<main><div id="net"></div>
<aside id="panel"><p class="empty">Clique sur une bulle pour lire sa biographie et voir ses liens, ou sur un trait pour ses sources.</p></aside></main>
<script>
const DATA = {data};
const STATUS_COL = {json.dumps({k: v[1] for k, v in STATUS.items()})};
const nodes = new vis.DataSet(DATA.nodes), edges = new vis.DataSet(DATA.edges);
const net = new vis.Network(document.getElementById('net'), {{nodes, edges}}, {{
  physics: {{solver: 'forceAtlas2Based', stabilization: {{iterations: 200}}}},
  edges: {{arrows: 'to', font: {{size: 10, align: 'middle'}}}},
  nodes: {{shape: 'dot'}}, interaction: {{hover: true}}
}});
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}})[c]);
const safeUrl = u => /^https?:\\/\\//i.test(u) ? u : '#';
// [12] ou [12, 14] dans un texte -> liens vers les sources
const cite = t => esc(t).replace(/\\[(\\d+(?:\\s*,\\s*\\d+)*)\\]/g, (m, ids) =>
  '<sup>' + ids.split(/\\s*,\\s*/).map(i => DATA.cites[i]
    ? '<a target="_blank" rel="noopener" title="' + esc(DATA.cites[i].title) + '" href="' + esc(safeUrl(DATA.cites[i].url)) + '">[' + i + ']</a>'
    : '[' + i + ']').join('') + '</sup>');
const srcList = ids => ids.map(i => DATA.cites[i]
  ? '<div class="src"><a target="_blank" rel="noopener" href="' + esc(safeUrl(DATA.cites[i].url)) + '">[' + i + '] ' + esc(DATA.cites[i].title || DATA.cites[i].url) + '</a></div>' : '').join('');
function linkCard(e, otherName) {{
  let h = '<div class="link"><b>' + esc(e.rel) + '</b> ' + esc(otherName) +
    '<span class="badge" style="background:' + STATUS_COL[e.statusKey] + '">' + esc(e.status) + '</span>';
  if (e.roles.length) h += '<div>' + esc(e.roles.join(' ; ')) + '</div>';
  if (e.periods.length) h += '<div>Période : ' + esc(e.periods.join(' ; ')) + '</div>';
  h += '<div class="src">' + e.domains.length + ' site(s) indépendant(s) : ' + esc(e.domains.join(', ')) + ' · confiance ' + e.conf + '</div>';
  e.notes.forEach(n => h += '<div class="note">' + cite(n) + '</div>');
  return h + srcList(e.ids) + '</div>';
}}
function showNode(id) {{
  const n = nodes.get(id);
  let h = '<div class="kind">' + esc(n.kind) + '</div><h2>' + esc(n.name) + '</h2>';
  if (n.bio) h += '<div class="bio">' + cite(n.bio) + '</div>';
  else if (n.group === 'person' || n.group === 'person_target') h += '<p class="empty">Pas de biographie : sources insuffisantes.</p>';
  if (n.pubs && n.pubs.length) {{
    h += '<h3>Bibliographie (' + n.pubs.length + ')</h3><ul class="pubs">';
    n.pubs.forEach(x => {{
      const c = DATA.cites[x.source_id];
      const t = c ? '<a target="_blank" rel="noopener" href="' + esc(safeUrl(c.url)) + '">' + esc(x.title) + '</a>' : esc(x.title);
      h += '<li><span class="pk">' + esc(x.kind) + '</span> ' + t +
        (x.venue || x.year ? ' <span class="pv">— ' + esc([x.venue, x.year].filter(Boolean).join(', ')) + '</span>' : '') + '</li>';
    }});
    h += '</ul>';
  }} else if (n.group === 'person') h += '<h3>Bibliographie</h3><p class="empty">Aucune publication trouvée.</p>';
  const linked = edges.get(net.getConnectedEdges(id));
  if (linked.length) {{
    h += '<h3>Liens (' + linked.length + ')</h3>';
    linked.forEach(e => h += linkCard(e, nodes.get(e.from === id ? e.to : e.from).name));
  }}
  document.getElementById('panel').innerHTML = h;
}}
net.on('click', p => {{
  if (p.nodes.length) return showNode(p.nodes[0]);
  if (p.edges.length) {{
    const e = edges.get(p.edges[0]);
    document.getElementById('panel').innerHTML = '<div class="kind">lien</div><h2>' + esc(nodes.get(e.from).name) +
      ' → ' + esc(nodes.get(e.to).name) + '</h2>' + linkCard(e, nodes.get(e.to).name);
  }}
}});
showNode('__target__');
</script></body></html>""", encoding="utf-8")


def write_report(name: str, context: str, profile: str, facts: list[dict], sources: dict[int, str],
                 results: list, path: Path, people: list[dict] | None = None,
                 target_bio: str = "", contradictions: list[str] | None = None) -> None:
    md = lambda s: str(s).replace("<", "&lt;").replace(">", "&gt;")  # texte issu du web : pas de HTML actif
    cell = lambda s: md(s).replace("|", "/").replace("\n", " ")
    st = lambda x: STATUS.get(x.get("status", ""), ("?",))[0]
    lines = [f"# Dossier OSINT — {name}", "", f"**Contexte initial :** {md(context)}", "",
             "> Généré automatiquement à partir de sources publiques. Chaque fait doit être",
             "> vérifié et recoupé avant publication (risque d'homonymie).", "",
             "## Biographie (IA, d'après les sources)", "", md(target_bio or profile), ""]
    if contradictions:
        lines += ["## ⚠️ Incohérences entre sources", ""] + [f"- {md(c)}" for c in contradictions] + [""]
    lines += ["## Faits extraits et recoupement", "",
              "| Relation | Entité | Rôle | Période | Recoupement | Sites | Sources | Note |",
              "|---|---|---|---|---|---|---|---|"]
    for f in facts:
        srcs = " ".join(f"[{i}]({sources[i]})" for i in f["source_ids"] if i in sources)
        lines.append(f"| {f['relation']} | {cell(f['entity'])} | {cell(f.get('role',''))} | {cell(f.get('period',''))} | "
                     f"{st(f)} | {len(f.get('domains', []))} | {srcs} | {cell(f.get('note',''))} |")
    lines += ["", "## Personnes proches", "",
              "> Liens professionnels / publics relevés dans les sources. Un lien n'est pas une",
              "> accusation : vérifie sa nature et sa date avant toute utilisation.", ""]
    for p in people or []:
        srcs = " ".join(f"[{i}]({sources[i]})" for i in p["source_ids"] if i in sources)
        lines += [f"### {md(p['name'])}" + (f" — {md(p['role'])}" if p.get("role") else ""), "",
                  f"*{LABELS_FR.get(p['relation'], p['relation'])}*" + (f" via {md(p['via'])}" if p.get("via") else "")
                  + f" · {st(p)} · {len(p.get('domains', []))} site(s) · confiance {float(p.get('confidence', 0)):.2f}", ""]
        if p.get("bio"):
            lines += [md(p["bio"]), ""]
        lines += [f"Sources du lien : {srcs}", ""]
        if p.get("bio_ids"):
            bsrc = " ".join(f"[{i}]({sources[i]})" for i in p["bio_ids"] if i in sources)
            lines += [f"Sources de la biographie : {bsrc}", ""]
        if p.get("publications"):
            lines += ["**Bibliographie :**", ""]
            for x in p["publications"]:
                meta = md(", ".join(v for v in (x.get("venue", ""), x.get("year", "")) if v))
                url = sources.get(x["source_id"], "")
                t = f"[{cell(x['title'])}]({url})" if url else cell(x["title"])
                lines.append(f"- *{PUB_FR.get(x['kind'], x['kind'])}* — {t}" + (f" — {meta}" if meta else ""))
            lines.append("")
    lines += ["## Résultats retenus (match)", ""]
    for r in sorted((r for r in results if r.match), key=lambda r: -r.confidence):
        lines.append(f"- [{r.id}] ({r.confidence:.2f}, depth {r.depth}) [{cell(r.title)}]({r.url}) — {md(r.reason)}")
    lines += ["", "## Résultats écartés (homonymes / hors sujet)", ""]
    for r in (r for r in results if r.match is False):
        lines.append(f"- [{r.id}] [{cell(r.title)}]({r.url}) — {md(r.reason)}")
    path.write_text("\n".join(lines), encoding="utf-8")
