// Lecture des métadonnées d'une image, sans bibliothèque externe :
// EXIF (TIFF : IFD0, Exif, GPS, vignette IFD1), XMP, IPTC (Photoshop APP13), commentaires JPEG,
// textes PNG (tEXt / zTXt / iTXt / eXIf), WebP (EXIF / XMP), présence de Content Credentials (C2PA),
// + indices calculés automatiquement (retouche, recadrage, génération IA, dates incohérentes…).

const latin1 = new TextDecoder("latin1");
const utf8 = new TextDecoder("utf-8");
const ascii = (u8, a, n) => latin1.decode(u8.subarray(a, a + n));
const startsWith = (u8, at, str) => ascii(u8, at, str.length) === str;
const indexOfBytes = (u8, str, from = 0, to = u8.length) => {
  const first = str.charCodeAt(0);
  outer: for (let i = from; i <= Math.min(to, u8.length) - str.length; i++) {
    if (u8[i] !== first) continue;
    for (let j = 1; j < str.length; j++) if (u8[i + j] !== str.charCodeAt(j)) continue outer;
    return i;
  }
  return -1;
};

// ------------------------------------------------------------------ noms des champs
const IFD0 = {
  0x010e: "ImageDescription", 0x010f: "Make", 0x0110: "Model", 0x0112: "Orientation", 0x011a: "XResolution",
  0x011b: "YResolution", 0x0128: "ResolutionUnit", 0x0131: "Software", 0x0132: "DateTime", 0x013b: "Artist",
  0x013c: "HostComputer", 0x8298: "Copyright", 0x0100: "ImageWidth", 0x0101: "ImageLength", 0x9c9b: "XPTitle",
  0x9c9c: "XPComment", 0x9c9d: "XPAuthor", 0x9c9e: "XPKeywords", 0x9c9f: "XPSubject",
};
const EXIF = {
  0x829a: "ExposureTime", 0x829d: "FNumber", 0x8822: "ExposureProgram", 0x8827: "ISO", 0x9000: "ExifVersion",
  0x9003: "DateTimeOriginal", 0x9004: "DateTimeDigitized", 0x9010: "OffsetTime", 0x9011: "OffsetTimeOriginal",
  0x9012: "OffsetTimeDigitized", 0x9201: "ShutterSpeedValue", 0x9202: "ApertureValue", 0x9204: "ExposureBiasValue",
  0x9207: "MeteringMode", 0x9209: "Flash", 0x920a: "FocalLength", 0x927c: "MakerNote", 0x9286: "UserComment",
  0x9290: "SubSecTime", 0x9291: "SubSecTimeOriginal", 0x9292: "SubSecTimeDigitized", 0xa001: "ColorSpace",
  0xa002: "PixelXDimension", 0xa003: "PixelYDimension", 0xa401: "CustomRendered", 0xa402: "ExposureMode",
  0xa403: "WhiteBalance", 0xa404: "DigitalZoomRatio", 0xa405: "FocalLengthIn35mmFilm", 0xa406: "SceneCaptureType",
  0xa420: "ImageUniqueID", 0xa430: "CameraOwnerName", 0xa431: "BodySerialNumber", 0xa432: "LensSpecification",
  0xa433: "LensMake", 0xa434: "LensModel", 0xa435: "LensSerialNumber",
};
const GPS = {
  0x00: "GPSVersionID", 0x01: "GPSLatitudeRef", 0x02: "GPSLatitude", 0x03: "GPSLongitudeRef", 0x04: "GPSLongitude",
  0x05: "GPSAltitudeRef", 0x06: "GPSAltitude", 0x07: "GPSTimeStamp", 0x0c: "GPSSpeedRef", 0x0d: "GPSSpeed",
  0x10: "GPSImgDirectionRef", 0x11: "GPSImgDirection", 0x12: "GPSMapDatum", 0x1b: "GPSProcessingMethod",
  0x1d: "GPSDateStamp", 0x1f: "GPSHPositioningError",
};
const IFD1 = { 0x0103: "Compression", 0x0201: "ThumbnailOffset", 0x0202: "ThumbnailLength" };
const IPTC = {
  5: "ObjectName", 25: "Keywords", 40: "SpecialInstructions", 55: "DateCreated", 60: "TimeCreated",
  62: "DigitalCreationDate", 65: "OriginatingProgram", 80: "By-line", 85: "By-lineTitle", 90: "City",
  92: "Sublocation", 95: "Province-State", 101: "Country", 103: "OriginalTransmissionReference",
  105: "Headline", 110: "Credit", 115: "Source", 116: "CopyrightNotice", 120: "Caption-Abstract", 122: "Writer-Editor",
};

// ------------------------------------------------------------------ TIFF / EXIF
const SIZES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };

function readTiff(u8, start, end = u8.length) {
  if (start + 8 > end) return null;
  const dv = new DataView(u8.buffer, u8.byteOffset);
  const order = ascii(u8, start, 2);
  if (order !== "II" && order !== "MM") return null;
  const le = order === "II";
  const len = end - start;
  const u16 = (o) => dv.getUint16(start + o, le), u32 = (o) => dv.getUint32(start + o, le), i32 = (o) => dv.getInt32(start + o, le);
  if (u16(2) !== 42) return null;

  const value = (tag, type, count, off) => {
    if (tag === 0x927c) return `(${count} octets, propre au fabricant)`;
    if (type === 2) return latin1.decode(u8.subarray(start + off, start + off + count)).replace(/\0[\s\S]*$/, "").trim();
    if (type === 7 || type === 1) {
      const b = u8.subarray(start + off, start + off + count);
      if (tag === 0x9286) { // UserComment : 8 octets de jeu de caractères puis le texte
        const cs = ascii(b, 0, 8);
        const body = b.subarray(8);
        return (cs.startsWith("UNICODE") ? new TextDecoder(le ? "utf-16le" : "utf-16be").decode(body) : latin1.decode(body)).replace(/\0+$/, "").trim();
      }
      if (tag >= 0x9c9b && tag <= 0x9c9f) return new TextDecoder("utf-16le").decode(b).replace(/\0+$/, "");
      if (tag === 0x9000 || tag === 0x1b) return latin1.decode(b).replace(/\0+$/, "");
      return count <= 16 ? [...b] : `(${count} octets)`;
    }
    const out = [];
    for (let i = 0; i < Math.min(count, 64); i++) {
      const o = off + i * SIZES[type];
      if (type === 3) out.push(u16(o));
      else if (type === 4) out.push(u32(o));
      else if (type === 9) out.push(i32(o));
      else if (type === 5) { const d = u32(o + 4); out.push(d ? u32(o) / d : 0); }
      else if (type === 10) { const d = i32(o + 4); out.push(d ? i32(o) / d : 0); }
      else if (type === 8) out.push(dv.getInt16(start + o, le));
      else if (type === 11) out.push(dv.getFloat32(start + o, le));
      else if (type === 12) out.push(dv.getFloat64(start + o, le));
    }
    return count === 1 ? out[0] : out;
  };
  const readIfd = (off, names) => {
    const tags = {};
    if (!off || off + 2 > len) return { tags, next: 0, sub: {} };
    const n = u16(off);
    const sub = {};
    for (let i = 0; i < n; i++) {
      const e = off + 2 + i * 12;
      if (e + 12 > len) break;
      const tag = u16(e), type = u16(e + 2), count = u32(e + 4);
      const size = (SIZES[type] || 0) * count;
      if (!size) continue;
      const voff = size <= 4 ? e + 8 : u32(e + 8);
      if (voff + size > len) continue;
      if (tag === 0x8769 || tag === 0x8825 || tag === 0xa005) { sub[tag] = u32(e + 8); continue; }
      const name = names[tag];
      if (!name) continue;
      try { tags[name] = value(tag, type, count, voff); } catch { /* champ illisible */ }
    }
    const nx = off + 2 + n * 12;
    return { tags, sub, next: nx + 4 <= len ? u32(nx) : 0 };
  };

  const ifd0 = readIfd(u32(4), IFD0);
  const exif = ifd0.sub[0x8769] ? readIfd(ifd0.sub[0x8769], EXIF).tags : {};
  const gps = ifd0.sub[0x8825] ? readIfd(ifd0.sub[0x8825], GPS).tags : {};
  const ifd1 = ifd0.next ? readIfd(ifd0.next, IFD1).tags : {};
  let thumbnail = null;
  if (ifd1.ThumbnailOffset && ifd1.ThumbnailLength && ifd1.ThumbnailOffset + ifd1.ThumbnailLength <= len) {
    thumbnail = u8.slice(start + ifd1.ThumbnailOffset, start + ifd1.ThumbnailOffset + ifd1.ThumbnailLength);
  }
  return { ifd0: ifd0.tags, exif, gps, thumbnail };
}

// ------------------------------------------------------------------ XMP / IPTC
function parseXmp(xml) {
  const fields = {};
  const add = (k, v) => {
    v = String(v).replace(/\s+/g, " ").trim();
    if (!v || /^(rdf|x|xmlns|xml):/.test(k) || k.startsWith("xmlns")) return;
    if (!fields[k]) fields[k] = v;
    else if (!fields[k].split(" ; ").includes(v) && fields[k].length < 500) fields[k] += " ; " + v;
  };
  for (const m of xml.matchAll(/\s([A-Za-z][\w-]*:[\w-]+)="([^"]*)"/g)) add(m[1], m[2]);
  for (const m of xml.matchAll(/<([A-Za-z][\w-]*:[\w-]+)>([^<]+)<\/\1>/g)) add(m[1], m[2]);
  // listes rdf:Seq / rdf:Bag / rdf:Alt
  for (const m of xml.matchAll(/<([A-Za-z][\w-]*:[\w-]+)>\s*<rdf:(?:Seq|Bag|Alt)>([\s\S]*?)<\/rdf:(?:Seq|Bag|Alt)>\s*<\/\1>/g)) {
    for (const li of m[2].matchAll(/<rdf:li[^>]*>([^<]*)<\/rdf:li>/g)) add(m[1], li[1]);
  }
  return fields;
}

function parseIptc(u8, a, end) {
  const out = {};
  for (let i = a; i + 5 <= end;) {
    if (u8[i] !== 0x1c) { i++; continue; }
    const rec = u8[i + 1], ds = u8[i + 2], n = (u8[i + 3] << 8) | u8[i + 4];
    if (rec === 2 && IPTC[ds]) {
      const v = utf8.decode(u8.subarray(i + 5, i + 5 + n)).trim();
      out[IPTC[ds]] = out[IPTC[ds]] ? out[IPTC[ds]] + " ; " + v : v;
    }
    i += 5 + n;
  }
  return out;
}

async function inflate(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

// ------------------------------------------------------------------ formats
function sniff(u8) {
  if (u8[0] === 0xff && u8[1] === 0xd8) return "JPEG";
  if (startsWith(u8, 0, "\x89PNG")) return "PNG";
  if (startsWith(u8, 0, "RIFF") && startsWith(u8, 8, "WEBP")) return "WebP";
  if (startsWith(u8, 0, "GIF8")) return "GIF";
  if (startsWith(u8, 0, "II*\0") || startsWith(u8, 0, "MM\0*")) return "TIFF";
  if (startsWith(u8, 4, "ftyp")) {
    const brand = ascii(u8, 8, 4);
    return /hei|mif|msf/.test(brand) ? "HEIC" : /avi/.test(brand) ? "AVIF" : "ISO-BMFF (" + brand + ")";
  }
  return "inconnu";
}

function parseJpeg(u8, m) {
  const dv = new DataView(u8.buffer, u8.byteOffset);
  let o = 2;
  while (o + 4 <= u8.length) {
    if (u8[o] !== 0xff) { o++; continue; }
    const mk = u8[o + 1];
    if (mk === 0xd8 || mk === 0x01 || (mk >= 0xd0 && mk <= 0xd7) || mk === 0xff) { o += mk === 0xff ? 1 : 2; continue; }
    if (mk === 0xd9 || mk === 0xda) break;
    const seg = dv.getUint16(o + 2), a = o + 4, end = Math.min(o + 2 + seg, u8.length);
    if (mk === 0xe1 && startsWith(u8, a, "Exif\0\0")) m.tiff ||= readTiff(u8, a + 6, end);
    else if (mk === 0xe1 && startsWith(u8, a, "http://ns.adobe.com/xap/1.0/\0")) m.xmp ||= utf8.decode(u8.subarray(a + 29, end));
    else if (mk === 0xed && startsWith(u8, a, "Photoshop 3.0\0")) {
      for (let i = a + 14; i + 12 <= end;) { // ressources 8BIM
        if (!startsWith(u8, i, "8BIM")) break;
        const id = dv.getUint16(i + 4);
        const nl = u8[i + 6], np = nl + 1 + ((nl + 1) % 2);
        const sz = dv.getUint32(i + 6 + np), d = i + 10 + np;
        if (id === 0x0404) m.iptc = { ...m.iptc, ...parseIptc(u8, d, Math.min(d + sz, end)) };
        i = d + sz + (sz % 2);
      }
    } else if (mk === 0xeb && indexOfBytes(u8, "c2pa", a, end) >= 0) m.c2pa = true;
    else if (mk === 0xe2 && startsWith(u8, a, "ICC_PROFILE")) m.icc = true;
    else if (mk === 0xfe) m.comment = (m.comment ? m.comment + " ; " : "") + utf8.decode(u8.subarray(a, end)).trim();
    else if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(mk)) {
      m.height = dv.getUint16(a + 1);
      m.width = dv.getUint16(a + 3);
      m.progressive = mk === 0xc2;
    }
    o += 2 + seg;
  }
}

async function parsePng(u8, m) {
  const dv = new DataView(u8.buffer, u8.byteOffset);
  m.png = {};
  for (let o = 8; o + 12 <= u8.length;) {
    const n = dv.getUint32(o), type = ascii(u8, o + 4, 4), a = o + 8, end = Math.min(a + n, u8.length);
    if (type === "IHDR") { m.width = dv.getUint32(a); m.height = dv.getUint32(a + 4); }
    else if (type === "eXIf") m.tiff ||= readTiff(u8, a, end);
    else if (type === "caBX") m.c2pa = true;
    else if (type === "tEXt" || type === "zTXt" || type === "iTXt") {
      const z = u8.indexOf(0, a);
      const k = ascii(u8, a, z - a);
      let text = "";
      try {
        if (type === "tEXt") text = latin1.decode(u8.subarray(z + 1, end));
        else if (type === "zTXt") text = latin1.decode(await inflate(u8.subarray(z + 2, end)));
        else {
          const comp = u8[z + 1];
          let p = u8.indexOf(0, z + 3); // langue
          p = u8.indexOf(0, p + 1);     // mot-clé traduit
          const body = u8.subarray(p + 1, end);
          text = utf8.decode(comp ? await inflate(body) : body);
        }
      } catch { text = "(illisible)"; }
      if (k === "XML:com.adobe.xmp") m.xmp ||= text;
      else m.png[k] = text.length > 4000 ? text.slice(0, 4000) + "…" : text;
    } else if (type === "IEND") break;
    o = end + 4;
  }
}

function parseWebp(u8, m) {
  const dv = new DataView(u8.buffer, u8.byteOffset);
  for (let o = 12; o + 8 <= u8.length;) {
    const type = ascii(u8, o, 4), n = dv.getUint32(o + 4, true), a = o + 8, end = Math.min(a + n, u8.length);
    if (type === "VP8X") {
      m.width = 1 + (u8[a + 4] | (u8[a + 5] << 8) | (u8[a + 6] << 16));
      m.height = 1 + (u8[a + 7] | (u8[a + 8] << 8) | (u8[a + 9] << 16));
    } else if (type === "EXIF") m.tiff ||= readTiff(u8, startsWith(u8, a, "Exif\0\0") ? a + 6 : a, end);
    else if (type === "XMP ") m.xmp ||= utf8.decode(u8.subarray(a, end));
    o = end + (n % 2);
  }
}

// ------------------------------------------------------------------ mise en forme
const ORIENT = { 1: "normale", 3: "pivotée 180°", 6: "pivotée 90° (horaire)", 8: "pivotée 90° (anti-horaire)", 2: "miroir", 4: "miroir vertical", 5: "miroir + 90°", 7: "miroir + 270°" };
const fmtNum = (x, d = 2) => (typeof x === "number" ? +x.toFixed(d) : x);
function pretty(name, v) {
  if (Array.isArray(v) && name !== "GPSLatitude" && name !== "GPSLongitude" && name !== "GPSTimeStamp") return v.map((x) => fmtNum(x)).join(", ");
  switch (name) {
    case "ExposureTime": return v >= 1 ? `${fmtNum(v)} s` : `1/${Math.round(1 / v)} s`;
    case "FNumber": return `f/${fmtNum(v, 1)}`;
    case "FocalLength": case "FocalLengthIn35mmFilm": return `${fmtNum(v, 1)} mm`;
    case "Orientation": return ORIENT[v] || v;
    case "Flash": return v & 1 ? "déclenché" : "non déclenché";
    case "GPSLatitude": case "GPSLongitude": return Array.isArray(v) ? `${v[0]}° ${v[1]}′ ${fmtNum(v[2], 2)}″` : v;
    case "GPSTimeStamp": return Array.isArray(v) ? v.map((x) => String(Math.floor(x)).padStart(2, "0")).join(":") + " UTC" : v;
    case "GPSAltitude": return `${fmtNum(v, 1)} m`;
    case "ColorSpace": return v === 1 ? "sRGB" : v === 65535 ? "non calibré" : v;
    case "ResolutionUnit": return v === 2 ? "pouces" : v === 3 ? "cm" : v;
    default: return typeof v === "number" ? fmtNum(v, 4) : v;
  }
}

const toDecimal = (dms, ref) => {
  if (!Array.isArray(dms) || dms.length < 3) return null;
  const d = dms[0] + dms[1] / 60 + dms[2] / 3600;
  return /[SW]/i.test(ref || "") ? -d : d;
};
/** "2023:05:14 10:22:31" -> Date (heure locale de l'appareil, sans fuseau). */
const exifDate = (s) => {
  const m = /^(\d{4})[:-](\d\d)[:-](\d\d)[ T](\d\d):(\d\d):(\d\d)/.exec(String(s || ""));
  return m ? new Date(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6])) : null;
};

const EDITORS = /photoshop|lightroom|gimp|affinity|snapseed|canva|picsart|pixelmator|facetune|luminar|capture one|darktable|paint\.net|photopea|vsco|meitu|remini|instagram|fotor|krita|corel/i;
const AI_SOFT = /midjourney|dall[·.\s-]?e|stable diffusion|firefly|imagen|novelai|leonardo|ideogram|flux|comfyui|automatic1111|invokeai|dreamstudio|bing image creator|chatgpt|openai|gemini|grok|runway|sora/i;

/** « Canon » + « Canon EOS R6 » -> « Canon EOS R6 » */
export const cameraName = (make, model) =>
  make && model && model.toLowerCase().startsWith(make.toLowerCase().split(" ")[0]) ? model : [make, model].filter(Boolean).join(" ");

// ------------------------------------------------------------------ point d'entrée
/**
 * @param {ArrayBuffer} buf  octets du fichier
 * @param {object} meta     {name, mime, source}
 */
export async function analyzeImage(buf, meta = {}) {
  const u8 = new Uint8Array(buf);
  const m = { format: sniff(u8), iptc: {} };
  try {
    if (m.format === "JPEG") parseJpeg(u8, m);
    else if (m.format === "PNG") await parsePng(u8, m);
    else if (m.format === "WebP") parseWebp(u8, m);
    else if (m.format === "TIFF") m.tiff = readTiff(u8, 0);
  } catch (e) { m.error = e.message; }
  // repli générique (HEIC, AVIF, formats mal formés) : on cherche un bloc EXIF / XMP n'importe où
  if (!m.tiff) {
    const i = indexOfBytes(u8, "Exif\0\0");
    if (i >= 0) m.tiff = readTiff(u8, i + 6);
  }
  if (!m.xmp) {
    const i = indexOfBytes(u8, "<x:xmpmeta");
    if (i >= 0) {
      const j = indexOfBytes(u8, "</x:xmpmeta>", i);
      m.xmp = utf8.decode(u8.subarray(i, j > 0 ? j + 12 : Math.min(i + 200000, u8.length)));
    }
  }
  if (!m.c2pa && indexOfBytes(u8, "c2pa", 0, Math.min(u8.length, 2_000_000)) >= 0 && indexOfBytes(u8, "jumb", 0, Math.min(u8.length, 2_000_000)) >= 0) m.c2pa = true;

  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", buf))].map((b) => b.toString(16).padStart(2, "0")).join("");
  let decoded = null;
  try {
    const bmp = await createImageBitmap(new Blob([buf], { type: meta.mime || "" }));
    decoded = { width: bmp.width, height: bmp.height };
    bmp.close();
  } catch { /* format non décodable par le navigateur (HEIC…) */ }

  const t = m.tiff || { ifd0: {}, exif: {}, gps: {} };
  const xmp = m.xmp ? parseXmp(m.xmp) : {};
  let thumb = null;
  if (t.thumbnail) {
    try {
      const b = await createImageBitmap(new Blob([t.thumbnail], { type: "image/jpeg" }));
      thumb = { width: b.width, height: b.height, url: URL.createObjectURL(new Blob([t.thumbnail], { type: "image/jpeg" })) };
      b.close();
    } catch { /* vignette illisible */ }
  }

  // --- tableau à plat
  const rows = [];
  const push = (group, tags) => { for (const [k, v] of Object.entries(tags)) if (v !== "" && v != null) rows.push({ group, tag: k, value: String(pretty(k, v)) }); };
  push("Image (EXIF)", t.ifd0);
  push("Prise de vue (EXIF)", t.exif);
  push("GPS (EXIF)", t.gps);
  push("IPTC", m.iptc);
  push("XMP", xmp);
  if (m.png) push("PNG (textes)", m.png);
  if (m.comment) rows.push({ group: "JPEG", tag: "Commentaire", value: m.comment });

  // --- GPS
  let gps = null;
  const lat = toDecimal(t.gps.GPSLatitude, t.gps.GPSLatitudeRef), lon = toDecimal(t.gps.GPSLongitude, t.gps.GPSLongitudeRef);
  if (lat != null && lon != null && !(lat === 0 && lon === 0)) {
    gps = { lat: +lat.toFixed(6), lon: +lon.toFixed(6), alt: t.gps.GPSAltitude != null ? +(+t.gps.GPSAltitude).toFixed(1) : null,
      direction: t.gps.GPSImgDirection != null ? Math.round(t.gps.GPSImgDirection) : null };
  }

  // --- indices
  const findings = [];
  const F = (level, text) => findings.push({ level, text });
  const software = [t.ifd0.Software, xmp["xmp:CreatorTool"], xmp["stEvt:softwareAgent"], m.png?.Software].filter(Boolean).join(" ; ");
  const hasExif = Object.keys(t.ifd0).length + Object.keys(t.exif).length > 0;
  const width = decoded?.width || m.width, height = decoded?.height || m.height;

  if (!hasExif && !m.xmp && !Object.keys(m.iptc).length && !Object.keys(m.png || {}).length && !m.comment) {
    F("warn", "Aucune métadonnée EXIF / XMP / IPTC : image probablement passée par un réseau social, une messagerie ou un outil qui les efface. Chercher le fichier original.");
  }
  const aiPng = m.png && Object.keys(m.png).find((k) => /^(parameters|prompt|workflow|dream|sd-metadata|invokeai_metadata|negative_prompt)$/i.test(k));
  const dst = xmp["Iptc4xmpExt:DigitalSourceType"] || xmp["photoshop:DigitalSourceType"] || "";
  if (/trainedAlgorithmicMedia/i.test(dst)) F("alert", `Le XMP déclare une image générée${/composite/i.test(dst) ? " en partie" : ""} par IA (DigitalSourceType = ${dst.split("/").pop()}).`);
  if (aiPng) F("alert", `Le PNG contient un champ « ${aiPng} » typique des générateurs d'images IA (Stable Diffusion, ComfyUI…).`);
  if (AI_SOFT.test(software)) F("alert", `Logiciel associé à la génération d'images par IA : ${software}.`);
  if (m.c2pa) F("info", "Content Credentials (C2PA) présents : historique de création signé. À vérifier sur contentcredentials.org/verify.");
  if (EDITORS.test(software) && !AI_SOFT.test(software)) F("warn", `Passée par un logiciel de retouche ou d'export : ${software}. Cela n'implique pas une falsification (recadrage, export…).`);
  else if (software && !AI_SOFT.test(software)) F("info", `Logiciel : ${software}.`);

  const dOrig = exifDate(t.exif.DateTimeOriginal), dMod = exifDate(t.ifd0.DateTime);
  if (dOrig && dMod && Math.abs(dMod - dOrig) > 120000) {
    F("warn", `Date de modification (${t.ifd0.DateTime}) différente de la prise de vue (${t.exif.DateTimeOriginal}) : fichier réenregistré après coup.`);
  }
  const xmpDate = xmp["exif:DateTimeOriginal"] || xmp["photoshop:DateCreated"] || xmp["xmp:CreateDate"];
  if (dOrig && xmpDate) {
    const x = new Date(xmpDate.replace(/([+-]\d\d:\d\d|Z)$/, "Z").replace(/^(\d{4}-\d\d-\d\d)$/, "$1T00:00:00Z"));
    if (!isNaN(x) && Math.abs(x - dOrig) > 86400000 * 1.1) F("warn", `Dates EXIF et XMP incohérentes : ${t.exif.DateTimeOriginal} / ${xmpDate}.`);
  }
  if (dOrig) {
    const y = dOrig.getUTCFullYear();
    if (dOrig > Date.now() + 86400000) F("alert", `Date de prise de vue dans le futur (${t.exif.DateTimeOriginal}) : horloge de l'appareil fausse ou champ modifié.`);
    else if (y < 1995) F("warn", `Date de prise de vue très ancienne (${t.exif.DateTimeOriginal}) : souvent une horloge d'appareil jamais réglée.`);
    F("info", `Prise de vue : ${t.exif.DateTimeOriginal}${t.exif.OffsetTimeOriginal ? " (UTC" + t.exif.OffsetTimeOriginal + ")" : " (fuseau non précisé : heure de l'appareil)"}.`);
  }
  if (t.ifd0.Make || t.ifd0.Model) F("info", `Appareil : ${cameraName(t.ifd0.Make, t.ifd0.Model)}${t.exif.LensModel ? ", objectif " + t.exif.LensModel : ""}.`);
  const ex = [t.exif.PixelXDimension, t.exif.PixelYDimension];
  if (width && ex[0] && ex[1]) {
    const same = (ex[0] === width && ex[1] === height) || (ex[0] === height && ex[1] === width);
    if (!same) F("warn", `Dimensions déclarées dans l'EXIF (${ex[0]}×${ex[1]}) différentes de l'image réelle (${width}×${height}) : redimensionnée ou recadrée.`);
  }
  if (thumb && width && height) {
    const r1 = thumb.width / thumb.height, r2 = width / height;
    if (Math.abs(r1 - r2) > 0.05 && Math.abs(r1 - 1 / r2) > 0.05) {
      F("alert", "La vignette intégrée n'a pas le même cadrage que l'image : l'image a probablement été recadrée ou modifiée après la prise de vue. Compare les deux ci-dessous.");
    }
  }
  if (gps) F("warn", `Coordonnées GPS présentes (${gps.lat}, ${gps.lon}). Donnée sensible : ne publie pas la position d'un lieu privé.`);
  if (t.exif.BodySerialNumber || t.exif.CameraOwnerName) F("info", "Numéro de série ou propriétaire de l'appareil présents : utile pour relier plusieurs photos au même appareil.");
  if (m.error) F("warn", `Lecture partielle : ${m.error}`);

  return {
    file: { name: meta.name || "", source: meta.source || "", mime: meta.mime || "", size: buf.byteLength, format: m.format, sha256: hash,
      width, height, progressive: !!m.progressive, icc: !!m.icc },
    camera: { make: t.ifd0.Make, model: t.ifd0.Model, lens: t.exif.LensModel, serial: t.exif.BodySerialNumber },
    dates: { original: t.exif.DateTimeOriginal, digitized: t.exif.DateTimeDigitized, modified: t.ifd0.DateTime, offset: t.exif.OffsetTimeOriginal,
      gps: t.gps.GPSDateStamp ? `${t.gps.GPSDateStamp} ${pretty("GPSTimeStamp", t.gps.GPSTimeStamp)}` : undefined },
    gps, software, c2pa: !!m.c2pa, thumbnail: thumb, rows, findings,
  };
}

/** Résumé texte des métadonnées pour l'IA (sans l'image). */
export function summaryForAi(a) {
  const lines = [
    `Fichier : ${a.file.name || "(sans nom)"} · ${a.file.format} · ${a.file.width || "?"}×${a.file.height || "?"} px · ${(a.file.size / 1024).toFixed(0)} Ko · SHA-256 ${a.file.sha256.slice(0, 16)}…`,
    a.file.source ? `Provenance : ${a.file.source}` : "",
    a.thumbnail ? `Vignette intégrée : ${a.thumbnail.width}×${a.thumbnail.height}` : "Vignette intégrée : aucune",
    `C2PA : ${a.c2pa ? "présent" : "absent"}`,
    "", "INDICES CALCULÉS :", ...a.findings.map((f) => `- [${f.level}] ${f.text}`),
    "", "MÉTADONNÉES :", ...a.rows.slice(0, 160).map((r) => `- ${r.group} · ${r.tag} = ${r.value.slice(0, 300)}`),
  ];
  return lines.filter((l) => l !== "").join("\n");
}
