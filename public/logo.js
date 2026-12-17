// The original mark stays in the layout. During a press, draw that same artwork with two new expressions.
// Coordinates are in the 128px clay mark. The tactile keys have slightly smaller, more widely spaced faces.
const clay = [[34, 24], [95, 24], [32, 94], [98, 93], [64, 59]];
const tactile = [[30, 26], [99, 26], [30, 91], [99, 91], [64, 58]];

// Bounds of the eyes and mouths [left, top, width, height]. For the tactile keys, the last number is
// a column of the key with the same vertical gradient and no ink.
const clayInk = [
  [18, 16, 32, 14], [24, 30, 20, 9],
  [76, 13, 15, 18], [96, 9, 16, 20], [85, 29, 21, 12],
  [15, 87, 34, 13], [21, 99, 22, 13],
  [81, 86, 14, 14], [99, 83, 19, 17], [87, 99, 20, 12],
  [48, 53, 32, 13], [52, 65, 24, 13],
];
const tactileInk = [
  [17, 20, 26, 13, 30], [20, 33, 20, 10, 15],
  [85, 14, 29, 20, 99], [91, 34, 19, 9, 115],
  [17, 85, 26, 13, 30], [19, 98, 23, 11, 17],
  [87, 84, 28, 14, 99], [90, 98, 20, 10, 113],
  [52, 52, 24, 12, 48], [54, 64, 20, 10, 50],
];

const squeeze = 'M-14 -4 L-7 0 -14 4 M14 -4 L7 0 14 4';
const shut = 'M-15 0h9 M6 0h9';
const happy = 'M-15 1q5 -8 10 0 M5 1q5 -8 10 0';
const smile = 'M-7 10q7 8 14 0';
const wink = 'M-10 -1v2 M14 -4 L7 0 14 4';
const surprise = 'M-10 -1v2 M10 -1v2 M-2 12a2 2 0 1 0 4 0a2 2 0 1 0 -4 0';
const pressed = [shut + 'M-4 11h8', squeeze + smile, squeeze + 'M-4 12l8 -2', shut + smile, squeeze + smile];
const released = [surprise, wink + smile, happy + smile, 'M-14 1q5 -8 10 0 M10 -1v2' + smile, happy];

// Prepare the backdrop once per artwork, only on first use. The clay is lit from the side, so blend
// two rows from above and below each feature, preserving that light. No pixel reads or external assets.
const backdrops = new WeakMap();
function backdrop(image, keys) {
  if (backdrops.has(image)) return backdrops.get(image);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 256;
  const ctx = canvas.getContext('2d');
  ctx.scale(2, 2);
  ctx.drawImage(image, 0, 0, 128, 128);
  const strip = document.createElement('canvas');
  strip.width = 4;
  strip.height = 2;
  const rows = strip.getContext('2d');
  rows.imageSmoothingQuality = 'high';
  for (const [x, y, w, h, sample] of keys ? tactileInk : clayInk) {
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, keys ? 1 : h * .35);
    ctx.clip();
    if (keys) {
      ctx.drawImage(canvas, sample * 2, y * 2, 2, h * 2, x, y, w, h);
    } else {
      rows.drawImage(canvas, 2 * x, 2 * y, 2 * w, 1, 0, 0, 4, 1);
      rows.drawImage(canvas, 2 * x, 2 * (y + h) - 1, 2 * w, 1, 0, 1, 4, 1);
      ctx.drawImage(strip, 0, .5, 4, 1, x, y, w, h);
    }
    ctx.restore();
  }
  backdrops.set(image, canvas);
  return canvas;
}

function draw(canvas, image, poses) {
  const ctx = canvas.getContext('2d');
  if (!ctx?.roundRect || !image?.naturalWidth) return false;
  const keys = image.classList.contains('logo-tactile');
  // Draw the thin curves at the device's actual resolution, including the smallest phone header.
  const size = Math.min(256, Math.round(image.offsetWidth * window.devicePixelRatio));
  if (canvas.width !== size || canvas.height !== size) canvas.width = canvas.height = size;
  ctx.setTransform(size / 128, 0, 0, size / 128, 0, 0);
  ctx.imageSmoothingQuality = 'high';
  ctx.clearRect(0, 0, 128, 128);
  ctx.drawImage(backdrop(image, keys), 0, 0, 128, 128);
  ctx.lineCap = ctx.lineJoin = 'round';
  (keys ? tactile : clay).forEach(([x, y], i) => {
    const hub = i === 4;
    ctx.save();
    ctx.translate(x, y);
    if (keys) ctx.scale(hub ? .72 : .82, .85);
    ctx.lineWidth = 5.5;
    ctx.strokeStyle = ctx.fillStyle = keys ? (hub ? '#3a1552' : '#123a17') : '#0c0811';
    ctx.stroke(new Path2D(poses[i]));
    if (hub && poses === released) {
      ctx.fill(new Path2D('M-10 8Q0 10 10 8Q9 19 0 19Q-9 19 -10 8'));
      ctx.fillStyle = '#fc8eac';
      ctx.fill(new Path2D('M-6 16Q0 12 6 16Q0 21 -6 16'));
    }
    ctx.restore();
  });
  return true;
}

// Native clicks still do the refresh. A quick tap gets the full squeeze, a held press waits for release,
// and a cancelled gesture restores the original immediately.
export function attachLogo(button, enabled) {
  const mark = button.querySelector('.logo-mark');
  const canvas = mark.querySelector('canvas');
  const original = mark.querySelector('.mark-logo');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const squish = 'translateY(9%) scale(.92, .74)';
  let animation;
  let held;

  function reset() {
    if (animation) {
      animation.onfinish = null;
      animation.cancel();
    }
    animation = held = null;
    button.classList.remove('logo-playing');
    canvas.hidden = true;
  }

  function press() {
    if (!enabled() || reduced.matches || !mark.animate) return;
    const from = animation ? getComputedStyle(mark).transform : 'none';
    reset();
    original.classList.remove('spin');
    const image = [...mark.querySelectorAll('.mark-logo')].find((img) => img.offsetWidth);
    if (!draw(canvas, image, pressed)) return;
    held = image;
    canvas.hidden = false;
    button.classList.add('logo-playing');
    animation = mark.animate([{ transform: from }, { transform: squish }],
      { duration: 125, easing: 'cubic-bezier(.25,.9,.35,1)', fill: 'forwards' });
  }

  function bounce(image) {
    animation.cancel();
    draw(canvas, image, released);
    animation = mark.animate([
      { transform: squish, easing: 'cubic-bezier(.18,.62,.35,1)' },
      { transform: 'translateY(-6%) scale(1.03, 1.14) rotate(-4deg)', offset: .24, easing: 'ease-in-out' },
      { transform: 'translateY(3%) scale(1.06, .93) rotate(2deg)', offset: .46, easing: 'ease-in-out' },
      { transform: 'translateY(-1%) scale(.99, 1.04) rotate(-1deg)', offset: .65, easing: 'ease-in-out' },
      { transform: 'none', offset: .83 },
      { transform: 'none' },
    ], { duration: 560 });
    animation.onfinish = reset;
  }

  // A browser can suppress the click after a long press or cancelled key. Allow the native click
  // to take the press first, then clear only that press if it was left behind.
  function releasedWithoutClick() {
    if (!held) return;
    const pending = animation;
    requestAnimationFrame(() => { if (held && animation === pending) reset(); });
  }

  button.addEventListener('pointerdown', (e) => { if (e.isPrimary && e.button === 0) press(); });
  button.addEventListener('pointerup', releasedWithoutClick);
  button.addEventListener('keydown', (e) => { if (e.key === ' ' && !e.repeat) press(); });
  button.addEventListener('keyup', (e) => { if (e.key === ' ') releasedWithoutClick(); });
  button.addEventListener('click', () => {
    if (!enabled()) {
      reset();
      original.classList.remove('spin');
      void original.getBoundingClientRect(); // restart the usual quarter turn
      original.classList.add('spin');
      return;
    }
    if (!held) press(); // Enter, assistive technology or a click without a pointer
    if (!held) return;
    const image = held;
    held = null;
    if (animation.playState === 'finished') bounce(image);
    else animation.onfinish = () => bounce(image);
  });
  button.addEventListener('pointerleave', (e) => { if (held && e.buttons) reset(); });
  button.addEventListener('pointercancel', reset);
  button.addEventListener('contextmenu', reset);
  button.addEventListener('blur', reset);
  window.addEventListener('blur', reset);
  window.addEventListener('agenthub-theme', reset);
  reduced.addEventListener('change', reset);
}
