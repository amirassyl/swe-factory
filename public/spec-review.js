const byId = (id) => document.getElementById(id);
let current;
let refreshTimer;
let runOver = ""; // "", "finished" or "stopped"

function setEditing(editing) {
  byId("spec-actions").hidden = editing;
  byId("spec-changes").hidden = !editing;
  byId("spec-revise").setAttribute("aria-expanded", String(editing));
}

function showList(id, items) {
  byId(id).replaceChildren(...items.map((value) => {
    const item = document.createElement("li");
    item.textContent = value;
    return item;
  }));
}

// Pending: the full draft with Approve / Revise. Afterwards the section folds
// to a one-line status; "View spec" reopens the draft read-only.
const copy = {
  pending: ["Review the spec", "Check what will be built, then approve it or ask for changes. Work pauses until you decide."],
  revise: ["Changes requested", "The Manager is updating the spec. You'll review the next draft here."],
  approve: ["Spec approved", "The team is building from this spec."],
};
// Once the run has ended, say what became of the approved spec.
const approvedAfterRun = {
  finished: "The team built this app from this spec.",
  stopped: "The run stopped before the app was finished.",
};
function statusMessage(status) {
  return (status === "approve" && approvedAfterRun[runOver]) || copy[status][1];
}
function showSpec(open) {
  byId("spec-draft").hidden = !open;
  byId("spec-toggle").setAttribute("aria-expanded", String(open));
  byId("spec-toggle").textContent = open ? "Hide spec" : "View spec";
}
// Lets the page show later steps only once the spec is approved.
export function specApproved() {
  return current?.status === "approve";
}
function showStatus(review, status) {
  review.status = status;
  dispatchEvent(new Event("spec-status"));
  const pending = status === "pending";
  const [title] = copy[status];
  const message = statusMessage(status);
  const step = document.createElement("span");
  step.className = "step" + (status === "approve" ? " done" : "");
  step.setAttribute("aria-hidden", "true");
  step.textContent = status === "approve" ? "✓" : "1";
  byId("spec-title").replaceChildren(step, title);
  byId("spec-review").dataset.status = status;
  byId("spec-status").textContent = message;
  byId("spec-toggle").hidden = pending;
  if (pending) setEditing(false);
  else {
    byId("spec-actions").hidden = true;
    byId("spec-changes").hidden = true;
  }
  showSpec(pending);
}
byId("spec-toggle").onclick = () =>
  showSpec(byId("spec-draft").hidden);

async function refresh(review) {
  clearTimeout(refreshTimer);
  const sequence = ++review.sequence;
  try {
    const response = await fetch(review.url, { cache: "no-store" });
    if (!response.ok) throw Error();
    const { review: draft } = await response.json();
    if (review !== current || sequence !== review.sequence) return;
    if (!draft) {
      byId("spec-review").hidden = true;
      review.status = "closed";
      return;
    }
    if (draft.revision >= review.revision) {
      if (draft.revision !== review.displayed) {
        byId("spec-version").textContent = "Draft " + draft.revision;
        showList("spec-behaviors", draft.behaviors);
        showList("spec-assumptions", draft.assumptions);
        byId("spec-no-assumptions").hidden = draft.assumptions.length > 0;
        byId("spec-feedback").value = "";
        byId("spec-feedback").setCustomValidity("");
        byId("spec-error").textContent = "";
        setEditing(false);
        review.displayed = draft.revision;
        review.revision = draft.revision;
      }
      if (review.status !== draft.status || byId("spec-review").hidden)
        showStatus(review, draft.status);
      byId("spec-review").hidden = false;
    }
  } catch {
    if (review === current && sequence === review.sequence && !review.displayed) {
      byId("spec-status").textContent = "Loading the spec review. Retrying…";
      byId("spec-review").hidden = false;
    }
  }
  if (review === current && sequence === review.sequence && review.status !== "approve")
    refreshTimer = setTimeout(() => refresh(review), 2000);
}

// A gate event identifies the run and draft. The endpoint holds the current
// decision, including one made in another tab or through the CLI.
export function selectSpecReview(run, revision, over = "") {
  if (over !== runOver) {
    runOver = over;
    if (current?.status && current.status !== "closed")
      byId("spec-status").textContent = statusMessage(current.status);
  }
  if (!current && (!run || !revision)) return;
  if (current?.run === run && revision <= current.revision) return;
  clearTimeout(refreshTimer);
  current = undefined;
  byId("spec-review").hidden = true;
  byId("spec-draft").hidden = true;
  byId("spec-version").textContent = "";
  byId("spec-error").textContent = "";
  disableActions(false);
  if (!run || !revision) return;
  current = { run, revision, sequence: 0, url: "/api/runs/" + encodeURIComponent(run) + "/spec-review" };
  refresh(current);
}

function disableActions(disabled) {
  for (const button of byId("spec-draft").querySelectorAll("button"))
    button.disabled = disabled;
}

async function decide(action, feedback) {
  const review = current;
  if (!review || review.sending || review.status !== "pending") return;
  review.sending = true;
  clearTimeout(refreshTimer);
  review.sequence++;
  disableActions(true);
  byId("spec-error").textContent = "";
  try {
    const response = await fetch(review.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ revision: review.displayed, action, feedback }),
    });
    if (current !== review) return;
    if (!response.ok)
      throw Error(response.status === 409
        ? "This draft has changed. Check the latest review."
        : "Could not save your decision. Try again.");
    showStatus(review, action);
  } catch (error) {
    if (current === review)
      byId("spec-error").textContent = error.message || "Could not save your decision.";
  } finally {
    if (current === review) {
      review.sending = false;
      disableActions(false);
      refresh(review);
    }
  }
}

byId("spec-approve").onclick = () => decide("approve");
byId("spec-revise").onclick = () => {
  setEditing(true);
  byId("spec-feedback").focus();
};
byId("spec-cancel").onclick = () => {
  setEditing(false);
  byId("spec-revise").focus();
};
byId("spec-feedback").oninput = (event) => event.target.setCustomValidity("");
byId("spec-changes").onsubmit = (event) => {
  event.preventDefault();
  const field = byId("spec-feedback");
  if (!field.value.trim()) {
    field.setCustomValidity("Describe what should change.");
    field.reportValidity();
    return;
  }
  decide("revise", field.value.trim());
};
