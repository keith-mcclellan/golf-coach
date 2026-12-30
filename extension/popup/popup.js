// Popup controller for Golf Coach — TrackMan Sync (MV3, textContent-only DOM, async/await).

const statusBanner = document.getElementById("status-banner");
const signinSection = document.getElementById("signin-section");
const syncSection = document.getElementById("sync-section");
const signinForm = document.getElementById("signin-form");
const emailInput = document.getElementById("email-input");
const passwordInput = document.getElementById("password-input");
const togglePasswordBtn = document.getElementById("toggle-password-btn");
const supabaseUrlInput = document.getElementById("supabase-url-input");
const supabaseKeyInput = document.getElementById("supabase-key-input");
const signinBtn = document.getElementById("signin-btn");
const accountEmailEl = document.getElementById("account-email");
const syncBtn = document.getElementById("sync-btn");
const signoutBtn = document.getElementById("signout-btn");
const summaryBox = document.getElementById("summary-box");
const lastSyncTimeEl = document.getElementById("last-sync-time");
const summaryListEl = document.getElementById("summary-list");
const announcer = document.getElementById("a11y-announcer");

function showBanner(text, state = "info") {
  statusBanner.textContent = text;
  statusBanner.dataset.state = state;
  statusBanner.hidden = !text;
}

function linkError(el, shown) {
  const errorId = el.dataset.error;
  if (!errorId) return;
  const ids = (el.getAttribute("aria-describedby") || "")
    .split(/\s+/)
    .filter((id) => id && id !== errorId);
  if (shown) ids.push(errorId);
  if (ids.length) el.setAttribute("aria-describedby", ids.join(" "));
  else el.removeAttribute("aria-describedby");
}

function syncFieldAria(el, announce = false) {
  if (!el.matches?.("input")) return;
  const invalid = el.matches(":user-invalid") || !el.validity.valid;
  const show = el.matches(":user-invalid");
  el.setAttribute("aria-invalid", show ? "true" : "false");
  linkError(el, show);
  if (show && announce && invalid) {
    const errEl = el.dataset.error ? document.getElementById(el.dataset.error) : null;
    if (errEl) announcer.textContent = errEl.textContent;
  }
}

function renderSummary(lastSyncAt, summary) {
  if (!lastSyncAt || !summary) {
    summaryBox.hidden = true;
    return;
  }
  const dt = new Date(lastSyncAt);
  lastSyncTimeEl.textContent = `Last synced: ${Number.isNaN(dt.getTime()) ? lastSyncAt : dt.toLocaleString()}`;
  summaryListEl.replaceChildren();

  const items = [
    `Virtual Golf rounds: ${summary.rounds_saved || 0} new, ${summary.rounds_upgraded || 0} upgraded (${summary.round_shots_saved || 0} shots)`,
    `Practice sessions: ${summary.practice_saved || 0} new (${summary.practice_shots_saved || 0} shots)`,
  ];
  if (summary.handicap_updated !== null && summary.handicap_updated !== undefined) {
    items.push(`TrackMan handicap synced: ${summary.handicap_updated}`);
  }
  for (const line of items) {
    const li = document.createElement("li");
    li.textContent = line;
    summaryListEl.append(li);
  }
  summaryBox.hidden = false;
}

async function refreshView() {
  const state = await chrome.runtime.sendMessage({ type: "GET_STATE" });
  if (!state?.ok) {
    showBanner(state?.error || "Could not load extension state.", "error");
    return;
  }
  if (state.supabaseUrl && !supabaseUrlInput.value) {
    supabaseUrlInput.value = state.supabaseUrl;
  }

  if (state.signedIn) {
    signinSection.hidden = true;
    syncSection.hidden = false;
    accountEmailEl.textContent = state.email || "Signed in";
    renderSummary(state.lastSyncAt, state.lastSyncSummary);
  } else {
    signinSection.hidden = false;
    syncSection.hidden = true;
    summaryBox.hidden = true;
  }
}

togglePasswordBtn.addEventListener("click", () => {
  const nextVisible = passwordInput.type === "password";
  passwordInput.type = nextVisible ? "text" : "password";
  togglePasswordBtn.setAttribute("aria-pressed", nextVisible ? "true" : "false");
  togglePasswordBtn.textContent = nextVisible ? "Hide" : "Show";
});

for (const field of [emailInput, passwordInput]) {
  field.addEventListener("blur", () => syncFieldAria(field, true));
  field.addEventListener("input", () => syncFieldAria(field, false));
}

signinForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  showBanner("");
  if (!signinForm.checkValidity()) {
    for (const field of [emailInput, passwordInput]) {
      if (!field.validity.valid) {
        field.setAttribute("aria-invalid", "true");
        linkError(field, true);
      }
    }
    const firstBad = [emailInput, passwordInput].find((f) => !f.validity.valid);
    if (firstBad) firstBad.focus();
    return;
  }

  signinBtn.disabled = true;
  signinBtn.textContent = "Signing in...";
  try {
    const res = await chrome.runtime.sendMessage({
      type: "SIGN_IN",
      email: emailInput.value.trim(),
      password: passwordInput.value,
      supabaseUrl: supabaseUrlInput.value.trim(),
      supabaseAnonKey: supabaseKeyInput.value.trim(),
    });
    if (!res?.ok) {
      showBanner(res?.error || "Sign-in failed.", "error");
      return;
    }
    passwordInput.value = "";
    showBanner("Connected to Holistic Golf Coach.", "ok");
    await refreshView();
  } finally {
    signinBtn.disabled = false;
    signinBtn.textContent = "Sign In";
  }
});

syncBtn.addEventListener("click", async () => {
  showBanner("Syncing TrackMan rounds & practice sessions...", "info");
  syncBtn.disabled = true;
  syncBtn.textContent = "Syncing...";
  try {
    const res = await chrome.runtime.sendMessage({ type: "SYNC_TRACKMAN" });
    if (!res?.ok) {
      showBanner(res?.error || "Sync failed.", "error");
      return;
    }
    renderSummary(res.lastSyncAt, res.summary);
    const totalNew =
      (res.summary?.rounds_saved || 0) +
      (res.summary?.rounds_upgraded || 0) +
      (res.summary?.practice_saved || 0);
    showBanner(
      totalNew > 0
        ? `Synced ${totalNew} round/session update(s) to Golf Coach!`
        : "Already up to date — no new rounds found.",
      "ok",
    );
  } finally {
    syncBtn.disabled = false;
    syncBtn.textContent = "Sync TrackMan → Golf Coach";
  }
});

signoutBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "SIGN_OUT" });
  showBanner("Signed out.", "info");
  await refreshView();
});

document.addEventListener("DOMContentLoaded", () => {
  void refreshView();
});
