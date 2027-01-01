// ═══ 인터넷판에서만 쓰는 부분: pdf.js 불러오기 · 크롬 확장에서 드라이브 파일 받기 ═══
window.kitFiles = async () => {
  const at = n => new URL("pdfjs/" + n, location.href.split(/[?#]/)[0]).href;
  const zip = openZip(new Uint8Array(await (await fetch(at("pdf-kit.zip"))).arrayBuffer())), lib = await import(at("pdf.min.mjs"));
  const port = new Worker(at("pdf.worker.min.mjs"), { type: "module" });
  const dir = { cMapUrl: "cmaps/", standardFontDataUrl: "standard_fonts/", wasmUrl: "wasm/" };
  class Files { async fetch({ kind, filename }) { const b = await zip.read(dir[kind] + filename); if (!b) throw new Error("없는 파일: " + filename); return b.slice(); } }
  return { lib, options: { ...dir, worker: new lib.PDFWorker({ port }), cMapPacked: true, useWorkerFetch: false, BinaryDataFactory: Files, isEvalSupported: false } };
};
$("btn-more").disabled = false;
$("version").textContent = "판 " + document.documentElement.dataset.version;

// 파일 번호는 # 뒤에 두어 서버로 보내지 않음
const drive = new URLSearchParams(location.hash.slice(1)), driveId = drive.get("drive");
const toExt = m => postMessage({ starnote: "page", ...m }, location.origin);
let auto = true, parts = [], got = 0, total = 0, driveName = "", heard = false;
const card = [...$("drop-overlay").children[0].children], msg = document.querySelector("#drop-overlay p");
function waiting(on, text) { for (const x of card) if (x !== msg) x.hidden = on; msg.textContent = text; $("open-label").textContent = on ? "받는 중" : "열기"; }
function failed(why) {
  parts = [];
  waiting(false, "드라이브에서 받지 못했습니다. 더보기(⋯) → '드라이브에서 보기'를 눌러 확인해 주세요.");
  say("드라이브에서 받지 못했습니다: " + why, false, true);
}
addEventListener("message", e => {
  const m = e.data;
  if (e.source !== window || e.origin !== location.origin || m?.starnote !== "ext") return;
  heard = true;
  if (m.type === "auto") { auto = m.auto; $("btn-auto").hidden = false; $("btn-auto").textContent = "드라이브 링크 자동 열기: " + (auto ? "켜짐" : "꺼짐"); }
  else if (m.type === "start") { driveName = m.name; total = m.total; parts = []; got = 0; }
  else if (m.type === "part") {
    parts.push(m.data); got += m.data.byteLength;
    msg.textContent = "여는 중… " + (total ? Math.min(99, Math.round(got / total * 100)) + "%" : (got / 1e6).toFixed(0) + "MB");
  }
  else if (m.type === "done") { const f = new File(parts, driveName); parts = []; document.title = driveName; openFile(f).then(() => { if (!note) waiting(false, "이 파일은 열지 못했습니다."); }); }
  else if (m.type === "error") failed(m.why);
});
$("btn-auto").onclick = () => toExt({ type: "auto", auto: !auto });
toExt({ type: "hello" });
if (driveId && /^[\w-]{10,}$/.test(driveId)) {
  const key = drive.get("resourcekey");
  $("btn-drive").hidden = false;
  $("btn-drive").onclick = () => open(`https://drive.google.com/file/d/${driveId}/view${key ? "?resourcekey=" + encodeURIComponent(key) : ""}#sn-drive`, "_blank", "noopener");
  waiting(true, "여는 중…");
  toExt({ type: "want", id: driveId });
  setTimeout(() => { if (!heard) failed("크롬 확장이 설치되어 있지 않거나 꺼져 있습니다"); }, 2000);
}
addEventListener("hashchange", () => location.reload());

// ═══ 앱으로 설치했을 때: 탐색기에서 두 번 누른 파일 열기 ═══
window.launchQueue?.setConsumer(async p => {
  const h = p.files?.[0];
  if (!h) return;
  try { const f = await h.getFile(); document.title = f.name; tryOpen(f, h); }
  catch (e) { console.warn(e); say("파일을 읽지 못했습니다: " + e.message, false, true); }
});
