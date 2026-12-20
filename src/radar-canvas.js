// Precision Canvas instruments for PingRadar (DPR-scaled, smooth 60fps animations)

function hashAngle(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 360) * (Math.PI / 180);
}

function fitCanvas(canvas) {
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.round(rect.width));
  const h = Math.max(1, Math.round(rect.height));
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

export function createRadarScope(canvas, getState) {
  let raf = 0;
  let angle = -Math.PI / 2;
  let last = performance.now();

  function draw(now) {
    raf = requestAnimationFrame(draw);
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;

    const { ctx, w, h } = fitCanvas(canvas);
    const { scanning, devices, savedIds } = getState();
    const cx = w / 2;
    const cy = h / 2;
    const R = Math.min(cx, cy) - 10;

    ctx.clearRect(0, 0, w, h);

    // Subtle recessed radial well
    const well = ctx.createRadialGradient(cx, cy, R * 0.08, cx, cy, R);
    well.addColorStop(0, "#121C24");
    well.addColorStop(1, "#0B1016");
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.fillStyle = well;
    ctx.fill();

    // Concentric range rings
    for (const frac of [0.28, 0.56, 0.82, 1]) {
      ctx.beginPath();
      ctx.arc(cx, cy, R * frac, 0, Math.PI * 2);
      ctx.strokeStyle = frac === 1 ? "rgba(138,153,173,0.22)" : "rgba(138,153,173,0.11)";
      ctx.lineWidth = frac === 1 ? 1.25 : 1;
      ctx.stroke();
    }

    // Fine compass crosshairs & cardinal ticks
    ctx.strokeStyle = "rgba(138,153,173,0.10)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx - R, cy);
    ctx.lineTo(cx + R, cy);
    ctx.moveTo(cx, cy - R);
    ctx.lineTo(cx, cy + R);
    ctx.stroke();

    // Degree tick marks around outer bezel
    for (let deg = 0; deg < 360; deg += 15) {
      const a = (deg * Math.PI) / 180;
      const major = deg % 90 === 0;
      const r0 = R - (major ? 8 : 4);
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
      ctx.lineTo(cx + Math.cos(a) * R, cy + Math.sin(a) * R);
      ctx.strokeStyle = major ? "rgba(16,217,139,0.45)" : "rgba(138,153,173,0.18)";
      ctx.lineWidth = major ? 1.5 : 1;
      ctx.stroke();
    }

    // Rotating phosphor sweep beam when scanning
    if (scanning) {
      angle = (angle + dt * 1.75) % (Math.PI * 2);
      const trail = 0.95;
      const slices = 22;
      for (let i = 0; i < slices; i++) {
        const t0 = i / slices;
        const t1 = (i + 1) / slices;
        const a0 = angle - trail * (1 - t0);
        const a1 = angle - trail * (1 - t1);
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.arc(cx, cy, R - 1, a0, a1);
        ctx.closePath();
        ctx.fillStyle = `rgba(16, 217, 139, ${(t1 * t1 * 0.24).toFixed(3)})`;
        ctx.fill();
      }
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.cos(angle) * (R - 1), cy + Math.sin(angle) * (R - 1));
      ctx.strokeStyle = "rgba(16, 217, 139, 0.85)";
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }

    // Plot nearby BLE targets radially by signal strength
    const list = devices.slice(0, 24);
    for (const d of list) {
      const theta = hashAngle(d.id);
      const norm = 1 - Math.max(0.08, Math.min(0.95, d.proximity / 100));
      const r = R * (0.14 + norm * 0.78);
      const px = cx + Math.cos(theta) * r;
      const py = cy + Math.sin(theta) * r;
      const isSaved = savedIds.has(d.id);
      const color = isSaved ? "#F5A623" : d.proximity >= 72 ? "#10D98B" : "#5FA8D3";

      ctx.beginPath();
      ctx.arc(px, py, isSaved ? 8 : 6, 0, Math.PI * 2);
      ctx.fillStyle = isSaved ? "rgba(245,166,35,0.20)" : "rgba(16,217,139,0.14)";
      ctx.fill();

      ctx.beginPath();
      ctx.arc(px, py, isSaved ? 4 : 3.2, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
    }

    // Center emitter beacon
    ctx.beginPath();
    ctx.arc(cx, cy, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = scanning ? "#10D98B" : "#64748B";
    ctx.fill();
  }

  raf = requestAnimationFrame(draw);
  return () => cancelAnimationFrame(raf);
}

export function createProximityDial(canvas, getState) {
  let raf = 0;
  let smoothPct = 0;
  let pulse = 0;
  let last = performance.now();

  function draw(now) {
    raf = requestAnimationFrame(draw);
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;

    const { ctx, w, h } = fitCanvas(canvas);
    const { pct, history } = getState();
    smoothPct += (pct - smoothPct) * Math.min(1, dt * 8);
    pulse = (pulse + dt * (0.6 + (smoothPct / 100) * 2.2)) % 1;

    const cx = w / 2;
    const cy = h / 2 - 12;
    const R = Math.min(cx, cy) - 12;
    ctx.clearRect(0, 0, w, h);

    const accent =
      smoothPct >= 80 ? "#10D98B" : smoothPct >= 55 ? "#F5A623" : "#4EA8DE";
    const accentAlpha =
      smoothPct >= 80
        ? "rgba(16,217,139,"
        : smoothPct >= 55
          ? "rgba(245,166,35,"
          : "rgba(78,168,222,";

    // Expanding proximity pulse wave
    ctx.beginPath();
    ctx.arc(cx, cy, R * (0.28 + pulse * 0.72), 0, Math.PI * 2);
    ctx.strokeStyle = `${accentAlpha}${((1 - pulse) * 0.35).toFixed(3)})`;
    ctx.lineWidth = 2;
    ctx.stroke();

    // Base instrument ring
    const startA = Math.PI * 0.75;
    const sweep = Math.PI * 1.5;
    ctx.beginPath();
    ctx.arc(cx, cy, R, startA, startA + sweep);
    ctx.strokeStyle = "rgba(138,153,173,0.16)";
    ctx.lineWidth = 12;
    ctx.lineCap = "round";
    ctx.stroke();

    // Active signal arc
    const endA = startA + sweep * Math.max(0.02, smoothPct / 100);
    ctx.beginPath();
    ctx.arc(cx, cy, R, startA, endA);
    ctx.strokeStyle = accent;
    ctx.lineWidth = 12;
    ctx.lineCap = "round";
    ctx.stroke();

    // Inner hairline ticks
    for (let i = 0; i <= 20; i++) {
      const a = startA + (sweep * i) / 20;
      const major = i % 5 === 0;
      const r0 = R - (major ? 20 : 16);
      const r1 = R - 11;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
      ctx.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
      ctx.strokeStyle =
        i / 20 <= smoothPct / 100 ? accent : "rgba(138,153,173,0.22)";
      ctx.lineWidth = major ? 1.8 : 1;
      ctx.stroke();
    }

    // Center numeric readout
    ctx.fillStyle = "#F2F5F8";
    ctx.font = "700 46px 'JetBrains Mono', ui-monospace, monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(`${Math.round(smoothPct)}%`, cx, cy - 2);

    // Mini signal history sparkline along bottom
    if (history && history.length > 1) {
      const sw = Math.min(w - 32, 220);
      const sx0 = cx - sw / 2;
      const sy0 = h - 18;
      const sh = 26;
      ctx.beginPath();
      history.forEach((v, i) => {
        const x = sx0 + (i / Math.max(1, history.length - 1)) * sw;
        const y = sy0 - (Math.max(0, Math.min(100, v)) / 100) * sh;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.strokeStyle = accent;
      ctx.lineWidth = 2;
      ctx.stroke();
    }
  }

  raf = requestAnimationFrame(draw);
  return () => cancelAnimationFrame(raf);
}

export function createEmfWaveCanvas(canvas, getState) {
  let raf = 0;

  function draw() {
    raf = requestAnimationFrame(draw);
    const { ctx, w, h } = fitCanvas(canvas);
    const { samples, baseline, mode = "anomaly", latestAnomaly = 0 } = getState();
    ctx.clearRect(0, 0, w, h);

    const isAnomaly = mode === "anomaly";
    const maxVal = isAnomaly ? 85 : 160;
    const padY = 8;
    const plotH = h - padY * 2;

    if (isAnomaly) {
      // Threshold guides: 12 µT (elevated) and 32 µT (strong source)
      const guides = [
        { val: 12, color: "rgba(245,166,35,0.24)", dash: [4, 4] },
        { val: 32, color: "rgba(255,77,79,0.28)", dash: [4, 4] },
        { val: 60, color: "rgba(138,153,173,0.11)", dash: [] },
      ];
      for (const g of guides) {
        const y = h - (g.val / maxVal) * plotH - padY;
        ctx.setLineDash(g.dash);
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.strokeStyle = g.color;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      ctx.setLineDash([]);
    } else {
      for (const ref of [40, 80, 120]) {
        const y = h - (ref / maxVal) * plotH - padY;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.strokeStyle = "rgba(138,153,173,0.12)";
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      if (baseline > 0) {
        const by = h - (Math.min(maxVal, baseline) / maxVal) * plotH - padY;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(0, by);
        ctx.lineTo(w, by);
        ctx.strokeStyle = "rgba(16,217,139,0.38)";
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    if (!samples.length) return;
    const latest = samples[samples.length - 1];
    const severity = isAnomaly ? latest : Math.max(latestAnomaly, Math.abs(latest - baseline));
    const stroke = severity >= 32 ? "#FF4D4F" : severity >= 12 ? "#F5A623" : "#10D98B";

    ctx.beginPath();
    samples.forEach((v, i) => {
      const x = (i / Math.max(1, samples.length - 1)) * w;
      const clamped = Math.max(0, Math.min(maxVal, v));
      const y = h - (clamped / maxVal) * plotH - padY;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 2.2;
    ctx.stroke();

    // Subtle fill beneath trace
    ctx.lineTo(w, h);
    ctx.lineTo(0, h);
    ctx.closePath();
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(
      0,
      severity >= 32
        ? "rgba(255,77,79,0.22)"
        : severity >= 12
          ? "rgba(245,166,35,0.20)"
          : "rgba(16,217,139,0.20)",
    );
    grad.addColorStop(1, "rgba(11,15,20,0)");
    ctx.fillStyle = grad;
    ctx.fill();
  }

  raf = requestAnimationFrame(draw);
  return () => cancelAnimationFrame(raf);
}
