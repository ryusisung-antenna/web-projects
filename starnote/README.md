# StarNote 뷰어

StarNote `.note` 무한노트·책 노트와 PDF를 브라우저에서 보고 고치는 개인용 도구입니다. StarNote 공식 프로그램이 아닙니다.

- 주소: https://ryusisung-antenna.github.io/web-projects/starnote/
- 노트와 PDF는 서버로 올라가지 않고 브라우저 안에서만 열립니다. **이 저장소에 노트 파일을 올리지 마세요(공개 저장소).**

| 파일 | 하는 일 |
|---|---|
| `index.html`, `app.js` | 뷰어 본체 (고칠 때는 여기를 고침) |
| `host.js` | 인터넷판 전용: pdf.js 불러오기, 확장과 주고받기 |
| `pdfjs/` | PDF 그리기 (pdf.js 6.5.438, Apache License 2.0) |
| `extension/` | 드라이브 링크를 뷰어로 넘기는 크롬 확장 |
| `tools/release.py` | 고친 뒤 실행: 판 번호를 바꾸고 인터넷 없이 쓰는 한 파일판을 만듦 |

파일 형식 해석과 화살표 비율 일부는 SN Studio(pseudofractal, MIT License)를 참고했습니다.
