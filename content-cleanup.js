/* Second-stage content review. Original files change only after explicit approval. */
(() => {
  const el = id => document.getElementById(id);
  const node = (tag, value, cls) => {
    const n = document.createElement(tag);
    if (value !== undefined) n.textContent = String(value ?? "");
    if (cls) n.className = cls;
    return n;
  };
  let files = new Map(), selected = new Set(), reviewed = new Set(), results = [];
  let controller = null, generation = 0;
  const checkboxes = new Map();
  function updateSelection() {
    el("review-count").textContent = files.size
      ? files.size + " scanned files across all sources will be checked automatically — no picking needed."
      : "Scan sources first, then run the automatic cleanup check.";
    el("content-review-btn").disabled = Boolean(controller) || !files.size || !el("review-consent").checked;
  }
  function setFiles(records, groups) {
    files = new Map(records.map(f => [f.id, f]));
    reviewed.clear(); results = []; checkboxes.clear(); selected.clear();
    el("content-results").replaceChildren();
    const list = el("content-candidates"); list.replaceChildren();
    const bySource = {};
    for (const f of records) bySource[f.source || "internal"] = (bySource[f.source || "internal"] || 0) + 1;
    list.append(node("p", records.length + " files ready: " +
      Object.entries(bySource).map(([k, v]) => v + " " + k).join(", ") +
      ". Automatic grouping finds old, outdated and half-draft versions across every account.", "scan-help"));
    updateSelection();
  }
  async function fileBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.onerror = () => reject(new Error("Could not read content preview"));
      reader.readAsDataURL(file);
    });
  }
  async function preview(id) {
    const file = Cleaner.getLocalFile(id);
    if (!file) return null;
    if (file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf")) {
      if (file.size > 2 * 1024 * 1024) return null;
      return { file_id: id, media_type: "application/pdf", data: await fileBase64(file) };
    }
    if (/\.(txt|md|csv|json|log)$/i.test(file.name) || file.type.startsWith("text/")) {
      const excerpt = new File([(await file.slice(0, 16000).text()).slice(0, 4000)], "excerpt.txt", {type:"text/plain"});
      return {file_id:id, media_type:"text/plain", data:await fileBase64(excerpt)};
    }
    if (file.name.toLowerCase().endsWith(".docx") && file.size <= 2 * 1024 * 1024) {
      return {file_id:id, media_type:"application/vnd.openxmlformats-officedocument.wordprocessingml.document", data:await fileBase64(file)};
    }
    if (!file.type.startsWith("image/")) return null;
    const image = new Image();
    const url = URL.createObjectURL(file);
    try {
      await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = () => reject(new Error("This image format cannot be previewed in your browser")); image.src = url; });
      const scale = Math.min(1, 1280 / Math.max(image.naturalWidth, image.naturalHeight));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
      return { file_id: id, media_type: "image/jpeg", data: canvas.toDataURL("image/jpeg", .85).split(",")[1] };
    } finally { URL.revokeObjectURL(url); }
  }
  async function run() {
    if (Cleaner.isBusy() || !el("review-consent").checked || !files.size) return;
    const runGeneration = generation;
    controller = new AbortController();
    const signal = controller.signal;
    Cleaner.setReviewBusy(true); updateSelection();
    el("content-review-status").textContent = "Checking every scanned file across all sources: grouping revisions, scoring completeness, keeping newest/fullest…";
    try {
      const result = await api("/scan/revision-pipeline", { method: "POST", signal, body: JSON.stringify({
        context: el("review-context").value.trim(), approved_content_processing: true, use_ai: true
      }) });
      if (signal.aborted || runGeneration !== generation) return;
      const plan = result.revision_plan || { groups: [] };
      results = plan.groups.flatMap(g => g.items);
      renderPlan(plan, result.ai || {}); renderOrganization(result.organization);
      Cleaner.renderRenames(results.filter(r => r.suggested_name).map(r => ({...r.file, ai_suggested_name: r.suggested_name})));
      el("content-review-status").textContent =
        plan.group_count + " revision groups · " + plan.delete_candidates + " old/half copies flagged for removal · " +
        plan.review_candidates + " to review · " + plan.rename_suggestions + " filename suggestions. " +
        (result.ai?.batches_processed ? "AI checked " + result.ai.batches_processed + " automatic batches. " : "Completeness scoring ran on all files. ") +
        "Nothing was deleted or renamed — confirm each action below.";
    } catch (error) {
      if (runGeneration === generation) el("content-review-status").textContent = signal.aborted ? "Stopped. No cleanup actions were applied." : "Check failed: " + error.message + ". No cleanup actions were applied.";
    } finally {
      if (runGeneration === generation) { controller = null; Cleaner.setReviewBusy(false); updateSelection(); }
    }
  }
  function renderPlan(plan, ai) {
    const list = el("content-results"); list.replaceChildren();
    if (!plan.groups.length) { list.append(node("p", "No old or half-draft version groups found across your scanned sources.", "scan-help")); return; }
    for (const group of plan.groups) {
      const card = node("article", undefined, "group-card");
      card.append(node("h3", group.title + " — " + group.file_count + " versions (" + group.sources.join(", ") + ")"));
      for (const item of group.items) {
        const file = item.file;
        const row = node("div", undefined, "rename-row");
        const score = item.completeness?.score;
        row.append(node("p", (item.action === "keep" ? "KEEP " : item.action.replace(/_/g, " ").toUpperCase() + " ") +
          file.name + " · " + file.source + (score !== undefined ? " · completeness " + score + "/100" : "")));
        row.append(node("p", item.ai_reason || item.reason, "reason"));
        if (item.suggested_name) row.append(editableRename(file, item.suggested_name, Cleaner.getLocalFile(file.id)));
        if (item.action === "delete_candidate" || item.action === "archive_candidate") {
          if (["gdrive", "dropbox", "onedrive"].includes(file.source)) {
            const label = file.source === "gdrive" ? "Approve move to Drive trash"
              : file.source === "onedrive" ? "Approve move to OneDrive recycle bin" : "Approve Dropbox deletion";
            const button = node("button", label, "danger"); button.type = "button";
            button.addEventListener("click", async () => {
              if (!confirm(label + ": " + file.name + "? The keeper stays. Check provider recovery options first.")) return;
              button.disabled = true;
              try { await api("/files/" + encodeURIComponent(file.id) + "?approved=true", { method: "DELETE" }); button.textContent = "Provider confirmed removal"; await loadStats(); }
              catch (error) { button.disabled = false; toast("Removal was not confirmed: " + error.message); }
            });
            row.append(button);
          } else {
            row.append(node("p", file.source === "gphotos"
              ? "Remove this in Google Photos itself — Google's API cannot delete pre-existing photos."
              : "Remove this original in your device file manager; removing a scan record does not free device storage.", "scan-help"));
          }
        }
        card.append(row);
      }
      list.append(card);
    }
  }
  function editableRename(file, suggestion, localFile) {
    const wrap = node("div", undefined, "rename-editor");
    const label = node("label", "Filename suggestion — edit before approval");
    const input = node("input"); input.type = "text"; input.value = suggestion || ""; input.maxLength = 200;
    input.placeholder = "Enter a meaningful filename"; input.setAttribute("aria-label", "New name for " + file.name);
    const status = node("p", "", "scan-help"); status.setAttribute("role", "status");
    const canCloudRename = ["gdrive", "dropbox", "onedrive"].includes(file.source);
    const button = node("button", localFile ? "Approve & download renamed copy" : "Approve cloud rename", "ghost");
    button.type = "button"; button.disabled = !localFile && !canCloudRename;
    button.addEventListener("click", async () => {
      const name = input.value.trim();
      if (!name || name === "." || name === ".." || /[\\/:*?"<>|\x00-\x1f]/.test(name)) { status.textContent = "Enter a filename without paths or special characters."; return; }
      if (!confirm((localFile ? "Download a renamed copy" : "Rename the cloud original") + " from " + file.name + " to " + name + "?")) return;
      button.disabled = true;
      try {
        if (localFile) { Cleaner.download(localFile, name); status.textContent = "Renamed copy downloaded; your original is unchanged."; }
        else { await api("/files/" + encodeURIComponent(file.id) + "/rename", { method: "POST", body: JSON.stringify({new_name:name, approved:true}) }); status.textContent = "Cloud provider confirmed rename."; file.name = name; }
      } catch (error) { status.textContent = "Rename was not confirmed: " + error.message; }
      finally { button.disabled = false; }
    });
    wrap.append(label, input, button, status);
    if (!localFile && !canCloudRename) wrap.append(node("p", "Use your device's file manager to rename the original, or reselect it to download a renamed copy.", "scan-help"));
    return wrap;
  }
  function render(items) {
    const list = el("content-results");
    for (const item of items) {
      const file = item.file;
      const card = node("article", undefined, "group-card");
      card.append(node("h3", file.name));
      card.append(node("p", item.action.replace(/_/g, " ") + " · " + (item.flags || []).join(", "), "kind"));
      card.append(node("p", item.reason, "reason"));
      const evidence = {claude_vision_image:"Claude Vision inspected an image preview",claude_vision_pdf:"Claude inspected PDF content and pages",claude_document_text:"Claude inspected a document excerpt (up to 4,000 characters)",unavailable:"Content unavailable — manual review"};
      card.append(node("p", evidence[item.evidence] || "Review inspection coverage", "scan-help"));
      if (item.keep_id) card.append(node("p", "Suggested related copy to keep: " + (files.get(item.keep_id)?.name || item.keep_id), "scan-help"));
      card.append(editableRename(file, item.suggested_name, Cleaner.getLocalFile(file.id)));
      if (item.action === "delete_candidate" || item.action === "archive_candidate") {
        if (item.action === "delete_candidate" && ["gdrive", "dropbox"].includes(file.source)) {
          const button = node("button", file.source === "gdrive" ? "Approve move to Drive trash" : "Approve Dropbox deletion", "danger");
          button.type = "button";
          button.addEventListener("click", async () => {
            if (!confirm("Approve " + (file.source === "gdrive" ? "moving to Drive trash" : "deleting from Dropbox") + ": " + file.name + "? Review recovery options in the provider before proceeding.")) return;
            button.disabled = true;
            try { await api("/files/" + encodeURIComponent(file.id) + "?approved=true", {method:"DELETE"}); button.textContent = "Provider confirmed cleanup"; await loadStats(); }
            catch (error) { button.disabled = false; toast("Cleanup was not confirmed: " + error.message); }
          });
          card.append(button);
        } else card.append(node("p", "Review or archive this candidate using your file manager or cloud account. No automatic archival or device deletion is performed.", "scan-help"));
      }
      list.append(card);
    }
  }
  function renderOrganization(org) {
    if (!org) return;
    const list = el("content-results");
    const card = node("article", undefined, "group-card");
    const sav = org.savings || {};
    card.append(node("h3", "Space & subscription saving"));
    card.append(node("p", sav.gb_recoverable + " GB recoverable of " + sav.total_gb_scanned +
      " GB scanned (" + sav.percent_recoverable + "%). " + (sav.note || ""), "reason"));
    if (sav.possible_saving_aud_per_month) card.append(node("p",
      "Could save about A$" + sav.possible_saving_aud_per_month + "/month (A$" +
      sav.possible_saving_aud_per_year + "/year) if you drop a storage tier. " + sav.pricing_note, "reason"));
    card.append(node("h3", "Proposed folder structure (like with like, all sources)"));
    for (const f of org.folder_structure || [])
      card.append(node("p", f.folder + " — " + f.file_count + " files · " + f.gb + " GB · " + f.sources.join(", "), "scan-help"));
    card.append(node("p", org.proposed_move_count + " proposed moves. " + org.permission_rule +
      " Moves are proposals only in this version — nothing is moved automatically.", "scan-help"));
    list.prepend(card);
  }
  function reset() {
    generation++; controller?.abort(); controller = null;
    files.clear(); selected.clear(); reviewed.clear(); results = [];
    el("content-candidates").replaceChildren(); el("content-results").replaceChildren();
    el("review-consent").checked = false; el("review-context").value = ""; el("content-review-status").textContent = "";
    updateSelection();
  }
  el("review-consent").addEventListener("change", updateSelection);
  el("content-review-btn").addEventListener("click", run);
  window.ContentCleanup = {setFiles, run, reset, editableRename, renderPlan, isBusy:()=>Boolean(controller), cancel:()=>controller?.abort(), report:()=>results};
  updateSelection();
})();
