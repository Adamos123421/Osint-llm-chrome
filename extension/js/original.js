// Retrouver la version la plus proche du fichier original d'une image vue sur le web.
//
// Une image affichée par un site est souvent une copie : réduite (miniature), réencodée en WebP/AVIF par un
// CDN parce que le navigateur l'accepte, et sans métadonnées. On essaie donc plusieurs adresses candidates
// (sans paramètres de redimensionnement, version « orig », fichier source d'une miniature…) en demandant
// du JPEG/PNG plutôt que du WebP, et on garde celle qui a le plus de métadonnées.
// Rien ne peut ressusciter des métadonnées que le site a supprimées sur son serveur (réseaux sociaux).

const RESIZE_PARAMS = /^(w|h|width|height|fm|format|auto|fit|q|quality|resize|crop|dpr|size|imwidth|imheight|output-format|output-quality|tr|ixlib|s|cs|im|rule)$/i;

/** Adresses candidates, de la plus probablement originale à la moins (l'adresse d'origine en dernier). */
export function originalCandidates(src) {
  const out = [];
  const add = (u) => { if (u && /^(https?|data):/.test(u) && !out.includes(u)) out.push(u); };
  let u;
  try { u = new URL(src); } catch { return [src]; }
  if (u.protocol === "data:") return [src];
  const h = u.hostname;

  // Next.js / proxys d'images : l'image source est passée en paramètre
  for (const k of ["url", "src", "image", "img"]) {
    const v = u.searchParams.get(k);
    if (v && (/\/_next\/image|\/_vercel\/image|image|img|resize|proxy/i.test(u.pathname))) {
      try { add(new URL(v, u.origin).href); } catch { /* ignore */ }
    }
  }
  // Wikimedia : /thumb/a/ab/Fichier.jpg/800px-Fichier.jpg -> /a/ab/Fichier.jpg
  const wm = /^(https?:\/\/upload\.wikimedia\.org\/[^/]+\/[^/]+)\/thumb\/(.+?)\/[^/]+$/.exec(src);
  if (wm) add(`${wm[1]}/${wm[2]}`);
  // X / Twitter : name=orig, format d'origine
  if (/(^|\.)twimg\.com$/.test(h)) {
    const v = new URL(u);
    v.searchParams.set("name", "orig");
    if (v.searchParams.get("format") === "webp") v.searchParams.set("format", "jpg");
    add(v.href);
  }
  // Google (Photos, Blogger, Maps…) : suffixe =w400-h300 -> =s0 (taille originale) / =d (fichier d'origine)
  if (/googleusercontent\.com$|ggpht\.com$|bp\.blogspot\.com$/.test(h)) {
    const base = src.replace(/=[\w-]*$/, "");
    add(base + "=d");
    add(base + "=s0");
  }
  // Cloudinary : /upload/w_400,f_auto,q_auto/… -> /upload/…
  if (/cloudinary\.com$/.test(h)) add(src.replace(/\/upload\/((?:[a-z]{1,3}_[^/,]+(?:,[a-z]{1,3}_[^/,]+)*\/)+)/, "/upload/"));
  // Imgur : abcdefh.jpg (suffixe de taille h, l, m, t…) -> abcdef.jpg
  if (/i\.imgur\.com$/.test(h)) add(src.replace(/\/(\w{7})[hlmtsb]\.(\w+)/, "/$1.$2").replace(/\.webp/, ".jpg"));
  // Flickr : _m.jpg, _z.jpg… -> _b (grand) ; l'original exige une autre clé, hors d'atteinte
  if (/staticflickr\.com$/.test(h)) add(src.replace(/_[a-z](\.\w+)$/, "_b$1"));
  // Shopify : fichier_400x300.jpg -> fichier.jpg
  if (/shopify|\/cdn\/shop\//.test(src)) add(src.replace(/_(\d+x\d*|\d*x\d+)(?:_crop_\w+)?(?=\.\w+(\?|$))/, ""));
  // WordPress : image-300x200.jpg -> image.jpg ; -scaled
  add(src.replace(/-\d{2,4}x\d{2,4}(\.(?:jpe?g|png|webp|gif|heic))(?=\?|$)/i, "$1"));
  add(src.replace(/-scaled(\.\w+)(?=\?|$)/i, "$1"));
  // Paramètres génériques de redimensionnement / conversion (imgix, Fastly, Akamai, Squarespace…)
  const v = new URL(u);
  let changed = false;
  for (const k of [...v.searchParams.keys()]) if (RESIZE_PARAMS.test(k)) { v.searchParams.delete(k); changed = true; }
  if (changed) add(v.href);
  // Extension .webp ajoutée par certains CDN (image.jpg.webp)
  add(src.replace(/(\.(?:jpe?g|png))\.webp(?=\?|$)/i, "$1"));
  add(src);
  return out.slice(0, 8);
}

const ACCEPT = "image/jpeg,image/png;q=0.9,image/heic;q=0.9,image/tiff;q=0.8,image/*;q=0.5,*/*;q=0.1";

async function get(url) {
  for (const credentials of ["omit", "include"]) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 20000);
    try {
      // Accept sans WebP/AVIF : beaucoup de CDN renvoient alors le JPEG/PNG au lieu d'une conversion
      const r = await fetch(url, { credentials, headers: { Accept: ACCEPT }, signal: ctl.signal });
      if (!r.ok) continue;
      const type = r.headers.get("content-type") || "";
      if (type && !/^image\/|octet-stream/.test(type)) return null;
      const blob = await r.blob();
      return blob.size > 100 ? blob : null;
    } catch { /* essai suivant */ } finally { clearTimeout(t); }
  }
  return null;
}

/** Plus un fichier porte de métadonnées et ressemble à un original, plus il marque de points. */
async function score(blob) {
  const head = new Uint8Array(await blob.slice(0, 262144).arrayBuffer());
  const s = new TextDecoder("latin1").decode(head);
  let p = 0;
  if (s.includes("Exif\0\0")) p += 1000;
  if (s.includes("<x:xmpmeta")) p += 300;
  if (s.includes("8BIM")) p += 100;
  const webpOrAvif = s.startsWith("RIFF") || /^....ftypavi/.test(s);
  if (!webpOrAvif) p += 100;
  return p + Math.min(99, blob.size / 200000); // à égalité : le plus gros fichier
}

/**
 * Télécharge la meilleure version disponible.
 * @returns {Promise<{blob: Blob, url: string, upgraded: boolean, tried: number}|null>}
 */
export async function fetchBest(src) {
  const cands = originalCandidates(src);
  const got = await Promise.all(cands.map(async (url) => {
    const blob = await get(url);
    return blob ? { url, blob, score: await score(blob) } : null;
  }));
  const ok = got.filter(Boolean).sort((a, b) => b.score - a.score);
  if (!ok.length) return null;
  const orig = ok.find((x) => x.url === src);
  // on ne remplace l'image d'origine que si la candidate est vraiment mieux (métadonnées, format, taille)
  const best = orig && ok[0].score - orig.score < 1 ? orig : ok[0];
  return { blob: best.blob, url: best.url, upgraded: best.url !== src, tried: cands.length };
}

/** Adresse de la plus grande image d'un srcset. */
export function largestFromSrcset(srcset, base) {
  let best = null, bestW = -1;
  for (const part of String(srcset || "").split(/,\s+(?=\S)/)) {
    const [u, d] = part.trim().split(/\s+/);
    const w = d ? parseFloat(d) * (d.endsWith("x") ? 1000 : 1) : 0;
    if (u && w > bestW) { best = u; bestW = w; }
  }
  try { return best ? new URL(best, base).href : null; } catch { return null; }
}
