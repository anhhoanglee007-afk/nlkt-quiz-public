(() => {
  "use strict";

  const ACCOUNT_KEY = "nlkt_quiz_accounts_v1";
  const SESSION_KEY = "nlkt_quiz_session_v1";
  const appShell = document.getElementById("appShell");
  const modal = document.getElementById("authModal");
  const form = document.getElementById("authForm");
  const usernameInput = document.getElementById("authUsername");
  const passwordInput = document.getElementById("authPassword");
  const submitButton = document.getElementById("authSubmit");
  const errorText = document.getElementById("authError");
  const loginTab = document.getElementById("loginTab");
  const registerTab = document.getElementById("registerTab");
  let mode = "login";
  let appLoaded = false;

  function getAccounts() {
    try {
      return JSON.parse(localStorage.getItem(ACCOUNT_KEY) || "{}");
    } catch {
      return {};
    }
  }

  function saveAccounts(accounts) {
    localStorage.setItem(ACCOUNT_KEY, JSON.stringify(accounts));
  }

  function normalizeUsername(value) {
    return String(value || "").trim().toLowerCase();
  }

  function bytesToHex(bytes) {
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  function hexToBytes(hex) {
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return bytes;
  }

  async function hashPassword(password, saltHex) {
    const salt = saltHex ? hexToBytes(saltHex) : crypto.getRandomValues(new Uint8Array(16));
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(password),
      "PBKDF2",
      false,
      ["deriveBits"]
    );
    const bits = await crypto.subtle.deriveBits(
      { name: "PBKDF2", salt, iterations: 120000, hash: "SHA-256" },
      key,
      256
    );
    return { hash: bytesToHex(new Uint8Array(bits)), salt: bytesToHex(salt) };
  }

  function setMode(nextMode) {
    mode = nextMode;
    loginTab.classList.toggle("active", mode === "login");
    registerTab.classList.toggle("active", mode === "register");
    submitButton.textContent = mode === "login" ? "Đăng nhập" : "Tạo tài khoản";
    passwordInput.autocomplete = mode === "login" ? "current-password" : "new-password";
    errorText.textContent = "";
  }

  function loadApp(username) {
    if (appLoaded) return;
    appLoaded = true;
    window.NLKT_ACTIVE_USER = username;
    modal.classList.remove("open");
    modal.setAttribute("aria-hidden", "true");
    appShell.classList.remove("auth-locked");
    document.getElementById("authUserName").textContent = username;
    document.getElementById("authUserAvatar").textContent =
      username.slice(0, 2).toUpperCase();

    const script = document.createElement("script");
    script.src = "nlkt-data.js";
    document.body.appendChild(script);
  }

  function showLoginError(message) {
    errorText.textContent = message;
  }

  loginTab.onclick = () => setMode("login");
  registerTab.onclick = () => setMode("register");

  form.onsubmit = async (event) => {
    event.preventDefault();
    const username = normalizeUsername(usernameInput.value);
    const password = passwordInput.value;
    if (!/^[a-z0-9_-]{3,20}$/i.test(username)) {
      showLoginError("Tên đăng nhập chỉ gồm chữ, số, dấu gạch dưới hoặc gạch nối (3-20 ký tự).");
      return;
    }
    if (password.length < 6) {
      showLoginError("Mật khẩu phải có ít nhất 6 ký tự.");
      return;
    }

    submitButton.disabled = true;
    submitButton.textContent = mode === "login" ? "Đang đăng nhập..." : "Đang tạo...";
    try {
      const accounts = getAccounts();
      if (mode === "register") {
        if (accounts[username]) {
          showLoginError("Tên đăng nhập này đã tồn tại.");
          return;
        }
        const result = await hashPassword(password);
        accounts[username] = {
          salt: result.salt,
          hash: result.hash,
          createdAt: Date.now()
        };
        saveAccounts(accounts);
        sessionStorage.setItem(SESSION_KEY, username);
        loadApp(username);
      } else {
        const account = accounts[username];
        if (!account) {
          showLoginError("Không tìm thấy tài khoản.");
          return;
        }
        const result = await hashPassword(password, account.salt);
        if (result.hash !== account.hash) {
          showLoginError("Mật khẩu không đúng.");
          return;
        }
        sessionStorage.setItem(SESSION_KEY, username);
        loadApp(username);
      }
    } catch (error) {
      showLoginError("Không thể xử lý tài khoản trên trình duyệt này.");
    } finally {
      submitButton.disabled = false;
      submitButton.textContent = mode === "login" ? "Đăng nhập" : "Tạo tài khoản";
    }
  };

  document.getElementById("logoutBtn").onclick = () => {
    sessionStorage.removeItem(SESSION_KEY);
    window.location.reload();
  };

  appShell.classList.add("auth-locked");
  modal.classList.add("open");
  const remembered = normalizeUsername(sessionStorage.getItem(SESSION_KEY));
  if (remembered) {
    loadApp(remembered);
  }
})();
