(() => {
  "use strict";

  function parseCsv(text) {
    const rows = [];
    let row = [];
    let field = "";
    let quoted = false;

    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (char === '"') {
        if (quoted && text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = !quoted;
        }
      } else if (char === "," && !quoted) {
        row.push(field);
        field = "";
      } else if ((char === "\n" || char === "\r") && !quoted) {
        if (char === "\r" && text[i + 1] === "\n") i++;
        row.push(field);
        if (row.some((value) => value !== "")) rows.push(row);
        row = [];
        field = "";
      } else {
        field += char;
      }
    }
    if (field !== "" || row.length) {
      row.push(field);
      if (row.some((value) => value !== "")) rows.push(row);
    }
    return rows;
  }

  function loadApp() {
    const script = document.createElement("script");
    script.src = "app.js";
    document.body.appendChild(script);
  }

  fetch("nlkt_1000_cau_dung_sai.csv")
    .then((response) => {
      if (!response.ok) throw new Error(`Không thể tải dữ liệu (${response.status})`);
      return response.text();
    })
    .then((text) => {
      const [header, ...rows] = parseCsv(text.replace(/^\uFEFF/, ""));
      const index = Object.fromEntries(header.map((name, i) => [name.trim(), i]));
      const chapters = new Map();

      for (const row of rows) {
        const chapterNumber = Number(row[index.Chuong]);
        if (!chapterNumber) continue;

        if (!chapters.has(chapterNumber)) {
          chapters.set(chapterNumber, {
            chapter: chapterNumber,
            title: row[index.Ten_Chuong].trim(),
            shortTitle: `Chương ${chapterNumber}`,
            questions: []
          });
        }

        chapters.get(chapterNumber).questions.push([
          Number(row[index.STT]),
          row[index.Dap_An].trim().toLowerCase() === "đúng",
          row[index.Cau_Hoi].trim(),
          row[index.Giai_Thich].trim()
        ]);
      }

      window.NLKT_DATA = [...chapters.values()].sort((a, b) => a.chapter - b.chapter);
      loadApp();
    })
    .catch((error) => {
      console.error(error);
      loadApp();
    });
})();
