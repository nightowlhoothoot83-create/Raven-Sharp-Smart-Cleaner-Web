/* Source connections and scan selection for the browser dashboard. */
(() => {
  const el = id => document.getElementById(id);
  const providers = {
    gdrive: { label: "Google Drive", key: "SMART_CLEANER_GOOGLE_CLIENT_ID", placeholder: "YOUR_GOOGLE_WEB_CLIENT_ID.apps.googleusercontent.com" },
    dropbox: { label: "Dropbox", key: "SMART_CLEANER_DROPBOX_APP_KEY", placeholder: "YOUR_DROPBOX_APP_KEY" },
    onedrive: { label: "OneDrive", key: "SMART_CLEANER_MICROSOFT_CLIENT_ID", placeholder: "YOUR_MICROSOFT_CLIENT_ID" },
    gphotos: { label: "Google Photos (selected only)", key: "SMART_CLEANER_GOOGLE_CLIENT_ID", placeholder: "YOUR_GOOGLE_WEB_CLIENT_ID.apps.googleusercontent.com" }
  };
  let manualReconnectId = null, configLoaded = false;
  async function loadConfig() {
    if (configLoaded) return;
    configLoaded = true;
    try {
      const cfg = await api("/auth/config");
      if (cfg.google_client_id) window.SMART_CLEANER_GOOGLE_CLIENT_ID = cfg.google_client_id;
      if (cfg.microsoft_client_id) window.SMART_CLEANER_MICROSOFT_CLIENT_ID = cfg.microsoft_client_id;
      if (cfg.dropbox_app_key) window.SMART_CLEANER_DROPBOX_APP_KEY = cfg.dropbox_app_key;
    } catch {}
  }
  let selected = new Set(), known = new Set(), connections = [];
  const node = (tag, value, cls) => {
    const n = document.createElement(tag);
    if (value !== undefined) n.textContent = String(value);
    if (cls) n.className = cls;
    return n;
  };
  function normalize(value) {
    if (Array.isArray(value)) return value;
    if (Array.isArray(value?.sources)) return value.sources;
    throw new Error("Source list was not returned in the expected format.");
  }
  function configured(type) {
    const p = providers[type], value = p && window[p.key];
    return Boolean(value && !value.startsWith("YOUR_"));
  }
  function summary() {
    el("cloud-selection-summary").textContent = selected.size + " cloud accounts selected for scanning.";
  }
  function selectedSources(sources) {
    const current = normalize(sources);
    const ids = new Set(current.map(s => s.id));
    selected = new Set([...selected].filter(id => ids.has(id)));
    for (const source of current) {
      if (!known.has(source.id) && providers[source.type]) selected.add(source.id);
      known.add(source.id);
    }
    return current.filter(s => providers[s.type] && selected.has(s.id));
  }
  function status(id, message, error = false) {
    const target = document.getElementById("source-state-" + id);
    if (target) { target.textContent = message; target.classList.toggle("error-msg", error); }
  }
  async function load() {
    const list = el("sources-list");
    list.replaceChildren(node("p", "Loading connected accounts…", "scan-help"));
    try {
      const payload = await api("/sources");
      if (!token) return;
      connections = normalize(payload);
      selectedSources(connections);
      list.replaceChildren();
      if (!connections.length) list.append(node("p", "No cloud accounts connected. Add an account below, or choose files from your device.", "scan-help"));
      for (const source of connections) {
        const supported = Boolean(providers[source.type]);
        const row = node("div", undefined, "source-row");
        const label = node("label", undefined, "source-account");
        const checkbox = node("input");
        checkbox.type = "checkbox"; checkbox.checked = selected.has(source.id); checkbox.disabled = !supported;
        checkbox.setAttribute("aria-label", "Scan " + source.label);
        checkbox.addEventListener("change", () => {
          if (checkbox.checked) selected.add(source.id); else selected.delete(source.id);
          summary();
        });
        const info = node("div");
        info.append(node("strong", source.label || source.type));
        info.append(node("p", (providers[source.type]?.label || source.type) + (source.account_email ? " · " + source.account_email : ""), "scan-help"));
        const state = node("p", supported ? "Saved connection · checked when you scan" : "Scanning not available in this web version", "scan-help");
        state.id = "source-state-" + source.id; info.append(state);
        label.append(checkbox, info);
        const actions = node("div", undefined, "scan-actions");
        if (supported) {
          const reconnect = node("button", "Reconnect", "ghost");
          reconnect.type = "button"; reconnect.addEventListener("click", () => connect(source.type, source.id));
          actions.append(reconnect);
        }
        const remove = node("button", "Disconnect here", "ghost");
        remove.type = "button";
        remove.addEventListener("click", () => disconnect(source.id, source.label, remove));
        actions.append(remove); row.append(label, actions); list.append(row);
      }
      summary();
    } catch (error) {
      list.replaceChildren(node("p", "Could not load sources: " + error.message, "error-msg"));
      el("cloud-selection-summary").textContent = "Reload connections before scanning.";
    }
  }
  async function connect(type, reconnectId = null) {
    if (Cleaner.isBusy()) { toast("Stop the scan before connecting a source."); return; }
    const provider = providers[type];
    if (!provider || !token) { toast("Log in before connecting a source."); return; }
    await loadConfig();
    if (!configured(type)) {
      showManual(type, reconnectId);
      el("connection-status").textContent = provider.label + " sign-in needs OAuth setup. Advanced token connection is available below.";
      return;
    }
    const state = crypto.randomUUID();
    const redirect = window.location.origin + window.location.pathname;
    sessionStorage.setItem("file-manager-oauth", JSON.stringify({ state, type, reconnectId, created: Date.now() }));
    const query = new URLSearchParams({ client_id: window[provider.key], redirect_uri: redirect, response_type: "token", state });
    let authorize;
    if (type === "gdrive") {
      query.set("scope", "openid email profile https://www.googleapis.com/auth/drive.readonly"); // restricted scope; delete/rename needs Drive write consent upgrade
      query.set("prompt", "select_account consent");  // select_account = add another Google account
      authorize = "https://accounts.google.com/o/oauth2/v2/auth?";
    } else if (type === "gphotos") {
      // Picker only: Google removed whole-library Photos read in 2025.
      query.set("scope", "openid email profile https://www.googleapis.com/auth/photospicker.mediaitems.readonly");
      query.set("prompt", "select_account consent");
      authorize = "https://accounts.google.com/o/oauth2/v2/auth?";
    } else if (type === "onedrive") {
      query.set("scope", "openid profile https://graph.microsoft.com/User.Read https://graph.microsoft.com/Files.ReadWrite");
      query.set("prompt", "select_account");  // add another Microsoft account
      query.set("response_mode", "fragment");
      authorize = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?";
    } else {
      authorize = "https://www.dropbox.com/oauth2/authorize?";
    }
    window.location.href = authorize + query;
  }
  async function callback() {
    const params = new URLSearchParams(window.location.hash.slice(1));
    if (!params.has("access_token") && !params.has("error")) return;
    history.replaceState(null, "", window.location.pathname + window.location.search);
    const raw = sessionStorage.getItem("file-manager-oauth");
    sessionStorage.removeItem("file-manager-oauth");
    let pending;
    try { pending = JSON.parse(raw); } catch {}
    if (!token || !pending || !providers[pending.type] || pending.state !== params.get("state") || Date.now() - pending.created > 600000) {
      el("connection-status").textContent = "Connection could not be verified. Log in and reconnect from this dashboard.";
      return;
    }
    if (params.has("error")) {
      el("connection-status").textContent = "Connection cancelled or denied. You can try again.";
      return;
    }
    await save(pending.type, params.get("access_token"), "My " + providers[pending.type].label, pending.reconnectId || null);
  }
  function showManual(type = "gdrive", reconnectId = null) {
    if (!providers[type]) return;
    manualReconnectId = reconnectId;
    el("connect-form").classList.remove("hidden");
    el("connect-type").value = type;
    el("connect-label").value = "My " + providers[type].label;
    el("connect-token").value = "";
  }
  function hideManual() {
    manualReconnectId = null;
    el("connect-form").classList.add("hidden"); el("connect-token").value = "";
  }
  async function save(type, accessToken, label, reconnectId = null) {
    if (Cleaner.isBusy()) { toast("Stop the scan before connecting a source."); return; }
    if (!providers[type] || !accessToken?.trim()) { el("connection-status").textContent = "Choose a supported source and enter its access token."; return; }
    const targetId = reconnectId || manualReconnectId;
    el("connection-status").textContent = "Checking " + providers[type].label + " connection…";
    try {
      const path = targetId ? "/sources/" + encodeURIComponent(targetId) + "/reconnect" : "/sources/" + type;
      const result = await api(path, { method: "POST", body: JSON.stringify({ access_token: accessToken.trim(), account_label: label?.trim() || "My " + providers[type].label }) });
      hideManual();
      el("connection-status").textContent = (result.label || providers[type].label) + (result.reconnected ? " reconnected." : " connected.") + " Add another account any time; Free includes 1 source, Pro includes multiple.";
      await load(); await loadStats();
    } catch (error) {
      el("connect-token").value = "";
      el("connection-status").textContent = "Connection failed: " + error.message;
    }
  }
  async function pickGooglePhotos(source, signal) {
    // Picker flow: create session -> user selects in Google Photos ->
    // poll -> import selected only. No whole-library scan exists.
    const session = await api("/sources/gphotos/" + encodeURIComponent(source.id) + "/picker-session", { method: "POST", signal, body: "{}" });
    if (!session.picker_uri) throw new Error("Google Photos picker could not start. Reconnect Google Photos.");
    window.open(session.picker_uri + "/autoclose", "_blank");
    status(source.id, "Choose photos in Google Photos, then come back — importing selected only…");
    const deadline = Date.now() + 10 * 60 * 1000;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new DOMException("Stopped", "AbortError");
      await new Promise(r => setTimeout(r, 3000));
      const check = await api("/sources/gphotos/" + encodeURIComponent(source.id) + "/picker-session/" + encodeURIComponent(session.session_id), { signal });
      if (check.media_items_set) {
        return api("/sources/gphotos/" + encodeURIComponent(source.id) + "/picker-session/" + encodeURIComponent(session.session_id) + "/import", { method: "POST", signal, body: "{}" });
      }
    }
    throw new Error("Google Photos selection timed out. Scan again to pick photos.");
  }
  async function disconnect(id, label, button) {
    if (Cleaner.isBusy()) { toast("Stop the scan before disconnecting a source."); return; }
    if (!confirm("Disconnect " + (label || "this account") + " from AI File Manager? Original cloud files stay unchanged. To revoke provider permissions too, use your provider's account settings.")) return;
    if (button) button.disabled = true;
    try {
      await api("/sources/" + encodeURIComponent(id), { method: "DELETE" });
      selected.delete(id); known.delete(id);
      el("connection-status").textContent = "Disconnected here. Original files and previously scanned records remain unchanged.";
      await load(); await loadStats();
    } catch (error) { toast(error.message); if (button) button.disabled = false; }
  }
  function reset() {
    selected.clear(); known.clear(); connections = [];
    sessionStorage.removeItem("file-manager-oauth");
    hideManual(); el("sources-list").replaceChildren(); el("connection-status").textContent = ""; summary();
  }
  window.SourceDashboard = { normalize, selectedSources, status, load, connect, callback, showManual, hideManual, save, disconnect, reset, pickGooglePhotos, providers };
})();
