// ═══ ZIP 읽기 (브라우저 내장 압축 해제만 사용) ═══
const utf8 = new TextDecoder("utf-8");
function openZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("올바른 .note 파일이 아닙니다.");
  const total = view.getUint16(eocd + 10, true);
  let pos = view.getUint32(eocd + 16, true);
  const entries = new Map(), list = [];
  for (let i = 0; i < total && view.getUint32(pos, true) === 0x02014b50; i++) {
    const nameLen = view.getUint16(pos + 28, true);
    const name = utf8.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    const e = { name, method: view.getUint16(pos + 10, true), time: view.getUint32(pos + 12, true),
      crc: view.getUint32(pos + 16, true), size: view.getUint32(pos + 20, true),
      full: view.getUint32(pos + 24, true), lfh: view.getUint32(pos + 42, true) };
    list.push(e);
    if (!name.endsWith("/")) entries.set(name, e);
    pos += 46 + nameLen + view.getUint16(pos + 30, true) + view.getUint16(pos + 32, true);
  }
  function packed(name) {
    const e = entries.get(name);
    const start = e.lfh + 30 + view.getUint16(e.lfh + 26, true) + view.getUint16(e.lfh + 28, true);
    return bytes.subarray(start, start + e.size);
  }
  async function read(name) {
    const e = entries.get(name);
    if (!e) return null;
    const comp = packed(name);
    if (e.method === 0) return comp;
    if (e.method !== 8) throw new Error("지원하지 않는 압축 방식: " + e.method);
    if (typeof DecompressionStream === "undefined") throw new Error("최신 Chrome, Edge, Safari에서 열어 주세요.");
    const s = new Blob([comp]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(s).arrayBuffer());
  }
  return { names: [...entries.keys()], list, read, packed };
}

// ═══ Protobuf 정규 파서: [필드번호, 형식, 값] 목록 ═══
function parsePb(b) {
  const out = [], dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let p = 0;
  function varint() { // num: 일반 값, lo: 하위 32비트(색상용)
    let num = 0, lo = 0, mul = 1, sh = 0, c;
    do {
      if (p >= b.length) throw new Error("Protobuf 구조 오류");
      c = b[p++];
      num += (c & 127) * mul; mul *= 128;
      if (sh < 32) lo |= (c & 127) << sh;
      sh += 7;
    } while (c & 128);
    return { num, lo: lo >>> 0 };
  }
  while (p < b.length) {
    const tag = varint().num, fn = Math.floor(tag / 8), wt = tag % 8;
    if (wt === 0) out.push([fn, 0, varint()]);
    else if (wt === 2) {
      const n = varint().num;
      if (p + n > b.length) throw new Error("Protobuf 길이 오류");
      out.push([fn, 2, b.subarray(p, p + n)]); p += n;
    }
    else if (wt === 5) { out.push([fn, 5, dv.getFloat32(p, true)]); p += 4; }
    else if (wt === 1) { out.push([fn, 1, dv.getFloat64(p, true)]); p += 8; }
    else throw new Error("Protobuf 형식 오류");
  }
  return out;
}
function toObj(b) { // 같은 번호가 반복되면 마지막 값
  const o = {};
  for (const [fn, , v] of parsePb(b)) o[fn] = v;
  return o;
}
const str = v => v instanceof Uint8Array ? utf8.decode(v) : "";
const json = v => { try { return JSON.parse(str(v)); } catch { return null; } };

// ═══ #points: 획마다 (x, y, 기울기 2B, 필압 2B, 시간 4B) × n ═══
function parsePoints(b, map) {
  if (b.length < 52) return;
  const file = utf8.decode(b.subarray(40, 76)).trim();
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const idx = dv.getUint32(b.length - 4);
  for (let p = idx; p + 44 <= b.length - 4; p += 44) {
    const uid = utf8.decode(b.subarray(p, p + 36));
    const start = dv.getUint32(p + 36), len = dv.getUint32(p + 40);
    if (start + len > idx) continue;
    const n = Math.floor((len - 4) / 16);
    if (n < 1) continue;
    const a = new Float32Array(n * 3);
    for (let i = 0, q = start + 4; i < n; i++, q += 16) {
      a[i * 3] = dv.getFloat32(q); a[i * 3 + 1] = dv.getFloat32(q + 4);
      a[i * 3 + 2] = dv.getUint16(q + 10);
    }
    a.raw = b.subarray(start, start + len);
    map.set(uid, a); map.set(uid + file, a);
  }
}

// ═══ .note 해석 ═══
const HIGHLIGHT = new Set([15, 47]), IMAGES = new Set([19, 35]), STUB = 2000, PEN = 5;
const PENS = new Set([2, 5, 15, 46, 47, 49]), TEXT = 16, SHAPE = 40, TABLE = 406657105;
const KIND_NAME = { 23: "녹음", 39: "테이프", 41: "발췌", 45: "태그" };
const IDENT = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const pageOf = n => n.split("/").pop().split("#")[0];

async function parseNote(bytes) {
  const zip = openZip(bytes);
  const pick = f => zip.names.filter(f);
  const readAll = names => Promise.all(names.map(n => zip.read(n)));
  const warn = [];

  // 1. 배경
  const tn = pick(n => n.endsWith(".template_json"));
  async function readPaper(name) {
    const paper = { bg: "#FFFFFF", line: "#888888", lineW: 0.675, spacing: 0 };
    if (!name) return paper;
    try {
      const j = JSON.parse(utf8.decode(await zip.read(name))), pr = j.properties || {};
      const hex = c => "#" + ((c >>> 0) & 0xffffff).toString(16).padStart(6, "0");
      if (typeof pr.fillAttr?.color === "number") paper.bg = hex(pr.fillAttr.color);
      if (typeof pr.strokeAttr?.color === "number") paper.line = hex(pr.strokeAttr.color);
      if (pr.strokeAttr?.width > 0) paper.lineW = pr.strokeAttr.width;
      if (j.spacing > 10 && /line/i.test(pr.layoutType || "line")) paper.spacing = j.spacing;
    } catch { warn.push("배경 양식을 읽지 못했습니다"); }
    return paper;
  }
  const paper = tn.length ? await readPaper(tn[0]) : { bg: "#FCF6E4", line: "#888888", lineW: 0.675, spacing: 0 };

  // 2. 페이지(타일) 위치. 이름에 음수가 올 수 있음: Page[-1-2], Page[0--1]
  const rects = new Map();
  for (const b of await readAll(pick(n => n.includes("/virtual/page/pb/")))) {
    for (const [fn, wt, v] of parsePb(b)) {
      if (fn !== 1 || wt !== 2) continue;
      const o = toObj(v), r = json(o[6]);
      if (r) rects.set(str(o[1]), { x: r.left, y: r.top, w: r.right - r.left, h: r.bottom - r.top,
        pdf: str(o[9]) === "import_pdf" ? { file: str(o[10]).split("/").pop(), index: json(o[11])?.pageIndex || 0 } : null });
    }
  }
  let boundless = false;
  for (const b of await readAll(pick(n => n.includes("/virtual/doc/pb/"))))
    if (json(toObj(b)[9])?.sizeFormat === "BOUNDLESS") boundless = true;

  // 3. 페이지 순서·레이어
  let order = [], info = {};
  for (const b of await readAll(pick(n => n.endsWith("/note/pb/note_info")))) {
    for (const [fn, wt, v] of parsePb(b)) {
      if (fn !== 1 || wt !== 2) continue;
      for (const [, w2, x] of parsePb(v)) {
        if (w2 !== 2 || x[0] !== 123) continue;
        const j = json(x);
        if (j?.pageInfoMap) info = j.pageInfoMap;
        if (j?.pageNameList?.length && !order.length) order = j.pageNameList;
      }
    }
  }
  if (Object.values(info).some(p => (p.layerList || []).some(l => l.show === false)))
    warn.push("숨긴 레이어가 있는 노트입니다. 숨긴 내용이 보일 수 있습니다");

  // 4. 좌표
  const points = new Map();
  for (const b of await readAll(pick(n => n.endsWith("#points")))) parsePoints(b, points);

  // 5. 도형
  const shapeFiles = pick(n => n.includes("/shape/") && n.endsWith(".zip"));
  const tileRe = /^Page\[(-?\d+)-(-?\d+)\]$/;
  const pages = [...new Set(shapeFiles.map(pageOf))];
  if (!boundless && (pages.some(p => !tileRe.test(p)) || [...rects.values()].some(r => r.pdf))) {
    // 일반 노트: 페이지를 순서대로 아래로 이어 붙임
    const list = [...order.filter(p => pages.includes(p) || rects.has(p)), ...pages.filter(p => !order.includes(p) && !zip.names[0].startsWith(p + "/"))];
    let y = 0;
    for (const p of list) {
      const r = rects.get(p), w = r?.w || info[p]?.width || 1848, h = r?.h || info[p]?.height || 2960;
      const own = tn.find(n => n.endsWith(`/template/json/${p}.template_json`));
      rects.set(p, { x: 0, y, w, h, page: true, pdf: r?.pdf, paper: r?.pdf ? null : own ? await readPaper(own) : paper }); y += h + 60;
    }
  }
  const originOf = p => {
    const r = rects.get(p);
    if (r) return [r.x, r.y];
    const m = p.match(tileRe);
    if (m) return [m[2] * 2100, m[1] * 2100];
    warn.push("위치를 알 수 없는 페이지: " + p);
    return [0, 0];
  };
  const inner = await Promise.all(shapeFiles.map(async n => {
    const iz = openZip(await zip.read(n));
    return [pageOf(n), await Promise.all(iz.names.map(m => iz.read(m)))];
  }));
  const strokes = [], images = [], boxes = [], marks = [];
  let erased = 0;
  const lost = new Map(), miss = why => lost.set(why, (lost.get(why) || 0) + 1);
  for (const [page, files] of inner) {
    const [ox, oy] = originOf(page);
    for (const fb of files) for (const [fn, wt, v] of parsePb(fb)) {
      if (fn !== 1 || wt !== 2) continue;
      const o = toObj(v), type = o[12]?.num || 0;
      if (type === STUB) continue;                    // 옆 타일 획을 가리키는 표시일 뿐
      if (o[15]?.num === 1) { erased++; continue; }   // 지운 획
      const uid = str(o[1]), pts = points.get(uid + str(o[16])) || points.get(uid);
      const m = json(o[8])?.values || IDENT;
      if (IMAGES.has(type)) {
        const r = json(o[14]) || {}, bb = json(o[7]);
        const box = pts?.length >= 6 ? [pts[0], pts[1], pts[3] - pts[0], pts[4] - pts[1]] : null;
        if (!box && !bb) { miss("위치 정보 없는 스티커·이미지"); continue; }
        images.push({ uid, kind: type, page, m: box ? m : IDENT, box: box || [bb.left, bb.top, bb.right - bb.left, bb.bottom - bb.top],
          ox, oy, id: r.uniqueId, file: (r.relativePath || r.localPath || "").split("/").pop() });
        continue;
      }
      const argb = o[4] ? o[4].lo : 0xff000000;
      if (type === TABLE || type === TEXT) {
        const bb = json(o[7]), t = type === TABLE ? json(o[24]) : json(o[9]);
        const info = type === TABLE ? JSON.parse((t?.repo || t?.a)?.KEY_TABLE_INFO || "null") : t;
        if (!bb || !info) { miss("읽지 못한 표·글상자"); continue; }
        const b = { uid, kind: type, page, color: rgba(argb), box: [bb.left + ox, bb.top + oy, bb.right + ox, bb.bottom + oy] };
        if (type === TABLE) b.table = info;
        else { b.style = { ...info, textSize: (info.textSize || 40) * (Math.sqrt(Math.abs(m[0] * m[4] - m[1] * m[3])) || 1) }; b.paras = parseHtml(str(o[22]), str(o[10]), info); }
        boxes.push(b);
        continue;
      }
      if (type === SHAPE) {
        const fc = json(o[20])?.featureCollection, grow = Math.sqrt(Math.abs(m[0] * m[4] - m[1] * m[3])) || 1;
        const list = fc ? shapeLines(JSON.parse(fc), o[5] || 3) : null;
        if (!list?.length) { miss("읽지 못한 도형"); continue; }
        const w = (o[5] || 3) * grow, parts = [];
        const B = [Infinity, Infinity, -Infinity, -Infinity];
        for (const f of list) {
          const a = new Float32Array(f.pts.length * 3);
          f.pts.forEach(([x, y], i) => {
            const X = m[0] * x + m[1] * y + m[2] + ox, Y = m[3] * x + m[4] * y + m[5] + oy;
            a.set([X, Y, w], i * 3);
            B[0] = Math.min(B[0], X - w); B[1] = Math.min(B[1], Y - w); B[2] = Math.max(B[2], X + w); B[3] = Math.max(B[3], Y + w);
          });
          parts.push({ a, w, fill: f.fill === null ? null : rgba(f.fill) });
        }
        boxes.push({ uid, kind: type, page, color: rgba(argb), parts, box: B });
        continue;
      }
      if (type === 41) {                              // 발췌: 책에서 따온 자리를 점선으로
        const a = json(o[24]), ex = JSON.parse((a?.repo || a?.a)?.KEY_EXCERPT_INFO || "null");
        for (const q of ex?.rectList || []) marks.push({ box: [q.left + ox, q.top + oy, q.right + ox, q.bottom + oy], color: rgba((ex.color || 0) >>> 0) });
        continue;
      }
      if (type === 9) {                               // 책 글자를 골라 칠한 형광 표시
        const a = json(o[24]), hl = JSON.parse((a?.repo || a?.a)?.KEY_ANNOTATION_INFO || "null");
        if (!hl?.rectFList?.length) { miss("읽지 못한 형광 표시"); continue; }
        for (const q of hl.rectFList) marks.push({ fill: true, box: [q.left + ox, q.top + oy, q.right + ox, q.bottom + oy], color: rgba(argb) });
        continue;
      }
      if (!PENS.has(type)) { if (type !== 23) miss(`표시하지 못하는 ${KIND_NAME[type] || "항목(종류 " + type + ")"}`); continue; }
      if (!pts) { miss(`좌표 없는 항목(종류 ${type})`); continue; }
      const n = pts.length / 3, a = new Float32Array(pts.length);
      const base = (o[5] > 0 ? o[5] : 3) * (Math.sqrt(Math.abs(m[0] * m[4] - m[1] * m[3])) || 1), maxP = json(o[11])?.maxPressure || 32767;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, sum = 0;
      for (let i = 0; i < pts.length; i += 3) {
        const x = m[0] * pts[i] + m[1] * pts[i + 1] + m[2] + ox, y = m[3] * pts[i] + m[4] * pts[i + 1] + m[5] + oy;
        // 앱이 내보낸 PDF의 획 외곽선에서 역산한 필압→굵기 관계
        const w = type === PEN ? base * (0.26 + 0.91 * Math.min(1, pts[i + 2] / maxP)) : base;
        a[i] = x; a[i + 1] = y; a[i + 2] = w; sum += w;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
      const attr = json(o[24])?.a || {};
      strokes.push({ uid, kind: type, page, a, w: sum / n, vary: type === PEN && (argb >>> 24) === 255,
        color: rgba(argb),
        under: HIGHLIGHT.has(type) || attr.KEY_UNDER_CONTENT === true,
        cap: attr.KEY_ROUND_CORNER === false ? "butt" : "round",
        box: [x0 - base, y0 - base, x1 + base, y1 + base] });
    }
  }

  // 6. 스티커·이미지
  const resName = new Map();
  for (const b of await readAll(pick(n => n.includes("/resource/pb/"))))
    for (const [fn, wt, v] of parsePb(b)) if (fn === 1 && wt === 2) {
      const o = toObj(v); resName.set(str(o[1]), str(o[8]).split("/").pop());
    }
  // resource 폴더를 우선하되, 다른 폴더에 있어도 파일 이름으로 찾음
  const data = new Map();
  for (const n of zip.names) {
    const base = n.split("/").pop();
    if (n.includes("/resource/data/") || !data.has(base)) data.set(base, n);
  }
  const bitmaps = new Map();
  for (const im of images) {
    if (!data.has(im.file)) im.file = resName.get(im.id) || im.file;
    if (!data.has(im.file)) miss("노트 파일 안에 원본이 없는 스티커·이미지");
    else {
      if (!bitmaps.has(im.file)) bitmaps.set(im.file, await loadImage(await zip.read(data.get(im.file))));
      im.img = bitmaps.get(im.file);
      if (!im.img) miss(`열지 못한 스티커·이미지(${im.file.split(".").pop()})`);
    }
    const [x, y, w, h] = im.box, X = [], Y = [];
    for (const [u, v] of [[x, y], [x + w, y], [x, y + h], [x + w, y + h]]) {
      X.push(im.m[0] * u + im.m[1] * v + im.m[2] + im.ox); Y.push(im.m[3] * u + im.m[4] * v + im.m[5] + im.oy);
    }
    im.bounds = [Math.min(...X), Math.min(...Y), Math.max(...X), Math.max(...Y)];
  }
  for (const [why, n] of lost) warn.push(`${why} ${n}개`);
  const readPdf = f => { const n = zip.names.find(n => n.endsWith("/resource/content/" + f)) || zip.names.find(n => n.endsWith("/" + f)); return n ? zip.read(n) : null; };
  return { bytes, boundless, rects, marks, readPdf, pdfs: new Map(), points, originOf, paper, strokes, images, boxes, erased, warn, tiles: pages.length,
    sheets: [...rects.values()].filter(r => r.page) };
}
const rgba = c => `rgba(${c >>> 16 & 255},${c >>> 8 & 255},${c & 255},${(c >>> 24) / 255})`;
// 도형(선·화살표·다각형·원)을 꺾은선으로
function shapeLines(fc, w) {
  const out = [];
  for (const f of fc.features || []) {
    const g = f.geometry || {}, c = g.coordinates || [], fa = f.properties?.fillAttr;
    const fill = fa?.enableColor ? fa.color >>> 0 : null;
    let pts = null;
    if (g.type === "Polygon") pts = c.length ? [c[0][0], ...c.map(e => e[1])] : null;
    else if (g.type === "LineString" || g.type === "BidirectionalLine") pts = c;
    else if (g.type === "MultiPoint" && f.properties?.subType === "Oval" && c.length === 2) {
      const [[x0, y0], [x1, y1]] = c;
      pts = Array.from({ length: 97 }, (_, i) => [(x0 + x1) / 2 + (x1 - x0) / 2 * Math.cos(i * Math.PI / 48), (y0 + y1) / 2 + (y1 - y0) / 2 * Math.sin(i * Math.PI / 48)]);
    }
    if (!pts || pts.length < 2) return null;
    out.push({ pts, fill });
    const head = (tip, tail) => {
      const d = Math.hypot(tip[0] - tail[0], tip[1] - tail[1]) || 1, ux = (tip[0] - tail[0]) / d, uy = (tip[1] - tail[1]) / d;
      const bx = tip[0] - 2.45 * w * ux, by = tip[1] - 2.45 * w * uy, h = 2.2 * w;
      out.push({ pts: [[bx - h * uy, by + h * ux], tip, [bx + h * uy, by - h * ux]], fill: null });
    };
    if (g.drawEndArrow) head(pts.at(-1), pts.at(-2));
    if (g.drawStartArrow) head(pts[0], pts[1]);
  }
  return out;
}
// 글상자: 줄마다 [글, 굵게, 기울임, 밑줄, 색] 조각
function parseHtml(html, plain, st) {
  const base = { b: !!st.isTextBold, i: !!st.isTextItalic, u: !!st.isTextUnderline, c: null };
  const side = ["left", "right", "center"][st.alignType] || "left";
  if (!html) return plain.replace(/\n+$/, "").split("\n").map(t => ({ align: side, runs: [{ t, ...base }] }));
  const out = [];
  let cur = null;
  const open = al => out.push(cur = { align: al || side, runs: [] });
  (function walk(n, f, al) {
    for (const k of n.childNodes) {
      if (k.nodeType === 3) { if (k.data.trim() || cur) { if (!cur) open(al); cur.runs.push({ t: k.data.replace(/\n/g, " "), ...f }); } continue; }
      if (k.nodeType !== 1) continue;
      const tag = k.nodeName, css = k.style || {}, g = { ...f };
      if (tag === "BR") { if (!cur) open(al); open(al); continue; }
      if (tag === "B" || tag === "STRONG" || css.fontWeight === "bold") g.b = true;
      if (tag === "I" || tag === "EM" || css.fontStyle === "italic") g.i = true;
      if (tag === "U" || /underline/.test(css.textDecoration || "")) g.u = true;
      g.c = k.getAttribute("color") || css.color || g.c;
      const isBlock = /^(DIV|P|LI|UL|OL|H\d)$/.test(tag);
      if (isBlock && tag !== "UL" && tag !== "OL") open(k.getAttribute("align") || css.textAlign || al);
      walk(k, g, isBlock ? k.getAttribute("align") || css.textAlign || al : al);
      if (isBlock) cur = null;
    }
  })(new DOMParser().parseFromString(html, "text/html").body, base, side);
  return out;
}
// 확장자가 아니라 파일 내용으로 종류를 판별
function imageType(b) {
  const at = (i, s) => [...s].every((c, k) => b[i + k] === c.charCodeAt(0));
  if (at(1, "PNG")) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (at(0, "GIF8")) return "image/gif";
  if (at(0, "RIFF") && at(8, "WEBP")) return "image/webp";
  if (at(4, "ftypavif")) return "image/avif";
  if (at(0, "BM")) return "image/bmp";
  return /<svg[\s>]/i.test(utf8.decode(b.subarray(0, 4096))) ? "image/svg+xml" : null;
}
function tryImage(src) {
  return new Promise(res => {
    const img = new Image();
    img.onload = () => res(img); img.onerror = () => res(null); img.src = src;
  });
}
// 창에 따라 blob 주소를 막기도 하므로 data 주소로 먼저 열고, 안 되면 blob으로 연다
async function loadImage(bytes) {
  const type = imageType(bytes);
  if (!type) return null;
  if (type === "image/svg+xml") {   // 크기가 안 적힌 SVG는 일부 브라우저에서 그려지지 않음
    const doc = new DOMParser().parseFromString(utf8.decode(bytes), "image/svg+xml"), el = doc.documentElement;
    const vb = (el.getAttribute("viewBox") || "").trim().split(/[\s,]+/).map(Number);
    if (el.nodeName === "svg" && vb.length === 4 && !(parseFloat(el.getAttribute("width")) > 0 && !/%/.test(el.getAttribute("width")))) {
      el.setAttribute("width", vb[2]); el.setAttribute("height", vb[3]);
      bytes = new TextEncoder().encode(new XMLSerializer().serializeToString(doc));
    }
  }
  let s = "";
  for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
  return await tryImage(`data:${type};base64,${btoa(s)}`) || await tryImage(URL.createObjectURL(new Blob([bytes], { type })));
}

// ═══ 그리기 준비: 구역별로 묶어 화면에 보이는 곳만 그림 ═══
// skip: 지금 끌고 있는 것(따로 그림)
function prepare(note, skip) {
  const cells = new Map(), CELL = 1050;
  const B = [Infinity, Infinity, -Infinity, -Infinity];
  const old = new Map((note.cells || []).map(c => [c.key, c]));
  const live = s => !s.gone && !skip?.has(s);
  for (const s of note.strokes) {
    if (!s.gone) grow(B, s.box);
    if (s.under || !live(s)) continue;
    const k = Math.floor((s.box[0] + s.box[2]) / 2 / CELL) + "," + Math.floor((s.box[1] + s.box[3]) / 2 / CELL);
    let c = cells.get(k);
    if (!c) cells.set(k, c = { key: k, box: [Infinity, Infinity, -Infinity, -Infinity], strokes: [] });
    grow(c.box, s.box); c.strokes.push(s);
  }
  for (const i of note.images) if (!i.gone) grow(B, i.bounds);
  for (const i of note.boxes) if (!i.gone) grow(B, i.box);
  if (note.sheets.length) { B[0] = B[1] = Infinity; B[2] = B[3] = -Infinity; }    // 쪽 노트는 쪽 크기에 맞춤
  for (const s of note.sheets) grow(B, [s.x, s.y, s.x + s.w, s.y + s.h]);
  if (B[0] < B[2]) note.bounds = B;
  // 바뀌지 않은 구역은 만들어 둔 그림 경로를 다시 씀
  note.cells = [...cells.values()].map(c => {
    const o = old.get(c.key);
    return o && !o.dirty && o.strokes.length === c.strokes.length && o.strokes.every((s, i) => s === c.strokes[i]) ? o : c;
  });
  note.under = note.strokes.filter(s => s.under && live(s));
  note.seenImages = note.images.filter(live); note.seenBoxes = note.boxes.filter(live);
}
const grow = (t, b) => { t[0] = Math.min(t[0], b[0]); t[1] = Math.min(t[1], b[1]); t[2] = Math.max(t[2], b[2]); t[3] = Math.max(t[3], b[3]); };
function polyline(path, a) {
  path.moveTo(a[0], a[1]);
  if (a.length === 3) path.lineTo(a[0] + 0.01, a[1]);
  for (let i = 3; i < a.length; i += 3) path.lineTo(a[i], a[i + 1]);
}
// 같은 색이 이어지는 획을 한 묶음으로. fine=true면 필압 굵기를 0.5 단위로 반영
function runsOf(cell, fine) {
  const key = fine ? "fine" : "coarse";
  if (cell[key]) return cell[key];
  const runs = [];
  let run = null;
  for (const s of cell.strokes) {
    const solid = s.color.endsWith(",1)");
    if (!run || run.color !== s.color || !solid) runs.push(run = { color: s.color, paths: new Map() });
    const put = w => {
      const q = Math.max(0.5, Math.round(w * 2) / 2);
      let p = run.paths.get(q);
      if (!p) run.paths.set(q, p = new Path2D());
      return p;
    };
    const a = s.a;
    if (!fine || !s.vary || a.length === 3) { polyline(put(s.w), a); continue; }
    let last = null;
    for (let i = 3; i < a.length; i += 3) {
      const p = put((a[i - 1] + a[i + 2]) / 2);
      if (p !== last) p.moveTo(a[i - 3], a[i - 2]);
      p.lineTo(a[i], a[i + 1]); last = p;
    }
  }
  return cell[key] = runs;
}
const hit = (a, b) => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];

// k: 1단위당 픽셀, (ox, oy): 화면 왼쪽 위의 노트 좌표
function paint(g, W, H, k, ox, oy, note, lines) {
  const view = [ox, oy, ox + W / k, oy + H / k], { paper } = note;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.fillStyle = note.sheets.length ? "#D9DCE1" : paper.bg; g.fillRect(0, 0, W, H);
  const rule = (p, x0, x1, top, y0, y1, skip) => {        // 줄 배경
    if (!lines || !p.spacing || p.spacing * k <= 5) return;
    const px = p.lineW * k;
    g.strokeStyle = p.line; g.lineWidth = Math.max(1, px); g.globalAlpha = Math.max(0.35, Math.min(1, px));
    g.beginPath();
    for (let i = Math.max(skip ? 1 : -Infinity, Math.ceil((Math.max(y0, view[1]) - top) / p.spacing)); top + i * p.spacing <= Math.min(y1, view[3]); i++) {
      const y = Math.round((top + i * p.spacing - oy) * k) + 0.5;
      g.moveTo((x0 - ox) * k, y); g.lineTo((x1 - ox) * k, y);
    }
    g.stroke(); g.globalAlpha = 1;
  };
  if (!note.sheets.length) rule(paper, view[0], view[2], 0, view[1], view[3]);
  for (const s of note.sheets) {
    if (!hit([s.x, s.y, s.x + s.w, s.y + s.h], view)) continue;
    const at = [(s.x - ox) * k, (s.y - oy) * k, s.w * k, s.h * k];
    g.fillStyle = s.pdf ? "#FFFFFF" : s.paper.bg; g.fillRect(...at);
    if (s.pic) { s.used = performance.now(); if (Math.abs(s.pic.width - at[2]) < 1) g.drawImage(s.pic, Math.round(at[0]), Math.round(at[1])); else g.drawImage(s.pic, ...at); if (s.crop) { const c = s.crop.box; g.drawImage(s.crop.pic, (c[0] - ox) * k, (c[1] - oy) * k, (c[2] - c[0]) * k, (c[3] - c[1]) * k); } }
    else if (s.crop) { const c = s.crop.box; g.drawImage(s.crop.pic, (c[0] - ox) * k, (c[1] - oy) * k, (c[2] - c[0]) * k, (c[3] - c[1]) * k); }
    else if (s.pdf) {
      g.fillStyle = "#5F6672"; g.font = "600 15px sans-serif"; g.textAlign = "center";
      g.fillText(s.bad ? "이 쪽은 그리지 못했습니다" : "책을 그리는 중…", at[0] + at[2] / 2, Math.max(at[1] + 60, Math.min(H / 2, at[1] + at[3] - 20))); g.textAlign = "left";
    }
    else rule(s.paper, s.x, s.x + s.w, s.y, s.y, s.y + s.h, true);
    g.strokeStyle = "rgba(0,0,0,.25)"; g.lineWidth = 1; g.strokeRect(...at);
  }
  paintInk(g, k, ox, oy, note, view);
}
function paintInk(g, k, ox, oy, note, view) {
  const world = () => g.setTransform(k, 0, 0, k, -ox * k, -oy * k);
  world(); g.lineJoin = "round";
  for (const s of note.under) {                       // 형광펜: 글씨 아래
    if (!hit(s.box, view)) continue;
    if (!s.path) polyline(s.path = new Path2D(), s.a);
    g.lineCap = s.cap; g.strokeStyle = s.color; g.lineWidth = s.w; g.stroke(s.path);
  }
  for (const i of note.seenImages) {
    if (!hit(i.bounds, view)) continue;
    g.translate(i.ox, i.oy); g.transform(i.m[0], i.m[3], i.m[1], i.m[4], i.m[2], i.m[5]);
    if (i.img) g.drawImage(i.img, ...i.box);
    else {                                            // 못 연 스티커는 자리를 점선으로 표시
      g.strokeStyle = "#B3261E"; g.lineWidth = 1.5 / k; g.setLineDash([6 / k, 4 / k]);
      g.strokeRect(...i.box); g.setLineDash([]);
    }
    world();
  }
  for (const m of note.marks || []) if (hit(m.box, view)) {
    if (m.fill) { g.globalCompositeOperation = "multiply"; g.fillStyle = m.color; g.fillRect(m.box[0], m.box[1], m.box[2] - m.box[0], m.box[3] - m.box[1]); g.globalCompositeOperation = "source-over"; continue; }
    g.strokeStyle = m.color; g.lineWidth = 4; g.setLineDash([4, 8]); g.strokeRect(m.box[0], m.box[1], m.box[2] - m.box[0], m.box[3] - m.box[1]); g.setLineDash([]);
  }
  for (const b of note.seenBoxes) if (hit(b.box, view)) paintBox(g, b);
  g.lineCap = "round";
  const fine = k > 0.3;
  for (const c of note.cells) {
    if (!hit(c.box, view)) continue;
    for (const r of runsOf(c, fine)) {
      g.strokeStyle = r.color;
      for (const [w, p] of r.paths) { g.lineWidth = Math.max(w, 0.7 / k); g.stroke(p); }
    }
  }
}

// 표의 선과 칸 색
function tableParts(b) {
  const t = b.table, [x0, y0, x1, y1] = b.box, w = t.tableAttr?.strokeWidth || 1;
  const cut = (sizes, a, z) => { const sum = sizes.reduce((p, q) => p + q, 0) || 1, r = [a]; for (const v of sizes) r.push(r.at(-1) + v / sum * (z - a)); return r; };
  const X = cut(t.colWidths, x0 + w / 2, x1 - w / 2), Y = cut(t.rowHeights, y0 + w / 2, y1 - w / 2), rects = [];
  for (const c of (t.cells || []).flat()) {
    if (c.isMerged && !(c.rowSpan > 1 || c.colSpan > 1)) continue;
    const x = X[c.startCol], y = Y[c.startRow];
    const head = (t.tableAttr?.colTitleEnable && c.startRow === 0) || (t.tableAttr?.rowTitleEnable && c.startCol === 0);
    rects.push({ x, y, w: X[Math.min(X.length - 1, c.startCol + Math.max(1, c.colSpan || 1))] - x, h: Y[Math.min(Y.length - 1, c.startRow + Math.max(1, c.rowSpan || 1))] - y,
      fill: c.fillColorEnable ? rgba(c.fillColor >>> 0) : null, head });
  }
  return { w, color: rgba((t.tableAttr?.strokeColor ?? -16777216) >>> 0), rects };
}
const textFont = (r, size) => `${r.i ? "italic " : ""}${r.b ? "bold " : ""}${size}px Roboto, "Noto Sans KR", "Malgun Gothic", "Apple SD Gothic Neo", sans-serif`;
function textLines(g, b) {    // 글상자 너비에 맞춰 줄을 나눔
  const size = b.style.textSize || 40, maxW = b.box[2] - b.box[0], out = [];
  for (const p of b.paras) {
    let l;
    const open = () => out.push(l = { runs: [], w: 0, align: p.align });
    open();
    for (const r of p.runs) for (const word of r.t.match(/\S+\s*|\s+/g) || []) {
      g.font = textFont(r, size);
      const put = t => { const w = g.measureText(t).width; l.runs.push({ ...r, t, w }); l.w += w; }, need = g.measureText(word.trimEnd()).width;
      if (l.w && l.w + need > maxW + 1) open();
      if (need <= maxW + 1) { put(word); continue; }
      for (const ch of word) { if (l.w && l.w + g.measureText(ch).width > maxW + 1) open(); put(ch); }
    }
  }
  return out;
}
function paintBox(g, b) {
  if (b.table) {
    const t = tableParts(b);
    g.lineWidth = Math.max(t.w, 0.7 / g.getTransform().a); g.strokeStyle = t.color;
    for (const r of t.rects) {
      if (r.fill) { g.fillStyle = r.fill; g.fillRect(r.x, r.y, r.w, r.h); }
      g.strokeRect(r.x, r.y, r.w, r.h);
    }
  } else if (b.parts) {
    g.lineCap = "round"; g.strokeStyle = b.color;
    for (const p of b.parts) {
      const path = new Path2D(); polyline(path, p.a);
      if (p.fill) { g.fillStyle = p.fill; g.fill(path); }
      g.lineWidth = p.w; g.stroke(path);
    }
  } else {
    const size = b.style.textSize || 40, maxW = b.box[2] - b.box[0], gap = b.style.textSpacing || 1;
    let y = b.box[1] + size * 1.056;
    g.textBaseline = "alphabetic";
    for (const l of textLines(g, b)) {
      let x = b.box[0] + (l.align === "right" ? maxW - l.w : l.align === "center" ? (maxW - l.w) / 2 : 0);
      for (const r of l.runs) {
        g.font = textFont(r, size); g.fillStyle = r.c || b.color; g.fillText(r.t, x, y);
        if (r.u) g.fillRect(x, y + size * 0.1, r.w, size * 0.05);
        x += r.w;
      }
      y += size * 1.172 * gap;
    }
  }
}

const baseName = () => note.name.replace(/\.(note|zip|pdf)$/i, "");
function download(blob, name) {
  const a = document.createElement("a");
  a.download = name; a.href = URL.createObjectURL(blob); a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
// 저장할 곳을 먼저 고르고, 다 만든 뒤에 씀. 고르는 창이 없는 브라우저에서는 다운로드 폴더로
const nowStamp = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(5, 19).replace(/[-:]/g, "").replace("T", "_");
async function saveAs(name, type, make) {        // 돌려주는 값: 저장한 이름, 취소하면 null
  const ext = name.match(/\.\w+$/)[0];
  let h = null, blank = false;
  if (window.showSaveFilePicker) try {
    h = await showSaveFilePicker({ id: "starnote", ...(openedAt ? { startIn: openedAt } : {}), suggestedName: name, types: [{ description: ext.slice(1).toUpperCase() + " 파일", accept: { [type]: [ext] } }] });
    blank = (await h.getFile()).size === 0;
  } catch (e) { if (e.name === "AbortError") return null; console.warn(e); h = null; }
  try {
    const blob = await make();
    if (!h) { download(blob, name); return { name, where: "다운로드 폴더" }; }
    const w = await h.createWritable();          // 끝까지 다 써야 실제 파일이 바뀜
    try { await w.write(blob); await w.close(); } catch (e) { await w.abort().catch(() => {}); throw e; }
    if ((await h.getFile()).size !== blob.size) throw new Error("파일이 끝까지 저장되지 않았습니다");
    return { name: h.name, where: "고른 폴더" };
  } catch (e) { if (h && blank) await h.remove?.().catch(() => {}); throw e; }     // 실패하면 빈 파일을 남기지 않음
}
async function squeeze(b, how) {
  return new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new CompressionStream(how))).arrayBuffer());
}
const enc = new TextEncoder();
function concat(list) {
  const out = new Uint8Array(list.reduce((n, b) => n + b.length, 0));
  let p = 0;
  for (const b of list) { out.set(b, p); p += b.length; }
  return out;
}

// ═══ ZIP 쓰기 ═══
const CRC = Array.from({ length: 256 }, (_, n) => { for (let i = 0; i < 8; i++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
function crc32(b) { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
// 항목: { name, time, data } 또는 압축된 그대로 { name, time, packed, method, crc, full }
async function writeZip(items) {
  const parts = [], central = [];
  let at = 0;
  for (const f of items) {
    const name = enc.encode(f.name);
    let { packed, method, crc, full } = f;
    if (!packed) {
      full = f.data.length; crc = crc32(f.data);
      method = full && !f.store ? 8 : 0;
      packed = method ? await squeeze(f.data, "deflate-raw") : f.data;
    }
    const h = new DataView(new ArrayBuffer(30)), c = new DataView(new ArrayBuffer(46));
    h.setUint32(0, 0x04034b50, true); c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true);
    for (const [v, o] of [[h, 4], [c, 6]]) {
      v.setUint16(o, 20, true); v.setUint16(o + 2, 2048, true); v.setUint16(o + 4, method, true); v.setUint32(o + 6, f.time, true);
      v.setUint32(o + 10, crc, true); v.setUint32(o + 14, packed.length, true); v.setUint32(o + 18, full, true); v.setUint16(o + 22, name.length, true);
    }
    c.setUint32(42, at, true);
    parts.push(new Uint8Array(h.buffer), name, packed); central.push(new Uint8Array(c.buffer), name);
    at += 30 + name.length + packed.length;
  }
  if (items.length > 65534) throw new Error("파일이 너무 많은 노트입니다");
  const dir = concat(central), e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, items.length, true); e.setUint16(10, items.length, true);
  e.setUint32(12, dir.length, true); e.setUint32(16, at, true);
  return concat([...parts, dir, new Uint8Array(e.buffer)]);
}

// ═══ Protobuf 쓰기: 바꿀 칸만 바꾸고 나머지는 원래 바이트 그대로 ═══
function varint(n) { const o = []; while (n > 127) { o.push(n % 128 | 128); n = Math.floor(n / 128); } o.push(n); return Uint8Array.from(o); }
// 색은 음수가 될 수 있는 정수라 64비트로 늘려 적음
function varint64(n) { let v = BigInt.asUintN(64, BigInt(n)); const o = []; while (v > 127n) { o.push(Number(v & 127n) | 128); v >>= 7n; } o.push(Number(v)); return Uint8Array.from(o); }
const fInt = (fn, n) => concat([varint(fn * 8), varint(n)]);
const fBytes = (fn, b) => { if (typeof b === "string") b = enc.encode(b); return concat([varint(fn * 8 + 2), varint(b.length), b]); };
function split(b) {           // [칸 번호, 칸 전체 바이트]
  const out = [];
  let p = 0;
  const num = () => { let n = 0, m = 1, c; do { c = b[p++]; n += (c & 127) * m; m *= 128; } while (c & 128); return n; };
  while (p < b.length) {
    const s = p, tag = num(), wt = tag % 8;
    if (wt === 0) num(); else if (wt === 1) p += 8; else if (wt === 5) p += 4; else if (wt === 2) { const n = num(); p += n; } else throw new Error("Protobuf 형식 오류");
    out.push([Math.floor(tag / 8), b.subarray(s, p)]);
  }
  return out;
}
function patch(b, map) {      // map: { 칸 번호: 새 바이트 | null(삭제) }
  const left = new Map(Object.entries(map).map(([k, v]) => [+k, v])), out = [];
  for (const [fn, raw] of split(b)) {
    for (const [k, v] of left) if (k < fn && v) { out.push(v); left.delete(k); }
    if (left.has(fn)) { if (left.get(fn)) out.push(left.get(fn)); left.set(fn, null); } else out.push(raw);
  }
  for (const v of left.values()) if (v) out.push(v);
  return concat(out);
}

// ═══ 새 .note로 저장 ═══
const TILE = 2100;
// 모든 조각이 2100×2100 격자에 맞는 무한노트만 새 조각을 만들어 넓힐 수 있음
const REACH = 30;             // 지금 있는 조각에서 이만큼까지
function gridOf(note) {
  if (note.grid !== undefined) return note.grid;
  let g = null;
  if (note.boundless) for (const [id, r] of note.rects) {
    const m = id.match(/^Page\[(-?\d+)-(-?\d+)\]$/);
    if (!m) continue;
    if (r.w !== TILE || r.h !== TILE || r.x !== m[2] * TILE || r.y !== m[1] * TILE) { g = null; break; }
    g ||= [Infinity, Infinity, -Infinity, -Infinity];
    grow(g, [+m[2], +m[1], +m[2], +m[1]]);
  }
  return note.grid = g;
}
const cellOf = v => Math.floor(v / TILE), tileId = (r, c) => `Page[${r}-${c}]`;
function reachable(note, x, y) {
  const g = gridOf(note), c = cellOf(x), r = cellOf(y);
  return !!tileAt(note, x, y) || (!!g && c >= g[0] - REACH && c <= g[2] + REACH && r >= g[1] - REACH && r <= g[3] + REACH);
}
function tileAt(note, x, y) {
  for (const [id, r] of note.rects) if (/^Page\[/.test(id) && x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) return id;
  return null;
}
async function saveNote(note) {
  const zip = openZip(note.bytes), now = Date.now(), root = zip.list[0].name.split("/")[0];
  const edits = new Map();
  for (const s of [...note.strokes, ...note.images, ...note.boxes])
    if (!s.fresh && (s.gone || Math.hypot(s.dx || 0, s.dy || 0) > 0.001)) edits.set(s.uid, s);
  const typed = note.boxes.filter(b => b.fresh && !b.gone);
  if (!edits.size && !typed.length) throw new Error("바뀐 내용이 없습니다");

  // 1. 도형 목록을 모두 읽고, 옆 조각의 참조 표시를 원본별로 모음
  const lists = [], stubs = new Map();
  for (const f of zip.list) {
    if (!f.name.startsWith(root + "/shape/") || !f.name.endsWith(".zip")) continue;
    const iz = openZip(await zip.read(f.name)), inner = iz.list.filter(i => !i.name.endsWith("/"));
    if (inner.length !== 1) throw new Error("예상과 다른 목록 구조입니다");
    const [page, layer, ts] = f.name.split("/").pop().slice(0, -4).split("#");
    const l = { file: f, page, layer, ts: +ts, inner: inner[0], recs: split(await iz.read(inner[0].name)).map(([, raw]) => {
      const body = parsePb(raw)[0][2], o = toObj(body);
      return { body, o, uid: str(o[1]) };
    }) };
    lists.push(l);
    for (const r of l.recs) if (r.o[12]?.num === STUB && r.o[15]?.num !== 1) {
      const id = json(r.o[26])?.shapeReferenceBean?.shapeId;
      if (id) stubs.set(id, [...(stubs.get(id) || []), { l, r }]);
    }
  }
  const set = (l, r, map) => { r.body = patch(r.body, { 3: fInt(3, now), ...map }); l.changed = true; };

  // 필요한 조각이 없으면 새로 만들고, 있던 조각과 이어지게 사이도 채움
  const rects = new Map(note.rects), made = [], grid = gridOf(note);
  function need(row, col) {
    if (!grid || rects.has(tileId(row, col))) return;
    let near = null, best = Infinity;
    for (const id of rects.keys()) {
      const m = id.match(/^Page\[(-?\d+)-(-?\d+)\]$/);
      if (!m) continue;
      const d = Math.abs(m[1] - row) + Math.abs(m[2] - col);
      if (d < best) { best = d; near = [+m[1], +m[2]]; }
    }
    let [a, b] = near;
    while (a !== row || b !== col) {
      if (b !== col) b += Math.sign(col - b); else a += Math.sign(row - a);
      const id = tileId(a, b);
      if (!rects.has(id)) { rects.set(id, { x: b * TILE, y: a * TILE, w: TILE, h: TILE }); made.push([id, a, b]); }
    }
  }
  // 2. 편집 반영
  const fresh = new Map();    // 조각별로 새로 더할 기록과 좌표
  const freshOf = page => {
    if (!fresh.has(page)) {
      const l = lists.filter(l => l.page === page).sort((a, b) => b.ts - a.ts)[0];
      fresh.set(page, { list: l, layer: l?.layer || crypto.randomUUID(), file: crypto.randomUUID(), recs: [], segs: [] });
    }
    return fresh.get(page);
  };
  const EMPTY = new Uint8Array(4), count = { del: 0, stay: 0, cross: 0 };
  for (const l of lists) for (const r of [...l.recs]) {
    const s = edits.get(r.uid);
    if (!s || r.o[15]?.num === 1 || r.o[12]?.num === STUB) continue;
    edits.delete(r.uid);
    const mine = stubs.get(r.uid) || [], kill = () => { set(l, r, { 15: fInt(15, 1) }); for (const q of mine) set(q.l, q.r, { 15: fInt(15, 1) }); };
    if (s.gone) { kill(); count.del++; continue; }
    const b = json(r.o[7]), m = json(r.o[8]) || { isEmpty: false, values: [...IDENT] }, [ox, oy] = note.originOf(l.page);
    const moved = (page, dx, dy) => {
      const [nx, ny] = note.originOf(page), ex = dx + ox - nx, ey = dy + oy - ny, v = [...m.values];
      v[2] += ex; v[5] += ey;
      return { box: { ...b, left: b.left + ex, right: b.right + ex, top: b.top + ey, bottom: b.bottom + ey }, mat: { ...m, isEmpty: false, values: v } };
    };
    const pad = 2 * (r.o[5] || 1);
    const tiles = (dx, dy) => [...rects].filter(([id, t]) => /^Page\[/.test(id) && b.left + ox + dx - pad < t.x + t.w && b.right + ox + dx + pad > t.x && b.top + oy + dy - pad < t.y + t.h && b.bottom + oy + dy + pad > t.y).map(t => t[0]);
    if (grid) for (let a = cellOf(b.top + oy + s.dy); a <= cellOf(b.bottom + oy + s.dy); a++)
      for (let c = cellOf(b.left + ox + s.dx); c <= cellOf(b.right + ox + s.dx); c++) need(a, c);
    const after = note.boundless ? tiles(s.dx, s.dy) : [l.page];
    if (!mine.length && after.length === 1 && after[0] === l.page) {        // 같은 조각 안: 위치만 바꿈
      const q = moved(l.page, s.dx, s.dy);
      set(l, r, { 7: fBytes(7, JSON.stringify(q.box)), 8: fBytes(8, JSON.stringify(q.mat)) });
      count.stay++; continue;
    }
    if (!note.boundless) {                      // 쪽 노트: 이웃 쪽의 참조 표시도 같은 만큼 옮김
      const q = moved(l.page, s.dx, s.dy);
      set(l, r, { 7: fBytes(7, JSON.stringify(q.box)), 8: fBytes(8, JSON.stringify(q.mat)) });
      for (const t of mine) { const c = json(t.r.o[7]); set(t.l, t.r, { 7: fBytes(7, JSON.stringify({ ...c, left: c.left + s.dx, right: c.right + s.dx, top: c.top + s.dy, bottom: c.bottom + s.dy })) }); }
      count.stay++; continue;
    }
    // 조각이 바뀌거나 경계에 걸침: 원래 것은 지운 것으로 표시하고, 새 조각에 새 기록을 만듦
    const home = tileAt({ rects }, (b.left + b.right) / 2 + ox + s.dx, (b.top + b.bottom) / 2 + oy + s.dy);
    if (!home) throw new Error("노트 밖으로 옮긴 항목이 있습니다");
    const q = moved(home, s.dx, s.dy), F = freshOf(home), id = crypto.randomUUID(), [hx, hy] = note.originOf(home), refs = [];
    for (const t of after) if (t !== home) {
      const [tx, ty] = note.originOf(t), G = freshOf(t), sid = crypto.randomUUID(), ex = hx - tx, ey = hy - ty;
      const box = { ...q.box, left: q.box.left + ex, right: q.box.right + ex, top: q.box.top + ey, bottom: q.box.bottom + ey };
      const keep = split(r.body).filter(([fn]) => [2, 4, 5, 11].includes(fn)).map(f => f[1]);
      G.recs.push(patch(concat(keep), { 1: fBytes(1, sid), 3: fInt(3, now), 7: fBytes(7, JSON.stringify(box)), 12: fInt(12, STUB), 16: fBytes(16, G.file), 18: fBytes(18, G.layer),
        24: fBytes(24, '{"a":{},"repo":{}}'), 26: fBytes(26, JSON.stringify({ shapeReferenceBean: { isValid: true, matrixValues: [1, 0, ex, 0, 1, ey, 0, 0, 1], pageId: home, shapeId: id } })) }));
      G.segs.push([sid, EMPTY]);
      refs.push({ isValid: false, matrixValues: [], pageId: t, shapeId: sid });
    }
    F.recs.push(patch(r.body, { 1: fBytes(1, id), 3: fInt(3, now), 7: fBytes(7, JSON.stringify(q.box)), 8: fBytes(8, JSON.stringify(q.mat)), 16: fBytes(16, F.file), 18: fBytes(18, F.layer),
      26: refs.length ? fBytes(26, JSON.stringify({ shapeSrcBean: { referenceShapeBeanList: refs } })) : null }));
    const pts = note.points.get(r.uid + str(r.o[16])) || note.points.get(r.uid);
    F.segs.push([id, pts ? pts.raw : EMPTY]);
    kill(); count.cross++;
  }
  // 타이핑한 메모: 스타노트 글상자와 같은 꼴로 새로 적음
  for (const t of typed) {
    if (!note.boundless) t.page = [...note.rects].find(r => r[1] === sheetAt([(t.box[0] + t.box[2]) / 2, (t.box[1] + t.box[3]) / 2]))?.[0];
    const [x0, y0, x1, y1] = t.box, size = t.style.textSize;
    if (grid) for (let a = cellOf(y0); a <= cellOf(y1); a++) for (let c = cellOf(x0); c <= cellOf(x1); c++) need(a, c);
    const over = note.boundless ? [...rects].filter(([id, r]) => /^Page\[/.test(id) && x0 - 2 < r.x + r.w && x1 + 2 > r.x && y0 - 2 < r.y + r.h && y1 + 2 > r.y).map(r => r[0]) : [t.page];
    const home = note.boundless ? tileAt({ rects }, (x0 + x1) / 2, (y0 + y1) / 2) : t.page;
    if (!home) throw new Error("노트 밖에 쓴 메모가 있습니다");
    const F = freshOf(home), id = crypto.randomUUID(), [hx, hy] = note.originOf(home), refs = [], d1 = v => Number.isInteger(v) ? v + ".0" : String(v);
    const boxAt = (ox, oy) => `{"bottom":${d1(Math.fround(y1 - oy))},"empty":false,"left":${d1(Math.fround(x0 - ox))},"right":${d1(Math.fround(x1 - ox))},"stability":0,"top":${d1(Math.fround(y0 - oy))}}`;
    const m = t.color.match(/\d+/g).map(Number), argb = concat([varint(32), varint64((0xff000000 | m[0] << 16 | m[1] << 8 | m[2]) | 0)]);
    const brush = '{"alphaFactor":1.0,"brushShape":1,"directionEnabled":true,"displayScale":1.0,"dpi":320.0,"maxPressure":32767.0,"pressureSensitivity":0.375,"smoothLevel":0.2,"velocityAmplifier":0.0,"velocityIgnoreThreshold":0.0,"velocityLowerBound":0.0,"velocitySensitivity":0.0,"velocityUpperBound":0.0}';
    for (const p of over) if (p !== home) {
      const [tx, ty] = note.originOf(p), G = freshOf(p), sid = crypto.randomUUID();
      G.recs.push(concat([fBytes(1, sid), fInt(2, now), fInt(3, now), argb, fBytes(7, boxAt(tx, ty)), fBytes(11, brush), fInt(12, STUB), fBytes(16, G.file), fBytes(18, G.layer), fBytes(24, '{"a":{},"repo":{}}'),
        fBytes(26, JSON.stringify({ shapeReferenceBean: { isValid: true, matrixValues: [1, 0, hx - tx, 0, 1, hy - ty, 0, 0, 1], pageId: home, shapeId: id } }))]));
      G.segs.push([sid, EMPTY]); refs.push({ isValid: false, matrixValues: [], pageId: p, shapeId: sid });
    }
    const html = t.text.split("\n").map(l => l.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/^ | (?= )/g, "&nbsp;")).join("<br/>");
    const style = `{"alignType":0,"fontFace":"","isTextBold":false,"isTextConverted":false,"isTextItalic":false,"isTextOriginConverted":true,"isTextSimplifiedConverted":false,"isTextTraditional":false,"isTextTraditionalConverted":false,"isTextUnderline":false,"isVertical":false,"orientation":0,"paddingEnd":0,"paddingStart":0,"pointScale":1.0,"textConvertType":"NONE","textHeight":${d1(Math.fround(y1 - y0))},"textLayoutMode":"LOOSE","textSize":${d1(size)},"textSpacing":${t.style.textSpacing},"textWidth":${d1(Math.fround(x1 - x0))}}`;
    F.recs.push(concat([fBytes(1, id), fInt(2, now), fInt(3, now), argb, fBytes(7, boxAt(hx, hy)), fBytes(8, '{"isEmpty":false,"values":[1.0,0.0,0.0,0.0,1.0,0.0,0.0,0.0,1.0]}'), fBytes(9, style), fBytes(10, t.text + "\n\n"), fBytes(11, brush),
      fInt(12, TEXT), fBytes(16, F.file), fBytes(18, F.layer), fBytes(22, `<version data-client="android" data-version="2"></version><div align="left">${html}</div>`), fBytes(24, '{"a":{},"repo":{}}'),
      ...(refs.length ? [fBytes(26, JSON.stringify({ shapeSrcBean: { referenceShapeBeanList: refs } }))] : [])]));
    const seg = new DataView(new ArrayBuffer(36));      // 두 모서리 좌표
    seg.setFloat32(4, x0 - hx); seg.setFloat32(8, y0 - hy); seg.setUint16(14, 32767); seg.setFloat32(20, x1 - hx); seg.setFloat32(24, y1 - hy);
    F.segs.push([id, new Uint8Array(seg.buffer)]);
    count.text = (count.text || 0) + 1;
  }
  if (edits.size) throw new Error(`원본에서 찾지 못한 항목 ${edits.size}개`);

  // 3. 파일 다시 묶기
  const out = [], dt = new Date(now), have = new Set(zip.list.map(f => f.name));
  const time = ((dt.getFullYear() - 1980) << 25 | (dt.getMonth() + 1) << 21 | dt.getDate() << 16 | dt.getHours() << 11 | dt.getMinutes() << 5 | dt.getSeconds() >> 1) >>> 0;
  // 새 조각 등록: 위치 기록(virtual/page) + 이름 목록과 조각 정보(note_info)
  const pageFile = made.length && zip.list.find(f => f.name.startsWith(root + "/virtual/page/pb/") && !f.name.endsWith("/"));
  if (made.length && !pageFile) throw new Error("새 조각을 만들 수 없는 노트입니다");
  const pageRaw = pageFile && await zip.read(pageFile.name);
  const num = n => n + ".0";
  const pageNew = pageFile && concat([pageRaw, ...made.map(([id, a, c]) => fBytes(1, patch(parsePb(pageRaw).at(-1)[2], { 1: fBytes(1, id), 2: fInt(2, now), 3: fInt(3, now),
    6: fBytes(6, `{"bottom":${num((a + 1) * TILE)},"empty":false,"left":${num(c * TILE)},"right":${num((c + 1) * TILE)},"stability":0,"top":${num(a * TILE)}}`) })))]);
  const packList = (l, recs) => writeZip([{ name: l.inner?.name || l.name, time, data: concat(recs.map(b => fBytes(1, b))) }]);
  for (const f of zip.list) {
    if (f.name.endsWith("/")) { out.push({ name: f.name, time: f.time, data: new Uint8Array(0) }); continue; }
    const l = lists.find(l => l.file === f), add = l && [...fresh.values()].find(F => F.list === l);
    if (l && (l.changed || add)) out.push({ name: f.name, time, data: await packList(l, [...l.recs.map(r => r.body), ...(add ? add.recs : [])]) });
    else if (f === pageFile) out.push({ name: f.name, time, data: pageNew });
    else out.push({ name: f.name, time: f.time, zip, f });
  }
  const folder = n => { if (!have.has(n)) { have.add(n); out.push({ name: n, time, data: new Uint8Array(0) }); } };
  for (const [page, F] of fresh) {
    folder(`${root}/point/`); folder(`${root}/point/${page}/`);
    out.push({ name: `${root}/point/${page}/${page}#${F.file}#points`, time, data: pointsFile(page, F.file, F.segs) });
    if (!F.list) {
      const n = `${page}#${F.layer}#${now}`;
      folder(`${root}/shape/`);
      out.push({ name: `${root}/shape/${n}.zip`, time, data: await packList({ name: n }, F.recs) });
    }
  }

  // 4. 새 노트로 인식되도록 번호와 제목을 바꿈 (원본을 덮어쓰지 않기 위해)
  const info = `${root}/note/pb/note_info`, stamp = `${String(dt.getMonth() + 1).padStart(2, "0")}${String(dt.getDate()).padStart(2, "0")}_${String(dt.getHours()).padStart(2, "0")}${String(dt.getMinutes()).padStart(2, "0")}${String(dt.getSeconds()).padStart(2, "0")}`;
  const infoRaw = await zip.read(info), infoMsgs = split(infoRaw), first = parsePb(infoRaw)[0][2], fo = toObj(first);
  const title = str(fo[6]).replace(/_편집본_\d{4}_\d{6}$/, "") + "_편집본_" + stamp, salt = Math.random() * 2 ** 32 >>> 0, keepId = str(fo[29]);
  const infoMap = { 6: fBytes(6, title) };
  if (made.length) {
    const pages = str(fo[12]), names = str(fo[20]), at = '"pageInfoMap":{', list = '"pageNameList":[';
    if (pages.split(at).length !== 2 || names.split(list).length !== 2) throw new Error("새 조각을 만들 수 없는 노트입니다");
    const known = JSON.parse(pages).pageInfoMap, plain = `{"colorTheme":${known["Page[0-0]"]?.colorTheme || 0},"currentLayerId":0,"height":2100,"isEmpty":false,"lastModifyTime":0,"layerList":[{"id":0,"lock":false,"opacity":1.0,"show":true,"status":0,"updatedAt":${now}}],"nextLayerId":1,"pageRectFWithMargin":{"bottom":2100,"empty":false,"left":0,"right":2100,"stability":0,"top":0},"width":2100}`;
    const add = made.filter(([id]) => !known[id]).map(([id]) => `"${id}":${plain}`);
    if (add.length) infoMap[12] = fBytes(12, pages.replace(at, () => at + add.join(",") + (Object.keys(known).length ? "," : "")));
    const had = JSON.parse(names).pageNameList, more = made.map(([id]) => id).filter(id => !had.includes(id));
    if (more.length) infoMap[20] = fBytes(20, names.replace(/\](?=[^\]]*$)/, () => (had.length ? "," : "") + more.map(id => `"${id}"`).join(",") + "]"));
    JSON.parse(utf8.decode(parsePb(infoMap[20] || fBytes(20, names))[0][2])); if (infoMap[12]) JSON.parse(utf8.decode(parsePb(infoMap[12])[0][2]));
  }
  const renew = b => renewIds(b, salt, keepId);
  const reName = n => utf8.decode(renew(enc.encode(n)));
  async function convert(items, lanes = 1) {      // lanes: 동시에 처리하는 수
    const res = new Array(items.length);
    let next = 0;
    const one = async f => {
      const name = reName(f.name);
      if (f.name.endsWith("/")) return { name, time: f.time, data: f.data, store: true };
      if (f.f && /\/resource\/(content|data)\//.test(f.name)) return { name, time: f.time, packed: f.zip.packed(f.f.name), method: f.f.method, crc: f.f.crc, full: f.f.full };  // 책·그림 원본은 손대지 않음
      let d = f.data || await f.zip.read(f.f.name);
      if (f.name === info) d = concat([fBytes(1, patch(first, infoMap)), ...infoMsgs.slice(1).map(x => x[1])]);
      const isZip = d.length > 22 && d[0] === 80 && d[1] === 75 && d[2] === 3 && d[3] === 4;
      const n = isZip ? await nested(d) : renew(d);
      if (n === d && f.f) return { name, time: f.time, packed: f.zip.packed(f.f.name), method: f.f.method, crc: f.f.crc, full: f.f.full };
      const method = n.length ? 8 : 0;
      return { name, time: f.time, packed: method ? await squeeze(n, "deflate-raw") : n, method, crc: crc32(n), full: n.length };
    };
    await Promise.all(Array.from({ length: lanes }, async () => { while (next < items.length) { const i = next++; res[i] = await one(items[i]); } }));
    return res;
  }
  async function nested(d) {
    const z = openZip(d);
    return writeZip(await convert(z.list.map(f => f.name.endsWith("/") ? { name: f.name, time: f.time, data: new Uint8Array(0) } : { name: f.name, time: f.time, zip: z, f })));
  }
  const bytes = await writeZip(await convert(out, 48));

  // 5. 저장본을 다시 열어 화면과 같은지 확인. 다르면 저장하지 않음
  const back = await parseNote(bytes);
  for (const [id] of made) if (!back.rects.has(id)) throw new Error("확인 실패: 새 조각이 등록되지 않았습니다");
  for (const k of ["strokes", "images", "boxes"]) {
    const key = s => { const b = boxOf(s); return [s.kind, ...b]; };
    const want = note[k].filter(s => !s.gone).map(key), got = back[k].map(key);
    if (want.length !== got.length) throw new Error(`확인 실패: 항목 수가 다릅니다 (${want.length} → ${got.length})`);
    const grid = new Map(), cell = v => Math.round(v / 4);
    got.forEach(g => { const c = `${g[0]},${cell(g[1])},${cell(g[2])}`; grid.set(c, [...(grid.get(c) || []), g]); });
    for (const w of want) {
      let ok = false;
      for (let i = -1; i < 2 && !ok; i++) for (let j = -1; j < 2 && !ok; j++) {
        const list = grid.get(`${w[0]},${cell(w[1]) + i},${cell(w[2]) + j}`), n = list ? list.findIndex(g => g.every((v, q) => Math.abs(v - w[q]) < 0.1)) : -1;
        if (n >= 0) { list.splice(n, 1); ok = true; }
      }
      if (!ok) throw new Error("확인 실패: 위치가 다른 항목이 있습니다");
    }
  }
  const words = l => l.filter(b => b.paras && !b.gone).map(b => b.paras.map(p => p.runs.map(r => r.t).join("")).join("\n").replace(/\s+/g, " ").trim()).sort().join("\u0001");
  if (words(note.boxes) !== words(back.boxes)) throw new Error("확인 실패: 글상자의 글이 다릅니다");
  return { bytes, file: title.replace(/[\\/:*?"<>|]/g, "_") + ".note", count, made: made.map(m => m[0]) };
}
function pointsFile(page, file, segs) {
  const idx = 76 + segs.reduce((n, s) => n + s[1].length, 0), out = new Uint8Array(idx + segs.length * 44 + 4), dv = new DataView(out.buffer);
  dv.setUint32(0, 1); out.set(enc.encode(page.padEnd(36)), 4); out.set(enc.encode(file), 40);
  let p = 76, q = idx;
  for (const [uid, raw] of segs) {
    out.set(raw, p); out.set(enc.encode(uid), q); dv.setUint32(q + 36, p); dv.setUint32(q + 40, raw.length);
    p += raw.length; q += 44;
  }
  dv.setUint32(out.length - 4, idx);
  return out;
}
// 8-4-4-4-12 꼴 번호의 앞 8자리를 규칙적으로 바꿈. 바뀐 것이 없으면 받은 것을 그대로 돌려줌
function renewIds(b, salt, keep) {
  const hex = c => (c >= 48 && c <= 57) || (c >= 97 && c <= 102);
  let out = null;
  for (let i = 0; i + 36 <= b.length; i++) {
    if (b[i + 8] !== 45 || b[i + 13] !== 45 || b[i + 18] !== 45 || b[i + 23] !== 45) continue;
    let ok = true;
    for (let j = 0; j < 36 && ok; j++) if (j !== 8 && j !== 13 && j !== 18 && j !== 23 && !hex(b[i + j])) ok = false;
    if (!ok) continue;
    if (keep && utf8.decode(b.subarray(i, i + 36)) === keep) { i += 35; continue; }
    let h = salt;
    for (let j = 0; j < 36; j++) h = Math.imul(h ^ b[i + j], 16777619) >>> 0;
    h = (h ^ (h >>> 15)) >>> 0;
    if (!out) out = b.slice();
    out.set(enc.encode(h.toString(16).padStart(8, "0")), i);
    i += 35;
  }
  return out || b;
}

// ═══ 한 장 PDF: 획은 벡터 그대로 ═══
async function makePdf(note, lines) {
  const [x0, y0, x1, y1] = note.bounds, pad = 100, X = x0 - pad, Y = y0 - pad, W = x1 - x0 + pad * 2, H = y1 - y0 + pad * 2;
  const k = Math.min(0.5, 14000 / Math.max(W, H)), f = v => +v.toFixed(2), objs = [null, null, null, null], put = b => objs.push(b) - 1;
  const text = [], out = t => text.push(t), alpha = new Map(), pics = new Map();
  const col = c => { const m = c.match(/[\d.]+/g).map(Number); return { rgb: m.slice(0, 3).map(v => f(v / 255)).join(" "), a: m[3] ?? 1 }; };
  const hexCol = h => [1, 3, 5].map(i => f(parseInt(h.slice(i, i + 2), 16) / 255)).join(" ");
  const setA = a => { const n = "A" + Math.round(a * 100); alpha.set(n, a); out(`/${n} gs`); };
  const lineOf = a => { let t = `${f(a[0])} ${f(a[1])} m`; if (a.length === 3) t += ` ${f(a[0] + 0.01)} ${f(a[1])} l`; for (let i = 3; i < a.length; i += 3) t += ` ${f(a[i])} ${f(a[i + 1])} l`; return t; };
  out(`${k} 0 0 ${-k} ${f(-X * k)} ${f((Y + H) * k)} cm 1 j`);
  out(`${hexCol(note.paper.bg)} rg ${f(X)} ${f(Y)} ${f(W)} ${f(H)} re f`);
  const sp = note.paper.spacing;
  if (lines && sp && !note.sheets.length) {
    out(`${hexCol(note.paper.line)} RG ${Math.max(note.paper.lineW, 1)} w 0 J`);
    for (let y = Math.ceil(Y / sp) * sp; y < Y + H; y += sp) out(`${f(X)} ${f(y)} m ${f(X + W)} ${f(y)} l`);
    out("S");
  }
  const stroke = s => { const c = col(s.color); setA(c.a); out(`${c.rgb} RG ${s.cap === "butt" ? 0 : 1} J ${f(s.w)} w ${lineOf(s.a)} S`); };
  note.under.forEach(stroke);
  const addPic = async (cv) => {
    const d = cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data, n = d.length / 4, rgb = new Uint8Array(n * 3), a = new Uint8Array(n);
    for (let i = 0; i < n; i++) { rgb[i * 3] = d[i * 4]; rgb[i * 3 + 1] = d[i * 4 + 1]; rgb[i * 3 + 2] = d[i * 4 + 2]; a[i] = d[i * 4 + 3]; }
    const im = async (b, cs, more) => { const z = await squeeze(b, "deflate"); return put([`<< /Type /XObject /Subtype /Image /Width ${cv.width} /Height ${cv.height} /ColorSpace /${cs} /BitsPerComponent 8 /Filter /FlateDecode /Length ${z.length}${more} >>\nstream\n`, z, "\nendstream"]); };
    const mask = await im(a, "DeviceGray", ""), id = await im(rgb, "DeviceRGB", ` /SMask ${mask} 0 R`), name = "I" + id;
    pics.set(name, id); return name;
  };
  const canvasOf = (w, h) => { const c = document.createElement("canvas"); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; };
  const made = new Map();
  for (const i of note.seenImages) {
    if (!i.img) continue;
    const [x, y, w, h] = i.box, m = i.m;
    if (!made.has(i.img)) {
      const bw = i.bounds[2] - i.bounds[0], bh = i.bounds[3] - i.bounds[1], q = Math.min(2400 / Math.max(bw, bh), Math.max(3, i.img.naturalWidth / bw));
      const c = canvasOf(bw * q, bh * q); c.getContext("2d").drawImage(i.img, 0, 0, c.width, c.height); made.set(i.img, await addPic(c));
    }
    setA(1);
    out(`q ${[m[0], m[3], m[1], m[4], m[2] + i.ox, m[5] + i.oy].map(v => +v.toFixed(5)).join(" ")} cm ${f(w)} 0 0 ${f(-h)} ${f(x)} ${f(y + h)} cm /${made.get(i.img)} Do Q`);
  }
  for (const b of note.seenBoxes) {
    if (b.table) {
      const t = tableParts(b), c = col(t.color);
      for (const r of t.rects) {
        if (r.fill) { const q = col(r.fill); setA(q.a); out(`${q.rgb} rg ${f(r.x)} ${f(r.y)} ${f(r.w)} ${f(r.h)} re f`); }
        setA(c.a); out(`${c.rgb} RG ${f(t.w)} w ${f(r.x)} ${f(r.y)} ${f(r.w)} ${f(r.h)} re S`);
      }
    } else if (b.parts) for (const p of b.parts) {
      if (p.fill) { const q = col(p.fill); setA(q.a); out(`${q.rgb} rg ${lineOf(p.a)} f`); }
      stroke({ a: p.a, w: p.w, color: b.color });
    } else {
      const w = b.box[2] - b.box[0], h = b.box[3] - b.box[1] + b.style.textSize, q = Math.min(3, 4000 / Math.max(w, h)), c = canvasOf(w * q, h * q), g = c.getContext("2d");
      g.setTransform(q, 0, 0, q, -b.box[0] * q, -b.box[1] * q); paintBox(g, b);
      setA(1); out(`q ${f(w)} 0 0 ${f(-h)} ${f(b.box[0])} ${f(b.box[1] + h)} cm /${await addPic(c)} Do Q`);
    }
  }
  for (const c of note.cells) for (const s of c.strokes) {
    if (!s.vary || s.a.length === 3) { stroke(s); continue; }
    const q = col(s.color), a = s.a;
    setA(q.a); out(`${q.rgb} RG 1 J`);
    let last = null;
    for (let i = 3; i < a.length; i += 3) {
      const w = Math.max(0.5, Math.round((a[i - 1] + a[i + 2])) / 2);
      if (w !== last) out(`${last === null ? "" : "S "}${w} w ${f(a[i - 3])} ${f(a[i - 2])} m`);
      out(`${f(a[i])} ${f(a[i + 1])} l`); last = w;
    }
    out("S");
  }
  const body = await squeeze(enc.encode(text.join("\n")), "deflate");
  objs[1] = ["<< /Type /Catalog /Pages 2 0 R >>"]; objs[2] = ["<< /Type /Pages /Kids [3 0 R] /Count 1 >>"];
  const cid = put([`<< /Filter /FlateDecode /Length ${body.length} >>\nstream\n`, body, "\nendstream"]);
  objs[3] = [`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${f(W * k)} ${f(H * k)}] /Contents ${cid} 0 R /Resources << /ExtGState << ${[...alpha].map(([n, a]) => `/${n} << /CA ${f(a)} /ca ${f(a)} >>`).join(" ")} >> /XObject << ${[...pics].map(([n, i]) => `/${n} ${i} 0 R`).join(" ")} >> >> >>`];
  const parts = [enc.encode("%PDF-1.5\n")], offs = [];
  let at = parts[0].length;
  const push = b => { parts.push(b); at += b.length; };
  for (let i = 1; i < objs.length; i++) { offs[i] = at; push(enc.encode(`${i} 0 obj\n`)); for (const b of objs[i]) push(typeof b === "string" ? enc.encode(b) : b); push(enc.encode("\nendobj\n")); }
  const xref = at;
  push(enc.encode(`xref\n0 ${objs.length}\n0000000000 65535 f \n${offs.slice(1).map(o => String(o).padStart(10, "0") + " 00000 n \n").join("")}trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`));
  return concat(parts);
}


// ═══ 화면 ═══
const $ = id => document.getElementById(id);
const stage = $("stage"), canvas = $("canvas"), ctx = canvas.getContext("2d");
const MIN = 0.02, MAX = 6;
let note = null, sel = new Set(), selBox = null, lasso = null, drag = null, lassoOn = false, undo = [], redo = [], showLines = true, scale = 1, camX = 0, camY = 0, queued = false, loadId = 0;

function draw() {
  queued = false;
  const dpr = window.devicePixelRatio || 1, W = Math.round(innerWidth * dpr), H = Math.round(innerHeight * dpr);
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
  if (!note) return;
  paint(ctx, W, H, scale * dpr, camX, camY, note, showLines);
  drawSelection(W, H, scale * dpr);
  showPage();
  if (typing) layTyping();
  if (note.hasPdf) askPdf();
  $("zoom-text").textContent = Math.round(scale * 100) + "%";
}
function redraw() { if (!queued) { queued = true; requestAnimationFrame(draw); } }
function zoomAt(x, y, f) {
  const n = Math.max(MIN, Math.min(MAX, scale * f));
  camX += x / scale - x / n; camY += y / scale - y / n; scale = n; redraw();
}
function fit(all) {
  if (!note) return;
  const [x0, y0, x1, y1] = note.bounds, top = 60, pad = 24;
  scale = (innerWidth - pad * 2) / (x1 - x0);
  if (all) scale = Math.min(scale, (innerHeight - top - pad) / (y1 - y0));
  scale = Math.max(MIN, Math.min(1.5, scale));
  camX = (x0 + x1) / 2 - innerWidth / 2 / scale; camY = y0 - top / scale; redraw();
}
// 구글 드라이브 백업에는 노트를 한 겹 더 싼 파일이 있음: 안쪽의 진짜 노트를 꺼냄
async function unwrapNote(bytes) {
  const zip = openZip(bytes), inner = zip.names.filter(n => /^[^/]+\.note$/i.test(n));
  if (!inner.length || zip.names.some(n => /^[^/]+\/note\/pb\/note_info$/.test(n))) return { bytes, more: 0 };
  return { bytes: await zip.read(inner[0]), more: inner.length - 1 };
}
async function openFile(file) {
  const id = ++loadId;
  $("open-label").textContent = "여는 중"; $("warn").hidden = true;
  try {
    const data = new Uint8Array(await file.arrayBuffer());
    let n;
    if (isPdf(data)) n = await parsePdf(data);
    else { const u = await unwrapNote(data); n = await parseNote(u.bytes); if (u.more) n.warn.push(`노트가 ${u.more + 1}개 든 백업이라 첫 번째만 열었습니다`); }
    if (id !== loadId) return;
    if (!n.strokes.length && !n.images.length && !n.boxes.length && !n.sheets.some(s => s.pdf)) throw new Error("표시할 필기가 없습니다");
    if (note) { if (typing) endTyping(false); clearSel(); } undo = []; redo = []; for (const p of note?.pdfs?.values() || []) p.then(d => d.loadingTask.destroy()).catch(() => {});
    n.hasPdf = n.sheets.some(s => s.pdf); prepare(n); n.name = file.name; note = n; editState(); setMode(null);
    $("file-name").textContent = $("file-name").title = file.name;
    showStats();
    $("stats").title = `타일 ${n.tiles}개 · 지운 획 ${n.erased.toLocaleString()}개 제외`;
    $("warn").className = "warn"; $("warn").textContent = n.warn.join(" · "); $("warn").hidden = !n.warn.length;
    $("drop-overlay").hidden = true; $("hint").hidden = false;
    for (const b of document.querySelectorAll(".toolbar button")) b.disabled = false;
    $("btn-lines").disabled = !n.paper.spacing && !n.sheets.some(s => s.paper?.spacing);
    for (const id of ["btn-pdf", "btn-png"]) { $(id).disabled = n.hasPdf; $(id).title = n.hasPdf ? n.plainPdf ? "이미 PDF입니다. 메모를 쓰면 저장 단추가 나옵니다" : "PDF 책은 스타노트 앱의 PDF 내보내기를 쓰세요" : ""; }
    fit(false);
  } catch (e) {
    if (id === loadId) { $("warn").className = "warn"; $("warn").textContent = "열지 못했습니다: " + e.message; $("warn").hidden = false; }
  } finally {
    if (id === loadId) $("open-label").textContent = "열기";
  }
}
function showStats() {
  const c = a => a.filter(s => !s.gone).length, pics = note.images.filter(i => i.img && !i.gone).length, b = c(note.boxes);
  $("stats").textContent = note.plainPdf ? `PDF ${note.sheets.length}쪽` + (b ? ` · 메모 ${b}개` : "") : `획 ${c(note.strokes).toLocaleString()}개` + (pics ? ` · 스티커·그림 ${pics}개` : "") + (b ? ` · 표·글상자·도형 ${b}개` : "");
}
let openedAt = null;          // 탐색기에서 열었으면 그 파일의 자리: 저장 창이 같은 폴더에서 시작함
const tryOpen = (f, at = null) => { if (!undo.length || confirm("저장하지 않은 편집이 있습니다. 버리고 다른 노트를 열까요?")) { openedAt = at; openFile(f); } };
$("file-input").addEventListener("change", e => { const f = e.target.files[0]; e.target.value = ""; if (f) tryOpen(f); });
$("btn-in").onclick = () => zoomAt(innerWidth / 2, innerHeight / 2, 1.25);
$("btn-out").onclick = () => zoomAt(innerWidth / 2, innerHeight / 2, 0.8);
$("btn-fit").onclick = () => fit(false);
$("btn-all").onclick = () => fit(true);
$("btn-lines").onclick = e => { showLines = !showLines; e.target.textContent = showLines ? "줄 끄기" : "줄 켜기"; redraw(); };
$("btn-png").onclick = async () => {
  try {
    const r = await saveAs(baseName() + "_전체.png", "image/png", async () => {
      const [x0, y0, x1, y1] = note.bounds, pad = 100, w = x1 - x0 + pad * 2, h = y1 - y0 + pad * 2;
      const k = Math.min(1, 16000 / Math.max(w, h), Math.sqrt(120e6 / (w * h))), c = document.createElement("canvas");
      c.width = Math.round(w * k); c.height = Math.round(h * k);
      paint(c.getContext("2d"), c.width, c.height, k, x0 - pad, y0 - pad, note, showLines);
      return new Promise((ok, no) => c.toBlob(b => b ? ok(b) : no(new Error("그림이 너무 큽니다")), "image/png"));
    });
    if (r) say(`${r.where}에 저장했습니다: ${r.name}`, true);
  } catch (e) { console.error(e); say("PNG를 만들지 못했습니다: " + e.message, false, true); }
};
// 더보기 메뉴: 항목을 누르거나 바깥을 누르면 닫힘
function menu(open) { $("menu").hidden = !open; $("btn-more").setAttribute("aria-expanded", open); }
$("btn-more").onclick = () => menu($("menu").hidden);
$("menu").addEventListener("click", e => { if (e.target.tagName === "BUTTON") menu(false); });
addEventListener("pointerdown", e => { if (!e.target.closest(".toolbar") && !(e.button && document.querySelector(".mouse").open)) menu(false); });
addEventListener("keydown", e => { if (e.key === "Escape") menu(false); });
// ═══ 올가미: 고르기 · 옮기기 · 지우기 ═══
const boxOf = s => s.bounds || s.box, everything = () => [...note.strokes, ...note.images, ...note.boxes].filter(s => !s.gone);
const toWorld = e => [camX + e.clientX / scale, camY + e.clientY / scale];
const inBox = (p, b, m = 0) => p[0] >= b[0] - m && p[0] <= b[2] + m && p[1] >= b[1] - m && p[1] <= b[3] + m;
const inSel = e => !!selBox && inBox(toWorld(e), selBox, 8 / scale);
function inside(poly, x, y) {
  let r = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [a, b] = poly[i], [c, d] = poly[j];
    if (b > y !== d > y && x < (c - a) * (y - b) / (d - b) + a) r = !r;
  }
  return r;
}
function pickLasso(poly) {
  const B = [Infinity, Infinity, -Infinity, -Infinity], out = new Set();
  for (const p of poly) grow(B, [p[0], p[1], p[0], p[1]]);
  for (const s of everything()) {
    const b = boxOf(s);
    if (!hit(b, B)) continue;
    if (!s.a) { if (inside(poly, (b[0] + b[2]) / 2, (b[1] + b[3]) / 2)) out.add(s); continue; }
    const n = s.a.length / 3, step = Math.max(1, Math.floor(n / 60));
    let on = 0, all = 0;
    for (let i = 0; i < n; i += step) { all++; if (inside(poly, s.a[i * 3], s.a[i * 3 + 1])) on++; }
    if (on / all >= 0.5) out.add(s);
  }
  return out;
}
function pickPoint(p) {       // 톡 누르면 그 획 하나
  const m = 10 / scale;
  let best = null, near = Infinity;
  for (const s of everything()) {
    if (!inBox(p, boxOf(s), m)) continue;
    if (!s.a) { if (near > m * 0.9) { best = s; near = m * 0.9; } continue; }
    for (let i = 0; i < s.a.length; i += 3) {
      const d = Math.hypot(s.a[i] - p[0], s.a[i + 1] - p[1]) - s.w / 2;
      if (d < near && d < m) { near = d; best = s; }
    }
  }
  return new Set(best ? [best] : []);
}
function setSel(set, area) {
  sel = set; selBox = null;
  if (sel.size) { selBox = [Infinity, Infinity, -Infinity, -Infinity]; for (const s of sel) grow(selBox, boxOf(s)); }
  region = area || null;
  $("selbar").hidden = !sel.size && !region;
  $("sel-text").textContent = sel.size ? `${sel.size.toLocaleString()}개 선택 · 끌어서 이동` : "이 부분을";
  for (const id of ["sel-here", "sel-del"]) $(id).hidden = !sel.size;
  $("sel-pic").hidden = !region; $("sel-txt").hidden = !region || !(note?.hasPdf || note?.boxes.some(b => b.paras && !b.gone));
  redraw();
}
function clearSel() { setSel(new Set()); }
function shift(items, dx, dy) {
  for (const s of items) {
    s.dx = (s.dx || 0) + dx; s.dy = (s.dy || 0) + dy;
    const b = s.bounds || s.box;
    b[0] += dx; b[2] += dx; b[1] += dy; b[3] += dy;
    if (s.bounds) { s.ox += dx; s.oy += dy; }
    for (const a of s.a ? [s.a] : (s.parts || []).map(p => p.a)) for (let i = 0; i < a.length; i += 3) { a[i] += dx; a[i + 1] += dy; }
    s.path = null;
  }
}
function apply(op, back) {
  for (const c of note.cells) if (c.strokes.some(s => op.set.has(s))) c.dirty = true;
  if (op.swap) { for (const s of op.items) s.gone = back; for (const s of op.out) s.gone = !back; }
  else if (op.del) for (const s of op.items) s.gone = !back;
  else shift(op.items, back ? -op.dx : op.dx, back ? -op.dy : op.dy);
  prepare(note); redraw();
}
function commit(op) { op.set = new Set(op.items); apply(op); undo.push(op); redo = []; editState(); }
function step(from, to, back) {
  const op = from.pop();
  if (!op) return;
  apply(op, back); to.push(op);
  if (op.swap) clearSel();
  else back === op.del ? setSel(new Set(op.items)) : op.del ? clearSel() : setSel(new Set(op.items));
  editState();
}
function editState() {
  for (const [id, a] of [["btn-undo", undo], ["btn-redo", redo]]) { $(id).hidden = !(undo.length + redo.length); $(id).disabled = !a.length; }
  $("btn-save").hidden = !undo.length;
  if (note) showStats();
}
function removeSel() { if (sel.size) { const items = [...sel]; clearSel(); commit({ del: true, items }); } }
// 빈 조각은 저장할 때 새로 만듦. 지나치게 먼 곳만 막음
function canMove(items, dx, dy) {
  return items.every(s => {
    const b = boxOf(s), c = [(b[0] + b[2]) / 2 + dx, (b[1] + b[3]) / 2 + dy];
    if (note.boundless) return reachable(note, c[0], c[1]);
    if (s.fresh) return !!sheetAt(c);            // 아직 저장 전인 타이핑 메모는 다른 쪽으로도 옮길 수 있음
    const r = note.rects.get(s.page);
    return !r || (c[0] >= r.x && c[0] <= r.x + r.w && c[1] >= r.y && c[1] <= r.y + r.h);
  });
}
let region = null, from = null, mode = null, shape = "free", typing = null, textSize = 50, textInk = "rgba(17,18,20,1)";
let pan = null, spaceOn = false, edgeOn = false;
// 끌고 있는 채로 화면 가장자리에 가면 그쪽으로 저절로 넘어감
function edgeScroll() {
  const p = drag?.on && drag.at;
  if (!p) { edgeOn = false; return; }
  const v = (q, max) => q < 50 ? (q - 50) / 50 : q > max - 50 ? (q - max + 50) / 50 : 0;
  const vx = Math.max(-1, Math.min(1, v(p[0], innerWidth))), vy = Math.max(-1, Math.min(1, v(p[1], innerHeight)));
  if (vx || vy) { camX += vx * 16 / scale; camY += vy * 16 / scale; editMove({ clientX: p[0], clientY: p[1] }); }
  requestAnimationFrame(edgeScroll);
}
function editDown(e) {
  const p = toWorld(e);
  if (inSel(e)) { drag = { p, dx: 0, dy: 0, on: false, at: [e.clientX, e.clientY] }; return; }
  clearSel(); lasso = [p]; from = p;
}
function editMove(e) {
  const p = toWorld(e);
  if (lasso && shape !== "free") {
    const [x0, y0] = from, [x1, y1] = p;
    lasso = shape === "rect" ? [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
      : Array.from({ length: 64 }, (_, i) => [(x0 + x1) / 2 + Math.abs(x1 - x0) / 2 * Math.cos(i * Math.PI / 32), (y0 + y1) / 2 + Math.abs(y1 - y0) / 2 * Math.sin(i * Math.PI / 32)]);
  } else if (lasso) { const q = lasso.at(-1); if (Math.hypot(p[0] - q[0], p[1] - q[1]) * scale > 3) lasso.push(p); }
  else {
    drag.at = [e.clientX, e.clientY];
    drag.dx = p[0] - drag.p[0]; drag.dy = p[1] - drag.p[1];
    if (!drag.on && Math.hypot(drag.dx, drag.dy) * scale > 3) {
      drag.on = true;
      drag.ghost = { strokes: [...sel].filter(s => s.a), images: [...sel].filter(s => s.bounds), boxes: [...sel].filter(s => !s.a && !s.bounds), sheets: [] };
      prepare(drag.ghost); prepare(note, sel);
      if (!edgeOn) { edgeOn = true; requestAnimationFrame(edgeScroll); }
    }
  }
  redraw();
}
function editUp(e) {
  if (lasso) {
    const poly = lasso; lasso = null;
    const b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const p of poly) grow(b, [p[0], p[1], p[0], p[1]]);
    const tap = poly.length < 4 || Math.max(b[2] - b[0], b[3] - b[1]) * scale < 8;
    tap ? setSel(pickPoint(from)) : setSel(pickLasso(poly), poly);
  } else if (drag) {
    const d = drag; drag = null;
    if (!d.on) { if (d.text) { clearSel(); startTyping(e); } return; }     // 끌지 않고 누르기만 했으면 고치기
    const items = [...sel];
    if (canMove(items, d.dx, d.dy)) { commit({ items, dx: d.dx, dy: d.dy }); d.text ? clearSel() : setSel(sel); }
    else { prepare(note); if (d.text) clearSel(); say(note.boundless ? "너무 먼 곳이라 옮길 수 없습니다. 조금 더 가까운 곳에 놓아 주세요" : "다른 페이지로는 옮길 수 없습니다"); }
  }
  redraw();
}
function editCancel() { if (drag?.on) prepare(note); if (drag?.text) clearSel(); lasso = drag = null; redraw(); }
function drawSelection(W, H, k) {
  const world = () => ctx.setTransform(k, 0, 0, k, -camX * k, -camY * k);
  if (drag?.on) {
    const ox = camX - drag.dx, oy = camY - drag.dy;
    paintInk(ctx, k, ox, oy, drag.ghost, [ox, oy, ox + W / k, oy + H / k]);
  }
  world();
  if (selBox) {
    const dx = drag?.dx || 0, dy = drag?.dy || 0, m = 8 / scale;
    ctx.fillStyle = "rgba(47,111,235,.08)"; ctx.strokeStyle = "#2F6FEB"; ctx.lineWidth = 1.5 / scale; ctx.setLineDash([6 / scale, 4 / scale]);
    const r = [selBox[0] + dx - m, selBox[1] + dy - m, selBox[2] - selBox[0] + 2 * m, selBox[3] - selBox[1] + 2 * m];
    ctx.fillRect(...r); ctx.strokeRect(...r); ctx.setLineDash([]);
  }
  if (lasso || (region && !drag?.on)) {
    ctx.beginPath(); (lasso || region).forEach((p, i) => i ? ctx.lineTo(...p) : ctx.moveTo(...p)); ctx.closePath();
    ctx.fillStyle = "rgba(47,111,235,.08)"; ctx.fill();
    ctx.strokeStyle = "#2F6FEB"; ctx.lineWidth = 2 / scale; ctx.stroke();
  }
}
let sayTimer = 0;
function say(t, ok, stay) {
  $("warn").textContent = t; $("warn").className = ok ? "warn ok" : "warn"; $("warn").hidden = false;
  clearTimeout(sayTimer); if (!stay) sayTimer = setTimeout(() => $("warn").hidden = true, 6000);
}
$("btn-undo").onclick = () => step(undo, redo, true);
$("btn-redo").onclick = () => step(redo, undo, false);
$("sel-del").onclick = removeSel;
$("sel-off").onclick = clearSel;
$("sel-here").onclick = () => {
  if (!sel.size) return;
  const dx = camX + innerWidth / 2 / scale - (selBox[0] + selBox[2]) / 2, dy = camY + innerHeight / 2 / scale - (selBox[1] + selBox[3]) / 2, items = [...sel];
  if (canMove(items, dx, dy)) { commit({ items, dx, dy }); setSel(sel); }
  else say(note.boundless ? "너무 먼 곳이라 옮길 수 없습니다. 조금 더 가까운 곳에 놓아 주세요" : "다른 페이지로는 옮길 수 없습니다");
};
addEventListener("keydown", e => { if (e.code === "Space" && note && !/^(INPUT|TEXTAREA|BUTTON)$/.test(e.target.tagName)) { spaceOn = true; e.preventDefault(); } });
addEventListener("keyup", e => { if (e.code === "Space") { spaceOn = false; e.preventDefault(); } });
addEventListener("blur", () => { spaceOn = false; });
$("btn-save").onclick = async () => {
  const b = $("btn-save");
  const n = note, count = undo.length;
  b.disabled = true; clearSel();
  try {
    const name = baseName().replace(/_(편집본|메모)_\d{4}_\d{6}( ?\(\d+\))?$/, "") + (n.plainPdf ? "_메모_" : "_편집본_") + nowStamp() + (n.plainPdf ? ".pdf" : ".note");
    const r = await saveAs(name, n.plainPdf ? "application/pdf" : "application/octet-stream", async () => {
      b.textContent = "저장 중"; say("저장하는 중입니다. 창을 닫지 마세요", true, true);
      return new Blob([(await (n.plainPdf ? savePdf(n) : saveNote(n))).bytes], { type: n.plainPdf ? "application/pdf" : "application/octet-stream" });
    });
    if (r) { say(`${r.where}에 저장했습니다: ${r.name}`, true, true); if (n === note) n.saved = count; }
  } catch (e) { console.error(e); say("저장하지 않았습니다: " + e.message, false, true); }
  b.disabled = false; b.textContent = "저장";
};
$("btn-pdf").onclick = async () => {
  try { const r = await saveAs(baseName() + "_한장.pdf", "application/pdf", async () => { say("PDF를 만드는 중입니다", true, true); await new Promise(r => setTimeout(r, 30)); return new Blob([await makePdf(note, showLines)], { type: "application/pdf" }); }); if (r) say(`${r.where}에 저장했습니다: ${r.name}`, true); }
  catch (e) { console.error(e); say("PDF를 만들지 못했습니다: " + e.message, false, true); }
};
addEventListener("keydown", e => {
  if (!note || /^(INPUT|TEXTAREA)$/.test(e.target.tagName)) return;
  const k = e.key.toLowerCase(), c = e.ctrlKey || e.metaKey;
  if (c && k === "z") { e.preventDefault(); e.shiftKey ? step(redo, undo, false) : step(undo, redo, true); }
  else if (c && k === "y") { e.preventDefault(); step(redo, undo, false); }
  else if (c && k === "s") { e.preventDefault(); if (undo.length) $("btn-save").click(); }
  else if (c || e.altKey) return;
  else if (k === "l" || e.code === "KeyL") setLasso(!lassoOn);
  else if (k === "delete" || k === "backspace") { if (sel.size) { e.preventDefault(); removeSel(); } }
  else if (k === "escape") sel.size || region ? clearSel() : setMode(null);
});
addEventListener("beforeunload", e => { if (undo.length && note.saved !== undo.length) e.preventDefault(); });
// ═══ PDF 책 배경: 파일 안에 넣어 둔 pdf.js로 그림 (인터넷 접속 없음) ═══
let pdfKit = null;
function loadPdfKit() {
  return pdfKit ||= (async () => {
    if (window.kitFiles) return window.kitFiles();
    const zip = openZip(Uint8Array.from(atob($("pdf-kit").textContent.trim()), c => c.charCodeAt(0)));
    const url = async n => URL.createObjectURL(new Blob([await zip.read(n)], { type: "text/javascript" }));
    const lib = await import(await url("pdf.min.mjs"));
    const code = await url("pdf.worker.min.mjs");
    lib.GlobalWorkerOptions.workerSrc = code;
    const plain = URL.createObjectURL(new Blob([utf8.decode(await zip.read("pdf.worker.min.mjs")).replace(/export\s*\{[^}]*\};?\s*$/, "").replace(/import\.meta\.url/g, "self.location.href")], { type: "text/javascript" }));
    // 별도 작업자에서 그리면 화면이 멈추지 않음. 브라우저가 막으면 pdf.js가 본 화면에서 대신 처리
    let port;
    await new Promise(done => {
      try {
        // 파일로 연 화면에서는 모듈 작업자가 막히므로 보통 스크립트로 바꿔서 띄움
        const w = new Worker(plain), t = setTimeout(() => { w.terminate(); done(); }, 4000);
        w.onerror = () => { clearTimeout(t); w.terminate(); done(); };
        w.onmessage = e => { if (e.data?.action === "ready" || e.data?.sourceName) { clearTimeout(t); w.onerror = w.onmessage = null; port = w; done(); } };
      } catch { done(); }
    });
    const dir = { cMapUrl: "cmaps/", standardFontDataUrl: "standard_fonts/", wasmUrl: "wasm/" };
    class Files {
      async fetch({ kind, filename }) {
        const b = await zip.read(dir[kind] + filename);
        if (!b) throw new Error("없는 파일: " + filename);
        return b.slice();
      }
    }
    // 처리기 하나를 모든 문서가 함께 씀. 문서를 닫아도 처리기는 남음
    return { lib, options: { ...dir, worker: new lib.PDFWorker(port ? { port } : {}), cMapPacked: true, useWorkerFetch: false, BinaryDataFactory: Files, isEvalSupported: false } };
  })();
}
function openPdf(note, file) {
  if (!note.pdfs.has(file)) note.pdfs.set(file, (async () => {
    const bytes = await note.readPdf(file);
    if (!bytes) throw new Error("노트 파일 안에 PDF 원본이 없습니다");
    const { lib, options } = await loadPdfKit();
    return lib.getDocument({ ...options, data: bytes.slice() }).promise;
  })());
  return note.pdfs.get(file);
}
// 보이는 쪽만, 화면에 필요한 크기로 그림. 오래 안 본 쪽부터 버림
const PIXELS = 60e6;
let pdfBusy = false, pdfTimer = 0;
const BIG = 16e6;             // 이보다 큰 쪽은 바탕을 이 크기로 그리고, 보이는 부분만 따로 또렷하게 그림
const isBig = (s, k) => s.w * k > 4096 || s.w * k * s.h * k > BIG;
function sharp(s, k) { return Math.min(4096, Math.max(64, Math.round(isBig(s, k) ? Math.min(s.w * k, Math.sqrt(BIG * s.w / s.h)) : s.w * k))); }
// 지금 필요한 또렷한 조각. 이미 있으면 null
function cropNeed(s, k) {
  if (!isBig(s, k)) return null;
  const v = [camX, camY, camX + innerWidth / scale, camY + innerHeight / scale], S = [s.x, s.y, s.x + s.w, s.y + s.h];
  const cut = (b, m = 0) => [Math.max(S[0], b[0] - m), Math.max(S[1], b[1] - m), Math.min(S[2], b[2] + m), Math.min(S[3], b[3] + m)];
  const see = cut(v), c = s.crop;
  if (c && c.k === k && c.box[0] <= see[0] && c.box[1] <= see[1] && c.box[2] >= see[2] && c.box[3] >= see[3]) return null;
  return cut(v, Math.min(innerWidth, innerHeight) / scale / 4);
}
function askPdf(k) {
  clearTimeout(pdfTimer);
  pdfTimer = setTimeout(() => runPdf(), note.sheets.some(s => s.pdf && !s.pic && !s.bad && onScreen(s)) ? 0 : 160);
}
async function drawPdf(n, s, w) {
  const page = await (await openPdf(n, s.pdf.file)).getPage(s.pdf.index + 1);
  const view = page.getViewport({ scale: w / page.getViewport({ scale: 1 }).width }), c = document.createElement("canvas");
  c.width = w; c.height = Math.max(1, Math.round(view.height));
  await page.render({ canvas: c, viewport: view }).promise;
  page.cleanup();
  return c;
}
async function drawPart(n, s, k, box) {      // 쪽의 일부만 배율 k로
  const page = await (await openPdf(n, s.pdf.file)).getPage(s.pdf.index + 1), c = document.createElement("canvas");
  c.width = Math.max(1, Math.round((box[2] - box[0]) * k)); c.height = Math.max(1, Math.round((box[3] - box[1]) * k));
  const view = page.getViewport({ scale: s.w * k / page.getViewport({ scale: 1 }).width, offsetX: (s.x - box[0]) * k, offsetY: (s.y - box[1]) * k });
  await page.render({ canvas: c, viewport: view }).promise;
  page.cleanup();
  return { pic: c, k, box };
}
const onScreen = s => hit([s.x, s.y, s.x + s.w, s.y + s.h], [camX, camY, camX + innerWidth / scale, camY + innerHeight / scale]);
async function runPdf() {
  if (pdfBusy || !note) return;
  pdfBusy = true;
  try {
    for (;;) {
      const n = note, k = scale * (window.devicePixelRatio || 1), mid = camY + innerHeight / 2 / scale;
      const todo = n.sheets.filter(s => s.pdf && !s.bad && onScreen(s) && (s.pic?.width !== sharp(s, k) || cropNeed(s, k)))
        .sort((a, b) => !!a.pic - !!b.pic || Math.abs(a.y + a.h / 2 - mid) - Math.abs(b.y + b.h / 2 - mid))[0];
      if (!todo) break;
      try {
        if (todo.pic?.width !== sharp(todo, k)) { const c = await drawPdf(n, todo, sharp(todo, k)); todo.pic = c; if (!isBig(todo, k)) todo.crop = null; }
        else { const b = cropNeed(todo, k); if (b) todo.crop = await drawPart(n, todo, k, b); }
        todo.used = performance.now();
      } catch (e) {
        console.warn(e); todo.bad = true;
        if (n === note) say(`PDF ${todo.pdf.index + 1}쪽을 그리지 못했습니다: ${e.message}`, false, true);
      }
      let sum = 0;
      for (const s of n.sheets) if (s.crop && !onScreen(s)) s.crop = null;
      for (const s of n.sheets.filter(s => s.pic).sort((a, b) => b.used - a.used)) {
        sum += s.pic.width * s.pic.height;
        if (sum > PIXELS && !onScreen(s)) { s.pic.width = 0; s.pic = null; }
      }
      if (n === note) redraw();
    }
  } finally { pdfBusy = false; }
}
// ═══ 쪽 이동 ═══
const pageNow = () => {
  const y = camY + innerHeight / 2 / scale;
  let i = note.sheets.findIndex(s => y < s.y + s.h + 30);
  return i < 0 ? note.sheets.length - 1 : i;
};
function goPage(i) {
  if (!note?.sheets.length) return;
  const s = note.sheets[Math.max(0, Math.min(note.sheets.length - 1, i))];
  camY = s.y - 12 / scale; if (s.h * scale < innerHeight - 24) camY = s.y + s.h / 2 - innerHeight / 2 / scale;
  redraw();
}
function showPage() {
  $("pager").hidden = note.sheets.length < 2;
  if (document.activeElement !== $("page-no")) $("page-no").value = pageNow() + 1;
  $("page-all").textContent = "/ " + note.sheets.length;
}
$("page-prev").onclick = () => goPage(pageNow() - 1);
$("page-next").onclick = () => goPage(pageNow() + 1);
$("page-no").addEventListener("keydown", e => { e.stopPropagation(); if (e.key === "Enter") { const v = parseInt(e.target.value, 10); e.target.blur(); if (v) goPage(v - 1); } });
$("page-no").addEventListener("focus", e => e.target.select());
// ═══ 보기 색: 화면에만 적용되고 저장본은 그대로 ═══
const THEMES = ["plain", "paper", "green", "dark"];
function setTheme(t) {
  if (!THEMES.includes(t)) t = "plain";
  document.body.dataset.view = t;
  for (const b of document.querySelectorAll("#themes button")) b.setAttribute("aria-pressed", b.dataset.t === t);
  try { localStorage.setItem("starnote-view", t); } catch { /* 저장이 막힌 창 */ }
}
$("themes").addEventListener("click", e => { if (e.target.dataset.t) setTheme(e.target.dataset.t); });
{ let t = "plain"; try { t = localStorage.getItem("starnote-view") || t; } catch { /* 저장이 막힌 창 */ } setTheme(t); }

// ═══ 도구 고르기: 올가미 모양 · 글자 크기와 색 ═══
function setMode(m) {         // null | "lasso" | "text"
  if (typing) endTyping(true);
  mode = m; lassoOn = m === "lasso";
  $("btn-lasso").setAttribute("aria-pressed", lassoOn); $("btn-text").setAttribute("aria-pressed", m === "text");
  stage.classList.toggle("lasso", lassoOn); stage.classList.toggle("text", m === "text"); stage.classList.remove("movable");
  $("shapes").hidden = !lassoOn; $("fonts").hidden = m !== "text";
  clearSel();
  $("hint").textContent = lassoOn ? "왼쪽: 둘러싸기·옮기기 · 오른쪽: 화면 이동 · Delete: 지우기 · Esc: 끝내기"
    : m === "text" ? "빈 곳을 누르면 새 메모 · 쓴 메모를 누르면 고치기, 끌면 이동"
    : note?.sheets.length ? "엄지 휠 · ← →: 쪽 넘기기 · 오른쪽 누르고 휠: 확대/축소 · L: 올가미 · T: 글자"
    : "드래그: 이동 · 오른쪽 누르고 휠: 확대/축소 · 휠 누르기: 전체 보기 · L: 올가미 · T: 글자";
}
const setLasso = on => setMode(on ? "lasso" : null);
function press(box, key, v) { for (const b of $(box).querySelectorAll(`[data-${key}]`)) b.setAttribute("aria-pressed", b.dataset[key] === String(v)); }
$("shapes").addEventListener("click", e => { const s = e.target.dataset.shape; if (s) { shape = s; press("shapes", "shape", s); } });
$("fonts").addEventListener("mousedown", e => e.preventDefault());     // 타이핑 중에 눌러도 입력이 끊기지 않게
$("fonts").addEventListener("click", e => {
  const d = e.target.dataset;
  if (d.size) { textSize = +d.size; press("fonts", "size", d.size); }
  if (d.ink) { textInk = d.ink; press("fonts", "ink", d.ink); }
  if (typing) { typing.size = textSize; typing.ink = textInk; layTyping(); }
});
$("btn-lasso").onclick = () => setMode(mode === "lasso" ? null : "lasso");
$("btn-text").onclick = () => setMode(mode === "text" ? null : "text");

// ═══ 타이핑 메모: 스타노트의 글상자로 저장됨 ═══
const LINE = 1.172, GAP = 1.45;
const textHeight = (lines, size) => size * (1.386 + (lines - 1) * LINE * GAP);
function measureText(text, size, maxW) {
  ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0);
  const b = { style: { textSize: size, textSpacing: GAP }, paras: text.split("\n").map(t => ({ align: "left", runs: [{ t }] })), box: [0, 0, maxW, 0] };
  const lines = textLines(ctx, b), w = Math.max(size, ...lines.map(l => l.w));
  ctx.restore();
  return { w: Math.min(maxW, Math.ceil(w + 2)), n: lines.length };
}
function sheetAt(p) { return note.sheets.find(s => p[0] >= s.x && p[0] <= s.x + s.w && p[1] >= s.y && p[1] <= s.y + s.h); }
const textAt = p => note.boxes.findLast(b => b.paras && !b.gone && inBox(p, b.box, 6 / scale));
function startTyping(e) {
  const p = toWorld(e), old = textAt(p);
  const s = note.sheets.length ? sheetAt(old ? [old.box[0] + 1, old.box[1] + 1] : p) : null;
  if (!old && note.sheets.length && !s) { say("쪽 안쪽을 눌러 주세요"); return; }
  if (!old && !s && !reachable(note, p[0], p[1])) { say("너무 먼 곳입니다. 조금 더 가까운 곳에 써 주세요"); return; }
  const size = old ? old.style.textSize : textSize, x = old ? old.box[0] : p[0], y = old ? old.box[1] : p[1] - size * 0.7;
  typing = { old, x, y, size, ink: old ? old.color : textInk, sheet: s, maxW: old ? Math.max(old.box[2] - old.box[0], 700) : Math.max(size * 4, Math.min(1400, s ? s.x + s.w - x - 20 : 1400)) };
  if (old) { old.gone = true; prepare(note); }
  const t = $("typing");
  t.value = old ? old.paras.map(q => q.runs.map(r => r.t).join("")).join("\n") : "";
  t.hidden = false; layTyping(); redraw();
  setTimeout(() => t.focus(), 0);
}
function layTyping() {        // 화면을 옮기거나 확대해도 제자리에 있도록
  const t = $("typing"), q = typing, m = measureText(t.value || " ", q.size, q.maxW);
  Object.assign(t.style, { left: (q.x - camX) * scale + "px", top: (q.y - camY) * scale + "px", width: Math.min(q.maxW, Math.max(m.w + q.size, q.size * 4)) * scale + "px",
    height: textHeight(m.n, q.size) * scale + 4 + "px", fontSize: q.size * scale + "px", lineHeight: LINE * GAP, color: q.ink });
}
function endTyping(keep) {
  const q = typing, t = $("typing");
  if (!q) return;
  typing = null; t.hidden = true;
  const text = t.value.replace(/\s+$/, "");
  if (q.old) q.old.gone = false;
  const was = q.old ? q.old.paras.map(p => p.runs.map(r => r.t).join("")).join("\n").replace(/\s+$/, "") : "";
  const same = q.old && text === was && q.ink === q.old.color && q.size === q.old.style.textSize;
  if (keep && !same && (text || q.old)) {
    const items = [];
    if (text) {
      const m = measureText(text, q.size, q.maxW), h = textHeight(m.n, q.size);
      let y = q.y;
      if (q.sheet) y = Math.max(q.sheet.y, Math.min(y, q.sheet.y + q.sheet.h - h));
      items.push({ uid: crypto.randomUUID(), fresh: true, kind: TEXT, page: q.sheet ? [...note.rects].find(r => r[1] === q.sheet)[0] : null, color: q.ink, gone: true, text,
        style: { textSize: q.size, textSpacing: GAP }, paras: text.split("\n").map(s => ({ align: "left", runs: [{ t: s }] })), box: [q.x, y, q.x + m.w, y + h] });
      note.boxes.push(items[0]);
    }
    commit({ swap: true, out: q.old ? [q.old] : [], items });
  } else prepare(note);
  redraw();
}
$("typing").addEventListener("input", layTyping);
$("typing").addEventListener("keydown", e => {
  e.stopPropagation();
  if (e.isComposing) return;
  if (e.key === "Escape" || (e.key === "Enter" && (e.ctrlKey || e.metaKey))) { e.preventDefault(); endTyping(true); }
});
$("typing").addEventListener("blur", () => setTimeout(() => { if (typing && document.activeElement !== $("typing") && document.hasFocus()) endTyping(true); }, 0));

// ═══ 둘러싼 부분 복사: 그림 · 글자 ═══
function regionBox() { const b = [Infinity, Infinity, -Infinity, -Infinity]; for (const p of region) grow(b, [p[0], p[1], p[0], p[1]]); return b; }
async function regionImage() {
  const poly = region, b = regionBox(), w = b[2] - b[0], h = b[3] - b[1];
  const k = Math.min(Math.max(1, scale * (devicePixelRatio || 1) * 1.5), 2.5, 4000 / Math.max(w, h));
  const sheets = await Promise.all(note.sheets.map(async s => {
    if (!s.pdf || !hit([s.x, s.y, s.x + s.w, s.y + s.h], b)) return { ...s, pic: null, crop: null };
    return { ...s, pic: null, crop: await drawPart(note, s, k, [Math.max(b[0], s.x), Math.max(b[1], s.y), Math.min(b[2], s.x + s.w), Math.min(b[3], s.y + s.h)]) };
  }));
  const c = document.createElement("canvas"), g = c.getContext("2d");
  c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
  paint(g, c.width, c.height, k, b[0], b[1], { ...note, sheets }, showLines);
  g.setTransform(k, 0, 0, k, -b[0] * k, -b[1] * k); g.globalCompositeOperation = "destination-in";
  g.beginPath(); poly.forEach((p, i) => i ? g.lineTo(...p) : g.moveTo(...p)); g.closePath(); g.fill();
  return new Promise((ok, no) => c.toBlob(r => r ? ok(r) : no(new Error("그림을 만들지 못했습니다")), "image/png"));
}
async function regionText() {
  const poly = region, b = regionBox(), out = [];
  for (const s of note.sheets) {
    if (!s.pdf || !hit([s.x, s.y, s.x + s.w, s.y + s.h], b)) continue;
    const page = await (await openPdf(note, s.pdf.file)).getPage(s.pdf.index + 1), v = page.getViewport({ scale: 1 }), q = s.w / v.width, qy = s.h / v.height;
    let line = "", lastY = null;
    const flush = () => { if (line.trim()) out.push(line.replace(/\s+/g, " ").trim()); line = ""; };
    for (const it of (await page.getTextContent()).items) {
      if (it.str === undefined) continue;
      const [a, bb, cc, d, e, f] = it.transform, len = Math.hypot(a, bb) || 1, up = Math.hypot(cc, d) || 1, chars = [...it.str], step = it.width / (chars.length || 1);
      let got = "";
      chars.forEach((ch, i) => {                        // 글자마다 가운데가 선 안에 있는지
        const m = (i + 0.5) * step, [X, Y] = v.convertToViewportPoint(e + a / len * m + cc / up * up * 0.35, f + bb / len * m + d / up * up * 0.35);
        if (inside(poly, s.x + X * q, s.y + Y * qy)) got += ch;
      });
      if (got) { if (lastY !== null && Math.abs(f - lastY) > up * 0.5) flush(); line += got; lastY = f; }
      if (it.hasEOL) flush();
    }
    flush();
  }
  for (const x of note.boxes) if (x.paras && !x.gone && inside(poly, (x.box[0] + x.box[2]) / 2, (x.box[1] + x.box[3]) / 2)) out.push(x.paras.map(p => p.runs.map(r => r.t).join("")).join("\n").trim());
  return out.join("\n");
}
async function copyImage() {
  if (!region) return;
  const made = regionImage();
  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": made })]);
    say("그림으로 복사했습니다. 다른 앱에서 Ctrl+V로 붙여 넣으세요", true);
  } catch (e) {
    console.warn(e);
    try { download(await made, baseName() + "_부분.png"); say("브라우저가 복사를 막아 그림 파일로 저장했습니다"); }
    catch (x) { say("복사하지 못했습니다: " + x.message); }
  }
}
async function copyText() {
  if (!region) return;
  try {
    const t = await regionText();
    if (!t) { say("이 부분에는 복사할 활자가 없습니다. 스캔한 책이나 손글씨는 '그림 복사'를 쓰세요"); return; }
    await navigator.clipboard.writeText(t);
    say(`글자 ${t.length.toLocaleString()}자를 복사했습니다: ${t.slice(0, 30).replace(/\n/g, " ")}${t.length > 30 ? "…" : ""}`, true);
  } catch (e) { console.warn(e); say("복사하지 못했습니다: " + e.message); }
}
$("sel-pic").onclick = copyImage;
$("sel-txt").onclick = copyText;

// ═══ 키보드 ═══
addEventListener("keydown", e => {
  if (!note || typing || /^(INPUT|TEXTAREA)$/.test(e.target.tagName)) return;
  const c = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
  if (c && (k === "c" || e.code === "KeyC") && region) { e.preventDefault(); copyImage(); return; }
  if (c || e.altKey) return;
  if (k === "t" || e.code === "KeyT") { e.preventDefault(); setMode(mode === "text" ? null : "text"); return; }
  const book = note.sheets.length > 1, far = innerHeight * 0.85 / scale, near = 90 / scale;
  const go = { ArrowUp: [0, -near], ArrowDown: [0, near], ArrowLeft: book ? -1 : [-near, 0], ArrowRight: book ? 1 : [near, 0],
    PageUp: book ? -1 : [0, -far], PageDown: book ? 1 : [0, far], Home: book ? "first" : null, End: book ? "last" : null }[e.key];
  if (!go) return;
  e.preventDefault();
  if (go === "first") goPage(0);
  else if (go === "last") goPage(note.sheets.length - 1);
  else if (typeof go === "number") goPage(pageNow() + go);
  else { camX += go[0]; camY += go[1]; redraw(); }
});
for (const t of ["pointerdown", "pointermove", "pointerup"]) $("typing").addEventListener(t, e => { if (!pan && e.button !== 1 && e.button !== 2) e.stopPropagation(); });
// ═══ PDF 파일 바로 열기 · 메모를 넣어 PDF로 저장 ═══
const isPdf = b => utf8.decode(b.subarray(0, 1024)).includes("%PDF-");
const MEMO = "%StarNoteMemo:";
// 이 뷰어가 저장한 PDF면 메모를 넣기 전 원본과 메모 목록을 되찾음. 다른 앱이 그 뒤에 고쳤으면 그대로 엶
function unpackMemos(bytes) {
  const mark = enc.encode("\n" + MEMO);
  let at = -1;
  for (let i = bytes.length - mark.length; i >= 0 && at < 0; i--) if (bytes[i] === 10 && bytes[i + 1] === 37 && mark.every((c, j) => bytes[i + j] === c)) at = i;
  if (at < 0) return { clean: bytes, memos: [] };
  try {
    const start = at + mark.length, line = utf8.decode(bytes.subarray(start, bytes.indexOf(10, start)));
    const j = JSON.parse(utf8.decode(Uint8Array.from(atob(line), c => c.charCodeAt(0))));
    let ends = 0;
    for (let i = start; i < bytes.length - 4; i++) if (bytes[i] === 37 && bytes[i + 1] === 37 && bytes[i + 2] === 69 && bytes[i + 3] === 79 && bytes[i + 4] === 70) ends++;
    const num = v => typeof v === "number" && isFinite(v);
    if (j.size !== at || ends !== 1 || !Array.isArray(j.memos) || !j.memos.every(m => typeof m.text === "string" && num(m.page) && num(m.size) && Array.isArray(m.box) && m.box.length === 4 && m.box.every(num) && /^rgba\([\d,]+\)$/.test(m.ink))) throw 0;
    return { clean: bytes.slice(0, at), memos: j.memos };
  } catch { return { clean: bytes, memos: [] }; }
}
async function parsePdf(bytes) {
  const { clean, memos } = unpackMemos(bytes), rects = new Map();
  const n = { bytes: clean, plainPdf: true, boundless: false, rects, marks: [], points: new Map(), originOf: () => [0, 0], pdfs: new Map(), readPdf: () => clean,
    paper: { bg: "#FFFFFF", line: "#888888", lineW: 0.675, spacing: 0 }, strokes: [], images: [], boxes: [], erased: 0, warn: [], tiles: 0, sheets: [] };
  let doc;
  try { doc = await openPdf(n, "main"); }
  catch (e) { throw new Error(e.name === "PasswordException" ? "암호가 걸린 PDF입니다. 암호를 푼 파일로 열어 주세요" : "PDF를 읽지 못했습니다: " + e.message); }
  const size = [];
  for (let i = 1; i <= doc.numPages; i += 50) size.push(...await Promise.all(Array.from({ length: Math.min(50, doc.numPages - i + 1) }, async (_, q) => { const v = (await doc.getPage(i + q)).getViewport({ scale: 1 }); return [v.width, v.height]; })));
  const k = 2100 / size[0][0];
  let y = 0;
  size.forEach(([w, h], i) => {
    const s = { x: 0, y, w: w * k, h: h * k, page: true, paper: null, pdf: { file: "main", index: i } };
    rects.set("p" + i, s); n.sheets.push(s); y += s.h + 60;
  });
  for (const m of memos) {
    const s = n.sheets[m.page];
    if (s) n.boxes.push({ uid: crypto.randomUUID(), fresh: true, kind: TEXT, page: "p" + m.page, color: m.ink, text: m.text, style: { textSize: m.size, textSpacing: GAP },
      paras: m.text.split("\n").map(t => ({ align: "left", runs: [{ t }] })), box: [m.box[0], m.box[1] + s.y, m.box[2], m.box[3] + s.y] });
  }
  return n;
}
async function savePdf(note) {
  const memos = note.boxes.filter(b => !b.gone), stamp = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(5, 19).replace(/[-:]/g, "").replace("T", "_");
  const file = baseName().replace(/_메모_\d{4}_\d{6}( ?\(\d+\))?$/, "") + "_메모_" + stamp + ".pdf";
  if (!memos.length) return { bytes: note.bytes, file };
  const place = memos.map(b => ({ b, i: note.sheets.indexOf(note.sheets.find(s => inBox([(b.box[0] + b.box[2]) / 2, (b.box[1] + b.box[3]) / 2], [s.x, s.y, s.x + s.w, s.y + s.h]))) }));
  if (place.some(p => p.i < 0)) throw new Error("쪽 밖에 놓인 메모가 있습니다. 쪽 안으로 옮겨 주세요");
  const list = place.map(({ b, i }) => ({ page: i, text: b.text, size: b.style.textSize, ink: b.color, box: [b.box[0], b.box[1] - note.sheets[i].y, b.box[2], b.box[3] - note.sheets[i].y] }));
  const json64 = btoa(Array.from(enc.encode(JSON.stringify({ size: note.bytes.length, memos: list })), c => String.fromCharCode(c)).join(""));
  const { lib, options } = await loadPdfKit();
  const doc = await lib.getDocument({ ...options, data: concat([note.bytes, enc.encode("\n" + MEMO + json64 + "\n")]) }).promise;
  try {
    let n = 0;
    for (const { b, i } of place) {
      const s = note.sheets[i], page = await doc.getPage(i + 1), v = page.getViewport({ scale: 1 }), f = v.width / s.w;
      const w = b.box[2] - b.box[0] + 8, h = b.box[3] - b.box[1] + 8, q = Math.min(3, 4000 / Math.max(w, h)), c = document.createElement("canvas"), g = c.getContext("2d");
      c.width = Math.ceil(w * q); c.height = Math.ceil(h * q);
      g.setTransform(q, 0, 0, q, -(b.box[0] - 4) * q, -(b.box[1] - 4) * q); paintBox(g, b);
      const [ax, ay] = v.convertToPdfPoint((b.box[0] - 4 - s.x) * f, (b.box[1] - 4 - s.y) * f), [bx, by] = v.convertToPdfPoint((b.box[0] - 4 + w - s.x) * f, (b.box[1] - 4 + h - s.y) * f);
      doc.annotationStorage.setValue("pdfjs_internal_editor_" + n, { annotationType: lib.AnnotationEditorType.STAMP, bitmapId: "memo" + n, bitmap: await createImageBitmap(c), isSvg: false, pageIndex: i,
        rect: [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)], rotation: v.rotation });
      n++;
    }
    const bytes = await doc.saveDocument();
    // 저장본을 다시 열어 쪽 수와 메모를 확인
    const back = await parsePdf(bytes), same = back.boxes.length === memos.length && back.sheets.length === note.sheets.length && back.boxes.every((b, i) => b.text === memos[i].text);
    for (const p of back.pdfs.values()) (await p).loadingTask.destroy();
    const chk = await lib.getDocument({ ...options, data: bytes.slice() }).promise;
    let marks = 0;
    for (const i of new Set(place.map(p => p.i))) marks += (await (await chk.getPage(i + 1)).getAnnotations()).filter(a => a.annotationType === 13).length;
    chk.loadingTask.destroy();
    if (!same || marks < memos.length) throw new Error("확인 실패: 저장본의 메모가 화면과 다릅니다");
    return { bytes, file };
  } finally { doc.loadingTask.destroy(); }
}
setMode(null);

// 드래그 이동, 두 손가락 확대
let held = null;             // 지금 누른 오른쪽·가운데 단추
const touch = new Map();
stage.addEventListener("pointerdown", e => {
  if (!note) return;
  if (e.button === 1 || e.button === 2 || (e.button === 0 && spaceOn)) { e.preventDefault(); pan = [e.clientX, e.clientY]; held = { button: e.button, x: e.clientX, y: e.clientY, used: !!(lasso || drag) }; stage.setPointerCapture(e.pointerId); stage.classList.add('dragging'); return; }
  if (e.button !== 0) return;
  if (typing) { endTyping(true); return; }
  if (mode === "text" && !touch.size) { const b = textAt(toWorld(e)); if (!b) { startTyping(e); return; } setSel(new Set([b])); $("selbar").hidden = true; drag = { p: toWorld(e), dx: 0, dy: 0, on: false, at: [e.clientX, e.clientY], text: true }; }
  else if (lassoOn && !touch.size) editDown(e);
  else if (lasso || drag) editCancel();
  touch.set(e.pointerId, [e.clientX, e.clientY]); stage.setPointerCapture(e.pointerId); stage.classList.add("dragging");
});
stage.addEventListener("pointermove", e => {
  if (pan || (drag && e.buttons & 6)) {          // 오른쪽·가운데 단추, 스페이스: 화면만 옮김
    const q = pan || drag.at;
    camX -= (e.clientX - q[0]) / scale; camY -= (e.clientY - q[1]) / scale;
    if (pan) pan = [e.clientX, e.clientY]; else editMove(e);
    redraw(); return;
  }
  const old = touch.get(e.pointerId);
  if (!old) { if (lassoOn) stage.classList.toggle("movable", inSel(e)); else if (mode === "text") stage.classList.toggle("movable", !!textAt(toWorld(e))); return; }
  if (lasso || drag) { touch.set(e.pointerId, [e.clientX, e.clientY]); editMove(e); return; }
  const now = [e.clientX, e.clientY], other = [...touch].find(([i]) => i !== e.pointerId)?.[1];
  const share = other ? 0.5 : 1;
  camX -= (now[0] - old[0]) * share / scale; camY -= (now[1] - old[1]) * share / scale;
  if (other) {
    const d = p => Math.hypot(p[0] - other[0], p[1] - other[1]) || 1;
    zoomAt((now[0] + other[0]) / 2, (now[1] + other[1]) / 2, d(now) / d(old));
  }
  touch.set(e.pointerId, now); redraw();
});
for (const t of ["pointerup", "pointercancel"]) stage.addEventListener(t, e => {
  if (pan) {
    pan = null; if (!touch.size) stage.classList.remove("dragging");
    if (t === "pointerup" && held?.button === 1 && !held.used && Math.hypot(e.clientX - held.x, e.clientY - held.y) < 5) overview(e.clientX, e.clientY);
    held = null; return;
  }
  if (lasso || drag) { if (t === "pointerup") editUp(e); else editCancel(); }
  touch.delete(e.pointerId); if (!touch.size) stage.classList.remove("dragging");
});
stage.addEventListener("wheel", e => {
  if (!note) return;
  e.preventDefault();
  const u = e.deltaMode === 1 ? 32 : 1;
  if (held) held.used = true;
  if (e.ctrlKey || e.metaKey || ((e.buttons & 2 || (pan && held?.button === 2)) && e.deltaY)) zoomAt(e.clientX, e.clientY, Math.exp(-Math.max(-60, Math.min(60, e.deltaY * u)) * 0.004));
  else if (!e.shiftKey && Math.abs(e.deltaX) > Math.abs(e.deltaY) * 2 && turnBy(e.deltaX * u)) { /* 엄지 휠로 쪽을 넘김 */ }
  else { camX += (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) * u / scale; if (!e.shiftKey) camY += e.deltaY * u / scale; redraw(); }
  if (lasso || drag) editMove(e);
}, { passive: false });
stage.addEventListener("contextmenu", e => e.preventDefault());

// ═══ 단추 많은 마우스: 엄지 휠 · 휠 누르기 · 옆 단추 ═══
// 책이 화면 너비 안에 다 보이면 엄지 휠은 쪽 넘기기, 확대해서 넘치면 좌우 이동
let turned = 0, turnSum = 0, turnLast = 0;
function turnBy(dx) {
  if (note.sheets.length < 2) return false;
  const s = note.sheets[pageNow()], now = performance.now();
  if (s.w * scale > innerWidth + 2) return false;
  if (now - turnLast > 900 || dx * turnSum < 0) turnSum = 0;      // 쉬었거나 방향을 바꾸면 처음부터
  turnLast = now;
  if (now - turned < 220) return true;                            // 한 번에 여러 쪽이 넘어가지 않게
  turnSum += dx;
  if (Math.abs(turnSum) >= 30) { goPage(pageNow() + Math.sign(turnSum)); turned = now; turnSum = 0; }
  return true;
}
// 로지텍 마우스의 크롬용 설정은 엄지 휠을 '탭 바꾸기'(Ctrl+Tab)로 보냄. 앱 창에는 탭이 없으므로 엄지 휠로 받아들임
let tabbed = 0;
addEventListener("keydown", e => {
  if (e.key !== "Tab" || !e.ctrlKey || e.altKey || e.metaKey || !note) return;
  e.preventDefault();
  if (typing) return;
  const way = e.shiftKey ? -1 : 1, s = note.sheets.length > 1 && note.sheets[pageNow()], now = performance.now();
  if (s && s.w * scale <= innerWidth + 2) { if (now - tabbed < 150) return; tabbed = now; goPage(pageNow() + way); }
  else { camX += way * 120 / scale; redraw(); }
  if (drag) editMove({ clientX: drag.at[0], clientY: drag.at[1] });
}, true);
// 마우스 시험: 더보기 → '마우스 쓰는 법'을 펼쳐 둔 동안, 뷰어에 들어온 신호를 그대로 보여 줌
{
  const box = $("mouse-log"), log = [];
  const show = t => { if (!box.closest("details").open) return; log.unshift(t); log.length = Math.min(log.length, 5); box.textContent = log.join("\n"); };
  addEventListener("wheel", e => show(`휠 좌우 ${Math.round(e.deltaX * 10) / 10} · 위아래 ${Math.round(e.deltaY * 10) / 10}${e.ctrlKey ? " · Ctrl" : ""}${e.shiftKey ? " · Shift" : ""}`), { capture: true, passive: true });
  addEventListener("pointerdown", e => { if (e.button) show("단추 " + (["왼쪽", "휠 누르기", "오른쪽", "옆 단추 뒤로", "옆 단추 앞으로"][e.button] || e.button)); }, true);
  addEventListener("keydown", e => /^(Control|Shift|Alt|Meta)$/.test(e.key) || show("키 " + [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Win", e.key].filter(Boolean).join("+")), true);
}
// 휠을 누르기만 하면: 전체 보기 ↔ 가리킨 곳을 보던 크기로
let before = null;
function overview(x, y) {
  if (before && Math.abs(scale - before.all) < 1e-6) { zoomAt(x, y, (before.scale > scale * 1.05 ? before.scale : Math.min(1, scale * 3)) / scale); before = null; return; }
  const was = scale;
  if (note.sheets.length) {
    const i = pageNow(), s = note.sheets[i];
    scale = Math.max(MIN, Math.min(MAX, (innerWidth - 24) / s.w, (innerHeight - 24) / s.h));
    camX = s.x + s.w / 2 - innerWidth / 2 / scale; goPage(i);
  } else fit(true);
  before = { scale: was, all: scale };
}
// 옆 단추: 되돌리기 · 다시 하기. 브라우저의 '뒤로'로 뷰어를 벗어나는 일도 막음
function sideButton(back) {
  if (!note || typing || lasso || drag) return;
  if (!(back ? undo : redo).length) { say(back ? "되돌릴 것이 없습니다" : "다시 할 것이 없습니다", true); return; }
  back ? step(undo, redo, true) : step(redo, undo, false);
}
for (const t of ["mousedown", "mouseup", "auxclick"]) addEventListener(t, e => {
  if (e.button !== 3 && e.button !== 4) return;
  e.preventDefault(); if (t === "mousedown") sideButton(e.button === 3);
}, true);
addEventListener("keydown", e => {             // 마우스 프로그램이 단추를 키로 바꿔 보낼 때
  const back = e.key === "BrowserBack" || (e.altKey && e.key === "ArrowLeft"), next = e.key === "BrowserForward" || (e.altKey && e.key === "ArrowRight");
  if (!back && !next) return;
  e.preventDefault(); e.stopPropagation(); if (!e.repeat) sideButton(back);
}, true);
addEventListener("dragover", e => { e.preventDefault(); document.body.classList.add("drop-active"); });
addEventListener("dragleave", e => { if (!e.relatedTarget) document.body.classList.remove("drop-active"); });
addEventListener("drop", e => {
  e.preventDefault(); document.body.classList.remove("drop-active");
  const f = e.dataTransfer?.files?.[0]; if (f) tryOpen(f);
});
addEventListener("resize", redraw);
