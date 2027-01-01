// 드라이브 파일 링크를 뷰어로 넘김. 주소 끝에 #sn-drive 가 있으면 원래 드라이브 화면을 그대로 둠
(async () => {
  const m = location.pathname.match(/^\/file\/(?:u\/\d+\/)?d\/([\w-]{10,})/);
  if (!m || location.hash === "#sn-drive") return;
  const { auto = true } = await chrome.storage.local.get("auto");
  if (!auto) return;
  const q = new URLSearchParams(location.search), file = { id: m[1], key: q.get("resourcekey"), user: /^\d$/.test(q.get("authuser") || "") ? q.get("authuser") : null };
  location.replace(await chrome.runtime.sendMessage({ type: "ticket", file }));
})();
