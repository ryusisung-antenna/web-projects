// 뷰어 화면과 확장을 이어 줌
const toPage = (m, move) => postMessage({ starnote: "ext", ...m }, location.origin, move);
const sendAuto = async () => toPage({ type: "auto", auto: (await chrome.storage.local.get("auto")).auto ?? true });
addEventListener("message", e => {
  const m = e.data;
  if (e.source !== window || e.origin !== location.origin || m?.starnote !== "page") return;
  if (m.type === "hello") sendAuto();
  else if (m.type === "auto") chrome.storage.local.set({ auto: !!m.auto }).then(sendAuto);
  else if (m.type === "want" && typeof m.id === "string") {
    const port = chrome.runtime.connect({ name: "file" });
    let end = false;
    port.onMessage.addListener(x => {
      if (x.type === "part") { const b = Uint8Array.from(atob(x.data), c => c.charCodeAt(0)); toPage({ type: "part", data: b.buffer }, [b.buffer]); return; }
      if (x.type === "start") { toPage(x); return; }
      end = true; port.disconnect();
      if (x.type === "other") location.replace(`https://drive.google.com/file/d/${encodeURIComponent(m.id)}/view${location.hash.includes("resourcekey=") ? "?resourcekey=" + encodeURIComponent(new URLSearchParams(location.hash.slice(1)).get("resourcekey")) : ""}#sn-drive`);
      else toPage(x);
    });
    port.onDisconnect.addListener(() => { if (!end) toPage({ type: "error", why: "받는 도중에 끊겼습니다. 새로고침해 주세요" }); });
    port.postMessage({ id: m.id });
  }
});
