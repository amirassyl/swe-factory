// Pin buttons for the three dock buttons, after mogura.ai's: twelve slats,
// each with its own random height, rise behind a window that springs open
// from the side the pointer entered and closes toward the side it left. The
// label lifts with them. Ours snaps every lift to whole pixels.
(() => {
  const SLATS = 12;
  const LOW = 2; // px, shortest slat at full lift
  const HIGH = 9; // px, tallest slat at full lift
  const RISE = 6; // px the label lifts
  const KEYS = ["centre", "width", "amp"];
  const still = matchMedia("(prefers-reduced-motion: reduce)");

  // A wandering profile: neighbours stay close, like a hand-set pin row.
  function profile() {
    let h = LOW + Math.random() * (HIGH - LOW) * 0.5;
    return Array.from({ length: SLATS }, () => {
      h = Math.min(HIGH, Math.max(LOW, h + (Math.random() - 0.5) * (HIGH - LOW) * 0.6));
      return h;
    });
  }

  function engine(btn, slats) {
    const s = {
      now: { centre: 0.5, width: 0, amp: 0 },
      speed: { centre: 0, width: 0, amp: 0 },
      goal: { centre: 0.5, width: 0, amp: 0 },
      heights: profile(),
      goalHeights: profile(),
      frame: 0,
      last: 0,
    };
    const paint = () => {
      const { centre, width, amp } = s.now;
      const half = width / 2,
        edge = 0.5 / SLATS;
      slats.forEach((slat, i) => {
        const x = (i + 0.5) / SLATS;
        const cover = Math.min(
          1,
          Math.max(0, (x - (centre - half) + edge) / (edge * 2)),
          Math.max(0, (centre + half - x + edge) / (edge * 2)),
        );
        const lift = Math.round(s.heights[i] * cover * amp);
        slat.style.setProperty("--lift", lift + "px");
        slat.dataset.up = lift > 0 ? "true" : "false";
      });
      const rise = Math.min(1, amp * Math.min(1, width * 3));
      btn.style.setProperty("--rise", rise.toFixed(3));
      btn.style.setProperty("--rise-px", Math.round(rise * RISE) + "px");
    };
    const tick = (t) => {
      const dt = s.last ? Math.min((t - s.last) / 1000, 1 / 30) : 1 / 60;
      s.last = t;
      const damp = 2 * Math.sqrt(90) * 0.92;
      let moving = 0;
      for (const k of KEYS) {
        s.speed[k] += ((s.goal[k] - s.now[k]) * 90 - s.speed[k] * damp) * dt;
        s.now[k] += s.speed[k] * dt;
        moving += Math.abs(s.goal[k] - s.now[k]) + Math.abs(s.speed[k]);
      }
      s.now.amp = Math.max(0, s.now.amp);
      s.now.width = Math.max(0, s.now.width);
      s.heights = s.heights.map((h, i) => h + (s.goalHeights[i] - h) * Math.min(1, dt * 7));
      paint();
      s.frame = moving > 5e-4 ? requestAnimationFrame(tick) : 0;
    };
    return {
      to(goal, from) {
        if (from) {
          s.now = { ...from };
          s.speed = { centre: 0, width: 0, amp: 0 };
        }
        s.goal = { ...goal };
        if (goal.amp > 0) s.goalHeights = profile();
        if (still.matches) {
          s.now = { ...goal };
          s.heights = s.goalHeights;
          paint();
        } else if (!s.frame) {
          s.last = 0;
          s.frame = requestAnimationFrame(tick);
        }
      },
    };
  }

  const side = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    return e.clientX < r.left + r.width / 2 ? 0 : 1;
  };

  function build(btn) {
    if (btn.querySelector(":scope > .px-slats")) return;
    const label = document.createElement("span");
    label.className = "px-label";
    label.append(...btn.childNodes);
    const row = document.createElement("span");
    row.className = "px-slats";
    row.setAttribute("aria-hidden", "true");
    for (let i = 0; i < SLATS; i++) row.append(document.createElement("span"));
    btn.append(row, label);
    btn.classList.add("px-btn");
    btn._pins = engine(btn, [...row.children]);
  }

  function watch(btn) {
    build(btn);
    const pins = () => btn._pins;
    btn.addEventListener("pointerenter", (e) => {
      if (btn.disabled) return;
      pins().to({ centre: 0.5, width: 1, amp: 1 }, { centre: side(e), width: 0, amp: 1 });
    });
    btn.addEventListener("pointerleave", (e) =>
      pins().to({ centre: side(e), width: 0, amp: 1 }),
    );
    btn.addEventListener("focus", () => {
      if (btn.matches(":focus-visible"))
        pins().to({ centre: 0.5, width: 1, amp: 1 }, { centre: 0.5, width: 0, amp: 1 });
    });
    btn.addEventListener("blur", () => pins().to({ centre: 0.5, width: 0, amp: 1 }));
    // app.js rewrites some labels with textContent; rebuild when it does.
    new MutationObserver(() => {
      if (!btn.querySelector(":scope > .px-slats")) build(btn);
    }).observe(btn, { childList: true });
  }

  const seen = new WeakSet();
  function scan() {
    document.querySelectorAll("#new-run, #ask-open, #channel-open").forEach((btn) => {
      if (seen.has(btn)) return;
      seen.add(btn);
      watch(btn);
    });
  }
  function start() {
    scan();
    new MutationObserver(scan).observe(document.body, { childList: true, subtree: true });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
