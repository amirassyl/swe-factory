import type { Actor } from "./board.js";

export const team: Actor[] = [
  { name: "pm", role: "PM" },
  { name: "architect", role: "Architect" },
  { name: "designer", role: "Designer" },
  { name: "eng-1", role: "Engineer" },
  { name: "eng-2", role: "Engineer" },
  { name: "qa", role: "QA" },
  { name: "reviewer", role: "Reviewer" },
  { name: "release", role: "Release" },
];
export const testFormat =
  'A test suite is a JSON array of {criterion:"AC-1",title:"...",steps:[...]}. Steps: {action:"click"|"visible",selector}, {action:"fill"|"text",selector,value:string}, {action:"press",selector,key}, {action:"count",selector,value:number} or {action:"reload"}. Set scenario-level "entry":"offlineFile" to launch the real public/index.html from disk with networking offline from before startup. Combine click, text, reload and text steps to verify offline operation and reset. Use {action:"noStorageWrites"} after interactions to check for local/session storage mutations, cookie writes, IndexedDB record writes and Cache writes since startup, even if data was removed. Use {action:"noNetwork"} to assert zero HTTP(S) or WebSocket attempts from startup through the current step, excluding the initial document. After an interaction use {action:"sameDocument"} to assert the original main document is still loaded, including detection of same-URL reloads. For a unit assertion on a pure function, use {action:"unit",module:"logic.js",export:"functionName",args:[...],expected:JSON_value}. A text assertion on an input or textarea checks its exact current value. On other elements it checks contained text. Each test begins at / in a clean browser and needs an assertion. Use CSS selectors or Playwright text/role selectors. To check that an element contains some words, use selector:has-text("words") or a text step: :text() and :text-matches() match only the innermost element holding the text, not a container around it.';
export const instructions: Record<string, string> = {
  spec: "Write a short SPEC.md with user stories, observable acceptance criteria and assumptions. Write criteria.json as [{id:'AC-1',title:'...',outcomes:['...']}, ...] in valid JSON. For user approval, list each independently testable behavior as a separate plain-language outcome. Give confirmed and canceled actions, happy paths and promised failure cases separate outcomes where relevant. Preserve every requested behavior. Use up to 20 criteria and 40 outcomes in total. In assumptions.json list only choices you inferred where a different choice changes the product for the user, as a JSON array of strings, or [] if none. Keep all three artifacts consistent. When revision feedback is provided, update the previous draft accordingly and preserve the other decisions.",
  architecture:
    "Read the approved SPEC.md, criteria.json and assumptions.json. Honor the approved behaviors and assumptions when defining interfaces. Write DESIGN.md and use board_create to delegate 2–6 non-overlapping implementation tasks to engineers. The generated app is a Cloudflare Worker with static assets. If backend features are required, assign src/worker.js to one engineer. It must be a standalone ES module exporting default {fetch(request,env)} for /api/* routes. It has env.DATA KV; no package imports, host access or external services. Use relative api/ URLs. Use dependency-free browser HTML, CSS, JS modules and localStorage. Each task needs owned implementation files and a unique tests/*.json suite. Assign public/index.html. Create producer features first. If another feature needs their merged files, pass the returned task IDs in dependsOn when creating the consumer. Leave independent features parallel. Define DOM, module and storage contracts so parallel work fits together. Specify selectors accessible to QA.",
  design:
    "Write UI.md describing the layout, typography, accessibility, mobile layout and empty/error states for this specific product.",
  holdout:
    "Read SPEC.md, criteria.json and DESIGN.md. Write holdout.json with independent, behavior-focused scenarios covering every approved outcome. For each scenario, add an outcome field copying one exact outcome from its criterion. Exercise the specific branch and end with an assertion of its actual result. Confirm and cancel require different journeys. Supply distinct executable evidence for distinct outcomes. Keep the scenarios private. " +
    testFormat,
  feature:
    "Implement the assigned feature, reading SPEC.md, DESIGN.md and UI.md first. Write every declared file, including unit assertions for exported logic and browser checks for UI. Paths in HTML should work at a relative base. " +
    testFormat,
  bug:
    "Repair the reported behavior in the declared files. For a UX ticket, use read_ux_evidence to inspect the original interaction and screenshot. Preserve earlier behavior and add a regression assertion to an owned test suite where appropriate. " +
    testFormat,
  triage:
    "Read the approved spec and public implementation to diagnose the reported QA failure. Use board_create to create scoped repairs, one ticket per affected feature. Explain the observable symptom and code evidence in each title. Assign only existing implementation paths directly implicated. Preserve existing test assertions and keep private scenario details out of the ticket and channel.",
  qa: "Review the test results supplied by the factory and report their outcome. Failing acceptance scenarios automatically generate repair tasks.",
  ux: "Read UI.md and SPEC.md. Use open_app and app_action to perform the primary user journey from start to outcome on desktop and mobile. Inspect the screenshot and accessible controls after each action. Check responsive layout, labels, focus and feedback in the states you visit. Use record_journey on each viewport to describe what you did and what you actually observed. Replay each outstanding repaired UX ticket with replay_fix. Inspect the resulting state against the original finding before calling verify_fix with concrete observations. If a selector changed, use retry_replay and repeat the same journey manually before verifying. If the issue persists, file a follow-up while its replay is active. File each concrete defect with board_create from the state exhibiting it, including expected versus observed behavior and the affected existing files. Its screenshot and actions are attached automatically. Once you file a finding you may hand it to engineering immediately; the factory schedules another UX review.",
  review:
    "Use read_file to read SPEC.md, criteria.json and every generated implementation file on the current merged revision, including UI assets, scripts and any Worker. Use the optional related array to read associated files together. Check correctness against the approved behaviors and inspect security-sensitive code. Repeat this inspection on each re-review. File only findings with concrete evidence and minimal existing affected paths via board_create.",
  ship: "Check board status and describe the release. The engine performs the final independent checks, publishing only when enabled.",
};
