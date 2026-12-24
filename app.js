(() => {
  "use strict";

  const STORAGE_KEY = "nlkt_quiz_state_v1";
  const EXAM_POINTS_PER_Q = 0.25;
  const EXAM_QUESTION_COUNT = 16;
  const EXAM_MAX_SCORE = 4.0;
  const BROWSE_PAGE_SIZE = 25;
  const NAV_CHUNK_SIZE = 50;

  // Build normalized question bank from window.NLKT_DATA
  const CHAPTERS = (window.NLKT_DATA || [])
    .slice()
    .sort((a, b) => a.chapter - b.chapter);

  const ALL_QUESTIONS = [];
  const QUESTION_MAP = new Map();
  const CHAPTER_MAP = new Map();

  for (const ch of CHAPTERS) {
    CHAPTER_MAP.set(ch.chapter, ch);
    for (const row of ch.questions) {
      const q = {
        id: row[0],
        answer: Boolean(row[1]),
        text: row[2],
        explain: row[3],
        chapter: ch.chapter,
        chapterTitle: ch.title,
        chapterShort: ch.shortTitle || `Chương ${ch.chapter}`,
        searchText: normalizeVi(`${row[0]} ${row[2]} ${row[3]}`)
      };
      ALL_QUESTIONS.push(q);
      QUESTION_MAP.set(q.id, q);
    }
  }
  ALL_QUESTIONS.sort((a, b) => a.id - b.id);

  // Default state persisted in localStorage
  function createDefaultState() {
    return {
      // Per-question latest progress: { [id]: { lastCorrect: bool, lastChoice: bool, attempts: n, wrongCount: n, updatedAt: ts } }
      progress: {},
      // Saved wrong answer IDs: { [id]: wrongCount }
      wrongMap: {},
      // Bookmarked question IDs: [id, ...]
      bookmarks: [],
      // Saved last session position for resuming
      lastSession: null,
      // Past 16-question exam attempts
      examHistory: [],
      settings: {
        theme: "light",
        autoRemoveWrong: true
      }
    };
  }

  let state = loadState();

  // Ephemeral UI state
  let currentView = "home";
  let practice = null; // active practice session
  let navChunkStart = 0;

  let examConfig = {
    source: "balanced", // balanced | all | custom
    chapters: CHAPTERS.map((c) => c.chapter),
    durationMin: 20, // 0 = unlimited
    instantFeedback: false
  };
  let examSession = null; // active or finished exam
  let examTimerHandle = null;
  let examReviewFilter = "all"; // all | wrong | ok | skip

  let wrongFilterChapter = 0;
  let wrongSearch = "";
  let isComposingSearch = false;

  let browseState = {
    chapter: 0,
    answer: "all", // all | true | false
    status: "all", // all | unseen | ok | wrong | bookmarked
    search: "",
    showAnswers: false,
    page: 1,
    expanded: new Set()
  };

  let toastTimer = null;

  // ---------- Helpers ----------
  function normalizeVi(str) {
    return String(str || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .trim();
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function fmtScore(num) {
    return Number(num).toFixed(2).replace(".", ",");
  }

  function fmtPct(num, total) {
    if (!total) return "0%";
    return Math.round((num / total) * 100) + "%";
  }

  function fmtTime(totalSec) {
    const s = Math.max(0, Math.floor(totalSec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const pad = (n) => String(n).padStart(2, "0");
    if (h > 0) return `${h}:${pad(m)}:${pad(sec)}`;
    return `${pad(m)}:${pad(sec)}`;
  }

  function fmtDate(ts) {
    try {
      return new Date(ts).toLocaleString("vi-VN", {
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit"
      });
    } catch {
      return "";
    }
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return createDefaultState();
      const parsed = JSON.parse(raw);
      const base = createDefaultState();
      return {
        ...base,
        ...parsed,
        progress: parsed.progress || {},
        wrongMap: parsed.wrongMap || {},
        bookmarks: Array.isArray(parsed.bookmarks) ? parsed.bookmarks : [],
        examHistory: Array.isArray(parsed.examHistory) ? parsed.examHistory : [],
        settings: { ...base.settings, ...(parsed.settings || {}) }
      };
    } catch {
      return createDefaultState();
    }
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // ignore quota errors
    }
    updateBadges();
  }

  function showToast(msg) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 2300);
  }

  function applyTheme() {
    const isDark = state.settings.theme === "dark";
    document.documentElement.setAttribute("data-theme", isDark ? "dark" : "light");
    const sun = document.getElementById("themeIconSun");
    const moon = document.getElementById("themeIconMoon");
    if (sun && moon) {
      sun.style.display = isDark ? "none" : "block";
      moon.style.display = isDark ? "block" : "none";
    }
  }

  function updateBadges() {
    const count = Object.keys(state.wrongMap).length;
    const b1 = document.getElementById("wrongCountBadge");
    const b2 = document.getElementById("wrongCountBadgeMobile");
    if (b1) {
      b1.textContent = count;
      b1.classList.toggle("zero", count === 0);
    }
    if (b2) {
      b2.textContent = count;
      b2.classList.toggle("zero", count === 0);
    }
  }

  function recordAnswer(q, choice, opts = {}) {
    const isCorrect = choice === q.answer;
    const prev = state.progress[q.id] || {
      attempts: 0,
      wrongCount: 0
    };
    state.progress[q.id] = {
      lastCorrect: isCorrect,
      lastChoice: choice,
      attempts: prev.attempts + 1,
      wrongCount: prev.wrongCount + (isCorrect ? 0 : 1),
      updatedAt: Date.now()
    };

    if (!isCorrect) {
      state.wrongMap[q.id] = (state.wrongMap[q.id] || 0) + 1;
    } else if (opts.autoRemoveWrong && state.wrongMap[q.id]) {
      delete state.wrongMap[q.id];
    }

    saveState();
    return isCorrect;
  }

  function toggleBookmark(id) {
    const idx = state.bookmarks.indexOf(id);
    if (idx >= 0) {
      state.bookmarks.splice(idx, 1);
      showToast(`Đã bỏ đánh dấu câu #${id}`);
    } else {
      state.bookmarks.push(id);
      showToast(`Đã đánh dấu câu #${id}`);
    }
    saveState();
  }

  function isBookmarked(id) {
    return state.bookmarks.includes(id);
  }

  function getOverallStats() {
    let answered = 0, correct = 0, wrong = 0;
    for (const q of ALL_QUESTIONS) {
      const p = state.progress[q.id];
      if (p) {
        answered++;
        if (p.lastCorrect) correct++;
        else wrong++;
      }
    }
    const savedWrong = Object.keys(state.wrongMap).length;
    const examAvg = state.examHistory.length
      ? state.examHistory.reduce((s, e) => s + e.score, 0) / state.examHistory.length
      : null;
    const examBest = state.examHistory.length
      ? Math.max(...state.examHistory.map((e) => e.score))
      : null;
    return { answered, correct, wrong, savedWrong, examAvg, examBest };
  }

  function getChapterStats(chapterNum) {
    const ch = CHAPTER_MAP.get(chapterNum);
    let answered = 0, correct = 0, wrong = 0, savedWrong = 0;
    for (const row of ch.questions) {
      const id = row[0];
      const p = state.progress[id];
      if (p) {
        answered++;
        if (p.lastCorrect) correct++;
        else wrong++;
      }
      if (state.wrongMap[id]) savedWrong++;
    }
    return { total: ch.questions.length, answered, correct, wrong, savedWrong };
  }

  // ---------- Navigation ----------
  function switchView(view) {
    currentView = view;
    document.querySelectorAll(".view").forEach((el) => {
      el.classList.toggle("active", el.id === `view-${view}`);
    });
    document.querySelectorAll(".nav-tab, .mobile-nav-item").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.view === view);
    });
    window.scrollTo({ top: 0, behavior: "instant" });
    renderCurrentView();
  }

  function renderCurrentView() {
    if (currentView === "home") renderHome();
    else if (currentView === "practice") renderPractice();
    else if (currentView === "exam") renderExam();
    else if (currentView === "wrong") renderWrong();
    else if (currentView === "browse") renderBrowse();
  }

  // ---------- Practice Session Starters ----------
  function getUnansweredIds(ids) {
    return ids.filter((id) => !state.progress[id]);
  }

  function startPractice({ title, mode, ids, chapter = 0, resumeIndex = 0 }) {
    if (!ids.length) {
      showToast("Không có câu hỏi nào trong danh sách này.");
      return;
    }
    practice = {
      title,
      mode, // chapter | all | wrong | bookmarks
      chapter,
      ids: ids.slice(),
      index: Math.max(0, Math.min(resumeIndex, ids.length - 1)),
      answers: {}, // { [id]: { choice: bool, isCorrect: bool } }
      startedAt: Date.now(),
      finished: false
    };
    navChunkStart = Math.floor(practice.index / NAV_CHUNK_SIZE) * NAV_CHUNK_SIZE;
    if (mode === "chapter" || mode === "all") {
      state.lastSession = {
        title,
        mode,
        chapter,
        ids: ids.slice(),
        index: practice.index
      };
      saveState();
    }
    switchView("practice");
  }

  function startChapter(chapterNum, isRandom = false) {
    const ch = CHAPTER_MAP.get(chapterNum);
    const allIds = ch.questions.map((r) => r[0]);
    const unansweredIds = getUnansweredIds(allIds);
    const ids = isRandom || unansweredIds.length === 0 ? allIds : unansweredIds;
    startPractice({
      title: `Chương ${chapterNum}: ${ch.shortTitle || ch.title}${isRandom ? " (Ngẫu nhiên)" : unansweredIds.length < allIds.length ? " (Câu chưa làm)" : ""}`,
      mode: "chapter",
      chapter: chapterNum,
      ids: isRandom ? shuffle(ids) : ids
    });
  }

  function startAll(isRandom = false) {
    const allIds = ALL_QUESTIONS.map((q) => q.id);
    const unansweredIds = getUnansweredIds(allIds);
    const ids = isRandom || unansweredIds.length === 0 ? allIds : unansweredIds;
    startPractice({
      title: isRandom
        ? "Toàn bộ 1.000 câu (Ngẫu nhiên)"
        : unansweredIds.length === 0
          ? "Làm lại toàn bộ 1.000 câu (Thứ tự)"
          : unansweredIds.length < allIds.length
            ? "Các câu chưa làm (Theo thứ tự)"
            : "Toàn bộ 1.000 câu (Thứ tự 1–1.000)",
      mode: "all",
      chapter: 0,
      ids: isRandom ? shuffle(ids) : ids
    });
  }

  function startWrongPractice(chapterNum = 0, isRandom = false) {
    let ids = Object.keys(state.wrongMap).map(Number).filter((id) => QUESTION_MAP.has(id));
    if (chapterNum > 0) {
      ids = ids.filter((id) => QUESTION_MAP.get(id).chapter === chapterNum);
    }
    ids.sort((a, b) => a - b);
    if (!ids.length) {
      showToast("Chưa có câu sai nào để luyện lại!");
      return;
    }
    const label = chapterNum > 0
      ? `Ôn câu sai — Chương ${chapterNum}`
      : "Ôn lại tất cả câu sai";
    startPractice({
      title: `${label}${isRandom ? " (Ngẫu nhiên)" : ""}`,
      mode: "wrong",
      chapter: chapterNum,
      ids: isRandom ? shuffle(ids) : ids
    });
  }

  function startBookmarkPractice() {
    const ids = state.bookmarks.filter((id) => QUESTION_MAP.has(id)).sort((a, b) => a - b);
    if (!ids.length) {
      showToast("Chưa có câu nào được đánh dấu!");
      return;
    }
    startPractice({
      title: "Câu hỏi đã đánh dấu",
      mode: "bookmarks",
      chapter: 0,
      ids
    });
  }

  // ---------- HOME VIEW ----------
  function renderHome() {
    const el = document.getElementById("view-home");
    const stats = getOverallStats();
    const pendingSessionIds = state.lastSession && Array.isArray(state.lastSession.ids)
      ? getUnansweredIds(state.lastSession.ids)
      : [];
    const canResume = pendingSessionIds.length > 0;
    const firstUnanswered = ALL_QUESTIONS.find((q) => !state.progress[q.id]);

    el.innerHTML = `
      <div class="hero">
        <div class="hero-content">
          <div class="hero-eyebrow">Nguyên lý kế toán • 7 chương • 1.000 câu Đúng/Sai</div>
          <h1>Ôn luyện thông minh, nhớ lâu bản chất kế toán</h1>
          <p>Luyện tập theo từng chương hoặc toàn bộ 1.000 câu theo thứ tự / ngẫu nhiên. Trả lời xong xem ngay đáp án và giải thích chi tiết, tự động lưu câu sai để ôn lại.</p>
          <div class="hero-actions">
            <button class="btn btn-hero-main" id="btnStartAllSeq" type="button">${firstUnanswered ? `Làm tiếp câu chưa làm (#${firstUnanswered.id})` : "Làm lại theo thứ tự 1–1.000"}</button>
            <button class="btn btn-hero-sub" id="btnStartAllRand" type="button">Ngẫu nhiên 1–1.000</button>
            ${canResume ? `<button class="btn btn-hero-sub" id="btnResumeLast" type="button">Tiếp tục câu chưa làm (#${pendingSessionIds[0]})</button>` : ""}
          </div>
        </div>
        <div class="hero-exam-box">
          <div class="label">Mô phỏng Phần I • Đề 90 phút</div>
          <div class="big">16 câu • 4,00 điểm</div>
          <small>Mỗi câu 0,25 điểm • Bấm giờ thi thật &amp; chấm điểm tự động kèm giải thích.</small>
          <button class="btn btn-hero-main" id="btnQuickExam" type="button" style="width:100%">Vào thi thử ngay</button>
        </div>
      </div>

      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">Tiến độ đã làm</div>
          <div class="kpi-value primary">${stats.answered}<span style="font-size:15px;color:var(--text-muted);font-weight:600"> / 1.000</span></div>
          <div class="kpi-sub">Hoàn thành ${fmtPct(stats.answered, 1000)} ngân hàng câu hỏi</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Tỷ lệ trả lời đúng</div>
          <div class="kpi-value success">${fmtPct(stats.correct, stats.answered)}</div>
          <div class="kpi-sub">${stats.correct} câu đúng • ${stats.wrong} câu sai gần nhất</div>
        </div>
        <div class="kpi-card" style="cursor:pointer" id="kpiWrongCard">
          <div class="kpi-label">Câu sai đang lưu <span style="color:var(--danger)">→ Ôn</span></div>
          <div class="kpi-value danger">${stats.savedWrong}</div>
          <div class="kpi-sub">${stats.savedWrong ? "Bấm để luyện lại các câu sai" : "Tuyệt vời! Chưa có câu sai"}</div>
        </div>
        <div class="kpi-card" style="cursor:pointer" id="kpiExamCard">
          <div class="kpi-label">Thi thử 16 câu (${state.examHistory.length} lần)</div>
          <div class="kpi-value warning">${stats.examAvg !== null ? fmtScore(stats.examAvg) : "—"}<span style="font-size:14px;color:var(--text-muted);font-weight:600"> / 4,00đ</span></div>
          <div class="kpi-sub">${stats.examBest !== null ? `Cao nhất: ${fmtScore(stats.examBest)} / 4,00 điểm` : "Chưa có bài thi thử nào"}</div>
        </div>
      </div>

      <div class="section-head">
        <div>
          <h2>Luyện tập riêng theo 7 chương</h2>
          <p>Mỗi chương hỗ trợ làm theo thứ tự hoặc trộn ngẫu nhiên, lưu tiến độ và câu sai riêng biệt.</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-secondary btn-sm" id="btnPracticeBookmarks" type="button">★ Đã đánh dấu (${state.bookmarks.length})</button>
          <button class="btn btn-danger-outline btn-sm" id="btnPracticeWrongHome" type="button" ${stats.savedWrong === 0 ? "disabled" : ""}>Ôn câu sai (${stats.savedWrong})</button>
        </div>
      </div>

      <div class="chapters-grid">
        ${CHAPTERS.map((ch) => {
          const st = getChapterStats(ch.chapter);
          const rightPct = (st.correct / st.total) * 100;
          const wrongPct = (st.wrong / st.total) * 100;
          const minId = ch.questions[0][0];
          const maxId = ch.questions[ch.questions.length - 1][0];
          return `
            <article class="chapter-card">
              <div class="chapter-top">
                <div>
                  <span class="chapter-num">Chương ${ch.chapter} • Câu ${minId}–${maxId}</span>
                  <h3 class="chapter-title">${escapeHtml(ch.title)}</h3>
                </div>
                <span class="chapter-total">${st.total} câu</span>
              </div>
              <div class="progress-wrap">
                <div class="progress-track">
                  <div class="progress-bar-right" style="width:${rightPct}%"></div>
                  <div class="progress-bar-wrong" style="width:${wrongPct}%"></div>
                </div>
                <div class="chapter-stats">
                  <span>Đã làm: <strong>${st.answered}/${st.total}</strong> (${fmtPct(st.answered, st.total)})</span>
                  <span>
                    <span class="ok">✓ ${st.correct}</span>
                    &nbsp;
                    <span class="bad">✗ ${st.wrong}</span>
                  </span>
                </div>
              </div>
              <div class="chapter-actions">
                <button class="btn btn-primary btn-sm" data-ch-seq="${ch.chapter}" type="button">Theo thứ tự</button>
                <button class="btn btn-secondary btn-sm" data-ch-rand="${ch.chapter}" type="button">Ngẫu nhiên</button>
                ${st.savedWrong > 0 ? `<button class="btn btn-danger-outline btn-sm" data-ch-wrong="${ch.chapter}" type="button" style="flex:0.8">Sai (${st.savedWrong})</button>` : ""}
              </div>
            </article>
          `;
        }).join("")}
      </div>
    `;

    el.querySelector("#btnStartAllSeq").onclick = () => startAll(false);
    el.querySelector("#btnStartAllRand").onclick = () => startAll(true);
    el.querySelector("#btnQuickExam").onclick = () => switchView("exam");
    el.querySelector("#kpiWrongCard").onclick = () => switchView("wrong");
    el.querySelector("#kpiExamCard").onclick = () => switchView("exam");
    el.querySelector("#btnPracticeBookmarks").onclick = () => startBookmarkPractice();
    el.querySelector("#btnPracticeWrongHome").onclick = () => startWrongPractice(0, false);

    const resumeBtn = el.querySelector("#btnResumeLast");
    if (resumeBtn) {
      resumeBtn.onclick = () => {
        const s = state.lastSession;
        startPractice({
          title: s.title,
          mode: s.mode,
          chapter: s.chapter,
          ids: pendingSessionIds
        });
      };
    }

    el.querySelectorAll("[data-ch-seq]").forEach((b) => {
      b.onclick = () => startChapter(Number(b.dataset.chSeq), false);
    });
    el.querySelectorAll("[data-ch-rand]").forEach((b) => {
      b.onclick = () => startChapter(Number(b.dataset.chRand), true);
    });
    el.querySelectorAll("[data-ch-wrong]").forEach((b) => {
      b.onclick = () => startWrongPractice(Number(b.dataset.chWrong), false);
    });
  }

  // ---------- PRACTICE VIEW ----------
  function renderPractice() {
    const el = document.getElementById("view-practice");

    if (!practice) {
      el.innerHTML = `
        <div class="empty-state">
          <div class="empty-icon">📝</div>
          <h3>Chưa chọn phiên luyện tập</h3>
          <p>Bạn có thể luyện toàn bộ 1.000 câu theo thứ tự, ngẫu nhiên, hoặc chọn từng chương riêng.</p>
          <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap">
            <button class="btn btn-primary" id="emptyStartAllSeq" type="button">Làm theo thứ tự 1–1.000</button>
            <button class="btn btn-secondary" id="emptyStartAllRand" type="button">Trộn ngẫu nhiên 1–1.000</button>
            <button class="btn btn-soft" id="emptyGoHome" type="button">Chọn từng chương</button>
          </div>
        </div>
      `;
      el.querySelector("#emptyStartAllSeq").onclick = () => startAll(false);
      el.querySelector("#emptyStartAllRand").onclick = () => startAll(true);
      el.querySelector("#emptyGoHome").onclick = () => switchView("home");
      return;
    }

    // Session metrics
    const total = practice.ids.length;
    const ansValues = Object.values(practice.answers);
    const done = ansValues.length;
    const right = ansValues.filter((a) => a.isCorrect).length;
    const wrong = done - right;
    const score10 = done ? (right / total) * 10 : 0;

    if (practice.finished) {
      const wrongIds = practice.ids.filter((id) => practice.answers[id] && !practice.answers[id].isCorrect);
      const elapsedSec = Math.round((Date.now() - practice.startedAt) / 1000);
      el.innerHTML = `
        <div class="result-hero">
          <div class="badge badge-primary">Hoàn thành phiên luyện tập</div>
          <h2 style="margin:10px 0 4px;font-size:20px">${escapeHtml(practice.title)}</h2>
          <div class="result-score-big">${fmtScore((right / total) * 10)} <span>/ 10 điểm</span></div>
          <p class="muted">Tỷ lệ đúng: <strong>${fmtPct(right, total)}</strong> • Thời gian: <strong>${fmtTime(elapsedSec)}</strong></p>
          <div class="result-stats-row">
            <div class="result-stat ok"><strong>${right}</strong><small>Câu đúng</small></div>
            <div class="result-stat bad"><strong>${wrong}</strong><small>Câu sai</small></div>
            <div class="result-stat"><strong>${total - done}</strong><small>Chưa làm</small></div>
            <div class="result-stat"><strong>${total}</strong><small>Tổng số câu</small></div>
          </div>
          <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap">
            ${wrongIds.length ? `<button class="btn btn-danger" id="btnRetryWrongSession" type="button">Luyện lại ${wrongIds.length} câu vừa sai</button>` : ""}
            <button class="btn btn-primary" id="btnRestartSession" type="button">Làm lại phiên này</button>
            <button class="btn btn-secondary" id="btnBackHome" type="button">Về trang chủ</button>
          </div>
        </div>
      `;
      if (wrongIds.length) {
        el.querySelector("#btnRetryWrongSession").onclick = () => {
          startPractice({
            title: `Luyện lại câu sai (${wrongIds.length} câu)`,
            mode: "wrong",
            ids: wrongIds
          });
        };
      }
      el.querySelector("#btnRestartSession").onclick = () => {
        startPractice({
          title: practice.title,
          mode: practice.mode,
          chapter: practice.chapter,
          ids: practice.ids
        });
      };
      el.querySelector("#btnBackHome").onclick = () => switchView("home");
      return;
    }

    const qid = practice.ids[practice.index];
    const q = QUESTION_MAP.get(qid);
    const ans = practice.answers[qid];
    const bookmarked = isBookmarked(qid);
    const pastWrongCount = state.wrongMap[qid] || 0;

    // Update last session position
    if (practice.mode === "chapter" || practice.mode === "all") {
      state.lastSession = {
        title: practice.title,
        mode: practice.mode,
        chapter: practice.chapter,
        ids: practice.ids,
        index: practice.index
      };
      saveState();
    }

    // Navigator chunking for huge sessions (e.g., 1000 questions)
    const chunkEnd = Math.min(total, navChunkStart + NAV_CHUNK_SIZE);
    const navButtonsHtml = [];
    for (let i = navChunkStart; i < chunkEnd; i++) {
      const id = practice.ids[i];
      const a = practice.answers[id];
      const cls = [
        "q-dot",
        i === practice.index ? "current" : "",
        a ? (a.isCorrect ? "ok" : "bad") : "",
        isBookmarked(id) ? "flagged" : ""
      ].filter(Boolean).join(" ");
      navButtonsHtml.push(`<button class="${cls}" data-jump-idx="${i}" type="button" title="Câu #${id}">${i + 1}</button>`);
    }

    const trueBtnCls = ["ans-btn", "true-btn"];
    const falseBtnCls = ["ans-btn", "false-btn"];
    if (ans) {
      if (ans.choice === true) {
        trueBtnCls.push(ans.isCorrect ? "correct" : "incorrect");
        if (!ans.isCorrect) falseBtnCls.push("reveal-correct");
      } else {
        falseBtnCls.push(ans.isCorrect ? "correct" : "incorrect");
        if (!ans.isCorrect) trueBtnCls.push("reveal-correct");
      }
    }

    el.innerHTML = `
      <div class="quiz-header-bar">
        <div class="quiz-title-wrap">
          <button class="btn btn-ghost btn-sm" id="btnExitPractice" type="button">← Trang chủ</button>
          <h2>${escapeHtml(practice.title)}</h2>
        </div>
        <div class="quiz-metrics">
          <span class="metric-chip score">Điểm: ${fmtScore(score10)}/10</span>
          <span class="metric-chip ok">✓ ${right}</span>
          <span class="metric-chip bad">✗ ${wrong}</span>
          <span class="metric-chip">${fmtPct(right, done)} đúng</span>
        </div>
      </div>

      <div class="quiz-layout">
        <div>
          <div class="quiz-progress-card">
            <div class="quiz-progress-meta">
              <span>Câu ${practice.index + 1} / ${total} (STT #${q.id})</span>
              <span>Đã trả lời: ${done}/${total} (${fmtPct(done, total)})</span>
            </div>
            <div class="progress-track">
              <div class="progress-bar-right" style="width:${(right / total) * 100}%"></div>
              <div class="progress-bar-wrong" style="width:${(wrong / total) * 100}%"></div>
            </div>
          </div>

          <article class="question-card">
            <div class="q-meta">
              <div class="q-badges">
                <span class="badge badge-primary">Chương ${q.chapter}: ${escapeHtml(q.chapterShort)}</span>
                <span class="badge">Câu #${q.id}</span>
                ${pastWrongCount > 0 ? `<span class="badge badge-danger">Đã từng sai ${pastWrongCount} lần</span>` : ""}
              </div>
              <div class="q-tools">
                <button class="tool-btn ${bookmarked ? "active" : ""}" id="btnBookmarkQ" type="button">
                  ${bookmarked ? "★ Đã đánh dấu" : "☆ Đánh dấu"}
                </button>
              </div>
            </div>

            <p class="q-text">${escapeHtml(q.text)}</p>

            <div class="answer-row">
              <button class="${trueBtnCls.join(" ")}" id="btnAnsTrue" type="button" ${ans ? "disabled" : ""}>
                <span>✓ ĐÚNG</span>
                <span class="key-hint">D / 1</span>
              </button>
              <button class="${falseBtnCls.join(" ")}" id="btnAnsFalse" type="button" ${ans ? "disabled" : ""}>
                <span>✗ SAI</span>
                <span class="key-hint">S / 2</span>
              </button>
            </div>

            ${ans ? `
              <div class="feedback-box ${ans.isCorrect ? "ok" : "bad"}">
                <div class="feedback-head">
                  <div class="feedback-title">
                    ${ans.isCorrect ? "✓ Chính xác!" : "✗ Chưa chính xác!"}
                  </div>
                  <span class="feedback-answer-pill ${q.answer ? "is-true" : "is-false"}">
                    Đáp án: ${q.answer ? "ĐÚNG" : "SAI"}
                  </span>
                </div>
                <p class="feedback-explain"><strong>Giải thích:</strong> ${escapeHtml(q.explain)}</p>
                ${!ans.isCorrect
                  ? `<div class="feedback-note">📌 Đã tự động lưu câu #${q.id} vào danh sách <strong>Câu sai</strong> để bạn ôn lại.</div>`
                  : (practice.mode === "wrong" && state.settings.autoRemoveWrong
                    ? `<div class="feedback-note">✅ Đã tự động xóa câu #${q.id} khỏi danh sách Câu sai (vì bạn đã trả lời đúng lại).</div>`
                    : "")}
              </div>
            ` : ""}

            <div class="q-footer">
              <div class="q-footer-left">
                <button class="btn btn-secondary btn-sm" id="btnPrevQ" type="button" ${practice.index === 0 ? "disabled" : ""}>← Câu trước</button>
                <button class="btn btn-ghost btn-sm" id="btnShuffleRemain" type="button">Trộn ngẫu nhiên</button>
              </div>
              <div class="q-footer-right">
                ${done > 0 ? `<button class="btn btn-soft btn-sm" id="btnFinishSession" type="button">Xem kết quả</button>` : ""}
                <button class="btn btn-primary btn-sm" id="btnNextQ" type="button">
                  ${practice.index < total - 1 ? "Câu tiếp →" : "Hoàn thành →"}
                </button>
              </div>
            </div>
          </article>
        </div>

        <aside class="nav-panel">
          <div class="nav-panel-head">
            <h3>Bảng câu hỏi</h3>
            <span class="muted" style="font-size:12px">${done}/${total}</span>
          </div>
          <div class="jump-row">
            <input class="jump-input" id="jumpInput" type="number" min="1" max="${total}" placeholder="Nhảy tới câu (1–${total})" />
            <button class="btn btn-secondary btn-sm" id="jumpBtn" type="button">Đi</button>
          </div>
          <div class="q-grid">
            ${navButtonsHtml.join("")}
          </div>
          ${total > NAV_CHUNK_SIZE ? `
            <div class="range-controls">
              <button class="btn btn-ghost btn-sm" id="chunkPrev" type="button" ${navChunkStart === 0 ? "disabled" : ""}>‹ Trước</button>
              <span>${navChunkStart + 1}–${chunkEnd} / ${total}</span>
              <button class="btn btn-ghost btn-sm" id="chunkNext" type="button" ${chunkEnd >= total ? "disabled" : ""}>Sau ›</button>
            </div>
          ` : ""}
          <div class="nav-legend">
            <span class="legend-item"><span class="legend-swatch ok"></span>Đúng</span>
            <span class="legend-item"><span class="legend-swatch bad"></span>Sai</span>
            <span class="legend-item"><span class="legend-swatch"></span>Chưa làm</span>
          </div>
        </aside>
      </div>
    `;

    el.querySelector("#btnExitPractice").onclick = () => switchView("home");
    el.querySelector("#btnBookmarkQ").onclick = () => {
      toggleBookmark(qid);
      renderPractice();
    };

    const handleChoice = (choice) => {
      if (practice.answers[qid]) return;
      const isCorrect = recordAnswer(q, choice, {
        autoRemoveWrong: practice.mode === "wrong" && state.settings.autoRemoveWrong
      });
      practice.answers[qid] = { choice, isCorrect };
      renderPractice();
    };

    el.querySelector("#btnAnsTrue").onclick = () => handleChoice(true);
    el.querySelector("#btnAnsFalse").onclick = () => handleChoice(false);

    el.querySelector("#btnPrevQ").onclick = () => {
      if (practice.index > 0) {
        practice.index--;
        navChunkStart = Math.floor(practice.index / NAV_CHUNK_SIZE) * NAV_CHUNK_SIZE;
        saveState();
        renderPractice();
      }
    };

    el.querySelector("#btnNextQ").onclick = () => {
      if (practice.index < total - 1) {
        practice.index++;
        navChunkStart = Math.floor(practice.index / NAV_CHUNK_SIZE) * NAV_CHUNK_SIZE;
        saveState();
        renderPractice();
      } else {
        practice.finished = true;
        renderPractice();
      }
    };

    const finishBtn = el.querySelector("#btnFinishSession");
    if (finishBtn) {
      finishBtn.onclick = () => {
        practice.finished = true;
        renderPractice();
      };
    }

    el.querySelector("#btnShuffleRemain").onclick = () => {
      practice.ids = shuffle(practice.ids);
      practice.index = 0;
      practice.answers = {};
      practice.startedAt = Date.now();
      navChunkStart = 0;
      showToast("Đã trộn ngẫu nhiên thứ tự câu hỏi!");
      renderPractice();
    };

    el.querySelectorAll("[data-jump-idx]").forEach((b) => {
      b.onclick = () => {
        practice.index = Number(b.dataset.jumpIdx);
        saveState();
        renderPractice();
      };
    });

    const jumpAction = () => {
      const val = Number(el.querySelector("#jumpInput").value);
      if (val >= 1 && val <= total) {
        practice.index = val - 1;
        navChunkStart = Math.floor(practice.index / NAV_CHUNK_SIZE) * NAV_CHUNK_SIZE;
        saveState();
        renderPractice();
      } else {
        showToast(`Vui lòng nhập số từ 1 đến ${total}`);
      }
    };
    el.querySelector("#jumpBtn").onclick = jumpAction;
    el.querySelector("#jumpInput").onkeydown = (e) => {
      if (e.key === "Enter") jumpAction();
    };

    const cPrev = el.querySelector("#chunkPrev");
    const cNext = el.querySelector("#chunkNext");
    if (cPrev) {
      cPrev.onclick = () => {
        navChunkStart = Math.max(0, navChunkStart - NAV_CHUNK_SIZE);
        renderPractice();
      };
    }
    if (cNext) {
      cNext.onclick = () => {
        navChunkStart = Math.min(Math.floor((total - 1) / NAV_CHUNK_SIZE) * NAV_CHUNK_SIZE, navChunkStart + NAV_CHUNK_SIZE);
        renderPractice();
      };
    }
  }

  // ---------- EXAM SIMULATOR (16 QUESTIONS / 4 POINTS) ----------
  function buildExamQuestionIds() {
    if (examConfig.source === "all") {
      return shuffle(ALL_QUESTIONS.map((q) => q.id)).slice(0, EXAM_QUESTION_COUNT);
    }

    if (examConfig.source === "custom") {
      const chosen = examConfig.chapters.length ? examConfig.chapters : [1, 2, 3, 4, 5, 6, 7];
      const pool = ALL_QUESTIONS.filter((q) => chosen.includes(q.chapter)).map((q) => q.id);
      return shuffle(pool).slice(0, EXAM_QUESTION_COUNT);
    }

    // Balanced distribution across all 7 chapters proportional to question bank weights
    // Total 16 questions: C1(3), C2(2), C3(2), C4(3), C5(2), C6(2), C7(2) -> sum = 16
    const quotas = { 1: 3, 2: 2, 3: 2, 4: 3, 5: 2, 6: 2, 7: 2 };
    const selected = [];
    for (const ch of CHAPTERS) {
      const need = quotas[ch.chapter] || 2;
      const picked = shuffle(ch.questions.map((r) => r[0])).slice(0, need);
      selected.push(...picked);
    }
    return shuffle(selected).slice(0, EXAM_QUESTION_COUNT);
  }

  function stopExamTimer() {
    if (examTimerHandle) {
      clearInterval(examTimerHandle);
      examTimerHandle = null;
    }
  }

  function startExam() {
    stopExamTimer();
    const ids = buildExamQuestionIds();
    const totalSec = examConfig.durationMin * 60;
    examSession = {
      ids,
      index: 0,
      answers: {}, // { [id]: bool }
      flagged: [],
      instantFeedback: examConfig.instantFeedback,
      durationSec: totalSec,
      remainingSec: totalSec,
      startedAt: Date.now(),
      finished: false,
      result: null
    };
    examReviewFilter = "all";

    if (totalSec > 0) {
      examTimerHandle = setInterval(() => {
        if (!examSession || examSession.finished) {
          stopExamTimer();
          return;
        }
        examSession.remainingSec--;
        const timerEl = document.getElementById("examTimerChip");
        if (timerEl) {
          timerEl.textContent = `⏱ ${fmtTime(examSession.remainingSec)}`;
          timerEl.classList.toggle("low", examSession.remainingSec <= 120);
        }
        if (examSession.remainingSec <= 0) {
          stopExamTimer();
          showToast("Hết giờ làm bài! Hệ thống đang tự động nộp bài.");
          submitExam();
        }
      }, 1000);
    }

    renderExam();
  }

  function submitExam() {
    if (!examSession || examSession.finished) return;
    stopExamTimer();
    examSession.finished = true;

    const elapsedSec = Math.max(1, Math.round((Date.now() - examSession.startedAt) / 1000));
    let right = 0, wrong = 0, skip = 0;
    const wrongIds = [];

    for (const id of examSession.ids) {
      const q = QUESTION_MAP.get(id);
      const hasChoice = Object.prototype.hasOwnProperty.call(examSession.answers, id);
      if (!hasChoice) {
        skip++;
        continue;
      }
      const choice = examSession.answers[id];
      const isCorrect = recordAnswer(q, choice, { autoRemoveWrong: false });
      if (isCorrect) right++;
      else {
        wrong++;
        wrongIds.push(id);
      }
    }

    const score = right * EXAM_POINTS_PER_Q;
    examSession.result = { right, wrong, skip, score, elapsedSec, wrongIds };

    state.examHistory.unshift({
      ts: Date.now(),
      score,
      right,
      wrong,
      skip,
      elapsedSec,
      source: examConfig.source
    });
    if (state.examHistory.length > 30) state.examHistory = state.examHistory.slice(0, 30);
    saveState();

    renderExam();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function getExamGradeLabel(score) {
    if (score >= 3.75) return { text: "Xuất sắc 🏆", cls: "badge-success" };
    if (score >= 3.25) return { text: "Rất tốt 🎉", cls: "badge-success" };
    if (score >= 2.75) return { text: "Khá 👍", cls: "badge-primary" };
    if (score >= 2.0) return { text: "Đạt yêu cầu", cls: "badge-warning" };
    return { text: "Cần ôn thêm 💪", cls: "badge-danger" };
  }

  function renderExam() {
    const el = document.getElementById("view-exam");

    // 1. Setup screen
    if (!examSession) {
      const sourceLabels = {
        balanced: "Phân bổ 7 chương (3–2–2–3–2–2–2)",
        all: "Ngẫu nhiên 1–1.000",
        custom: "Theo chương tự chọn"
      };
      el.innerHTML = `
        <div class="exam-setup-grid">
          <div class="card exam-setup-card">
            <span class="badge badge-primary" style="margin-bottom:8px">Mô phỏng Phần I • Đề thi 90 phút</span>
            <h2>Thi thử 16 câu Đúng / Sai</h2>
            <p class="muted">Cấu trúc chấm điểm chính xác theo phần trắc nghiệm Đúng/Sai của đề thi Nguyên lý kế toán.</p>

            <div class="exam-info-banner">
              <div>
                <div class="num">16 câu</div>
                <div class="lbl">Số lượng câu</div>
              </div>
              <div>
                <div class="num">0,25 đ</div>
                <div class="lbl">Mỗi câu đúng</div>
              </div>
              <div>
                <div class="num">4,00 đ</div>
                <div class="lbl">Tổng điểm Phần I</div>
              </div>
            </div>

            <div class="field-group">
              <span class="field-label">1. Nguồn chọn 16 câu hỏi</span>
              <div class="option-cards">
                <label class="option-card ${examConfig.source === "balanced" ? "selected" : ""}">
                  <input type="radio" name="examSource" value="balanced" ${examConfig.source === "balanced" ? "checked" : ""} />
                  <div>
                    <strong>Phân bổ đều cả 7 chương (Khuyên dùng)</strong>
                    <small>Ch1: 3 câu • Ch2: 2 • Ch3: 2 • Ch4: 3 • Ch5: 2 • Ch6: 2 • Ch7: 2</small>
                  </div>
                </label>
                <label class="option-card ${examConfig.source === "all" ? "selected" : ""}">
                  <input type="radio" name="examSource" value="all" ${examConfig.source === "all" ? "checked" : ""} />
                  <div>
                    <strong>Ngẫu nhiên hoàn toàn từ 1–1.000</strong>
                    <small>Lấy ngẫu nhiên 16 câu bất kỳ trong toàn bộ ngân hàng.</small>
                  </div>
                </label>
                <label class="option-card ${examConfig.source === "custom" ? "selected" : ""}">
                  <input type="radio" name="examSource" value="custom" ${examConfig.source === "custom" ? "checked" : ""} />
                  <div>
                    <strong>Tự chọn chương muốn thi</strong>
                    <small>Chọn một hoặc nhiều chương cụ thể bên dưới.</small>
                  </div>
                </label>
              </div>
              ${examConfig.source === "custom" ? `
                <div class="chapter-checklist">
                  ${CHAPTERS.map((ch) => `
                    <label class="ch-check">
                      <input type="checkbox" data-exam-ch="${ch.chapter}" ${examConfig.chapters.includes(ch.chapter) ? "checked" : ""} />
                      <span>Chương ${ch.chapter}: ${escapeHtml(ch.shortTitle || ch.title)}</span>
                    </label>
                  `).join("")}
                </div>
              ` : ""}
            </div>

            <div class="field-group">
              <span class="field-label">2. Thời gian làm bài (gợi ý 20 phút cho Phần I của đề 90 phút)</span>
              <div class="chip-select">
                ${[15, 20, 25, 30, 90, 0].map((m) => `
                  <button class="chip-opt ${examConfig.durationMin === m ? "active" : ""}" data-exam-dur="${m}" type="button">
                    ${m === 0 ? "Không giới hạn" : `${m} phút`}
                  </button>
                `).join("")}
              </div>
            </div>

            <div class="field-group">
              <span class="field-label">3. Chế độ chấm điểm</span>
              <div class="option-cards">
                <label class="option-card ${!examConfig.instantFeedback ? "selected" : ""}">
                  <input type="radio" name="examMode" value="submit" ${!examConfig.instantFeedback ? "checked" : ""} />
                  <div>
                    <strong>Nộp bài mới chấm (Giống thi thật)</strong>
                    <small>Tự do chuyển câu và đổi đáp án trước khi nộp bài xem điểm /4,00.</small>
                  </div>
                </label>
                <label class="option-card ${examConfig.instantFeedback ? "selected" : ""}">
                  <input type="radio" name="examMode" value="instant" ${examConfig.instantFeedback ? "checked" : ""} />
                  <div>
                    <strong>Hiện đáp án &amp; giải thích ngay sau mỗi câu</strong>
                    <small>Phù hợp khi vừa làm thử vừa học ngay lý thuyết.</small>
                  </div>
                </label>
              </div>
            </div>

            <button class="btn btn-primary btn-lg" id="btnStartExam" type="button" style="width:100%">
              Bắt đầu thi thử 16 câu (4,00 điểm)
            </button>
          </div>

          <aside class="card history-card">
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px">
              <h3 style="margin:0">Lịch sử thi thử (${state.examHistory.length})</h3>
              ${state.examHistory.length ? `<button class="btn btn-ghost btn-sm" id="btnClearExamHist" type="button">Xóa</button>` : ""}
            </div>
            ${state.examHistory.length ? `
              <div class="history-list">
                ${state.examHistory.map((h) => {
                  const sCls = h.score >= 3 ? "good" : (h.score < 2 ? "low" : "");
                  return `
                    <div class="history-item">
                      <div>
                        <strong style="font-size:13px">${sourceLabels[h.source] || "Đề 16 câu"}</strong>
                        <small>${fmtDate(h.ts)} • ${fmtTime(h.elapsedSec)}</small>
                        <small>Đúng ${h.right} • Sai ${h.wrong}${h.skip ? ` • Bỏ ${h.skip}` : ""}</small>
                      </div>
                      <div class="score-tag ${sCls}">${fmtScore(h.score)}/4,0</div>
                    </div>
                  `;
                }).join("")}
              </div>
            ` : `
              <p class="muted">Bạn chưa có lượt thi thử nào. Hãy hoàn thành 1 đề 16 câu để theo dõi tiến bộ theo thang 4,00 điểm!</p>
            `}
          </aside>
        </div>
      `;

      el.querySelectorAll('input[name="examSource"]').forEach((r) => {
        r.onchange = () => {
          examConfig.source = r.value;
          renderExam();
        };
      });
      el.querySelectorAll("[data-exam-ch]").forEach((cb) => {
        cb.onchange = () => {
          const ch = Number(cb.dataset.examCh);
          if (cb.checked) {
            if (!examConfig.chapters.includes(ch)) examConfig.chapters.push(ch);
          } else {
            examConfig.chapters = examConfig.chapters.filter((x) => x !== ch);
          }
        };
      });
      el.querySelectorAll("[data-exam-dur]").forEach((btn) => {
        btn.onclick = () => {
          examConfig.durationMin = Number(btn.dataset.examDur);
          renderExam();
        };
      });
      el.querySelectorAll('input[name="examMode"]').forEach((r) => {
        r.onchange = () => {
          examConfig.instantFeedback = r.value === "instant";
          renderExam();
        };
      });
      el.querySelector("#btnStartExam").onclick = () => startExam();
      const clr = el.querySelector("#btnClearExamHist");
      if (clr) {
        clr.onclick = () => {
          if (confirm("Xóa toàn bộ lịch sử thi thử 16 câu?")) {
            state.examHistory = [];
            saveState();
            renderExam();
          }
        };
      }
      return;
    }

    // 2. Results & Detailed Review screen
    if (examSession.finished) {
      const r = examSession.result;
      const grade = getExamGradeLabel(r.score);
      const filteredIds = examSession.ids.filter((id) => {
        const q = QUESTION_MAP.get(id);
        const has = Object.prototype.hasOwnProperty.call(examSession.answers, id);
        if (examReviewFilter === "wrong") return has && examSession.answers[id] !== q.answer;
        if (examReviewFilter === "ok") return has && examSession.answers[id] === q.answer;
        if (examReviewFilter === "skip") return !has;
        return true;
      });

      el.innerHTML = `
        <div class="result-hero">
          <span class="badge ${grade.cls}">${grade.text}</span>
          <h2 style="margin:10px 0 4px;font-size:19px">Kết quả bài thi thử Phần I (16 câu Đúng / Sai)</h2>
          <div class="result-score-big">${fmtScore(r.score)} <span>/ 4,00 điểm</span></div>
          <p class="muted">Quy đổi thang 10: <strong>${fmtScore((r.score / EXAM_MAX_SCORE) * 10)} / 10</strong> • Tỷ lệ đúng: <strong>${fmtPct(r.right, EXAM_QUESTION_COUNT)}</strong> • Thời gian: <strong>${fmtTime(r.elapsedSec)}</strong></p>
          <div class="result-stats-row">
            <div class="result-stat ok"><strong>${r.right}</strong><small>Câu đúng (+${fmtScore(r.right * 0.25)}đ)</small></div>
            <div class="result-stat bad"><strong>${r.wrong}</strong><small>Câu sai</small></div>
            <div class="result-stat"><strong>${r.skip}</strong><small>Chưa làm</small></div>
            <div class="result-stat"><strong>16</strong><small>Tổng số câu</small></div>
          </div>
          ${r.wrong > 0 ? `<p class="muted" style="margin-bottom:16px">📌 ${r.wrong} câu làm sai đã được tự động lưu vào mục <strong>Câu sai</strong> để bạn ôn lại.</p>` : ""}
          <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap">
            ${r.wrongIds.length ? `<button class="btn btn-danger" id="btnExamRetryWrong" type="button">Luyện lại ${r.wrongIds.length} câu sai</button>` : ""}
            <button class="btn btn-primary" id="btnExamNew" type="button">Thi đề 16 câu mới</button>
            <button class="btn btn-secondary" id="btnExamSetup" type="button">Đổi cấu hình thi</button>
          </div>
        </div>

        <div class="toolbar">
          <div class="filter-bar">
            <button class="chip-opt ${examReviewFilter === "all" ? "active" : ""}" data-rev-f="all" type="button">Tất cả (16)</button>
            <button class="chip-opt ${examReviewFilter === "wrong" ? "active" : ""}" data-rev-f="wrong" type="button">Câu sai (${r.wrong})</button>
            <button class="chip-opt ${examReviewFilter === "ok" ? "active" : ""}" data-rev-f="ok" type="button">Câu đúng (${r.right})</button>
            ${r.skip ? `<button class="chip-opt ${examReviewFilter === "skip" ? "active" : ""}" data-rev-f="skip" type="button">Chưa làm (${r.skip})</button>` : ""}
          </div>
        </div>

        <div class="q-list">
          ${filteredIds.map((id) => {
            const idx = examSession.ids.indexOf(id);
            const q = QUESTION_MAP.get(id);
            const has = Object.prototype.hasOwnProperty.call(examSession.answers, id);
            const userChoice = has ? examSession.answers[id] : null;
            const ok = has && userChoice === q.answer;
            const cls = !has ? "review-skip" : (ok ? "review-ok" : "review-bad");
            return `
              <article class="q-list-item ${cls}">
                <div class="q-list-head">
                  <div class="q-badges">
                    <span class="badge">Câu ${idx + 1}/16</span>
                    <span class="badge badge-primary">Chương ${q.chapter} • #${q.id}</span>
                    ${!has
                      ? `<span class="badge">Chưa trả lời</span>`
                      : ok
                        ? `<span class="badge badge-success">✓ Đúng (+0,25đ)</span>`
                        : `<span class="badge badge-danger">✗ Sai (Bạn chọn: ${userChoice ? "Đúng" : "Sai"})</span>`}
                  </div>
                  <span class="feedback-answer-pill ${q.answer ? "is-true" : "is-false"}">Đáp án: ${q.answer ? "ĐÚNG" : "SAI"}</span>
                </div>
                <p class="q-list-text">${escapeHtml(q.text)}</p>
                <div class="q-list-explain"><strong>Giải thích:</strong> ${escapeHtml(q.explain)}</div>
              </article>
            `;
          }).join("")}
        </div>
      `;

      const retryBtn = el.querySelector("#btnExamRetryWrong");
      if (retryBtn) {
        retryBtn.onclick = () => startPractice({
          title: `Luyện lại ${r.wrongIds.length} câu sai từ đề thi thử`,
          mode: "wrong",
          ids: r.wrongIds
        });
      }
      el.querySelector("#btnExamNew").onclick = () => startExam();
      el.querySelector("#btnExamSetup").onclick = () => {
        examSession = null;
        renderExam();
      };
      el.querySelectorAll("[data-rev-f]").forEach((b) => {
        b.onclick = () => {
          examReviewFilter = b.dataset.revF;
          renderExam();
        };
      });
      return;
    }

    // 3. Active exam screen
    const total = examSession.ids.length;
    const answeredCount = Object.keys(examSession.answers).length;
    const qid = examSession.ids[examSession.index];
    const q = QUESTION_MAP.get(qid);
    const hasChoice = Object.prototype.hasOwnProperty.call(examSession.answers, qid);
    const choice = hasChoice ? examSession.answers[qid] : null;
    const isFlagged = examSession.flagged.includes(qid);

    const trueCls = ["ans-btn", "true-btn"];
    const falseCls = ["ans-btn", "false-btn"];
    if (hasChoice) {
      if (examSession.instantFeedback) {
        const isCorrect = choice === q.answer;
        if (choice === true) {
          trueCls.push(isCorrect ? "correct" : "incorrect");
          if (!isCorrect) falseCls.push("reveal-correct");
        } else {
          falseCls.push(isCorrect ? "correct" : "incorrect");
          if (!isCorrect) trueCls.push("reveal-correct");
        }
      } else {
        if (choice === true) trueCls.push("selected");
        else falseCls.push("selected");
      }
    }

    el.innerHTML = `
      <div class="quiz-header-bar">
        <div class="quiz-title-wrap">
          <button class="btn btn-ghost btn-sm" id="btnCancelExam" type="button">← Hủy bài thi</button>
          <h2>Thi thử Phần I • 16 câu (4,00 điểm)</h2>
        </div>
        <div class="quiz-metrics">
          ${examSession.durationSec > 0
            ? `<span class="metric-chip timer ${examSession.remainingSec <= 120 ? "low" : ""}" id="examTimerChip">⏱ ${fmtTime(examSession.remainingSec)}</span>`
            : `<span class="metric-chip">⏱ Không giới hạn</span>`}
          <span class="metric-chip score">Đã làm: ${answeredCount}/${total}</span>
        </div>
      </div>

      <div class="quiz-layout">
        <div>
          <div class="quiz-progress-card">
            <div class="quiz-progress-meta">
              <span>Câu ${examSession.index + 1} / ${total} • 0,25 điểm/câu</span>
              <span>Tiến độ: ${fmtPct(answeredCount, total)}</span>
            </div>
            <div class="progress-track">
              <div class="progress-bar-primary" style="width:${(answeredCount / total) * 100}%"></div>
            </div>
          </div>

          <article class="question-card">
            <div class="q-meta">
              <div class="q-badges">
                <span class="badge badge-primary">Chương ${q.chapter}: ${escapeHtml(q.chapterShort)}</span>
                <span class="badge">Câu #${q.id}</span>
                <span class="badge">0,25 điểm</span>
              </div>
              <div class="q-tools">
                <button class="tool-btn ${isFlagged ? "flagged" : ""}" id="btnFlagExamQ" type="button">
                  ${isFlagged ? "⚑ Đã gắn cờ" : "⚐ Gắn cờ xem lại"}
                </button>
              </div>
            </div>

            <p class="q-text">${escapeHtml(q.text)}</p>

            <div class="answer-row">
              <button class="${trueCls.join(" ")}" id="btnExamTrue" type="button" ${examSession.instantFeedback && hasChoice ? "disabled" : ""}>
                <span>✓ ĐÚNG</span>
                <span class="key-hint">D / 1</span>
              </button>
              <button class="${falseCls.join(" ")}" id="btnExamFalse" type="button" ${examSession.instantFeedback && hasChoice ? "disabled" : ""}>
                <span>✗ SAI</span>
                <span class="key-hint">S / 2</span>
              </button>
            </div>

            ${examSession.instantFeedback && hasChoice ? `
              <div class="feedback-box ${choice === q.answer ? "ok" : "bad"}">
                <div class="feedback-head">
                  <div class="feedback-title">${choice === q.answer ? "✓ Chính xác! (+0,25 điểm)" : "✗ Chưa chính xác!"}</div>
                  <span class="feedback-answer-pill ${q.answer ? "is-true" : "is-false"}">Đáp án: ${q.answer ? "ĐÚNG" : "SAI"}</span>
                </div>
                <p class="feedback-explain"><strong>Giải thích:</strong> ${escapeHtml(q.explain)}</p>
              </div>
            ` : ""}

            <div class="q-footer">
              <div class="q-footer-left">
                <button class="btn btn-secondary btn-sm" id="btnExamPrev" type="button" ${examSession.index === 0 ? "disabled" : ""}>← Câu trước</button>
              </div>
              <div class="q-footer-right">
                <button class="btn btn-primary btn-sm" id="btnExamNext" type="button">
                  ${examSession.index < total - 1 ? "Câu tiếp →" : "Nộp bài thi ✓"}
                </button>
              </div>
            </div>
          </article>
        </div>

        <aside class="nav-panel">
          <div class="nav-panel-head">
            <h3>Phiếu trả lời (16 câu)</h3>
            <span class="muted" style="font-size:12px">${answeredCount}/16</span>
          </div>
          <div class="q-grid q-grid-4">
            ${examSession.ids.map((id, i) => {
              const answered = Object.prototype.hasOwnProperty.call(examSession.answers, id);
              const flagged = examSession.flagged.includes(id);
              const cls = ["q-dot", i === examSession.index ? "current" : ""];
              if (answered) {
                if (examSession.instantFeedback) {
                  cls.push(examSession.answers[id] === QUESTION_MAP.get(id).answer ? "ok" : "bad");
                } else {
                  cls.push("answered");
                }
              }
              if (flagged) cls.push("flagged");
              return `<button class="${cls.filter(Boolean).join(" ")}" data-exam-idx="${i}" type="button">${i + 1}</button>`;
            }).join("")}
          </div>
          <div class="nav-legend">
            ${examSession.instantFeedback
              ? `<span class="legend-item"><span class="legend-swatch ok"></span>Đúng</span><span class="legend-item"><span class="legend-swatch bad"></span>Sai</span>`
              : `<span class="legend-item"><span class="legend-swatch ans"></span>Đã chọn</span>`}
            <span class="legend-item"><span class="legend-swatch"></span>Chưa làm</span>
          </div>
          <div class="nav-panel-footer">
            <button class="btn btn-success" id="btnSubmitExam" type="button" style="width:100%">Nộp bài &amp; Chấm điểm</button>
            <p class="muted" style="font-size:11.5px;text-align:center">Tối đa 4,00 điểm (0,25 đ/câu)</p>
          </div>
        </aside>
      </div>
    `;

    const setExamChoice = (val) => {
      if (examSession.instantFeedback && hasChoice) return;
      examSession.answers[qid] = val;
      renderExam();
    };

    el.querySelector("#btnExamTrue").onclick = () => setExamChoice(true);
    el.querySelector("#btnExamFalse").onclick = () => setExamChoice(false);

    el.querySelector("#btnFlagExamQ").onclick = () => {
      const i = examSession.flagged.indexOf(qid);
      if (i >= 0) examSession.flagged.splice(i, 1);
      else examSession.flagged.push(qid);
      renderExam();
    };

    el.querySelector("#btnExamPrev").onclick = () => {
      if (examSession.index > 0) {
        examSession.index--;
        renderExam();
      }
    };

    const confirmSubmit = () => {
      const left = total - Object.keys(examSession.answers).length;
      if (left > 0) {
        if (!confirm(`Bạn còn ${left} câu chưa trả lời. Bạn vẫn muốn nộp bài?`)) return;
      }
      submitExam();
    };

    el.querySelector("#btnExamNext").onclick = () => {
      if (examSession.index < total - 1) {
        examSession.index++;
        renderExam();
      } else {
        confirmSubmit();
      }
    };

    el.querySelector("#btnSubmitExam").onclick = confirmSubmit;

    el.querySelector("#btnCancelExam").onclick = () => {
      if (confirm("Hủy bài thi thử hiện tại? Các đáp án chưa nộp sẽ không được lưu.")) {
        stopExamTimer();
        examSession = null;
        renderExam();
      }
    };

    el.querySelectorAll("[data-exam-idx]").forEach((b) => {
      b.onclick = () => {
        examSession.index = Number(b.dataset.examIdx);
        renderExam();
      };
    });
  }

  // ---------- WRONG ANSWERS VIEW ----------
  function renderWrong() {
    const el = document.getElementById("view-wrong");
    const allWrongIds = Object.keys(state.wrongMap).map(Number).filter((id) => QUESTION_MAP.has(id)).sort((a, b) => a - b);

    const norm = normalizeVi(wrongSearch);
    const filtered = allWrongIds.filter((id) => {
      const q = QUESTION_MAP.get(id);
      if (wrongFilterChapter > 0 && q.chapter !== wrongFilterChapter) return false;
      if (norm && !q.searchText.includes(norm)) return false;
      return true;
    });

    el.innerHTML = `
      <div class="section-head">
        <div>
          <h2>Danh sách câu sai đã lưu (${allWrongIds.length})</h2>
          <p>Mọi câu bạn trả lời sai khi luyện tập hoặc thi thử đều tự động lưu tại đây để luyện lại.</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-primary btn-sm" id="btnRetryWrongSeq" type="button" ${filtered.length === 0 ? "disabled" : ""}>Luyện lại (${filtered.length})</button>
          <button class="btn btn-secondary btn-sm" id="btnRetryWrongRand" type="button" ${filtered.length === 0 ? "disabled" : ""}>Trộn ngẫu nhiên</button>
          <button class="btn btn-danger-outline btn-sm" id="btnClearWrong" type="button" ${allWrongIds.length === 0 ? "disabled" : ""}>Xóa tất cả</button>
        </div>
      </div>

      ${allWrongIds.length === 0 ? `
        <div class="empty-state">
          <div class="empty-icon">🎉</div>
          <h3>Chưa có câu sai nào được lưu</h3>
          <p>Hãy bắt đầu luyện tập theo chương hoặc thi thử 16 câu. Những câu làm sai sẽ xuất hiện tại đây.</p>
          <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap">
            <button class="btn btn-primary" id="wrongGoHome" type="button">Chọn chương luyện tập</button>
            <button class="btn btn-secondary" id="wrongGoExam" type="button">Thi thử 16 câu</button>
          </div>
        </div>
      ` : `
        <div class="toolbar">
          <div class="filter-bar">
            <select class="select" id="wrongChapterFilter">
              <option value="0">Tất cả chương (${allWrongIds.length})</option>
              ${CHAPTERS.map((ch) => {
                const c = allWrongIds.filter((id) => QUESTION_MAP.get(id).chapter === ch.chapter).length;
                return `<option value="${ch.chapter}" ${wrongFilterChapter === ch.chapter ? "selected" : ""}>Chương ${ch.chapter}: ${escapeHtml(ch.shortTitle || ch.title)} (${c})</option>`;
              }).join("")}
            </select>
            <input class="input search-input" id="wrongSearchInput" type="search" placeholder="Tìm trong danh sách câu sai..." value="${escapeHtml(wrongSearch)}" />
          </div>
          <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--text-secondary);cursor:pointer">
            <input type="checkbox" id="chkAutoRemoveWrong" ${state.settings.autoRemoveWrong ? "checked" : ""} style="accent-color:var(--primary)" />
            Tự xóa khi trả lời đúng lại
          </label>
        </div>

        ${filtered.length === 0 ? `
          <div class="empty-state"><p>Không tìm thấy câu sai phù hợp bộ lọc.</p></div>
        ` : `
          <div class="q-list">
            ${filtered.map((id) => {
              const q = QUESTION_MAP.get(id);
              const times = state.wrongMap[id] || 1;
              return `
                <article class="q-list-item review-bad">
                  <div class="q-list-head">
                    <div class="q-badges">
                      <span class="badge badge-primary">Chương ${q.chapter} • #${q.id}</span>
                      <span class="badge badge-danger">Sai ${times} lần</span>
                    </div>
                    <div style="display:flex;align-items:center;gap:8px">
                      <span class="feedback-answer-pill ${q.answer ? "is-true" : "is-false"}">${q.answer ? "ĐÚNG" : "SAI"}</span>
                      <button class="btn btn-secondary btn-sm" data-remove-wrong="${q.id}" type="button">✓ Đã thuộc</button>
                    </div>
                  </div>
                  <p class="q-list-text">${escapeHtml(q.text)}</p>
                  <div class="q-list-explain"><strong>Giải thích:</strong> ${escapeHtml(q.explain)}</div>
                </article>
              `;
            }).join("")}
          </div>
        `}
      `}
    `;

    const goHome = el.querySelector("#wrongGoHome");
    const goExam = el.querySelector("#wrongGoExam");
    if (goHome) goHome.onclick = () => switchView("home");
    if (goExam) goExam.onclick = () => switchView("exam");

    el.querySelector("#btnRetryWrongSeq").onclick = () => {
      startPractice({
        title: wrongFilterChapter ? `Ôn câu sai — Chương ${wrongFilterChapter}` : "Ôn lại câu sai",
        mode: "wrong",
        chapter: wrongFilterChapter,
        ids: filtered
      });
    };
    el.querySelector("#btnRetryWrongRand").onclick = () => {
      startPractice({
        title: wrongFilterChapter ? `Ôn câu sai — Chương ${wrongFilterChapter} (Ngẫu nhiên)` : "Ôn lại câu sai (Ngẫu nhiên)",
        mode: "wrong",
        chapter: wrongFilterChapter,
        ids: shuffle(filtered)
      });
    };
    el.querySelector("#btnClearWrong").onclick = () => {
      if (confirm("Xóa toàn bộ danh sách câu sai đã lưu?")) {
        state.wrongMap = {};
        saveState();
        renderWrong();
        showToast("Đã xóa danh sách câu sai.");
      }
    };

    const chSel = el.querySelector("#wrongChapterFilter");
    if (chSel) {
      chSel.onchange = () => {
        wrongFilterChapter = Number(chSel.value);
        renderWrong();
      };
    }
    const sInput = el.querySelector("#wrongSearchInput");
    if (sInput) {
      const applyWrongSearch = () => {
        wrongSearch = sInput.value;
        const pos = sInput.selectionStart;
        renderWrong();
        const ni = el.querySelector("#wrongSearchInput");
        if (ni) { ni.focus(); ni.setSelectionRange(pos, pos); }
      };
      sInput.addEventListener("compositionstart", () => { isComposingSearch = true; });
      sInput.addEventListener("compositionend", () => { isComposingSearch = false; applyWrongSearch(); });
      sInput.addEventListener("input", () => { if (!isComposingSearch) applyWrongSearch(); });
    }
    const chk = el.querySelector("#chkAutoRemoveWrong");
    if (chk) {
      chk.onchange = () => {
        state.settings.autoRemoveWrong = chk.checked;
        saveState();
      };
    }
    el.querySelectorAll("[data-remove-wrong]").forEach((btn) => {
      btn.onclick = () => {
        const id = Number(btn.dataset.removeWrong);
        delete state.wrongMap[id];
        saveState();
        showToast(`Đã đánh dấu đã thuộc câu #${id}`);
        renderWrong();
      };
    });
  }

  // ---------- BROWSE / SEARCH VIEW ----------
  function renderBrowse() {
    const el = document.getElementById("view-browse");
    const norm = normalizeVi(browseState.search);

    const filtered = ALL_QUESTIONS.filter((q) => {
      if (browseState.chapter > 0 && q.chapter !== browseState.chapter) return false;
      if (browseState.answer === "true" && !q.answer) return false;
      if (browseState.answer === "false" && q.answer) return false;
      const p = state.progress[q.id];
      if (browseState.status === "unseen" && p) return false;
      if (browseState.status === "ok" && (!p || !p.lastCorrect)) return false;
      if (browseState.status === "wrong" && !state.wrongMap[q.id]) return false;
      if (browseState.status === "bookmarked" && !isBookmarked(q.id)) return false;
      if (norm && !q.searchText.includes(norm)) return false;
      return true;
    });

    const totalPages = Math.max(1, Math.ceil(filtered.length / BROWSE_PAGE_SIZE));
    if (browseState.page > totalPages) browseState.page = totalPages;
    const start = (browseState.page - 1) * BROWSE_PAGE_SIZE;
    const pageItems = filtered.slice(start, start + BROWSE_PAGE_SIZE);

    el.innerHTML = `
      <div class="section-head">
        <div>
          <h2>Tra cứu ngân hàng 1.000 câu hỏi</h2>
          <p>Tìm nhanh theo từ khóa (hỗ trợ không dấu), số thứ tự câu, chương hoặc đáp án Đúng/Sai.</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-soft btn-sm" id="btnToggleAllAns" type="button">${browseState.showAnswers ? "Ẩn tất cả đáp án" : "Hiện tất cả đáp án"}</button>
          <button class="btn btn-primary btn-sm" id="btnPracticeFiltered" type="button" ${filtered.length === 0 ? "disabled" : ""}>Luyện ${filtered.length} câu này</button>
        </div>
      </div>

      <div class="toolbar">
        <div class="filter-bar">
          <input class="input search-input" id="browseSearch" type="search" placeholder="Nhập từ khóa hoặc STT (vd: khấu hao, TK 131, 99/2025)..." value="${escapeHtml(browseState.search)}" />
          <select class="select" id="browseChapter">
            <option value="0">Tất cả 7 chương</option>
            ${CHAPTERS.map((ch) => `<option value="${ch.chapter}" ${browseState.chapter === ch.chapter ? "selected" : ""}>Chương ${ch.chapter} (${ch.questions.length})</option>`).join("")}
          </select>
          <select class="select" id="browseAnswer">
            <option value="all" ${browseState.answer === "all" ? "selected" : ""}>Tất cả đáp án</option>
            <option value="true" ${browseState.answer === "true" ? "selected" : ""}>Đáp án: Đúng (524)</option>
            <option value="false" ${browseState.answer === "false" ? "selected" : ""}>Đáp án: Sai (476)</option>
          </select>
          <select class="select" id="browseStatus">
            <option value="all" ${browseState.status === "all" ? "selected" : ""}>Mọi trạng thái</option>
            <option value="unseen" ${browseState.status === "unseen" ? "selected" : ""}>Chưa làm</option>
            <option value="ok" ${browseState.status === "ok" ? "selected" : ""}>Đã làm đúng</option>
            <option value="wrong" ${browseState.status === "wrong" ? "selected" : ""}>Câu sai đã lưu</option>
            <option value="bookmarked" ${browseState.status === "bookmarked" ? "selected" : ""}>Đã đánh dấu</option>
          </select>
        </div>
      </div>

      <p class="muted" style="margin-bottom:12px">Hiển thị <strong>${pageItems.length}</strong> / <strong>${filtered.length}</strong> câu phù hợp (Trang ${browseState.page}/${totalPages}).</p>

      ${pageItems.length === 0 ? `
        <div class="empty-state"><p>Không có câu hỏi nào khớp với bộ lọc hiện tại.</p></div>
      ` : `
        <div class="q-list">
          ${pageItems.map((q) => {
            const p = state.progress[q.id];
            const expanded = browseState.showAnswers || browseState.expanded.has(q.id);
            const bm = isBookmarked(q.id);
            return `
              <article class="q-list-item ${p ? (p.lastCorrect ? "review-ok" : "review-bad") : ""}">
                <div class="q-list-head">
                  <div class="q-badges">
                    <span class="badge badge-primary">Chương ${q.chapter} • #${q.id}</span>
                    ${state.wrongMap[q.id] ? `<span class="badge badge-danger">Sai ${state.wrongMap[q.id]} lần</span>` : ""}
                  </div>
                  <div style="display:flex;align-items:center;gap:6px">
                    <button class="tool-btn ${bm ? "active" : ""}" data-bm="${q.id}" type="button">${bm ? "★" : "☆"}</button>
                    <button class="btn btn-secondary btn-sm" data-exp="${q.id}" type="button">${expanded ? "Ẩn đáp án" : "Xem đáp án"}</button>
                  </div>
                </div>
                <p class="q-list-text">${escapeHtml(q.text)}</p>
                ${expanded ? `
                  <div class="q-list-explain">
                    <span class="feedback-answer-pill ${q.answer ? "is-true" : "is-false"}" style="margin-right:8px">${q.answer ? "ĐÚNG" : "SAI"}</span>
                    ${escapeHtml(q.explain)}
                  </div>
                ` : ""}
              </article>
            `;
          }).join("")}
        </div>

        <div class="pagination">
          <button class="btn btn-secondary btn-sm" id="pgFirst" type="button" ${browseState.page === 1 ? "disabled" : ""}>« Đầu</button>
          <button class="btn btn-secondary btn-sm" id="pgPrev" type="button" ${browseState.page === 1 ? "disabled" : ""}>‹ Trước</button>
          <span class="badge" style="padding:7px 14px;font-size:12.5px">Trang ${browseState.page} / ${totalPages}</span>
          <button class="btn btn-secondary btn-sm" id="pgNext" type="button" ${browseState.page === totalPages ? "disabled" : ""}>Sau ›</button>
          <button class="btn btn-secondary btn-sm" id="pgLast" type="button" ${browseState.page === totalPages ? "disabled" : ""}>Cuối »</button>
        </div>
      `}
    `;

    el.querySelector("#btnToggleAllAns").onclick = () => {
      browseState.showAnswers = !browseState.showAnswers;
      renderBrowse();
    };
    el.querySelector("#btnPracticeFiltered").onclick = () => {
      startPractice({
        title: `Luyện tập theo bộ lọc (${filtered.length} câu)`,
        mode: "all",
        ids: filtered.map((q) => q.id)
      });
    };

    const bs = el.querySelector("#browseSearch");
    const applyBrowseSearch = () => {
      browseState.search = bs.value;
      browseState.page = 1;
      const pos = bs.selectionStart;
      renderBrowse();
      const ns = el.querySelector("#browseSearch");
      if (ns) { ns.focus(); ns.setSelectionRange(pos, pos); }
    };
    bs.addEventListener("compositionstart", () => { isComposingSearch = true; });
    bs.addEventListener("compositionend", () => { isComposingSearch = false; applyBrowseSearch(); });
    bs.addEventListener("input", () => { if (!isComposingSearch) applyBrowseSearch(); });
    el.querySelector("#browseChapter").onchange = (e) => {
      browseState.chapter = Number(e.target.value);
      browseState.page = 1;
      renderBrowse();
    };
    el.querySelector("#browseAnswer").onchange = (e) => {
      browseState.answer = e.target.value;
      browseState.page = 1;
      renderBrowse();
    };
    el.querySelector("#browseStatus").onchange = (e) => {
      browseState.status = e.target.value;
      browseState.page = 1;
      renderBrowse();
    };

    el.querySelectorAll("[data-exp]").forEach((btn) => {
      btn.onclick = () => {
        const id = Number(btn.dataset.exp);
        if (browseState.expanded.has(id)) browseState.expanded.delete(id);
        else browseState.expanded.add(id);
        renderBrowse();
      };
    });
    el.querySelectorAll("[data-bm]").forEach((btn) => {
      btn.onclick = () => {
        toggleBookmark(Number(btn.dataset.bm));
        renderBrowse();
      };
    });

    const pFirst = el.querySelector("#pgFirst");
    const pPrev = el.querySelector("#pgPrev");
    const pNext = el.querySelector("#pgNext");
    const pLast = el.querySelector("#pgLast");
    if (pFirst) pFirst.onclick = () => { browseState.page = 1; renderBrowse(); window.scrollTo(0, 0); };
    if (pPrev) pPrev.onclick = () => { browseState.page = Math.max(1, browseState.page - 1); renderBrowse(); window.scrollTo(0, 0); };
    if (pNext) pNext.onclick = () => { browseState.page = Math.min(totalPages, browseState.page + 1); renderBrowse(); window.scrollTo(0, 0); };
    if (pLast) pLast.onclick = () => { browseState.page = totalPages; renderBrowse(); window.scrollTo(0, 0); };
  }

  // ---------- Keyboard Shortcuts ----------
  document.addEventListener("keydown", (e) => {
    const tag = (e.target && e.target.tagName) || "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (document.getElementById("backupModal").classList.contains("open")) return;

    const k = e.key.toLowerCase();

    if (currentView === "practice" && practice && !practice.finished) {
      if (k === "d" || k === "1" || e.key === "ArrowLeft") {
        const btn = document.getElementById("btnAnsTrue");
        if (btn && !btn.disabled) { e.preventDefault(); btn.click(); }
      } else if (k === "s" || k === "2" || e.key === "ArrowRight") {
        const btn = document.getElementById("btnAnsFalse");
        if (btn && !btn.disabled) { e.preventDefault(); btn.click(); }
      } else if (e.key === "Enter" || e.key === " ") {
        const qid = practice.ids[practice.index];
        if (practice.answers[qid]) {
          e.preventDefault();
          const nxt = document.getElementById("btnNextQ");
          if (nxt) nxt.click();
        }
      } else if (k === "b") {
        const bm = document.getElementById("btnBookmarkQ");
        if (bm) bm.click();
      }
    } else if (currentView === "exam" && examSession && !examSession.finished) {
      if (k === "d" || k === "1" || e.key === "ArrowLeft") {
        const btn = document.getElementById("btnExamTrue");
        if (btn && !btn.disabled) { e.preventDefault(); btn.click(); }
      } else if (k === "s" || k === "2" || e.key === "ArrowRight") {
        const btn = document.getElementById("btnExamFalse");
        if (btn && !btn.disabled) { e.preventDefault(); btn.click(); }
      } else if (e.key === "Enter") {
        const nxt = document.getElementById("btnExamNext");
        if (nxt) { e.preventDefault(); nxt.click(); }
      }
    }
  });

  // ---------- Wire Global Controls ----------
  document.getElementById("brandBtn").onclick = () => switchView("home");
  document.querySelectorAll(".nav-tab, .mobile-nav-item").forEach((btn) => {
    btn.onclick = () => switchView(btn.dataset.view);
  });

  document.getElementById("themeBtn").onclick = () => {
    state.settings.theme = state.settings.theme === "dark" ? "light" : "dark";
    applyTheme();
    saveState();
  };

  // Backup modal
  const backupModal = document.getElementById("backupModal");
  const optAutoRemove = document.getElementById("optAutoRemoveWrong");

  document.getElementById("backupBtn").onclick = () => {
    optAutoRemove.checked = state.settings.autoRemoveWrong;
    backupModal.classList.add("open");
    backupModal.setAttribute("aria-hidden", "false");
  };
  document.getElementById("closeBackupModal").onclick = () => {
    backupModal.classList.remove("open");
    backupModal.setAttribute("aria-hidden", "true");
  };
  backupModal.onclick = (e) => {
    if (e.target === backupModal) {
      backupModal.classList.remove("open");
      backupModal.setAttribute("aria-hidden", "true");
    }
  };
  optAutoRemove.onchange = () => {
    state.settings.autoRemoveWrong = optAutoRemove.checked;
    saveState();
  };

  document.getElementById("exportDataBtn").onclick = () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `nlkt-tiendo-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("Đã xuất file sao lưu!");
  };

  document.getElementById("exportCsvBtn").onclick = () => {
    const esc = (v) => '"' + String(v ?? "").replace(/\r?\n/g, " ").replace(/"/g, '""') + '"';
    const lines = ["STT,Chuong,Ten_Chuong,Cau_Hoi,Dap_An,Giai_Thich"];
    for (const q of ALL_QUESTIONS) {
      lines.push([q.id, q.chapter, esc(q.chapterTitle), esc(q.text), esc(q.answer ? "Đúng" : "Sai"), esc(q.explain)].join(","));
    }
    const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "nlkt_1000_cau_dung_sai.csv";
    a.click();
    URL.revokeObjectURL(url);
    showToast("Đã xuất file CSV chuẩn UTF-8 (mở đẹp bằng Excel)!");
  };

  document.getElementById("importDataInput").onchange = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const imported = JSON.parse(String(reader.result));
        if (!imported || typeof imported !== "object") throw new Error("Invalid");
        const base = createDefaultState();
        state = {
          ...base,
          ...imported,
          progress: imported.progress || {},
          wrongMap: imported.wrongMap || {},
          bookmarks: Array.isArray(imported.bookmarks) ? imported.bookmarks : [],
          examHistory: Array.isArray(imported.examHistory) ? imported.examHistory : [],
          settings: { ...base.settings, ...(imported.settings || {}) }
        };
        applyTheme();
        saveState();
        renderCurrentView();
        showToast("Khôi phục dữ liệu thành công!");
      } catch {
        showToast("File sao lưu không hợp lệ!");
      }
      e.target.value = "";
    };
    reader.readAsText(file);
  };

  document.getElementById("resetAllBtn").onclick = () => {
    if (confirm("Bạn chắc chắn muốn xóa TOÀN BỘ tiến độ, lịch sử thi thử và danh sách câu sai?")) {
      const theme = state.settings.theme;
      state = createDefaultState();
      state.settings.theme = theme;
      practice = null;
      stopExamTimer();
      examSession = null;
      saveState();
      backupModal.classList.remove("open");
      switchView("home");
      showToast("Đã đặt lại toàn bộ dữ liệu.");
    }
  };

  // Init
  applyTheme();
  updateBadges();
  renderHome();
})();
