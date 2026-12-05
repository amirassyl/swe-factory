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
  'A test suite is a JSON array of {criterion:"AC-1",title:"...",steps:[...]}. Steps: {action:"click"|"visible",selector}, {action:"fill"|"text",selector,value:string}, {action:"press",selector,key}, {action:"count",selector,value:number} or {action:"reload"}. For a unit assertion on a pure function, use {action:"unit",module:"logic.js",export:"functionName",args:[...],expected:JSON_value}. Each test begins at / in a clean browser and needs an assertion. Use CSS selectors or Playwright text/role selectors.';
export const instructions: Record<string, string> = {
  spec: "Write SPEC.md with user stories and unambiguous acceptance criteria. Write criteria.json as [{id:'AC-1',title:'...'}, ...] in valid JSON. Cover the requested web app. Hand off to Architect, QA and Designer.",
  architecture:
    "Write DESIGN.md and use board_create to delegate 2–6 non-overlapping implementation tasks to engineers. The generated app is a Cloudflare Worker with static assets. If backend features are required, assign src/worker.js to one engineer. It must be a standalone ES module exporting default {fetch(request,env)} for /api/* routes. It has env.DATA KV; no package imports, host access or external services. Use relative api/ URLs. Use dependency-free browser HTML, CSS, JS modules and localStorage. Each task needs owned implementation files and a unique tests/*.json suite. Assign public/index.html. Define DOM, module and storage contracts so parallel work fits together. Specify selectors accessible to QA.",
  design:
    "Write UI.md describing the layout, typography, accessibility, mobile layout and empty/error states for this specific product.",
  holdout:
    "Read SPEC.md, criteria.json and DESIGN.md. Write holdout.json with independent, behavior-focused scenarios covering every criterion. Keep the scenarios private. " +
    testFormat,
  feature:
    "Implement the assigned feature, reading SPEC.md, DESIGN.md and UI.md first. Write every declared file, including unit assertions for exported logic and browser checks for UI. Paths in HTML should work at a relative base. " +
    testFormat,
  bug:
    "Repair the reported behavior in the declared files. Preserve earlier behavior and add a regression assertion to an owned test suite where appropriate. " +
    testFormat,
  qa: "Review the test results supplied by the factory and report their outcome. Failing acceptance scenarios automatically generate repair tasks.",
  ux: "Inspect the rendered screenshot with view_app and read UI.md. Check usability. Use board_create for concrete issues with evidence and minimal existing affected paths. If clean, say why.",
  review:
    "Read the implementation and original spec. Review correctness and security defensively. File only findings with concrete evidence and minimal existing affected paths via board_create.",
  ship: "Check board status and describe the release. The engine performs the final independent checks, publishing only when enabled.",
};
