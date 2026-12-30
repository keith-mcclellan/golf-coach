// Hardened static OAuth 2.1 Consent Controller for Supabase Auth OAuth Server.
// Strictly renders all DOM updates via textContent and document.createElement.

import { APP_CONFIG } from "../../config.js";

const SESSION_STORAGE_KEY = "hgc_oauth_session";

export function isFramedWindow(win = typeof window !== "undefined" ? window : undefined) {
  if (!win) return false;
  try {
    return win.self !== win.top;
  } catch {
    return true;
  }
}

export function isSafeRedirectUrl(candidate) {
  try {
    const parsed = new URL(String(candidate));
    if (parsed.protocol === "https:") return true;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function extractClientDisplayName(details) {
  if (!details || typeof details !== "object") return "MCP Client";
  const client = details.client && typeof details.client === "object" ? details.client : null;
  const candidate =
    (client && typeof client.client_name === "string" && client.client_name.trim()) ||
    (client && typeof client.name === "string" && client.name.trim()) ||
    (typeof details.client_name === "string" && details.client_name.trim()) ||
    "";
  return candidate || "MCP Client";
}

export function buildMagicLinkRedirectUrl(currentHref) {
  const parsed = new URL(String(currentHref));
  const clean = new URL(`${parsed.origin}${parsed.pathname}`);
  const authId = (parsed.searchParams.get("authorization_id") || "").trim();
  if (authId) {
    clean.searchParams.set("authorization_id", authId);
  }
  return clean.toString();
}

function initConsentPage() {
  const statusBanner = document.getElementById("status-banner");
  const signinSection = document.getElementById("signin-section");
  const consentSection = document.getElementById("consent-section");
  const signinForm = document.getElementById("signin-form");
  const otpForm = document.getElementById("otp-form");
  const consentForm = document.getElementById("consent-form");
  const emailInput = document.getElementById("email-input");
  const passwordInput = document.getElementById("password-input");
  const otpInput = document.getElementById("otp-input");
  const emailError = document.getElementById("email-error");
  const passwordError = document.getElementById("password-error");
  const otpError = document.getElementById("otp-error");
  const togglePasswordBtn = document.getElementById("toggle-password-btn");
  const signinBtn = document.getElementById("signin-btn");
  const sendCodeBtn = document.getElementById("send-code-btn");
  const verifyCodeBtn = document.getElementById("verify-code-btn");
  const approveBtn = document.getElementById("approve-btn");
  const denyBtn = document.getElementById("deny-btn");
  const clientNameEl = document.getElementById("client-name");
  const signedInAccountEl = document.getElementById("signed-in-account");
  const scopeListEl = document.getElementById("scope-list");

  let activeAccessToken = "";
  let activeUserEmail = "";
  let activeAuthorizationId = "";
  let blockedByFraming = false;

  function setBanner(message, isError = false) {
    if (!statusBanner) return;
    if (!message) {
      statusBanner.hidden = true;
      statusBanner.textContent = "";
      statusBanner.removeAttribute("data-state");
      return;
    }
    statusBanner.hidden = false;
    statusBanner.textContent = message;
    statusBanner.setAttribute("data-state", isError ? "error" : "info");
  }

  // Clickjacking defense: refuse to display or submit OAuth consent inside any embedded frame
  if (isFramedWindow(window)) {
    blockedByFraming = true;
    if (signinSection) signinSection.hidden = true;
    if (consentSection) consentSection.hidden = true;
    if (approveBtn) approveBtn.disabled = true;
    if (denyBtn) denyBtn.disabled = true;
    setBanner(
      "Security block: OAuth consent cannot be displayed inside an embedded frame. Open this page directly in a top-level browser window.",
      true,
    );
    return;
  }

  function setFieldError(inputEl, errorEl, message) {
    if (!inputEl || !errorEl) return;
    const hasError = Boolean(message);
    inputEl.setAttribute("aria-invalid", hasError ? "true" : "false");
    errorEl.textContent = message || "";
  }

  function validateEmailField() {
    if (!emailInput) return false;
    const value = emailInput.value.trim();
    if (!value) {
      setFieldError(emailInput, emailError, "Enter your email address.");
      return false;
    }
    if (!emailInput.checkValidity()) {
      setFieldError(emailInput, emailError, "Enter a valid email address.");
      return false;
    }
    setFieldError(emailInput, emailError, "");
    return true;
  }

  function validatePasswordField() {
    if (!passwordInput) return false;
    if (!passwordInput.value) {
      setFieldError(passwordInput, passwordError, "Enter your password.");
      return false;
    }
    setFieldError(passwordInput, passwordError, "");
    return true;
  }

  function validateOtpField(required) {
    if (!otpInput) return false;
    const value = otpInput.value.trim();
    if (!value) {
      if (required) {
        setFieldError(otpInput, otpError, "Enter the 6-digit verification code sent to your email.");
        return false;
      }
      setFieldError(otpInput, otpError, "");
      return true;
    }
    if (!/^[0-9]{6,8}$/.test(value)) {
      setFieldError(otpInput, otpError, "Verification code must be 6 to 8 digits.");
      return false;
    }
    setFieldError(otpInput, otpError, "");
    return true;
  }

  function stripSensitiveUrlFragments() {
    const cleanUrl = new URL(window.location.href);
    let mutated = false;
    if (cleanUrl.hash) {
      cleanUrl.hash = "";
      mutated = true;
    }
    for (const param of ["access_token", "refresh_token", "token_type", "expires_in"]) {
      if (cleanUrl.searchParams.has(param)) {
        cleanUrl.searchParams.delete(param);
        mutated = true;
      }
    }
    if (mutated) {
      window.history.replaceState(null, "", cleanUrl.toString());
    }
  }

  function hydrateSessionFromHashOrStorage() {
    if (window.location.hash) {
      const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ""));
      const hashToken = hashParams.get("access_token");
      if (hashToken) {
        activeAccessToken = hashToken;
        sessionStorage.setItem(
          SESSION_STORAGE_KEY,
          JSON.stringify({ access_token: hashToken }),
        );
      }
      stripSensitiveUrlFragments();
    }

    if (!activeAccessToken) {
      try {
        const saved = JSON.parse(sessionStorage.getItem(SESSION_STORAGE_KEY) || "null");
        if (saved && typeof saved.access_token === "string") {
          activeAccessToken = saved.access_token;
          activeUserEmail = typeof saved.email === "string" ? saved.email : "";
        }
      } catch {
        sessionStorage.removeItem(SESSION_STORAGE_KEY);
      }
    }
  }

  function ensureConfigReady() {
    if (!APP_CONFIG.SUPABASE_URL || !APP_CONFIG.SUPABASE_ANON_KEY) {
      setBanner(
        "Configuration incomplete: public Supabase anon key is not injected yet.",
        true,
      );
      return false;
    }
    return true;
  }

  async function supabaseAuthFetch(path, options = {}) {
    const headers = new Headers(options.headers || {});
    headers.set("apikey", APP_CONFIG.SUPABASE_ANON_KEY);
    headers.set("accept", "application/json");
    if (options.body && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    if (activeAccessToken && !headers.has("authorization")) {
      headers.set("authorization", `Bearer ${activeAccessToken}`);
    }
    return await fetch(`${APP_CONFIG.SUPABASE_URL}/auth/v1${path}`, {
      ...options,
      headers,
      credentials: "omit",
    });
  }

  function renderScopes(scopes) {
    if (!scopeListEl) return;
    const items = Array.isArray(scopes) && scopes.length > 0
      ? scopes
      : ["openid", "email", "profile", "offline_access"];
    const nodes = items.map((scope) => {
      const li = document.createElement("li");
      li.textContent = String(scope);
      return li;
    });
    scopeListEl.replaceChildren(...nodes);
  }

  async function loadAuthorizationDetails() {
    if (!activeAuthorizationId) {
      setBanner(
        "Missing authorization_id in URL query string. Start pairing from your MCP client.",
        true,
      );
      return;
    }
    if (!ensureConfigReady()) return;

    const res = await supabaseAuthFetch(
      `/oauth/authorizations/${encodeURIComponent(activeAuthorizationId)}`,
      { method: "GET" },
    );

    if (res.status === 401) {
      activeAccessToken = "";
      sessionStorage.removeItem(SESSION_STORAGE_KEY);
      if (signinSection) signinSection.hidden = false;
      if (consentSection) consentSection.hidden = true;
      setBanner("Please sign in to review this authorization request.", false);
      return;
    }

    if (!res.ok) {
      const errText = await res.text();
      setBanner(`Unable to load authorization details (${res.status}): ${errText}`, true);
      return;
    }

    const details = await res.json();
    if (details.redirect_url) {
      if (!isSafeRedirectUrl(details.redirect_url)) {
        setBanner("Blocked unsafe redirect URL returned by authorization server.", true);
        return;
      }
      window.location.assign(details.redirect_url);
      return;
    }

    if (clientNameEl) {
      clientNameEl.textContent = extractClientDisplayName(details);
    }
    if (signedInAccountEl) {
      signedInAccountEl.textContent = activeUserEmail
        ? `Signed in as ${activeUserEmail}`
        : "Signed in with verified session";
    }
    const parsedScopes = typeof details.scope === "string"
      ? details.scope.split(/\s+/).filter(Boolean)
      : Array.isArray(details.scopes)
      ? details.scopes
      : [];
    renderScopes(parsedScopes);

    if (signinSection) signinSection.hidden = true;
    if (consentSection) consentSection.hidden = false;
    setBanner("", false);
  }

  async function handlePasswordSignIn(event) {
    event.preventDefault();
    const emailOk = validateEmailField();
    const passwordOk = validatePasswordField();
    if (!emailOk || !passwordOk) {
      setBanner("Correct the highlighted fields before signing in.", true);
      if (!emailOk) emailInput?.focus();
      else passwordInput?.focus();
      return;
    }
    if (!ensureConfigReady()) return;

    if (signinBtn) signinBtn.disabled = true;
    try {
      const res = await supabaseAuthFetch("/token?grant_type=password", {
        method: "POST",
        body: JSON.stringify({
          email: emailInput.value.trim(),
          password: passwordInput.value,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.access_token) {
        setBanner(
          data.error_description || data.msg || "Sign in failed. Check your email and password.",
          true,
        );
        return;
      }
      passwordInput.value = "";
      activeAccessToken = data.access_token;
      activeUserEmail = (data.user && data.user.email) || emailInput.value.trim();
      sessionStorage.setItem(
        SESSION_STORAGE_KEY,
        JSON.stringify({ access_token: activeAccessToken, email: activeUserEmail }),
      );
      await loadAuthorizationDetails();
    } finally {
      if (signinBtn) signinBtn.disabled = false;
    }
  }

  async function handleSendCode() {
    if (!validateEmailField()) {
      setBanner("Fix the highlighted email field before requesting an email link or code.", true);
      emailInput?.focus();
      return;
    }
    if (!ensureConfigReady()) return;

    if (sendCodeBtn) sendCodeBtn.disabled = true;
    try {
      const redirectTo = buildMagicLinkRedirectUrl(window.location.href);
      const res = await supabaseAuthFetch(
        `/otp?redirect_to=${encodeURIComponent(redirectTo)}`,
        {
          method: "POST",
          body: JSON.stringify({
            email: emailInput.value.trim(),
            create_user: false,
          }),
        },
      );
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setBanner(data.msg || data.error_description || "Unable to send sign-in email.", true);
        return;
      }
      setBanner(
        "Sign-in email sent. Click the link in your email or enter your verification code below.",
        false,
      );
      otpInput?.focus();
    } finally {
      if (sendCodeBtn) sendCodeBtn.disabled = false;
    }
  }

  async function handleVerifySubmit(event) {
    event.preventDefault();
    const emailOk = validateEmailField();
    const otpOk = validateOtpField(true);
    if (!emailOk || !otpOk) {
      setBanner("Correct the highlighted fields before continuing.", true);
      if (!emailOk) emailInput?.focus();
      else otpInput?.focus();
      return;
    }
    if (!ensureConfigReady()) return;

    if (verifyCodeBtn) verifyCodeBtn.disabled = true;
    try {
      const res = await supabaseAuthFetch("/verify", {
        method: "POST",
        body: JSON.stringify({
          email: emailInput.value.trim(),
          token: otpInput.value.trim(),
          type: "email",
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.access_token) {
        setBanner(data.msg || data.error_description || "Verification failed. Check your code.", true);
        return;
      }
      activeAccessToken = data.access_token;
      activeUserEmail = (data.user && data.user.email) || emailInput.value.trim();
      sessionStorage.setItem(
        SESSION_STORAGE_KEY,
        JSON.stringify({ access_token: activeAccessToken, email: activeUserEmail }),
      );
      await loadAuthorizationDetails();
    } finally {
      if (verifyCodeBtn) verifyCodeBtn.disabled = false;
    }
  }

  async function submitConsentDecision(action) {
    if (blockedByFraming || isFramedWindow(window)) {
      setBanner("Security block: OAuth consent cannot be submitted from inside an embedded frame.", true);
      return;
    }
    if (!activeAuthorizationId || !activeAccessToken) {
      setBanner("Missing active session or authorization request.", true);
      return;
    }
    if (approveBtn) approveBtn.disabled = true;
    if (denyBtn) denyBtn.disabled = true;
    try {
      const res = await supabaseAuthFetch(
        `/oauth/authorizations/${encodeURIComponent(activeAuthorizationId)}/consent`,
        {
          method: "POST",
          body: JSON.stringify({ action }),
        },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setBanner(data.error_description || data.msg || `Authorization ${action} failed.`, true);
        return;
      }
      sessionStorage.removeItem(SESSION_STORAGE_KEY);
      if (data.redirect_url) {
        if (!isSafeRedirectUrl(data.redirect_url)) {
          setBanner("Blocked unsafe redirect URL returned by authorization server.", true);
          return;
        }
        window.location.assign(data.redirect_url);
        return;
      }
      setBanner(
        action === "approve"
          ? "Access approved. You may return to your MCP client."
          : "Access denied. You may close this tab.",
        false,
      );
    } finally {
      if (approveBtn) approveBtn.disabled = false;
      if (denyBtn) denyBtn.disabled = false;
    }
  }

  const params = new URLSearchParams(window.location.search);
  activeAuthorizationId = (params.get("authorization_id") || "").trim();

  hydrateSessionFromHashOrStorage();

  emailInput?.addEventListener("blur", () => {
    validateEmailField();
  });
  emailInput?.addEventListener("input", () => {
    if (emailInput.getAttribute("aria-invalid") === "true") {
      setFieldError(emailInput, emailError, "");
    }
  });

  passwordInput?.addEventListener("blur", () => {
    validatePasswordField();
  });
  passwordInput?.addEventListener("input", () => {
    if (passwordInput.getAttribute("aria-invalid") === "true") {
      setFieldError(passwordInput, passwordError, "");
    }
  });

  togglePasswordBtn?.addEventListener("click", () => {
    if (!passwordInput) return;
    const showing = passwordInput.type === "text";
    passwordInput.type = showing ? "password" : "text";
    togglePasswordBtn.setAttribute("aria-pressed", showing ? "false" : "true");
    togglePasswordBtn.textContent = showing ? "Show" : "Hide";
  });

  otpInput?.addEventListener("blur", () => {
    validateOtpField(false);
  });
  otpInput?.addEventListener("input", () => {
    if (otpInput.getAttribute("aria-invalid") === "true") {
      setFieldError(otpInput, otpError, "");
    }
  });

  signinForm?.addEventListener("submit", handlePasswordSignIn);
  sendCodeBtn?.addEventListener("click", handleSendCode);
  otpForm?.addEventListener("submit", handleVerifySubmit);
  consentForm?.addEventListener("submit", (event) => {
    event.preventDefault();
    submitConsentDecision("approve");
  });
  denyBtn?.addEventListener("click", () => {
    submitConsentDecision("deny");
  });

  if (activeAccessToken && activeAuthorizationId) {
    loadAuthorizationDetails();
  } else if (!activeAuthorizationId) {
    setBanner("Open this page from your MCP client's OAuth sign-in flow to authorize access.", false);
  }
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  initConsentPage();
}
