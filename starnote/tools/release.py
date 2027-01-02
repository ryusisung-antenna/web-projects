"""판 번호를 새로 매기고, 인터넷 없이 쓰는 한 파일판을 만든다.  사용: python3 tools/release.py [만들 파일 경로]"""
import base64, datetime, hashlib, io, pathlib, re, sys, zipfile
D = pathlib.Path(__file__).resolve().parent.parent
now = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=9))).strftime("%Y-%m-%d %H:%M")
page = (D / "index.html").read_text("utf-8")
page = re.sub(r'data-version="[^"]*"', f'data-version="{now}"', page)
for f in ("app.js", "host.js"):
    v = hashlib.sha256((D / f).read_bytes()).hexdigest()[:10]
    page = re.sub(rf'src="{f}[^"]*"', f'src="{f}?v={v}"', page)
(D / "index.html").write_text(page, "utf-8")
if len(sys.argv) > 1:
    b = io.BytesIO()
    with zipfile.ZipFile(D / "pdfjs/pdf-kit.zip") as z, zipfile.ZipFile(b, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as w:
        for n in ("pdf.min.mjs", "pdf.worker.min.mjs"): w.write(D / "pdfjs" / n, n)
        for n in z.namelist(): w.writestr(n, z.read(n))
    one = re.sub(r'<meta http-equiv="Content-Security-Policy"[^>]*>\n', "", page)
    one = re.sub(r'<script src="host.js[^>]*></script>\n?', "", one)
    one = re.sub(r' *<button id="btn-(drive|auto)".*\n', "", one)
    one = re.sub(r'<link rel="(manifest|icon)"[^>]*>\n', "", one)
    kit = '<script type="application/octet-stream" id="pdf-kit">' + base64.b64encode(b.getvalue()).decode() + "</script>\n"
    code = (D / "app.js").read_text("utf-8")
    one = re.sub(r'<script src="app.js[^>]*></script>', lambda _: kit + "<script>\n" + code + "</script>", one)
    one = re.sub(r'(id="version"[^>]*>)<', lambda m: f"{m[1]}판 {now} (한 파일)<", one)
    pathlib.Path(sys.argv[1]).write_text(one, "utf-8")
print(now)
