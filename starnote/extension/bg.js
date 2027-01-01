// 드라이브 파일을 받아 뷰어 화면에 넘김. 링크를 누른 그 탭에서, 누른 그 파일만 내줌
const APP = "https://ryusisung-antenna.github.io/web-projects/starnote/";
const isApp = u => { try { const x = new URL(u); return x.origin + x.pathname === APP || x.origin + x.pathname === APP + "index.html"; } catch { return false; } };
chrome.action.onClicked.addListener(() => chrome.tabs.create({ url: APP }));
chrome.tabs.onRemoved.addListener(id => chrome.storage.session.remove("t" + id));
chrome.runtime.onMessage.addListener((m, from, reply) => {        // 링크를 눌렀다는 기록
  if (m?.type !== "ticket" || !from.tab || !from.url?.startsWith("https://drive.google.com/file/")) return;
  chrome.storage.session.set({ ["t" + from.tab.id]: m.file }).then(() => reply(APP + "#" + new URLSearchParams({ drive: m.file.id, ...(m.file.key ? { resourcekey: m.file.key } : {}) })));
  return true;
});
chrome.runtime.onConnect.addListener(port => {
  const tab = port.sender?.tab;
  if (port.name !== "file" || !tab || port.sender.frameId !== 0 || !isApp(port.sender.url)) { port.disconnect(); return; }
  const stop = new AbortController();
  let open = true;
  port.onDisconnect.addListener(() => { open = false; stop.abort(); });
  port.onMessage.addListener(async ({ id }) => {
    const file = (await chrome.storage.session.get("t" + tab.id))["t" + tab.id];
    if (file?.id !== id) { port.postMessage({ type: "error", why: "드라이브 링크를 다시 눌러 주세요" }); return; }
    send(port, file, stop.signal, () => open).catch(e => { if (open) port.postMessage({ type: "error", why: e.message }); });
  });
});
async function send(port, { id, key, user }, signal, isOpen) {
  let why = "";
  for (const u of user ? [user] : ["0", "1", "2", "3"]) {         // 크롬에 로그인된 구글 계정 순서대로
    const q = new URLSearchParams({ id, export: "download", confirm: "t", authuser: u });
    if (key) q.set("resourcekey", key);
    let r;
    try { r = await fetch("https://drive.usercontent.google.com/download?" + q, { credentials: "include", signal }); }
    catch (e) { if (!isOpen()) return; why = e.message; continue; }
    const d = r.headers.get("content-disposition") || "";
    if (!r.ok || !d) { why = r.ok ? "로그인이나 권한이 필요합니다" : "드라이브 응답 " + r.status; r.body?.cancel().catch(() => {}); continue; }
    let name = d.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
    const plain = d.match(/filename="([^"]*)"/i)?.[1];
    try { name = name ? decodeURIComponent(name) : plain; } catch { name = plain; }
    name ||= "드라이브 파일";
    if (!/\.(pdf|note)$/i.test(name) && !/application\/pdf/.test(r.headers.get("content-type") || "")) { r.body.cancel().catch(() => {}); port.postMessage({ type: "other" }); return; }
    port.postMessage({ type: "start", name, total: +r.headers.get("content-length") || 0 });
    const rd = r.body.getReader(), SIZE = 0x60000;               // 3의 배수라 조각마다 따로 풀 수 있음
    for (;;) {
      const { done, value } = await rd.read();
      if (!isOpen()) return;
      if (done) break;
      for (let i = 0; i < value.length; i += SIZE) {
        const b = value.subarray(i, i + SIZE);
        let s = "";
        for (let j = 0; j < b.length; j += 8192) s += String.fromCharCode(...b.subarray(j, j + 8192));
        port.postMessage({ type: "part", data: btoa(s) });
      }
    }
    port.postMessage({ type: "done" });
    return;
  }
  port.postMessage({ type: "error", why });
}
