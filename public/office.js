// Pixel-space projection. Floor coordinates are shared by the furniture, depth
// ordering and navigation grid so a delivery ends beside the actual workstation.
(() => {
  const W = 640,
    H = 336,
    roomU = 22,
    roomV = 17;
  const matte = "#171827",
    ink = "#292334";
  const stations = [
    ["Architect", 4.4, 4.0, "#473952", "#e7ae87", "#8998c3"],
    ["Manager", 10.1, 2.6, "#4a3540", "#b67e5e", "#e9c58b"],
    ["Engineer 2", 4.0, 9.4, "#a86244", "#f4bf95", "#58a895"],
    ["Engineer 1", 4.4, 14.8, "#322f40", "#bd8163", "#789fca"],
    ["Designer", 10.0, 11.3, "#834664", "#efb991", "#db829b"],
    ["Distributor", 15.0, 14.9, "#63483e", "#a57558", "#d8a357"],
    ["Inspector", 15.4, 4.4, "#403745", "#e9ae84", "#8ca69c"],
    ["Auditor", 19.2, 9.0, "#b4a1a6", "#c48c71", "#a189b8"],
  ].map(([name, u, v, hair, skin, coat], i) => ({
    name,
    u,
    v,
    hair,
    skin,
    coat,
    i,
    seat: [u + 0.88, v - 1.75],
  }));
  const station = (role) =>
    stations.find(
      (s) => s.name.toLowerCase() === String(role).trim().toLowerCase(),
    );
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let canvas,
    ctx,
    backdrop,
    frame = 0,
    lastPaint = 0,
    active = new Set(),
    deliveries = [],
    current;
  const bubbles = new Map();
  const P = (u, v, z = 0) => [
    Math.round(281 + 16 * (u - v)),
    Math.round(80 + 6.1 * (u + v) - z),
  ];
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
    for (let y = Math.min(...ys); y < Math.max(...ys); y++) {
      const xs = [];
      for (let i = 0; i < points.length; i++) {
        const a = points[i],
          b = points[(i + 1) % points.length],
          scan = y + 0.5;
        if ((a[1] <= scan && b[1] > scan) || (b[1] <= scan && a[1] > scan))
          xs.push(a[0] + ((scan - a[1]) * (b[0] - a[0])) / (b[1] - a[1]));
      }
      if (xs.length > 1) {
        const x = Math.ceil(Math.min(...xs));
        ctx.fillRect(x, y, Math.ceil(Math.max(...xs)) - x, 1);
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
  function wall(side, start, end, bottom, top, c) {
    const wp = (a, z) => (side === "l" ? P(0, a, z) : P(a, 0, z));
    poly([wp(start, top), wp(end, top), wp(end, bottom), wp(start, bottom)], c);
  }
  function noise(n) {
    const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
    return s - Math.floor(s);
  }
  function windowBay(side, start, end, seed) {
    wall(side, start - 0.12, end + 0.12, 11, 54, ink);
    wall(side, start, end, 13, 53, "#8992a3");
    wall(side, start + 0.15, end - 0.15, 16, 51, "#8ca4b7");
    const strips = [
      "#839eb6",
      "#95aebe",
      "#a9b9c3",
      "#c3c4c3",
      "#dbccbf",
      "#ebd4b9",
    ];
    for (let i = 0; i < 6; i++)
      wall(
        side,
        start + 0.15,
        end - 0.15,
        16 + i * 5.8,
        22 + i * 5.8,
        strips[5 - i],
      );
    for (let n = 0; n < Math.floor((end - start) * 4) - 1; n++) {
      const p = start + 0.17 + n * 0.25,
        h = 18 + noise(n + seed) * 13;
      const color = n % 3 === 0 ? "#7e879c" : "#9194a6";
      wall(side, p, Math.min(p + 0.25, end - 0.15), 16, h, color);
      if (n % 3 === 0) wall(side, p + 0.06, p + 0.12, h - 3, h - 1, "#e3bcaa");
    }
    for (let k = start + 1.35; k < end - 0.2; k += 1.45) {
      wall(side, k, k + 0.13, 15, 52, "#4e5266");
      wall(side, k + 0.13, k + 0.2, 15, 52, "#acb0b6");
    }
    wall(side, start, end, 13, 16, "#636575");
    wall(side, start - 0.18, end + 0.18, 10, 13, "#b9a8a0");
  }
  function floorAndWalls() {
    rect(0, 0, W, H, matte);
    box(0, 0, roomU, roomV, -11, 11, "#a47151", "#664637", "#473745");
    box(0, 0, roomU, roomV, -3, 3, "#b08059", "#c6996b", "#806153");
    const timber = [
      "#bd8c65",
      "#c2956c",
      "#ca9a6e",
      "#bf9066",
      "#b98b65",
      "#c69469",
    ];
    for (let row = 0; row < 34; row++) {
      let u = 0,
        n = 0;
      while (u < roomU) {
        const w = Math.min(
          n === 0 ? 1 + ((row * 1.7) % 3.5) : 3.9 + noise(row * 31 + n) * 1.7,
          roomU - u,
        );
        plane(
          u,
          row * 0.5,
          w,
          0.5,
          0,
          timber[(row * 3 + n * 5) % timber.length],
        );
        line(P(u, row * 0.5), P(u + w, row * 0.5), "#ac7f60");
        line(P(u, row * 0.5), P(u, row * 0.5 + 0.5), "#a8795a");
        if (w > 1.2 && (row + n) % 3 === 0) {
          line(
            P(u + 0.32, row * 0.5 + 0.2),
            P(u + Math.min(w - 0.2, 1.3), row * 0.5 + 0.2),
            "#cf9e71",
          );
        }
        u += w;
        n++;
      }
    }
    for (const [s, len] of [
      ["l", roomV],
      ["r", roomU],
    ]) {
      wall(s, 0, len, 0, 61, s === "l" ? "#4c495f" : "#3f4056");
      wall(s, 0, len, 0, 5, "#605363");
      wall(s, 0, len, 5, 7, "#a58d89");
      wall(s, 0, len, 58, 62, "#a49aa3");
      wall(s, 0, len, 54, 57, "#655d72");
      for (let a = 1; a < len; a += 2) wall(s, a, a + 0.04, 8, 54, "#494759");
    }
    windowBay("l", 1.2, 5.2, 8);
    windowBay("l", 6.2, 10.2, 39);
    windowBay("l", 11.2, 15.2, 64);
    windowBay("r", 1.3, 5.6, 91);
    windowBay("r", 6.3, 10.6, 112);
    // A wall-mounted planning board with staggered sticky notes.
    wall("r", 12.1, 15.7, 17, 48, ink);
    wall("r", 12.2, 15.6, 19, 47, "#cac5b1");
    wall("r", 12.45, 13.8, 40, 42, "#8a9a9a");
    for (let i = 0; i < 6; i++) {
      const a = 12.48 + (i % 3) * 0.82,
        h = 31 - Math.floor(i / 3) * 8;
      wall(
        "r",
        a,
        a + 0.48,
        h,
        h + 5,
        ["#c58091", "#bf9e67", "#82abaa"][i % 3],
      );
    }
    // Fluted wall at the right end catches the pink light of the floor lamp.
    for (let a = 17.1; a < 21.9; a += 0.32)
      wall("r", a, a + 0.1, 7, 54, "#5e5065");
    wall("r", 18.2, 20.7, 33, 47, "#292839");
    wall("r", 18.38, 20.52, 35, 45, "#ba788e");
    for (let k = 0; k < 4; k++)
      wall("r", 18.6 + k * 0.44, 18.74 + k * 0.44, 37, 43, "#f4cad0");
  }
  function plant(u, v, scale = 1) {
    const [x, y] = P(u, v),
      s = scale;
    const r = (a, b, w, h, c) =>
      rect(x + a * s, y + b * s, Math.ceil(w * s), Math.ceil(h * s), c);
    plane(u - 0.38, v - 0.32, 0.95, 0.8, 0, "#916d53");
    r(-4, -9, 9, 8, "#7b5253");
    r(-3, -8, 5, 7, "#b57d68");
    r(-5, -11, 11, 3, "#dbab83");
    r(-1, -27, 2, 16, "#564d43");
    [
      [-8, -22, 7, 4],
      [-6, -27, 5, 5],
      [-3, -31, 5, 8],
      [1, -25, 8, 4],
      [3, -29, 5, 5],
      [-8, -17, 9, 3],
      [1, -20, 6, 4],
    ].forEach(([a, b, w, h], i) => {
      r(a, b, w, h, ["#4a6561", "#587e70", "#729380"][i % 3]);
      r(a + 1, b, w - 2, 1, "#8da185");
    });
  }
  function cabinet(u, v) {
    box(u, v, 3.2, 0.85, 0, 13, "#ae927e", "#715f60", "#5a5261");
    for (let i = 0; i < 3; i++)
      box(
        u + 0.13 + i * 1.02,
        v + 0.8,
        0.87,
        0.1,
        2,
        9,
        "#968075",
        "#846f67",
        "#594f54",
      );
    for (let i = 0; i < 8; i++)
      box(
        u + 0.3 + i * 0.2,
        v + 0.22,
        0.16,
        0.38,
        13,
        5 + (i % 3),
        ["#c4c0b2", "#91a3ab", "#a7777b"][i % 3],
        "#87787c",
        "#5a5662",
      );
    plant(u + 2.55, v + 0.37, 0.63);
  }
  function desk(s) {
    const u = s.u - 1.7,
      v = s.v - 0.82;
    plane(u - 0.05, v + 0.08, 3.7, 1.92, 0, "#9d7658");
    // Full-height pedestal faces sit flush with the front edge of the desk.
    box(u + 0.1, v + 0.15, 0.97, 1.56, 0, 16, "#c09b76", "#694d49", "#76574d");
    box(u + 2.86, v + 0.16, 0.33, 1.46, 0, 16, "#c09b76", "#634b48", "#79594c");
    for (let k = 0; k < 2; k++) {
      const h = 1 + k * 7;
      poly(
        [
          P(u + 0.15, v + 1.72, h + 6),
          P(u + 1.0, v + 1.72, h + 6),
          P(u + 1.0, v + 1.72, h),
          P(u + 0.15, v + 1.72, h),
        ],
        "#ad805f",
      );
      line(
        P(u + 0.18, v + 1.72, h + 6),
        P(u + 0.96, v + 1.72, h + 6),
        "#d8a27a",
      );
      line(
        P(u + 0.4, v + 1.73, h + 4),
        P(u + 0.73, v + 1.73, h + 4),
        "#4a4143",
      );
    }
    ctx.save();
    ctx.translate(0, -4);
    box(u, v, 3.45, 1.76, 12, 3, "#eabe90", "#a4755f", "#896452");
    line(P(u, v + 1.76, 15), P(u + 3.45, v + 1.76, 15), "#ffd3a0");
    plane(u + 0.55, v + 0.32, 2.22, 1.13, 15, "#54716c");
    // Screen and keyboard face the worker across the top. The bevels and code
    // strokes are snapped to pixels even where they follow the tabletop slope.
    box(u + 1.5, v + 0.8, 0.52, 0.36, 15, 1, "#84858b", "#535367", "#42404b");
    box(u + 1.72, v + 0.9, 0.16, 0.15, 16, 3, "#7d7e86", "#525561", "#403f4b");
    box(u + 0.88, v + 0.92, 1.82, 0.2, 19, 14, "#c1b7ae", "#494b5d", "#343342");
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
    const glow = active.has(s.name)
      ? "#aee0d7"
      : ["#a0c1cc", "#b7b7c8", "#96bbc7", "#aac1c7"][s.i % 4];
    screen(0.99, 2.56, 21, 32, glow);
    screen(1.05, 2.5, 30, 31, "#72879e");
    screen(1.1, 1.52, 27, 28, "#5c7d90");
    screen(1.6, 2.15, 27, 28, "#7894a5");
    if (s.i === 4 || s.i === 0) {
      screen(1.13, 1.54, 23, 27, "#8ea8af");
      screen(1.67, 2.33, 24, 27, "#becdd1");
    } else screen(1.2, 1.91, 24, 25, "#708b9c");
    plane(u + 1.0, v + 0.1, 1.3, 0.35, 15.5, "#d1ccc1");
    for (let k = 0; k < 6; k++)
      line(
        P(u + 1.1 + k * 0.18, v + 0.15, 16),
        P(u + 1.1 + k * 0.18, v + 0.31, 16),
        "#787b82",
      );
    // Little personal objects are placed in the same coordinate system.
    if (s.i % 3 === 0)
      box(u + 0.25, v + 0.56, 0.3, 0.3, 15, 4, "#edc6ac", "#d49691", "#a16a72");
    else if (s.i % 3 === 1)
      box(
        u + 0.16,
        v + 0.36,
        0.5,
        0.66,
        15,
        1,
        "#ddbd94",
        "#94766e",
        "#987975",
      );
    else
      box(
        u + 2.94,
        v + 0.65,
        0.22,
        0.24,
        15,
        4,
        "#d6b785",
        "#b89869",
        "#8e715b",
      );
    ctx.restore();
  }
  function chair(s) {
    const [x, y] = P(...s.seat);
    line([x - 9, y], [x + 9, y - 3], "#393542");
    line([x - 6, y - 4], [x + 6, y + 1], "#403946");
    for (const [dx, dy] of [
      [-9, 0],
      [8, -3],
      [5, 1],
    ])
      rect(x + dx, y + dy, 3, 2, "#342e3a");
    rect(x - 1, y - 10, 3, 9, "#665961");
    rect(x - 8, y - 12, 15, 5, "#383843");
    rect(x - 7, y - 13, 14, 2, "#a29aa2");
    rect(x + 4, y - 26, 10, 17, "#373540");
    rect(x + 5, y - 27, 9, 16, "#4c4b5b");
    rect(x + 6, y - 26, 7, 13, "#88818b");
    for (let k = 0; k < 3; k++)
      for (let j = 0; j < 2; j++)
        rect(x + 7 + j * 3, y - 24 + k * 3, 2, 2, "#565464");
    rect(x - 8, y - 16, 5, 2, "#4c4755");
    rect(x + 2, y - 14, 7, 2, "#504b59");
  }
  function worker(s, point, t, walking, folder) {
    let [x, y] = P(...point);
    const seated = !walking,
      step = walking && Math.floor(t / 145) % 2 === 1;
    const r = (a, b, w, h, c) => rect(x + a, y + b, w, h, c);
    if (walking)
      plane(point[0] - 0.24, point[1] - 0.28, 0.63, 0.66, 0, "#997258");
    if (step) y--;
    const legs = seated ? -4 : 0;
    r(-6, -8 + legs, 5, 7, ink);
    r(1, -8 + legs, 5, 7, ink);
    r(-7, -2 + legs + (step ? 1 : 0), 6, 3, "#423846");
    r(1, -2 + legs - (step ? 1 : 0), 6, 3, "#423846");
    const lift = seated ? 2 : 0;
    y += lift;
    r(-6, -21, 13, 13, ink);
    r(-7, -19, 14, 9, s.coat);
    r(-5, -20, 10, 12, s.coat);
    r(-3, -21, 5, 3, "#e3d3ba");
    r(4, -18, 2, 9, "#635668");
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
    r(-7, -23, 2, 2, s.skin);
    r(-5, -21, 4, 1, "#94685d");
    if (s.i === 0 || s.i === 6) {
      r(-7, -26, 11, 1, ink);
      r(-6, -26, 4, 3, "#47546a");
      r(-5, -25, 2, 1, "#b7c7c4");
    }
    if (s.i === 1) {
      r(-1, -17, 2, 7, "#74566a");
      r(-5, -19, 2, 2, "#f4e1b7");
    }
    if (s.i === 2) {
      r(5, -31, 5, 6, s.hair);
      r(5, -26, 3, 4, s.hair);
    }
    if (s.i === 3) {
      r(-7, -32, 13, 4, "#5a7289");
      r(-9, -29, 15, 2, "#8ba5ad");
    }
    if (s.i === 4) {
      r(3, -34, 5, 5, s.hair);
      r(5, -31, 3, 3, "#f1b7ad");
    }
    if (s.i === 5) {
      r(-6, -31, 13, 3, "#b99464");
      r(-8, -29, 14, 2, "#d9bc7f");
    }
    if (s.i === 7) {
      r(1, -34, 6, 3, s.hair);
      r(-7, -27, 9, 1, "#675c6c");
    }
    const typing =
      seated &&
      active.has(s.name) &&
      !reduced.matches &&
      Math.floor(t / 180) % 2;
    r(-8, -16, 4, 6, s.coat);
    r(-9 - (typing ? 1 : 0), -12 - (typing ? 1 : 0), 5, 3, s.skin);
    if (folder) {
      r(-12, -16, 11, 8, "#7c5546");
      r(-12, -18, 5, 3, "#d59859");
      r(-12, -15, 10, 6, "#f3c37b");
      r(-11, -14, 7, 1, "#ffe0a1");
    }
  }
  function blossom(u, v) {
    const [x, y] = P(u, v);
    box(u - 0.32, v - 0.32, 0.66, 0.66, 0, 6, "#aa9791", "#a6857e", "#786a72");
    line([x, y - 6], [x + 1, y - 29], "#60474a");
    line([x + 1, y - 25], [x - 8, y - 34], "#735153");
    line([x, y - 18], [x + 9, y - 27], "#735153");
    line([x + 1, y - 27], [x + 8, y - 37], "#735153");
    for (let i = 0; i < 58; i++) {
      const dx = Math.floor(noise(i + 29) * 23) - 10,
        dy = Math.floor(noise(i + 101) * 16) - 8;
      if ((dx * dx) / 132 + (dy * dy) / 73 < 1)
        rect(
          x + dx,
          y - 31 + dy,
          2 + (i % 3),
          2 + (i % 2),
          ["#a86780", "#d0899c", "#e5a9b0", "#f4c5c0"][i % 4],
        );
    }
  }
  function lounge() {
    // A low seat, slatted coffee table and reading light anchor the front corner.
    const u = 19.5,
      v = 13.8;
    plane(u - 1.7, v - 1.4, 3.7, 3.3, 0.1, "#9e8076");
    plane(u - 1.61, v - 1.31, 3.52, 3.12, 0.2, "#b79a87");
    for (let i = 0; i < 6; i++)
      plane(u - 1.45, v - 1.05 + i * 0.48, 3.16, 0.055, 0.3, "#a58b80");
    box(u - 0.25, v - 1.08, 1.82, 0.76, 0, 5, "#c39c82", "#7e6865", "#6c5960");
    box(u - 0.3, v - 1.22, 1.88, 0.26, 4, 6, "#b99aa4", "#a68192", "#796674");
    box(u - 0.26, v - 0.98, 1.84, 0.7, 4, 2, "#c7a2a5", "#a5818b", "#8d6e7e");
    box(u - 0.52, v + 0.32, 0.19, 0.19, 0, 5, "#92796b", "#715e5a", "#685963");
    box(u + 0.86, v + 0.88, 0.19, 0.19, 0, 5, "#92796b", "#715e5a", "#685963");
    box(u - 0.65, v + 0.21, 1.88, 0.9, 5, 2, "#dbaf87", "#aa8272", "#947265");
    box(u - 0.22, v + 0.46, 0.47, 0.37, 7, 1, "#728d93", "#acaba0", "#5b707c");
    box(u + 0.56, v + 0.54, 0.19, 0.19, 7, 2, "#f5d9ba", "#bc9a8d", "#a7807d");
  }
  function vending() {
    const u = 19.4,
      v = 0.48;
    box(u, v, 1.55, 1.0, 0, 36, "#c38c97", "#996373", "#795266");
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
    front(0.12, 1.42, 13, 32, "#473f55");
    front(0.19, 1.32, 15, 31, "#a9babc");
    for (let j = 0; j < 2; j++)
      for (let i = 0; i < 4; i++)
        front(
          0.23 + i * 0.27,
          0.39 + i * 0.27,
          17 + j * 7,
          21 + j * 7,
          ["#cc8c99", "#c5a16e", "#719a9c"][(i + j) % 3],
        );
    front(0.15, 1.37, 4, 8, "#564656");
    front(1.13, 1.4, 10, 12, "#d9ba9b");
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
      travel: Math.max(1100, total * 115),
      transferred: false,
    };
  }
  function deliveryState(t) {
    if (!current) begin(t);
    if (!current) return;
    const d = current,
      elapsed = t - d.start,
      pause = 850;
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
  function label(s) {
    const [x, y] = P(s.u - 0.1, s.v + 0.89),
      text = s.name;
    ctx.font = "bold 8px monospace";
    const w = Math.ceil(ctx.measureText(text).width) + 10;
    const l = x - Math.floor(w / 2);
    rect(l, y + 1, w, 11, "#7d5e54");
    rect(l, y, w, 10, "#504653");
    rect(l + 1, y + 1, w - 2, 8, "#443d4d");
    rect(l + 2, y + 3, 2, 4, active.has(s.name) ? "#83d6bb" : "#b59c91");
    ctx.fillStyle = "#f3e4d4";
    ctx.fillText(text, l + 6, y + 8);
  }
  function showBubble(s, text, t) {
    if (!s || !text) return;
    const clean = String(text).replace(/\s+/g, " ").trim();
    if (clean) bubbles.set(s.name, { text: clean, until: t + 4700 });
  }
  function bubbleBox(s, point, b) {
    ctx.font = "9px sans-serif";
    const words = b.text.split(" "),
      lines = [];
    let part = "";
    for (const word of words) {
      const next = part ? part + " " + word : word;
      if (part && ctx.measureText(next).width > 112) {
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
      if (ctx.measureText(lines[i]).width > 118)
        lines[i] = lines[i].slice(0, 19) + "…";
    const [x, y] = P(...point),
      w =
        Math.ceil(Math.max(...lines.map((l) => ctx.measureText(l).width))) + 12;
    const h = lines.length * 11 + 7,
      left = Math.max(2, Math.min(W - w - 2, x - w / 2)),
      top = Math.max(1, y - 38 - h);
    rect(left, top + 2, w, h, "#554954");
    rect(left + 1, top, w - 2, h, "#fff2da");
    rect(left, top + 2, w, h - 4, "#fff2da");
    poly(
      [
        [x - 1, top + h - 1],
        [x + 5, top + h - 1],
        [x + 1, top + h + 4],
      ].map((p) => p.map(Math.round)),
      "#fff2da",
    );
    ctx.fillStyle = ink;
    lines.forEach((l, i) =>
      ctx.fillText(l, Math.round(left + 6), top + 11 + i * 11),
    );
  }
  function paint(t) {
    ctx.drawImage(backdrop, 0, 0);
    const d = deliveryState(t),
      items = [];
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
      add(s.u + s.v + 0.72, () => desk(s));
    }
    items.sort((a, b) => a.depth - b.depth).forEach((item) => item.draw());
    stations.forEach(label);
    for (const [role, b] of bubbles) {
      if (t > b.until) {
        bubbles.delete(role);
        continue;
      }
      const s = station(role);
      bubbleBox(s, d?.from === s ? d.at : s.seat, b);
    }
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
      canvas.width = W;
      canvas.height = H;
      backdrop = document.createElement("canvas");
      backdrop.width = W;
      backdrop.height = H;
      ctx = backdrop.getContext("2d");
      floorAndWalls();
      ctx = canvas.getContext("2d");
      ctx.imageSmoothingEnabled = false;
      paint(performance.now());
      refresh();
    },
    setWorkers(roles) {
      active = new Set(
        Array.from(roles || [], (role) => station(role)?.name).filter(Boolean),
      );
      refresh();
    },
    bubble(role, text) {
      showBubble(station(role), text, performance.now());
      refresh();
    },
    handoff(from, to, text) {
      const sender = station(from),
        recipient = station(to);
      if (!sender || !recipient || sender === recipient) return;
      if (reduced.matches)
        showBubble(
          recipient,
          sender.name + " → " + recipient.name + " · " + text,
          performance.now(),
        );
      else deliveries.push({ from: sender, to: recipient, text });
      refresh();
    },
    reset() {
      active.clear();
      deliveries = [];
      current = undefined;
      bubbles.clear();
      refresh();
    },
  };
})();
