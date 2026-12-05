// Draw the agent, monitor and work surface on one pixel grid so they scale together.
const portraits = [
  ["#b57d50", "#44342c", "#668897"],
  ["#ddaa75", "#67453b", "#a8795e"],
  ["#946344", "#332a2c", "#b38ab1"],
  ["#e3b786", "#976640", "#74988e"],
  ["#ac7751", "#443330", "#aa8d5e"],
  ["#dfad86", "#7c514a", "#8194ad"],
  ["#bc835e", "#51403d", "#b77564"],
  ["#d4a981", "#7a7366", "#899d76"],
];

export function drawDesk(canvas, index, working) {
  const ctx = canvas.getContext("2d");
  const [skin, hair, shirt] = portraits[index % portraits.length];
  const rect = (color, x, y, w, h) => {
    ctx.fillStyle = color;
    ctx.fillRect(x, y, w, h);
  };
  rect("#1e2d2b", 5, 39, 69, 4);
  rect("#65766c", 9, 30, 4, 10);
  rect("#65766c", 66, 30, 4, 10);
  rect("#9a8669", 5, 24, 68, 6);
  rect("#c1ac88", 5, 23, 68, 2);
  rect("#53615b", 6, 30, 66, 2);
  rect("#394c4d", 11, 9, 21, 15);
  rect("#a3aba0", 10, 8, 21, 14);
  rect(working ? "#c6e69f" : "#637975", 12, 10, 17, 10);
  rect(working ? "#598153" : "#526765", 14, 12, 10, 1);
  rect(working ? "#598153" : "#526765", 14, 15, 7, 1);
  rect("#59645c", 18, 22, 5, 2);
  rect("#59645c", 15, 24, 11, 1);
  rect("#e2d4ae", 11, 26, 17, 2);
  rect("#8a7e6d", 13, 27, 12, 1);
  rect("#dbbd91", 61, 21, 5, 4);
  rect("#6b7f57", 62, 15, 2, 6);
  rect("#7d9968", 59, 16, 4, 3);
  rect("#7d9968", 64, 14, 3, 4);
  rect("#3d4948", 38, 26, 15, 11);
  rect("#323e3c", 38, 36, 5, 4);
  rect("#323e3c", 47, 36, 5, 4);
  rect(shirt, 35, 18, 21, 11);
  rect(skin, 32, 22, 5, 5);
  rect(skin, 53, 22, 5, 5);
  rect(skin, 39, 8, 13, 12);
  rect(hair, 38, 5, 14, 5);
  rect(hair, 37, 8, 4, 7);
  rect(hair, 51, 9, 2, 4);
  rect("#473a31", 48, 12, 2, 2);
  rect("#8a6150", 48, 17, 3, 1);
  rect("#506263", 38, 28, 15, 6);
  rect("#85928b", 38, 28, 15, 1);
  rect("#53615d", 44, 34, 3, 5);
  rect("#78837a", 39, 39, 13, 2);
  if (index % 3 === 1) rect(hair, 36, 6, 4, 12);
  if (index % 3 === 2) {
    rect("#5d4439", 44, 12, 7, 1);
    rect("#5d4439", 49, 13, 2, 1);
  }
  if (!working) {
    ctx.fillStyle = "#283a3740";
    ctx.fillRect(0, 0, 80, 43);
  }
}
