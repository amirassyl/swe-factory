// Pixel pin buttons: the face is a row of narrow slats that rise under the
// cursor in whole-pixel steps, showing a darker side below. Pressing flattens
// them. Only the three dock buttons get this treatment.
(() => {
  const SLAT = 6; // px per slat, so the wave reads as pixel columns
  const BASE = 2; // every slat lifts this much on hover
  const PEAK = 3; // extra lift for the slat under the cursor
  const still = matchMedia("(prefers-reduced-motion: reduce)");

  function build(btn) {
    if (btn.querySelector(":scope > .px-slats")) return;
    const label = document.createElement("span");
    label.className = "px-label";
    label.append(...btn.childNodes);
    const slats = document.createElement("span");
    slats.className = "px-slats";
    slats.setAttribute("aria-hidden", "true");
    btn.append(slats, label);
    btn.classList.add("px-btn");
    fill(btn);
  }

  function fill(btn) {
    const slats = btn.querySelector(":scope > .px-slats");
    const n = Math.max(4, Math.round(btn.offsetWidth / SLAT));
    if (slats.childElementCount === n) return;
    slats.replaceChildren(
      ...Array.from({ length: n }, () => document.createElement("span")),
    );
  }

  function lift(btn, x) {
    const slats = btn.querySelector(":scope > .px-slats");
    if (!slats) return;
    const rect = btn.getBoundingClientRect();
    const list = slats.children;
    for (let i = 0; i < list.length; i++) {
      let up = 0;
      if (x !== null && !btn.disabled) {
        const centre = rect.left + ((i + 0.5) * rect.width) / list.length;
        const near = Math.max(0, 1 - Math.abs(centre - x) / (rect.width * 0.6));
        up = still.matches ? BASE : BASE + Math.round(PEAK * near * near);
      }
      list[i].style.setProperty("--lift", up + "px");
    }
    btn.style.setProperty("--rise", x !== null && !btn.disabled ? 1 : 0);
  }

  function watch(btn) {
    build(btn);
    btn.addEventListener("pointerenter", (e) => {
      fill(btn);
      lift(btn, e.clientX);
    });
    btn.addEventListener("pointermove", (e) => lift(btn, e.clientX));
    btn.addEventListener("pointerleave", () => lift(btn, null));
    btn.addEventListener("focus", () => {
      if (btn.matches(":focus-visible")) {
        const r = btn.getBoundingClientRect();
        lift(btn, r.left + r.width / 2);
      }
    });
    btn.addEventListener("blur", () => lift(btn, null));
    // app.js rewrites some labels with textContent; rebuild when it does.
    new MutationObserver(() => {
      if (!btn.querySelector(":scope > .px-slats")) build(btn);
    }).observe(btn, { childList: true });
  }

  const seen = new WeakSet();
  function scan(root = document) {
    root.querySelectorAll("#new-run, #ask-open, #channel-open").forEach((btn) => {
      if (seen.has(btn)) return;
      seen.add(btn);
      watch(btn);
    });
  }
  function start() {
    scan();
    new MutationObserver(() => scan()).observe(document.body, {
      childList: true,
      subtree: true,
    });
  }
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", start);
  else start();
})();
