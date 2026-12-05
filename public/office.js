// Pixel-space projection. Floor coordinates are shared by the furniture, depth
// ordering and navigation grid so a delivery ends beside the actual workstation.
//
// The scene is drawn at device resolution: one scene unit is S device pixels
// (an integer), so blocks stay crisp pixel art while letters and labels can be
// set in real type inside the same depth-sorted pass. The floor and walls run
// far past the room so the camera always sits inside the office.
(() => {
  const roomU = 22,
    roomV = 17,
    EXT = 70;
  const ink = "#0c0c10";
  const PAPER = "#ece7dc",
    PAPER_SHADE = "#b1aa9f",
    PAPER_LIGHT = "#fffaf0";
  const SANS =
    'Helvetica, Arial, "Hiragino Kaku Gothic Pro", "Yu Gothic", Meiryo, sans-serif';
  // Reserved screen space (CSS px) for the floating masthead and dock.
  const SAFE_TOP = 56,
    SAFE_BOTTOM = 120;
  const stations = [
    ["Architect", 4.4, 4.0, "#2a2230", "#e7ae87", "#7c74a8"],
    ["Manager", 10.1, 2.6, "#3b2a30", "#b67e5e", "#b39a6e"],
    ["Engineer", 4.0, 9.6, "#1c1a22", "#f4bf95", "#5f8f99"],
    ["Designer", 10.0, 11.3, "#5a2c44", "#efb991", "#a8728a"],
    ["Distributor", 15.0, 14.9, "#3e2c26", "#a57558", "#6f977c"],
    ["Inspector", 15.4, 4.4, "#262230", "#e9ae84", "#6f89ad"],
    ["Auditor", 19.2, 9.0, "#c9c3c9", "#c48c71", "#9a82ad"],
  ].map(([name, u, v, hair, skin, accent], i) => ({
    name,
    u,
    v,
    hair,
    skin,
    accent,
    i,
    seat: [u + 0.88, v - 1.75],
  }));
  // Both engineers share one desk in the office.
  const aliases = { "engineer 1": "engineer", "engineer 2": "engineer" };
  const station = (role) => {
    const key = String(role).trim().toLowerCase();
    const name = aliases[key] || key;
    return stations.find((s) => s.name.toLowerCase() === name);
  };
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let canvas,
    ctx,
    backdrop,
    observer,
    frame = 0,
    lastPaint = 0,
    active = new Set(),
    deliveries = [],
    current;
  let W = 640,
    H = 336,
    S = 1,
    dpr = 1,
    ox = 281,
    oy = 80;
  const bubbles = new Map(),
    hits = new Map();
  let tags;
  const P = (u, v, z = 0) => [
    Math.round(ox + 16 * (u - v)),
    Math.round(oy + 6.1 * (u + v) - z),
  ];
  const css = (px) => (px * dpr) / S; // CSS pixels to scene units
  function rect(x, y, w, h, c) {
    ctx.fillStyle = c;
    ctx.fillRect(Math.round(x), Math.round(y), w, h);
  }
  function line(a, b, c) {
    let [x, y] = a.map(Math.round);
    const [tx, ty] = b.map(Math.round);
    const dx = Math.abs(tx - x),
      dy = -Math.abs(ty - y),
      sx = x < tx ? 1 : -1,
      sy = y < ty ? 1 : -1;
    let err = dx + dy;
    ctx.fillStyle = c;
    while (true) {
      ctx.fillRect(x, y, 1, 1);
      if (x === tx && y === ty) break;
      const e = 2 * err;
      if (e >= dy) {
        err += dy;
        x += sx;
      }
      if (e <= dx) {
        err += dx;
        y += sy;
      }
    }
  }
  function poly(points, c) {
    const ys = points.map((p) => p[1]);
    ctx.fillStyle = c;
    const top = Math.max(Math.min(...ys), -2),
      bottom = Math.min(Math.max(...ys), Math.ceil(H) + 2);
    for (let y = top; y < bottom; y++) {
      const xs = [];
      for (let i = 0; i < points.length; i++) {
        const a = points[i],
          b = points[(i + 1) % points.length],
          scan = y + 0.5;
        if ((a[1] <= scan && b[1] > scan) || (b[1] <= scan && a[1] > scan))
          xs.push(a[0] + ((scan - a[1]) * (b[0] - a[0])) / (b[1] - a[1]));
      }
      if (xs.length > 1) {
        const x = Math.max(-2, Math.ceil(Math.min(...xs)));
        const r = Math.min(Math.ceil(W) + 2, Math.ceil(Math.max(...xs)));
        if (r > x) ctx.fillRect(x, y, r - x, 1);
      }
    }
  }
  function plane(u, v, w, d, z, c) {
    poly([P(u, v, z), P(u + w, v, z), P(u + w, v + d, z), P(u, v + d, z)], c);
  }
  function box(u, v, w, d, b, h, top, left, right) {
    plane(u, v, w, d, b + h, top);
    poly(
      [
        P(u, v + d, b + h),
        P(u + w, v + d, b + h),
        P(u + w, v + d, b),
        P(u, v + d, b),
      ],
      left,
    );
    poly(
      [
        P(u + w, v, b + h),
        P(u + w, v + d, b + h),
        P(u + w, v + d, b),
        P(u + w, v, b),
      ],
      right,
    );
  }
  const wp = (side, a, z) => (side === "l" ? P(0, a, z) : P(a, 0, z));
  function wall(side, start, end, bottom, top, c) {
    poly(
      [
        wp(side, start, top),
        wp(side, end, top),
        wp(side, end, bottom),
        wp(side, start, bottom),
      ],
      c,
    );
  }
  function noise(n) {
    const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
    return s - Math.floor(s);
  }
  function visible(points) {
    return !(
      points.every((p) => p[0] < -4) ||
      points.every((p) => p[0] > W + 4) ||
      points.every((p) => p[1] < -4) ||
      points.every((p) => p[1] > H + 4)
    );
  }
  function roundBox(x, y, w, h, r) {
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, w, h, r);
    else ctx.rect(x, y, w, h);
  }

  // A floor-to-ceiling glass bay looking out on night Tokyo.
  function glassBay(side, start, end, seed) {
    const top = 90,
      base = 6;
    wall(side, start - 0.16, end + 0.16, 3, top + 2, "#2c2d36");
    const sky = [
      "#060918",
      "#0a0f2c",
      "#11153e",
      "#1b1850",
      "#2c1d5a",
      "#43245f",
      "#5f2b66",
      "#7d356b",
    ];
    sky.forEach((c, i) =>
      wall(side, start, end, top - (i + 1) * 8, top - i * 8, c),
    );
    wall(side, start, end, base, top - 64, "#8a3d6c");
    for (let n = 0; n < (end - start) * 6; n++) {
      const a = start + noise(seed + n) * (end - start - 0.1);
      const z = 60 + noise(seed + n * 3.3) * 28;
      wall(side, a, a + 0.06, z, z + 1, "#c9c6ff");
    }
    // Distant skyline.
    for (let p = start; p < end - 0.05; p += 0.3) {
      const h = 22 + noise(p * 5 + seed) * 22;
      wall(side, p, Math.min(p + 0.3, end), base, h, "#1a1c3c");
      for (let z = base + 3; z < h - 2; z += 3)
        if (noise(p * 31 + z + seed) > 0.8)
          wall(side, p + 0.1, p + 0.17, z, z + 1, "#7276b4");
    }
    // Teamlab-style floating light petals over the city.
    for (let n = 0; n < (end - start) * 2.2; n++) {
      const a = start + 0.2 + noise(seed * 3 + n) * (end - start - 0.4);
      const z = 34 + noise(seed + n * 7.7) * 40;
      const c = ["#ff6fae", "#5ce1e6", "#d39bff", "#ffc46b"][n % 4];
      wall(side, a - 0.12, a + 0.16, z - 2, z + 3, c + "22");
      wall(side, a, a + 0.06, z, z + 1, c);
    }
    // Near towers with lit windows.
    let p = start;
    let n = 0;
    while (p < end - 0.1) {
      const w = Math.min(0.45 + noise(seed + n * 9.1) * 0.55, end - p);
      const tall = noise(seed + n * 4.3) > 0.72;
      const h = tall ? 54 + noise(n + seed) * 22 : 16 + noise(n * 2 + seed) * 26;
      wall(side, p, p + w, base, h, "#0e1130");
      wall(side, p, p + 0.05, base, h, "#22285a");
      for (let z = base + 2; z < h - 2; z += 2.6)
        for (let k = 0; k < 2; k++) {
          const a = p + 0.1 + k * (w / 2.2);
          const lit = noise(seed + n * 13 + z * 3 + k) > 0.52;
          const c = lit
            ? ["#ffd28a", "#7ee8ff", "#ffb0d4", "#fff1d6"][
                Math.floor(noise(z + n + k) * 4)
              ]
            : "#191d46";
          wall(side, a, Math.min(a + 0.09, p + w - 0.05), z, z + 1, c);
        }
      if (tall) wall(side, p + w / 2 - 0.04, p + w / 2 + 0.04, h, h + 2, "#ff4d6d");
      p += w + 0.04;
      n++;
    }
    // A lattice radio tower on the skyline.
    if (side === "r") {
      const c = start + (end - start) * 0.62;
      for (let z = base; z < 82; z++) {
        const w = 0.5 * (1 - (z - base) / 76) + 0.04;
        const col = Math.floor(z / 7) % 2 ? "#ff5a3c" : "#f2e9e4";
        wall(side, c - w, c - w + 0.06, z, z + 1, col);
        wall(side, c + w - 0.06, c + w, z, z + 1, col);
        if (z % 9 === 0) wall(side, c - w, c + w, z, z + 1, col);
      }
      wall(side, c - 0.32, c + 0.32, 40, 44, "#ffc46b");
      wall(side, c - 0.02, c + 0.02, 82, 92, "#f2e9e4");
      wall(side, c - 0.04, c + 0.04, 91, 92, "#ff4d6d");
    }
    // Glass reflections, mullions and sill.
    for (const a of [start + 0.6, start + (end - start) * 0.55]) {
      poly(
        [
          wp(side, a, top),
          wp(side, a + 0.5, top),
          wp(side, a + 1.4, base),
          wp(side, a + 0.9, base),
        ],
        "rgba(255,255,255,0.045)",
      );
    }
    for (let k = start + 1.7; k < end - 0.3; k += 1.7) {
      wall(side, k, k + 0.09, base, top, "#2c2d36");
      wall(side, k + 0.09, k + 0.12, base, top, "#4a4b58");
    }
    wall(side, start - 0.2, end + 0.2, 3, base, "#3a3b45");
    wall(side, start, end, base, base + 0.7, "rgba(255,255,255,0.14)");
  }
  function floorAndWalls() {
    rect(0, 0, Math.ceil(W) + 1, Math.ceil(H) + 1, "#0a0a0d");
    const FU = roomU + EXT,
      FV = roomV + EXT;
    plane(0, 0, FU, FV, 0, "#2a2730");
    const timber = [
      "#2c2932",
      "#302c36",
      "#29262f",
      "#2e2b34",
      "#332f39",
      "#2b2831",
    ];
    for (let row = 0; row < FV * 2; row++) {
      let u = 0,
        n = 0;
      while (u < FU) {
        const w = Math.min(
          n === 0 ? 1 + ((row * 1.7) % 3.5) : 3.9 + noise(row * 31 + n) * 1.7,
          FU - u,
        );
        const v = row * 0.5;
        if (visible([P(u, v), P(u + w, v), P(u + w, v + 0.5), P(u, v + 0.5)])) {
          plane(u, v, w, 0.5, 0, timber[(row * 3 + n * 5) % timber.length]);
          line(P(u, v), P(u + w, v), "#221f27");
          line(P(u, v), P(u, v + 0.5), "#1f1d24");
          if (w > 1.2 && (row + n) % 3 === 0)
            line(
              P(u + 0.32, v + 0.2),
              P(u + Math.min(w - 0.2, 1.3), v + 0.2),
              "#39353f",
            );
        }
        u += w;
        n++;
      }
    }
    // City light spilling in through the glass.
    plane(1.2, 0, 10.2, 3.2, 0, "rgba(255,111,174,0.05)");
    plane(1.2, 0, 10.2, 1.4, 0, "rgba(255,111,174,0.05)");
    plane(0, 1.4, 3.2, 7, 0, "rgba(92,225,230,0.05)");
    plane(0, 1.4, 1.4, 7, 0, "rgba(92,225,230,0.05)");
    for (const [s, len] of [
      ["l", FV],
      ["r", FU],
    ]) {
      wall(s, 0, len, 0, 420, s === "l" ? "#15161b" : "#1a1b21");
      wall(s, 0, len, 0, 3, "#24242c");
      wall(s, 0, len, 3, 4, "#34343e");
      for (let a = 2; a < len; a += 2) wall(s, a, a + 0.05, 4, 96, "#1f2027");
      wall(s, 0, len, 96, 100, "#24242c");
      wall(s, 0, len, 100, 101, "#f4f1ea");
      wall(s, 0, len, 101, 106, "rgba(244,241,234,0.08)");
      wall(s, 0, len, 106, 420, "#0f1014");
    }
    glassBay("r", 1.2, 11.4, 91);
    glassBay("l", 1.4, 8.4, 8);
    // Planning board with sticky notes.
    wall("r", 12.4, 15.9, 20, 56, ink);
    wall("r", 12.5, 15.8, 22, 54, "#e6e0d4");
    wall("r", 12.75, 14.2, 47, 49, "#8a8378");
    for (let i = 0; i < 9; i++) {
      const a = 12.8 + (i % 3) * 0.95,
        h = 38 - Math.floor(i / 3) * 7;
      wall(
        "r",
        a,
        a + 0.55,
        h,
        h + 5,
        ["#a8728a", "#b39a6e", "#5f8f99"][(i + Math.floor(i / 3)) % 3],
      );
    }
    // Fluted wall with a glowing flower piece.
    for (let a = 16.6; a < 22.5; a += 0.3) {
      wall("r", a, a + 0.15, 4, 96, "#202128");
      wall("r", a + 0.15, a + 0.2, 4, 96, "#2a2b33");
    }
    wall("r", 18.1, 20.9, 28, 60, ink);
    wall("r", 18.2, 20.8, 30, 58, "#120d22");
    for (let i = 0; i < 40; i++) {
      const a = 18.35 + noise(i + 7) * 2.3,
        z = 32 + noise(i * 3 + 1) * 24;
      const c = ["#a8728a", "#9a82ad", "#5f8f99", "#c9a9b6"][i % 4];
      wall("r", a - 0.08, a + 0.12, z - 1, z + 2, c + "30");
      wall("r", a, a + 0.06, z, z + 1, c);
    }
  }
  function plant(u, v, scale = 1) {
    const [x, y] = P(u, v),
      s = scale;
    const r = (a, b, w, h, c) =>
      rect(x + a * s, y + b * s, Math.ceil(w * s), Math.ceil(h * s), c);
    plane(u - 0.38, v - 0.32, 0.95, 0.8, 0, "#1d1b22");
    r(-4, -9, 9, 8, "#2d2a33");
    r(-3, -8, 5, 7, "#46404d");
    r(-5, -11, 11, 3, "#5c5566");
    r(-1, -27, 2, 16, "#3a3a2e");
    [
      [-8, -22, 7, 4],
      [-6, -27, 5, 5],
      [-3, -31, 5, 8],
      [1, -25, 8, 4],
      [3, -29, 5, 5],
      [-8, -17, 9, 3],
      [1, -20, 6, 4],
    ].forEach(([a, b, w, h], i) => {
      r(a, b, w, h, ["#25483f", "#2f5f50", "#3f7a63"][i % 3]);
      r(a + 1, b, w - 2, 1, "#79c99a");
    });
  }
  function cabinet(u, v) {
    box(u, v, 3.2, 0.85, 0, 13, "#2e2d36", "#1d1c23", "#18171d");
    for (let i = 0; i < 3; i++)
      box(
        u + 0.13 + i * 1.02,
        v + 0.8,
        0.87,
        0.1,
        2,
        9,
        "#2c2b34",
        "#26252d",
        "#1a1920",
      );
    for (let i = 0; i < 8; i++)
      box(
        u + 0.3 + i * 0.2,
        v + 0.22,
        0.16,
        0.38,
        13,
        5 + (i % 3),
        ["#e9e4da", "#5f8f99", "#a8728a"][i % 3],
        "#4a4652",
        "#2a2830",
      );
    plant(u + 2.55, v + 0.37, 0.63);
  }
  function desk(s) {
    const u = s.u - 1.7,
      v = s.v - 0.82;
    plane(u - 0.05, v + 0.08, 3.7, 1.92, 0, "#1a181f");
    box(u + 0.1, v + 0.15, 0.97, 1.56, 0, 16, "#cfc5b6", "#3d3943", "#47424d");
    box(u + 2.86, v + 0.16, 0.33, 1.46, 0, 16, "#cfc5b6", "#3a3640", "#47424d");
    for (let k = 0; k < 2; k++) {
      const h = 1 + k * 7;
      poly(
        [
          P(u + 0.15, v + 1.72, h + 6),
          P(u + 1.0, v + 1.72, h + 6),
          P(u + 1.0, v + 1.72, h),
          P(u + 0.15, v + 1.72, h),
        ],
        "#4a4552",
      );
      line(
        P(u + 0.18, v + 1.72, h + 6),
        P(u + 0.96, v + 1.72, h + 6),
        "#6b6573",
      );
      line(
        P(u + 0.4, v + 1.73, h + 4),
        P(u + 0.73, v + 1.73, h + 4),
        "#9a93a0",
      );
    }
    ctx.save();
    ctx.translate(0, -4);
    box(u, v, 3.45, 1.76, 12, 3, "#ddd3c4", "#8d8378", "#736a61");
    line(P(u, v + 1.76, 15), P(u + 3.45, v + 1.76, 15), "#fff4e2");
    plane(u + 0.55, v + 0.32, 2.22, 1.13, 15, "#24343a");
    box(u + 1.5, v + 0.8, 0.52, 0.36, 15, 1, "#3a3b44", "#2a2b33", "#22232a");
    box(u + 1.72, v + 0.9, 0.16, 0.15, 16, 3, "#3a3b44", "#2a2b33", "#22232a");
    box(u + 0.88, v + 0.92, 1.82, 0.2, 19, 14, "#2f3038", "#24252c", "#1c1d23");
    const screen = (a, b, h1, h2, color) =>
      poly(
        [
          P(u + a, v + 1.13, h1),
          P(u + b, v + 1.13, h1),
          P(u + b, v + 1.13, h2),
          P(u + a, v + 1.13, h2),
        ],
        color,
      );
    const on = active.has(s.name);
    screen(0.99, 2.56, 21, 32, on ? s.accent : "#1e3442");
    const stroke = on ? "rgba(12,12,16,0.5)" : "#3f6577",
      stroke2 = on ? "rgba(12,12,16,0.32)" : "#5f8496";
    screen(1.05, 2.5, 30, 31, stroke);
    screen(1.1, 1.52, 27, 28, stroke2);
    screen(1.6, 2.15, 27, 28, stroke);
    if (s.i % 2 === 0) {
      screen(1.13, 1.54, 23, 25, stroke2);
      screen(1.67, 2.33, 24, 25, stroke);
    } else screen(1.2, 1.91, 24, 25, stroke2);
    plane(u + 1.0, v + 0.1, 1.3, 0.35, 15.5, "#e0d8cc");
    for (let k = 0; k < 6; k++)
      line(
        P(u + 1.1 + k * 0.18, v + 0.15, 16),
        P(u + 1.1 + k * 0.18, v + 0.31, 16),
        "#8a8378",
      );
    if (s.i % 3 === 0)
      box(u + 0.25, v + 0.56, 0.3, 0.3, 15, 4, "#f4f1ea", "#c9c2b6", "#9a9388");
    else if (s.i % 3 === 1)
      box(u + 0.16, v + 0.36, 0.5, 0.66, 15, 1, s.accent, "#5a5560", "#45404b");
    else
      box(u + 2.94, v + 0.65, 0.22, 0.24, 15, 4, "#3f7a63", "#2f5f50", "#25483f");
    ctx.restore();
  }
  function chair(s) {
    const [x, y] = P(...s.seat);
    line([x - 9, y], [x + 9, y - 3], "#1d1c22");
    line([x - 6, y - 4], [x + 6, y + 1], "#1d1c22");
    for (const [dx, dy] of [
      [-9, 0],
      [8, -3],
      [5, 1],
    ])
      rect(x + dx, y + dy, 3, 2, "#18171c");
    rect(x - 1, y - 10, 3, 9, "#3a3842");
    rect(x - 8, y - 12, 15, 5, "#25242b");
    rect(x - 7, y - 13, 14, 2, "#3e3c46");
    rect(x + 4, y - 26, 10, 17, "#201f26");
    rect(x + 5, y - 27, 9, 16, "#2b2a33");
    rect(x + 6, y - 26, 7, 13, "#3a3843");
    for (let k = 0; k < 3; k++)
      for (let j = 0; j < 2; j++)
        rect(x + 7 + j * 3, y - 24 + k * 3, 2, 2, "#2b2a33");
    rect(x - 8, y - 16, 5, 2, "#2b2a33");
    rect(x + 2, y - 14, 7, 2, "#2b2a33");
  }
  function worker(s, point, t, walking, folder) {
    const seated = !walking,
      step = walking && Math.floor(t / 145) % 2 === 1;
    const on = active.has(s.name) && !reduced.matches;
    if (walking)
      plane(
        point[0] - 0.3,
        point[1] - 0.34,
        0.8,
        0.8,
        0,
        "rgba(0,0,0,0.35)",
      );
    // Figures are drawn larger than the furniture so their type reads; the
    // scale keeps each block a whole number of device pixels.
    const [fx, fy] = P(...point);
    const K = Math.max(1, Math.round(1.4 * S)) / S;
    ctx.save();
    ctx.translate(fx, fy);
    ctx.scale(K, K);
    let x = 0,
      y = 0;
    const r = (a, b, w, h, c) => rect(x + a, y + b, w, h, c);
    if (step) y--;
    // Legs dissolve into letters; shoes stay solid.
    const legs = seated ? -4 : 0;
    r(-6, -8 + legs, 5, 7, "#1d1c24");
    r(1, -8 + legs, 5, 7, "#1d1c24");
    r(-6, -8 + legs, 1, 6, "#2e2c38");
    r(-7, -2 + legs + (step ? 1 : 0), 6, 2, ink);
    r(1, -2 + legs - (step ? 1 : 0), 6, 2, ink);
    const lift = seated ? 2 : 0;
    y += lift;
    // Dithered paper torso.
    r(-6, -21, 13, 12, ink);
    r(-7, -19, 14, 8, PAPER);
    r(-5, -20, 10, 11, PAPER);
    for (let j = -19; j < -9; j++)
      for (let i = 1; i < 6; i++) if ((i + j) & 1) r(i, j, 1, 1, PAPER_SHADE);
    r(-5, -19, 1, 8, PAPER_LIGHT);
    r(-3, -21, 5, 2, PAPER_LIGHT);
    // Head.
    r(-7, -30, 13, 9, ink);
    r(-6, -31, 11, 11, s.skin);
    r(-7, -28, 2, 5, s.skin);
    r(-6, -33, 12, 4, s.hair);
    r(-7, -31, 14, 4, s.hair);
    r(3, -29, 4, 7, s.hair);
    r(-5, -27, 4, 1, s.hair);
    r(-5, -25, 2, 2, ink);
    r(0, -25, 2, 2, ink);
    r(-1, -23, 2, 2, "#c1886c");
    r(-5, -21, 4, 1, "#94685d");
    switch (s.name) {
      case "Architect":
      case "Inspector":
        r(-7, -26, 11, 1, ink);
        r(-6, -26, 4, 3, "#2e3444");
        r(-5, -25, 2, 1, "#b7c7c4");
        break;
      case "Manager":
        r(-1, -19, 2, 8, s.accent);
        break;
      case "Engineer":
        r(-7, -34, 14, 2, "#2a2b33");
        r(-9, -29, 3, 5, "#4f7480");
        r(6, -29, 3, 5, "#4f7480");
        break;
      case "Designer":
        r(3, -36, 5, 5, s.hair);
        r(5, -33, 3, 2, s.accent);
        break;
      case "Distributor":
        r(-6, -34, 13, 3, "#243b30");
        r(-8, -31, 14, 2, "#5c7f69");
        break;
      case "Auditor":
        r(1, -34, 6, 3, s.hair);
        r(-7, -27, 9, 1, "#8a8590");
        break;
    }
    const typing = seated && on && Math.floor(t / 180) % 2 ? 1 : 0;
    r(-8, -17, 4, 7, ink);
    r(-8, -16, 4, 5, PAPER);
    r(-7, -16, 1, 5, PAPER_SHADE);
    r(-9 - typing, -12 - typing, 5, 3, s.skin);
    if (folder) {
      r(-12, -16, 11, 8, "#7c5546");
      r(-12, -18, 5, 3, "#d59859");
      r(-12, -15, 10, 6, "#b39a6e");
      r(-11, -14, 7, 1, "#ffe0a1");
    }
    ctx.restore();
    hits.set(s.name, [fx - 12 * K, fy - 40 * K, 24 * K, 42 * K]);
  }
  function blossom(u, v) {
    const [x, y] = P(u, v);
    box(u - 0.32, v - 0.32, 0.66, 0.66, 0, 6, "#2d2a33", "#46404d", "#24222a");
    line([x, y - 6], [x + 1, y - 29], "#3b2a30");
    line([x + 1, y - 25], [x - 8, y - 34], "#4a3338");
    line([x, y - 18], [x + 9, y - 27], "#4a3338");
    line([x + 1, y - 27], [x + 8, y - 37], "#4a3338");
    rect(x - 14, y - 44, 30, 26, "rgba(168,114,138,0.05)");
    rect(x - 10, y - 41, 22, 19, "rgba(168,114,138,0.05)");
    for (let i = 0; i < 64; i++) {
      const dx = Math.floor(noise(i + 29) * 23) - 10,
        dy = Math.floor(noise(i + 101) * 16) - 8;
      if ((dx * dx) / 132 + (dy * dy) / 73 < 1)
        rect(
          x + dx,
          y - 31 + dy,
          2 + (i % 3),
          2 + (i % 2),
          ["#8e5a72", "#a8728a", "#b98aa0", "#c9a9b6"][i % 4],
        );
    }
  }
  function lounge() {
    const u = 19.5,
      v = 13.8;
    plane(u - 1.7, v - 1.4, 3.7, 3.3, 0.1, "#1e1c24");
    plane(u - 1.61, v - 1.31, 3.52, 3.12, 0.2, "#24222b");
    for (let i = 0; i < 6; i++)
      plane(u - 1.45, v - 1.05 + i * 0.48, 3.16, 0.055, 0.3, "#2e2b36");
    box(u - 0.25, v - 1.08, 1.82, 0.76, 0, 5, "#3b3448", "#2a2533", "#221e2a");
    box(u - 0.3, v - 1.22, 1.88, 0.26, 4, 6, "#5b4a78", "#4a3c63", "#3a304e");
    box(u - 0.26, v - 0.98, 1.84, 0.7, 4, 2, "#6a5a8a", "#4a3c63", "#3a304e");
    box(u - 0.52, v + 0.32, 0.19, 0.19, 0, 5, "#2a2830", "#1a1820", "#141218");
    box(u + 0.86, v + 0.88, 0.19, 0.19, 0, 5, "#2a2830", "#1a1820", "#141218");
    box(u - 0.65, v + 0.21, 1.88, 0.9, 5, 2, "#d8cfc1", "#7a7066", "#5f574f");
    box(u - 0.22, v + 0.46, 0.47, 0.37, 7, 1, "#5f8f99", "#4a6f77", "#3d5c63");
    box(u + 0.56, v + 0.54, 0.19, 0.19, 7, 2, "#f4f1ea", "#bfb8ad", "#9a9388");
  }
  function vending() {
    const u = 19.4,
      v = 0.48;
    box(u, v, 1.55, 1.0, 0, 36, "#26232e", "#1a1820", "#141218");
    const front = (a, b, h1, h2, c) =>
      poly(
        [
          P(u + a, v + 1.015, h1),
          P(u + b, v + 1.015, h1),
          P(u + b, v + 1.015, h2),
          P(u + a, v + 1.015, h2),
        ],
        c,
      );
    front(0.12, 1.42, 33, 35, "#a8728a");
    front(0.12, 1.42, 13, 32, "#0e0f12");
    front(0.19, 1.32, 15, 31, "#173640");
    for (let j = 0; j < 2; j++)
      for (let i = 0; i < 4; i++)
        front(
          0.23 + i * 0.27,
          0.39 + i * 0.27,
          17 + j * 7,
          21 + j * 7,
          ["#a8728a", "#b39a6e", "#5f8f99"][(i + j) % 3],
        );
    front(0.15, 1.37, 4, 8, "#0e0f12");
    front(1.13, 1.4, 10, 12, "#5f8f99");
  }
  function route(start, end) {
    const scale = 2,
      cols = roomU * scale + 1,
      rows = roomV * scale + 1;
    const key = (u, v) => v * cols + u;
    const allowed = (u, v) =>
      u >= 1 &&
      u < cols - 1 &&
      v >= 1 &&
      v < rows - 1 &&
      !stations.some(
        (s) =>
          Math.abs(u / scale - s.u) < 1.93 &&
          v / scale > s.v - 1.12 &&
          v / scale < s.v + 1.22,
      );
    const first = key(
      Math.round(start[0] * scale),
      Math.round(start[1] * scale),
    );
    const last = key(Math.round(end[0] * scale), Math.round(end[1] * scale));
    const queue = [first],
      via = new Map([[first, -1]]);
    for (let i = 0; i < queue.length && !via.has(last); i++) {
      const k = queue[i],
        x = k % cols,
        y = Math.floor(k / cols);
      for (const [a, b] of [
        [x + 1, y],
        [x - 1, y],
        [x, y + 1],
        [x, y - 1],
      ]) {
        const n = key(a, b);
        if (!via.has(n) && allowed(a, b)) {
          via.set(n, k);
          queue.push(n);
        }
      }
    }
    if (!via.has(last)) return [];
    const path = [end];
    for (let k = last; k !== first; k = via.get(k))
      path.push([(k % cols) / scale, Math.floor(k / cols) / scale]);
    path.push(start);
    path.reverse();
    // Remove intermediate grid steps along straight segments.
    return path.filter(
      (p, i) =>
        i === 0 ||
        i === path.length - 1 ||
        !(
          (path[i - 1][0] === p[0] && p[0] === path[i + 1][0]) ||
          (path[i - 1][1] === p[1] && p[1] === path[i + 1][1])
        ),
    );
  }
  function begin(t) {
    if (!deliveries.length || reduced.matches) return;
    const event = deliveries.shift();
    const target = [event.to.seat[0] + 0.86, event.to.seat[1] - 0.38];
    const path = route(event.from.seat, target);
    if (!path.length) return;
    const lengths = path
      .slice(1)
      .map((p, i) => Math.hypot(p[0] - path[i][0], p[1] - path[i][1]));
    const total = lengths.reduce((a, b) => a + b, 0);
    current = {
      ...event,
      path,
      lengths,
      total,
      start: t,
      // A replay walks quickly so each handoff fits between its events.
      travel: event.quick ? Math.max(350, total * 40) : Math.max(1100, total * 115),
      pause: event.quick ? 200 : 850,
      transferred: false,
    };
  }
  function deliveryState(t) {
    if (!current) begin(t);
    if (!current) return;
    const d = current,
      elapsed = t - d.start,
      pause = d.pause;
    if (elapsed >= d.travel && !d.transferred) {
      d.transferred = true;
      if (d.text) showBubble(d.from, d.text, t);
    }
    if (elapsed >= 2 * d.travel + pause) {
      current = undefined;
      return deliveryState(t);
    }
    let distance = Math.min(1, elapsed / d.travel) * d.total;
    if (elapsed > d.travel + pause)
      distance =
        Math.max(0, 1 - (elapsed - d.travel - pause) / d.travel) * d.total;
    let i = 0;
    while (i < d.lengths.length - 1 && distance > d.lengths[i])
      distance -= d.lengths[i++];
    const a = d.path[i],
      b = d.path[i + 1],
      k = d.lengths[i] ? Math.min(1, distance / d.lengths[i]) : 0;
    return {
      from: d.from,
      to: d.to,
      at: [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k],
      delivered: d.transferred,
    };
  }
  // Each desk has a standing nameplate. Its type is rasterised on a coarse
  // grid with hard edges so it reads as slightly pixelated, then placed in the
  // scene; an invisible button on top makes it focusable and clickable.
  const cards = new Map(),
    plates = new Map();
  const textPx = () => Math.max(1, Math.round(dpr)); // device px per text pixel
  function plateText(label, color) {
    const key = label + color + dpr;
    if (plates.has(key)) return plates.get(key);
    const tp = textPx(),
      size = (11 * dpr) / tp;
    const c = document.createElement("canvas"),
      g = c.getContext("2d");
    g.font = `700 ${size}px ${SANS}`;
    g.letterSpacing = "1px";
    c.width = Math.ceil(g.measureText(label).width) + 2;
    c.height = Math.ceil(size * 1.3);
    g.font = `700 ${size}px ${SANS}`;
    g.letterSpacing = "1px";
    g.textBaseline = "middle";
    g.fillStyle = color;
    g.fillText(label, 1, c.height / 2);
    const img = g.getImageData(0, 0, c.width, c.height);
    for (let i = 3; i < img.data.length; i += 4)
      img.data[i] = img.data[i] > 100 ? 255 : 0;
    g.putImageData(img, 0, 0);
    plates.set(key, c);
    return c;
  }
  function placeTags() {
    const unit = textPx() / S; // one text pixel in scene units
    for (const s of stations) {
      const label = s.name.toUpperCase();
      const glyphs = plateText(label, "#fff");
      const tw = glyphs.width * unit,
        th = glyphs.height * unit;
      const w = tw + unit * 14,
        h = th + unit * 8;
      const [cx, base] = P(s.u - 0.1, s.v + 0.86, 15);
      const y = base - 4 - h - unit * 3;
      cards.set(s.name, { label, x: cx - w / 2, y, w, h, cx, tw, th, unit });
    }
    if (!tags) return;
    const scale = S / dpr;
    for (const s of stations) {
      const c = cards.get(s.name),
        tag = tags.get(s.name);
      tag.style.left = c.x * scale + "px";
      tag.style.top = c.y * scale + "px";
      tag.style.width = c.w * scale + "px";
      tag.style.height = (c.h + c.unit * 3) * scale + "px";
    }
  }
  function card(s) {
    const c = cards.get(s.name);
    if (!c) return;
    const on = active.has(s.name),
      u = c.unit;
    const fill = (x, y, w, h, color) => {
      ctx.fillStyle = color;
      ctx.fillRect(x, y, w, h);
    };
    ctx.save();
    fill(c.x + u * 3, c.y + c.h + u, c.w, u * 3, "rgba(0,0,0,0.35)");
    fill(c.cx - u * 9, c.y + c.h, u * 18, u * 3, "#08090b");
    if (on) {
      ctx.shadowColor = s.accent;
      ctx.shadowBlur = 14 * dpr;
    }
    // Square plate with notched pixel corners.
    const edge = on ? s.accent : "#55565f";
    fill(c.x + u, c.y, c.w - 2 * u, c.h, edge);
    fill(c.x, c.y + u, c.w, c.h - 2 * u, edge);
    ctx.shadowBlur = 0;
    fill(c.x + u, c.y + u, c.w - 2 * u, c.h - 2 * u, "#111217");
    fill(c.x + u, c.y + u, c.w - 2 * u, u * 2, on ? s.accent : "#3a3b45");
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(
      plateText(c.label, "#fff"),
      Math.round((c.cx - c.tw / 2) / u) * u,
      Math.round((c.y + (c.h - c.th) / 2 + u) / u) * u,
      c.tw,
      c.th,
    );
    ctx.restore();
  }
  function markTags() {
    if (!tags) return;
    for (const s of stations)
      tags.get(s.name).classList.toggle("working", active.has(s.name));
  }
  function select(name) {
    canvas?.dispatchEvent(
      new CustomEvent("worker-select", { detail: { name }, bubbles: true }),
    );
  }
  function hitAt(event) {
    const box = canvas.getBoundingClientRect();
    const x = ((event.clientX - box.left) * dpr) / S,
      y = ((event.clientY - box.top) * dpr) / S;
    let found;
    for (const [name, [l, t, w, h]] of hits)
      if (x >= l && x <= l + w && y >= t && y <= t + h) found = name;
    return found;
  }
  function showBubble(s, text, t) {
    if (!s || !text) return;
    const clean = String(text).replace(/\s+/g, " ").trim();
    if (clean) bubbles.set(s.name, { text: clean, until: t + 4700 });
  }
  function bubbleBox(s, point, b) {
    ctx.font = `400 ${css(13)}px ${SANS}`;
    const max = css(220),
      words = b.text.split(" "),
      lines = [];
    let part = "";
    for (const word of words) {
      const next = part ? part + " " + word : word;
      if (part && ctx.measureText(next).width > max) {
        lines.push(part);
        part = word;
      } else part = next;
    }
    if (part) lines.push(part);
    if (lines.length > 3) {
      lines.length = 3;
      lines[2] += "…";
    }
    for (let i = 0; i < lines.length; i++)
      while (ctx.measureText(lines[i]).width > max + css(8))
        lines[i] = lines[i].slice(0, -2) + "…";
    const pad = css(11),
      lh = css(18);
    const [x, y] = P(...point),
      w =
        Math.max(...lines.map((l) => ctx.measureText(l).width)) + pad * 2;
    const h = lines.length * lh + pad * 1.3,
      left = Math.max(css(6), Math.min(W - w - css(6), x - w / 2)),
      top = Math.max(css(6), y - 52 - h);
    ctx.save();
    ctx.shadowColor = "rgba(0,0,0,0.5)";
    ctx.shadowBlur = 16 * dpr;
    roundBox(left, top, w, h, css(10));
    ctx.fillStyle = "#f4f1ea";
    ctx.fill();
    ctx.restore();
    ctx.beginPath();
    ctx.moveTo(x - css(5), top + h - 0.5);
    ctx.lineTo(x + css(5), top + h - 0.5);
    ctx.lineTo(x, top + h + css(6));
    ctx.fillStyle = "#f4f1ea";
    ctx.fill();
    ctx.fillStyle = "#000";
    ctx.textBaseline = "top";
    lines.forEach((l, i) =>
      ctx.fillText(l, left + pad, top + pad * 0.75 + i * lh + css(2)),
    );
  }
  function paint(t) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(backdrop, 0, 0);
    ctx.setTransform(S, 0, 0, S, 0, 0);
    const d = deliveryState(t),
      items = [];
    for (const s of stations)
      if (active.has(s.name)) {
        plane(s.u - 2.3, s.v - 2.8, 4.6, 4.2, 0, s.accent + "14");
        plane(s.u - 1.6, s.v - 2.4, 3.2, 3.2, 0, s.accent + "14");
      }
    const add = (depth, draw) => items.push({ depth, draw });
    add(1.2, () => blossom(0.65, 0.65));
    add(33.8, lounge);
    add(15.9, () => plant(0.8, 15.25, 1.15));
    add(13.4, () => cabinet(11.6, 0.4));
    add(20.8, vending);
    add(21.8, () => plant(21.1, 0.8, 1.12));
    for (const s of stations) {
      const [u, v] = s.seat,
        pos = d?.from === s ? d.at : s.seat;
      add(u + v - 0.05, () => chair(s));
      add(pos[0] + pos[1], () =>
        worker(
          s,
          pos,
          t,
          d?.from === s,
          (d?.from === s && !d.delivered) || (d?.to === s && d.delivered),
        ),
      );
      add(s.u + s.v + 0.72, () => {
        desk(s);
        card(s);
      });
    }
    items.sort((a, b) => a.depth - b.depth).forEach((item) => item.draw());
    for (const [role, b] of bubbles) {
      if (t > b.until) {
        bubbles.delete(role);
        continue;
      }
      const s = station(role);
      bubbleBox(s, d?.from === s ? d.at : s.seat, b);
    }
  }
  // Fit the stations into the space between the floating chrome; whatever
  // the screen shape, the extended room fills the rest.
  function layout() {
    if (!canvas) return;
    const cw = canvas.clientWidth || 640,
      ch = canvas.clientHeight || 336;
    dpr = Math.min(window.devicePixelRatio || 1, 3);
    ox = 281;
    oy = 80;
    const pts = [P(21.2, 15.2)];
    for (const s of stations)
      pts.push(
        P(s.u - 2.1, s.v - 1.2),
        P(s.u + 2.1, s.v + 1.2),
        P(s.u - 0.9, s.v - 1.8, 44),
        P(s.u - 0.1, s.v + 0.89),
      );
    const xs = pts.map((p) => p[0]),
      ys = pts.map((p) => p[1]);
    const x0 = Math.min(...xs) - 14,
      x1 = Math.max(...xs) + 14,
      y0 = Math.min(...ys) - 26,
      y1 = Math.max(...ys) + 16;
    const rw = x1 - x0,
      rh = y1 - y0;
    const band = Math.max(160, ch - SAFE_TOP - SAFE_BOTTOM);
    const k = Math.min(cw / rw, band / rh);
    S = Math.max(1, Math.floor(k * dpr));
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(ch * dpr);
    W = canvas.width / S;
    H = canvas.height / S;
    const top = (Math.min(SAFE_TOP, ch / 6) * dpr) / S,
      bandH = (band * dpr) / S;
    ox = Math.round(281 + (W - rw) / 2 - x0);
    oy = Math.round(80 + top + (bandH - rh) / 2 - y0);
    backdrop.width = canvas.width;
    backdrop.height = canvas.height;
    ctx = backdrop.getContext("2d");
    ctx.setTransform(S, 0, 0, S, 0, 0);
    ctx.imageSmoothingEnabled = false;
    floorAndWalls();
    ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    placeTags();
  }
  function tick(t) {
    frame = 0;
    if (t - lastPaint > 75 || !lastPaint) {
      paint(t);
      lastPaint = t;
    }
    if (
      current ||
      deliveries.length ||
      bubbles.size ||
      (active.size && !reduced.matches)
    )
      frame = requestAnimationFrame(tick);
  }
  function refresh() {
    lastPaint = 0;
    if (canvas && !frame) frame = requestAnimationFrame(tick);
  }
  function relayout() {
    layout();
    paint(performance.now());
    refresh();
  }
  reduced.addEventListener("change", () => {
    if (reduced.matches) {
      current = undefined;
      deliveries = [];
    }
    refresh();
  });
  window.OfficeScene = {
    mount(element) {
      if (!element) return;
      canvas = element;
      backdrop = document.createElement("canvas");
      const layer = document.createElement("div");
      layer.className = "office-tags";
      tags = new Map();
      for (const s of stations) {
        const tag = document.createElement("button");
        tag.type = "button";
        tag.className = "office-tag";
        tag.textContent = s.name;
        tag.style.setProperty("--tag", s.accent);
        tag.setAttribute("aria-haspopup", "dialog");
        tag.setAttribute("aria-label", s.name + ": show activity");
        tag.onclick = () => select(s.name);
        tags.set(s.name, tag);
        layer.append(tag);
      }
      canvas.after(layer);
      canvas.addEventListener("click", (e) => {
        const name = hitAt(e);
        if (name) select(name);
      });
      canvas.addEventListener("pointermove", (e) => {
        canvas.style.cursor = hitAt(e) ? "pointer" : "";
      });
      relayout();
      const scroller = canvas.parentElement;
      if (scroller && scroller.scrollWidth > scroller.clientWidth)
        scroller.scrollLeft = (scroller.scrollWidth - scroller.clientWidth) / 2;
      let pending = 0;
      observer = new ResizeObserver(() => {
        cancelAnimationFrame(pending);
        pending = requestAnimationFrame(relayout);
      });
      observer.observe(canvas);
    },
    setWorkers(roles) {
      active = new Set(
        Array.from(roles || [], (role) => station(role)?.name).filter(Boolean),
      );
      markTags();
      refresh();
    },
    bubble(role, text) {
      showBubble(station(role), text, performance.now());
      refresh();
    },
    handoff(from, to, text, quick = false) {
      const sender = station(from),
        recipient = station(to);
      if (!sender || !recipient || sender === recipient) return;
      if (reduced.matches)
        showBubble(
          recipient,
          sender.name + " → " + recipient.name + " · " + text,
          performance.now(),
        );
      else deliveries.push({ from: sender, to: recipient, text, quick });
      refresh();
    },
    tag(name) {
      return tags?.get(station(name)?.name);
    },
    // The figure's box in viewport pixels, for animating from the agent.
    figure(name) {
      const hit = hits?.get(station(name)?.name);
      if (!hit) return null;
      const box = canvas.getBoundingClientRect();
      const [l, t, w, h] = hit.map((v) => (v * S) / dpr);
      return { left: box.left + l, top: box.top + t, width: w, height: h };
    },
    reset() {
      active.clear();
      markTags();
      deliveries = [];
      current = undefined;
      bubbles.clear();
      refresh();
    },
  };
})();
