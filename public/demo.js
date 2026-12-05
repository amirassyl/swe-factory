// Local event fixture. No run, API calls or public deployment are created.
const fixture = [];
const roles = {
  pm: "pm",
  architect: "architect",
  designer: "designer",
  "eng-1": "engineer",
  "eng-2": "engineer",
  qa: "qa",
  reviewer: "reviewer",
  release: "release",
};
function emit(agent, type, data) {
  fixture.push({
    run: "demo-001",
    agent,
    role: roles[agent],
    type,
    data,
    ts: new Date(Date.UTC(2026, 11, 5, 8, 0, fixture.length * 7)).toISOString(),
  });
}
const tasks = {};
function task(id, title, owner, status = "todo", kind = "feature") {
  tasks[id] = { id, title, role: roles[owner], owner, status, kind };
  emit(owner, "task", { ...tasks[id] });
}
function update(id, status) {
  tasks[id].status = status;
  emit(tasks[id].owner, "task", { ...tasks[id] });
}
const msg = (agent, text) => emit(agent, "msg", { text });
emit("pm", "msg", {
  idea: "Build a shared field notebook",
  provider: "codex",
  text: "Opening the field notebook brief.",
});
task("spec", "Define notebook criteria", "pm", "claimed");
msg("pm", "@architect SPEC.md is ready for layout.");
update("spec", "done");
task("design", "Design the notebook layout", "architect", "claimed");
task("tokens", "Choose type and spacing", "designer", "claimed");
msg("designer", "Writing the empty and editing states in UI.md.");
update("design", "done");
update("tokens", "done");
task("editor", "Build the note editor", "eng-1", "claimed");
task("store", "Persist notebook entries", "eng-2", "claimed");
task("quality", "Verify acceptance criteria", "qa");
task("review", "Review the merged notebook", "reviewer");
task("ship", "Ship the notebook", "release");
msg("architect", "@eng-1 Editor and storage interfaces are in DESIGN.md.");
msg("eng-1", "The editing flow is ready for tests.");
msg("eng-2", "Checking local persistence after reload.");
emit("eng-2", "tool", { name: "write_file", detail: "src/storage.js" });
emit("eng-1", "tool", { name: "write_file", detail: "public/editor.js" });
emit("eng-1", "cost", { provider: "codex", usd: null, tokens: 2840 });
emit("eng-2", "cost", { provider: "codex", usd: null, tokens: 2310 });
export const demoStart = fixture.length;
update("editor", "done");
update("store", "done");
update("quality", "claimed");
emit("qa", "gate", { name: "holdout", passed: 2, total: 3 });
task("fix", "Keep edits after reload", "eng-2", "claimed", "bug");
msg(
  "qa",
  "@eng-2 Changes disappear after a reload. See the persistence criterion.",
);
update("fix", "done");
emit("qa", "gate", { name: "holdout", passed: 3, total: 3 });
emit("eng-1", "gate", { name: "unit tests", passed: 4, total: 4 });
update("quality", "done");
update("review", "claimed");
msg(
  "reviewer",
  "Reviewed the merge. All three criteria have passing evidence.",
);
update("review", "done");
update("ship", "claimed");
emit("release", "ship", {
  url: "./demo-preview.html",
  criteria: [
    { criterion: "Create a note", test: "editor.create", status: "passed" },
    { criterion: "Edit a note", test: "editor.edit", status: "passed" },
    { criterion: "Reload a note", test: "storage.reload", status: "passed" },
  ],
});
update("ship", "done");
export const demoEvents = fixture;
