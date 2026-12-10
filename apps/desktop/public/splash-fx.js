(function(){
  var ROOT_ID = "harpia-boot-splash";
  var STORAGE_KEY = "harpia.bootTheme.v1";
  var isLight = false;
  var bgColor = '#1d2024';

  function parseRgb(str) {
    if (!str) return null;
    var s = str.trim();
    if (s[0] === '#' && (s.length === 7 || s.length === 4)) {
      if (s.length === 4) {
        return [parseInt(s[1] + s[1], 16), parseInt(s[2] + s[2], 16), parseInt(s[3] + s[3], 16)];
      }
      return [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16)];
    }
    var m = s.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  }

  function applyStoredTheme() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        var t = JSON.parse(raw);
        if (t && typeof t === 'object') {
          var st = document.documentElement.style;
          if (typeof t.bg === 'string') { st.setProperty('--hb-bg', t.bg); bgColor = t.bg; }
          if (typeof t.border === 'string') st.setProperty('--hb-border', t.border);
          if (typeof t.fg === 'string') st.setProperty('--hb-fg', t.fg);
          if (typeof t.muted === 'string') st.setProperty('--hb-muted', t.muted);
          if (typeof t.accent === 'string') st.setProperty('--hb-accent', t.accent);
          if (t.mode === 'light') {
            isLight = true;
            if (!t.bg) bgColor = '#f6f7f9';
            st.setProperty('--hb-primary', typeof t.fg === 'string' ? t.fg : '#18181b');
            st.setProperty('--hb-primary-stroke', typeof t.fg === 'string' ? t.fg : '#18181b');
            st.setProperty('--hb-secondary', typeof t.muted === 'string' ? t.muted : '#64748b');
            st.setProperty('--hb-secondary-stroke', typeof t.muted === 'string' ? t.muted : '#64748b');
            st.setProperty('--hb-grid', 'rgba(15, 23, 42, 0.055)');
            st.setProperty('--hb-cross', 'rgba(15, 23, 42, 0.14)');
            st.setProperty('--hb-track', 'rgba(15, 23, 42, 0.09)');
            document.documentElement.setAttribute('data-harpia-boot-theme', 'light');
          }
        }
      }
    } catch (e) {}
    if (document.documentElement.getAttribute('data-harpia-boot-theme') === 'light') {
      isLight = true;
    }
  }

  function createRng() {
    var s = 0x9e3779b9;
    try {
      var buf = new Uint32Array(1);
      crypto.getRandomValues(buf);
      s = buf[0] || s;
    } catch (e) {
      s = ((Date.now() ^ (Math.random() * 0xffffffff)) >>> 0) || s;
    }
    function next() {
      s = (s + 0x6d2b79f5) >>> 0;
      var t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }
    return {
      next: next,
      range: function (a, b) { return a + (b - a) * next(); },
      int: function (a, b) { return Math.floor(a + (b - a + 1) * next()); }
    };
  }

  function startPcbCanvas() {
    applyStoredTheme();
    var reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced) return;

    var root = document.getElementById(ROOT_ID);
    if (!root) return;
    var canvas = root.querySelector('.hb-pcb-canvas');
    if (!canvas || !canvas.getContext) return;
    var ctx = canvas.getContext('2d');
    if (!ctx) return;

    var computedBg = getComputedStyle(root).backgroundColor;
    var bgRgb = parseRgb(bgColor) || parseRgb(computedBg) || (isLight ? [246, 247, 249] : [29, 32, 36]);
    var bgSolid = 'rgb(' + bgRgb[0] + ',' + bgRgb[1] + ',' + bgRgb[2] + ')';
    var bgZero = 'rgba(' + bgRgb[0] + ',' + bgRgb[1] + ',' + bgRgb[2] + ',0)';

    var pal = isLight
      ? {
          grid: 'rgba(15, 23, 42, 0.055)',
          warmRgb: '217, 83, 30',
          warmCore: '255, 130, 74',
          coolRgb: '30, 41, 59',
          coolCore: '15, 23, 42',
          blend: 'source-over',
          alphaBoost: 0.92
        }
      : {
          grid: 'rgba(255, 255, 255, 0.036)',
          warmRgb: '217, 83, 30',
          warmCore: '255, 238, 228',
          coolRgb: '188, 212, 244',
          coolCore: '255, 255, 255',
          blend: 'lighter',
          alphaBoost: 1.0
        };

    var rng = createRng();
    var CELL = 32;
    var DIRS = [
      { dx: 1, dy: 0 },
      { dx: 0, dy: 1 },
      { dx: -1, dy: 0 },
      { dx: 0, dy: -1 }
    ];
    var agents = [];
    var smdPads = [];
    var afterimages = [];
    var maxAgents = 10;

    function gridToPx(gx, gy, w, h) {
      var ox = Math.floor(w * 0.5) - CELL * 0.5;
      var oy = Math.floor(h * 0.5) - CELL * 0.5;
      return { x: ox + gx * CELL + 0.5, y: oy + gy * CELL + 0.5 };
    }

    function inRectDie(gx, gy) {
      return Math.abs(gx) <= 3 && Math.abs(gy) <= 3;
    }

    function createOneAgent(gx, gy, dirIdx, speed, tailCells, warm, stepsLeft, prewarm) {
      var d = DIRS[dirIdx];
      var a = {
        gx: gx,
        gy: gy,
        dirIdx: dirIdx,
        nx: gx + d.dx,
        ny: gy + d.dy,
        t: prewarm ? rng.range(0, 1) : 0,
        speed: speed,
        tailCells: tailCells,
        warm: warm,
        stepsLeft: stepsLeft,
        dying: false,
        fade: 1,
        history: [{ gx: gx, gy: gy }],
        visited: Object.create(null)
      };
      a.visited[gx + ',' + gy] = true;
      return a;
    }

    function spawnGroup(w, h, prewarm) {
      var maxGx = Math.max(4, Math.ceil((w * 0.5) / CELL) + 1);
      var maxGy = Math.max(3, Math.ceil((h * 0.5) / CELL) + 1);
      var edge = rng.int(0, 3);
      var gx = 0, gy = 0, dirIdx = 0;
      if (edge === 0) { gx = -maxGx; gy = rng.int(-maxGy + 2, maxGy - 2); dirIdx = 0; }
      else if (edge === 1) { gx = maxGx; gy = rng.int(-maxGy + 2, maxGy - 2); dirIdx = 2; }
      else if (edge === 2) { gy = -maxGy; gx = rng.int(-maxGx + 2, maxGx - 2); dirIdx = 1; }
      else { gy = maxGy; gx = rng.int(-maxGx + 2, maxGx - 2); dirIdx = 3; }

      var speed = rng.range(5.2, 8.8);
      var tail = rng.range(4.2, 7.6);
      var warm = rng.next() < 0.64;
      var steps = rng.int(9, 18);

      var list = [createOneAgent(gx, gy, dirIdx, speed, tail, warm, steps, prewarm)];
      if (agents.length + 2 <= maxAgents + 1 && rng.next() < 0.42) {
        var perp = DIRS[(dirIdx + 1) % 4];
        list.push(createOneAgent(gx + perp.dx, gy + perp.dy, dirIdx, speed, tail * 0.9, warm, steps, prewarm));
      }
      return list;
    }

    function chooseNext(a, w, h) {
      var maxGx = Math.max(4, Math.ceil((w * 0.5) / CELL) + 1);
      var maxGy = Math.max(3, Math.ceil((h * 0.5) / CELL) + 1);
      var cur = a.dirIdx;
      var rev = (cur + 2) % 4;
      var candidates = [];

      for (var i = 0; i < 4; i++) {
        if (i === rev) continue;
        var d = DIRS[i];
        var tx = a.gx + d.dx;
        var ty = a.gy + d.dy;
        if (Math.abs(tx) > maxGx + 1 || Math.abs(ty) > maxGy + 1) continue;
        if (a.visited[tx + ',' + ty] || inRectDie(tx, ty)) continue;
        candidates.push({ dirIdx: i, tx: tx, ty: ty, w: i === cur ? 0.65 : 0.25, diag: false });
      }

      if (rng.next() < 0.26) {
        var side = rng.next() < 0.5 ? (cur + 3) % 4 : (cur + 1) % 4;
        var dx2 = a.gx + DIRS[cur].dx + DIRS[side].dx;
        var dy2 = a.gy + DIRS[cur].dy + DIRS[side].dy;
        if (Math.abs(dx2) <= maxGx && Math.abs(dy2) <= maxGy && !inRectDie(dx2, dy2) && !a.visited[dx2 + ',' + dy2]) {
          candidates.push({ dirIdx: side, tx: dx2, ty: dy2, w: 0.24, diag: true });
        }
      }

      if (!candidates.length) return null;
      var total = 0;
      for (var c = 0; c < candidates.length; c++) total += candidates[c].w;
      var r = rng.next() * total;
      for (var c = 0; c < candidates.length; c++) {
        r -= candidates[c].w;
        if (r <= 0) return candidates[c];
      }
      return candidates[candidates.length - 1];
    }

    function step(dt, w, h) {
      while (agents.length < maxAgents) {
        var grp = spawnGroup(w, h, agents.length < maxAgents);
        for (var g = 0; g < grp.length; g++) agents.push(grp[g]);
      }
      for (var i = agents.length - 1; i >= 0; i--) {
        var a = agents[i];
        if (a.dying) {
          a.fade -= dt * 1.5;
          if (a.fade <= 0) agents.splice(i, 1);
          continue;
        }
        var segLen = Math.hypot(a.nx - a.gx, a.ny - a.gy) || 1;
        a.t += (a.speed * dt) / segLen;
        while (a.t >= 1 && !a.dying) {
          a.t -= 1;
          a.gx = a.nx;
          a.gy = a.ny;
          a.history.push({ gx: a.gx, gy: a.gy });
          if (a.history.length > 20) a.history.shift();
          a.visited[a.gx + ',' + a.gy] = true;
          a.stepsLeft -= 1;

          var prevDir = a.dirIdx;
          var next = a.stepsLeft > 0 ? chooseNext(a, w, h) : null;
          if (!next) {
            a.dying = true;
            smdPads.push({ gx: a.gx, gy: a.gy, warm: a.warm, age: 0, life: 0.95, terminal: true });
            afterimages.push({ pts: a.history.slice(), warm: a.warm, age: 0, life: 1.5 });
            break;
          }
          if (next.dirIdx !== prevDir || next.diag) {
            smdPads.push({ gx: a.gx, gy: a.gy, warm: a.warm, age: 0, life: 0.65, terminal: false });
          }
          a.dirIdx = next.dirIdx;
          a.nx = next.tx;
          a.ny = next.ty;
        }
      }
      for (var p = smdPads.length - 1; p >= 0; p--) {
        smdPads[p].age += dt;
        if (smdPads[p].age >= smdPads[p].life) smdPads.splice(p, 1);
      }
      for (var m = afterimages.length - 1; m >= 0; m--) {
        afterimages[m].age += dt;
        if (afterimages[m].age >= afterimages[m].life) afterimages.splice(m, 1);
      }
    }

    function draw(w, h) {
      ctx.clearRect(0, 0, w, h);

      var ox = Math.floor(w * 0.5) - CELL * 0.5;
      var oy = Math.floor(h * 0.5) - CELL * 0.5;
      ctx.save();
      ctx.lineWidth = 1;
      ctx.strokeStyle = pal.grid;
      ctx.beginPath();
      var startX = ((ox % CELL) + CELL) % CELL;
      for (var x = startX; x <= w; x += CELL) {
        ctx.moveTo(x + 0.5, 0);
        ctx.lineTo(x + 0.5, h);
      }
      var startY = ((oy % CELL) + CELL) % CELL;
      for (var y = startY; y <= h; y += CELL) {
        ctx.moveTo(0, y + 0.5);
        ctx.lineTo(w, y + 0.5);
      }
      ctx.stroke();

      ctx.globalCompositeOperation = pal.blend;
      ctx.lineCap = 'square';
      ctx.lineJoin = 'bevel';

      for (var m = 0; m < afterimages.length; m++) {
        var af = afterimages[m];
        var alpha = (1 - af.age / af.life) * 0.14 * pal.alphaBoost;
        if (af.pts.length < 2) continue;
        ctx.beginPath();
        var p0 = gridToPx(af.pts[0].gx, af.pts[0].gy, w, h);
        ctx.moveTo(p0.x, p0.y);
        for (var k = 1; k < af.pts.length; k++) {
          var pk = gridToPx(af.pts[k].gx, af.pts[k].gy, w, h);
          ctx.lineTo(pk.x, pk.y);
        }
        ctx.strokeStyle = 'rgba(' + (af.warm ? pal.warmRgb : pal.coolRgb) + ',' + alpha.toFixed(3) + ')';
        ctx.lineWidth = 1;
        ctx.stroke();
      }

      for (var i = 0; i < agents.length; i++) {
        var a = agents[i];
        var headGx = a.dying ? a.gx : a.gx + (a.nx - a.gx) * a.t;
        var headGy = a.dying ? a.gy : a.gy + (a.ny - a.gy) * a.t;
        var pts = a.history.slice();
        pts.push({ gx: headGx, gy: headGy });
        if (pts.length < 2) continue;

        var remaining = a.tailCells;
        var walked = 0;
        var rgb = a.warm ? pal.warmRgb : pal.coolRgb;
        var core = a.warm ? pal.warmCore : pal.coolCore;

        for (var s = pts.length - 1; s > 0 && remaining > 0; s--) {
          var pA = pts[s];
          var pB = pts[s - 1];
          var dLen = Math.hypot(pA.gx - pB.gx, pA.gy - pB.gy);
          if (dLen < 1e-4) continue;
          var take = Math.min(dLen, remaining);
          var frac = take / dLen;
          var endGx = pA.gx + (pB.gx - pA.gx) * frac;
          var endGy = pA.gy + (pB.gy - pA.gy) * frac;
          var a0 = Math.pow(Math.max(0, 1 - walked / a.tailCells), 1.65) * a.fade * pal.alphaBoost;
          var a1 = Math.pow(Math.max(0, 1 - (walked + take) / a.tailCells), 1.65) * a.fade * pal.alphaBoost;

          var pxA = gridToPx(pA.gx, pA.gy, w, h);
          var pxB = gridToPx(endGx, endGy, w, h);
          var grad = ctx.createLinearGradient(pxA.x, pxA.y, pxB.x, pxB.y);
          grad.addColorStop(0, 'rgba(' + rgb + ',' + (a0 * 0.92).toFixed(3) + ')');
          grad.addColorStop(1, 'rgba(' + rgb + ',' + (a1 * 0.92).toFixed(3) + ')');

          ctx.strokeStyle = grad;
          ctx.lineWidth = 3.5;
          ctx.globalAlpha = 0.2;
          ctx.beginPath();
          ctx.moveTo(pxA.x, pxA.y);
          ctx.lineTo(pxB.x, pxB.y);
          ctx.stroke();

          ctx.globalAlpha = 1;
          ctx.lineWidth = 1.3;
          ctx.beginPath();
          ctx.moveTo(pxA.x, pxA.y);
          ctx.lineTo(pxB.x, pxB.y);
          ctx.stroke();

          if (walked < 0.001) {
            var tipFrac = Math.min(1, 0.4 / Math.max(0.05, dLen));
            var tipX = pxA.x + (pxB.x - pxA.x) * tipFrac;
            var tipY = pxA.y + (pxB.y - pxA.y) * tipFrac;
            var tipG = ctx.createLinearGradient(pxA.x, pxA.y, tipX, tipY);
            tipG.addColorStop(0, 'rgba(' + core + ',' + (a.fade * 0.96 * pal.alphaBoost).toFixed(3) + ')');
            tipG.addColorStop(1, 'rgba(' + core + ',0)');
            ctx.strokeStyle = tipG;
            ctx.lineWidth = 1.65;
            ctx.beginPath();
            ctx.moveTo(pxA.x, pxA.y);
            ctx.lineTo(tipX, tipY);
            ctx.stroke();
          }

          walked += take;
          remaining -= take;
        }
      }

      for (var p = 0; p < smdPads.length; p++) {
        var pad = smdPads[p];
        var u = pad.age / pad.life;
        var env = Math.sin(Math.min(1, u) * Math.PI);
        var pp = gridToPx(pad.gx, pad.gy, w, h);
        var pRgb = pad.warm ? pal.warmRgb : pal.coolRgb;
        var pCore = pad.warm ? pal.warmCore : pal.coolCore;
        var sz = pad.terminal ? 5 : 3;
        ctx.strokeStyle = 'rgba(' + pRgb + ',' + (env * 0.78 * pal.alphaBoost).toFixed(3) + ')';
        ctx.lineWidth = 1;
        ctx.strokeRect(pp.x - sz * 0.5, pp.y - sz * 0.5, sz, sz);
        ctx.fillStyle = 'rgba(' + pCore + ',' + (env * 0.85 * pal.alphaBoost).toFixed(3) + ')';
        ctx.fillRect(pp.x - 1, pp.y - 1, 2, 2);
      }

      ctx.restore();

      var margin = 42;
      var topG = ctx.createLinearGradient(0, 0, 0, margin);
      topG.addColorStop(0, bgSolid);
      topG.addColorStop(1, bgZero);
      ctx.fillStyle = topG;
      ctx.fillRect(0, 0, w, margin);

      var botG = ctx.createLinearGradient(0, h - margin, 0, h);
      botG.addColorStop(0, bgZero);
      botG.addColorStop(1, bgSolid);
      ctx.fillStyle = botG;
      ctx.fillRect(0, h - margin, w, margin);

      var leftG = ctx.createLinearGradient(0, 0, margin, 0);
      leftG.addColorStop(0, bgSolid);
      leftG.addColorStop(1, bgZero);
      ctx.fillStyle = leftG;
      ctx.fillRect(0, 0, margin, h);

      var rightG = ctx.createLinearGradient(w - margin, 0, w, 0);
      rightG.addColorStop(0, bgZero);
      rightG.addColorStop(1, bgSolid);
      ctx.fillStyle = rightG;
      ctx.fillRect(w - margin, 0, margin, h);
    }

    var lastTs = 0;
    var markedLive = false;
    function tick(ts) {
      if (!document.body.contains(root) || root.classList.contains('is-leaving')) return;
      var rect = canvas.getBoundingClientRect();
      if (rect.width >= 2 && rect.height >= 2) {
        var dpr = Math.min(2, window.devicePixelRatio || 1);
        var pw = Math.round(rect.width * dpr);
        var ph = Math.round(rect.height * dpr);
        if (canvas.width !== pw || canvas.height !== ph) {
          canvas.width = pw;
          canvas.height = ph;
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        if (!lastTs) lastTs = ts;
        var dt = Math.min(0.05, Math.max(0.004, (ts - lastTs) / 1000));
        lastTs = ts;
        step(dt, rect.width, rect.height);
        draw(rect.width, rect.height);
        if (!markedLive) {
          markedLive = true;
          root.classList.add('is-pcb-live');
        }
      }
      requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startPcbCanvas, { once: true });
  } else {
    startPcbCanvas();
  }
})();