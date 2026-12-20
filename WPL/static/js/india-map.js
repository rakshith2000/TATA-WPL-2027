/* ==========================================================================
   WPL 2027 · Home · 3D India map
   A tilted, extruded map of India with every state drawn, and one glowing pin
   per franchise at its home city. Drag to rotate, tap a logo to fly to the
   team and open its card.

   Three.js draws the land; the logo badges are plain HTML buttons that follow
   their 3D anchor every frame, so they stay crisp, focusable and clickable.

   State outlines come from static/data/india-states.json: DataMeet's India
   state boundaries (github.com/datameet/maps), simplified for the web and
   with the island territories left out. Each state is its own extruded mesh;
   a franchise's home state takes the team colour, the rest stay slate.
   ========================================================================== */
(function () {
  'use strict';

  var root = document.getElementById('hmMap');
  var dataEl = document.getElementById('hmMapData');
  if (!root || !dataEl || !window.THREE) { if (root) root.classList.add('is-fallback'); return; }

  fetch(root.getAttribute('data-geo'))
    .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
    .then(function (geo) { boot(geo.states); })
    .catch(function () { root.classList.add('is-fallback'); });

  function boot(STATES) {
  var THREE = window.THREE;
  var TEAMS = JSON.parse(dataEl.textContent);
  var stage = root.querySelector('.hm-map__stage');
  var canvas = root.querySelector('.hm-map__canvas');
  var badgeLayer = root.querySelector('.hm-map__badges');
  var panel = root.querySelector('.hm-map__panel');
  var resetBtn = root.querySelector('[data-map-reset]');
  var legendLinks = root.querySelectorAll('[data-map-team]');
  var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* Which state(s) each franchise colours in: state name -> team code, built
     from each team's `states` list (teams.home in config.json). Names are as
     they appear in the boundary file, which spells a few of them its own way. */
  var HOME_STATES = {};
  TEAMS.forEach(function (t) { (t.states || []).forEach(function (s) { HOME_STATES[s] = t.code; }); });

  /* Where a team's page and fixture list live. The page supplies the URL
     patterns, with {code} standing for the team code, so the routes are not
     assumed here. */
  var TEAM_URL = root.getAttribute('data-team-url') || '/teams/{code}';
  var FIXTURES_URL = root.getAttribute('data-fixtures-url') || '/fixtures?fteam={code}';
  function urlFor(pattern, code) { return pattern.replace('{code}', encodeURIComponent(code)); }

  var LON0 = 82.5, LAT0 = 22.5, KX = 0.92;      // flatten longitude a little so India isn't stretched
  function proj(lon, lat) { return { x: (lon - LON0) * KX, y: lat - LAT0 }; }

  var DEPTH = 0.4, TOP = DEPTH;               // a slab, not a block
  var DEFAULT_TILT = 0.62, TILT_MIN = 0.25, TILT_MAX = 1.15, YAW_LIMIT = 1.0;
  var UZ_MIN = 0.55, UZ_MAX = 1.4;            // viewer zoom limits: nearest .. furthest

  /* ---------------------------------------------------------------- renderer */
  var renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: true, alpha: true });
  } catch (e) {
    root.classList.add('is-fallback');
    return;
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));

  var scene = new THREE.Scene();
  var camera = new THREE.PerspectiveCamera(32, 1, 0.1, 400);
  var spinG = new THREE.Group();          // swings the whole map about the vertical axis
  var tiltG = new THREE.Group();          // leans the map back from the viewer
  var land = new THREE.Group();           // offset so the focused point sits on the axis
  scene.add(spinG); spinG.add(tiltG); tiltG.add(land);

  scene.add(new THREE.AmbientLight(0xffffff, 0.85));
  var sun = new THREE.DirectionalLight(0xffffff, 0.9); sun.position.set(-14, 22, 34); scene.add(sun);
  var rim = new THREE.DirectionalLight(0x6aa8ff, 0.5); rim.position.set(20, -10, 8); scene.add(rim);

  /* -------------------------------------------------------------------- land */
  var teamColor = {};
  TEAMS.forEach(function (t) { teamColor[t.code] = new THREE.Color(t.state_color || t.color); });

  var SLATE = new THREE.Color(0x2a2e3a);
  var minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
  var lineMat = new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.34 });
  /* side walls: burnt orange, deliberately darker and redder than SRH's bright orange */
  var edgeMat = new THREE.MeshStandardMaterial({ color: 0xc2410c, emissive: 0x5c1d05, emissiveIntensity: 0.6, roughness: 0.55 });

  function ringPoints(flat) {
    var pts = [];
    for (var i = 0; i < flat.length; i += 2) {
      var q = proj(flat[i], flat[i + 1]);
      pts.push(new THREE.Vector2(q.x, q.y));
      if (q.x < minX) minX = q.x; if (q.x > maxX) maxX = q.x;
      if (q.y < minY) minY = q.y; if (q.y > maxY) maxY = q.y;
    }
    return pts;
  }

  STATES.forEach(function (st) {
    var code = HOME_STATES[st.n];
    /* unlit, so a state shows exactly the colour in config.json (c1) with no
       lighting, tint or fade applied to it */
    var top = new THREE.MeshBasicMaterial({ color: code ? teamColor[code] : SLATE });
    st.p.forEach(function (rings) {
      var outer = ringPoints(rings[0]);
      var shape = new THREE.Shape(outer);
      for (var h = 1; h < rings.length; h++) shape.holes.push(new THREE.Path(ringPoints(rings[h])));
      var geo = new THREE.ExtrudeGeometry(shape, { depth: DEPTH, bevelEnabled: false, curveSegments: 1 });
      var mesh = new THREE.Mesh(geo, [top, edgeMat]);
      mesh.userData.state = st.n;
      land.add(mesh);

      /* state border, drawn just above the top face */
      var pts3 = outer.map(function (p) { return new THREE.Vector3(p.x, p.y, TOP + 0.015); });
      land.add(new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(pts3), lineMat));
    });
  });

  var SPAN_W = maxX - minX, SPAN_H = maxY - minY;
  /* centre the country on the turntable's axis */
  var CX = (minX + maxX) / 2, CY = (minY + maxY) / 2;

  /* --------------------------------------------------------------- pins/rings */
  var pins = [];
  var stemGeo = new THREE.CylinderGeometry(0.026, 0.026, 1, 6);
  var ringGeo = new THREE.RingGeometry(0.42, 0.56, 48);

  TEAMS.forEach(function (t) {
    var p = proj(t.lon, t.lat), lift = t.lift || 2.6;
    var anchor = new THREE.Object3D(); anchor.position.set(p.x, p.y, TOP + lift); land.add(anchor);

    var stem = new THREE.Mesh(stemGeo, new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.85 }));
    stem.rotation.x = Math.PI / 2; stem.scale.y = lift; stem.position.set(p.x, p.y, TOP + lift / 2); land.add(stem);

    var rings = [0, 0.5].map(function (ph) {
      var m = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({ color: t.ring_color || t.color, transparent: true, opacity: 0.6, depthWrite: false, side: THREE.DoubleSide }));
      m.position.set(p.x, p.y, TOP + 0.04); land.add(m);
      return { mesh: m, phase: ph };
    });

    var el = document.createElement('button');
    el.type = 'button'; el.className = 'hm-map__badge'; el.setAttribute('data-team', t.code);
    el.style.setProperty('--tc', t.color);
    el.style.setProperty('--team-a', t.grad_a);
    el.style.setProperty('--team-b', t.grad_b);
    el.setAttribute('aria-label', t.name + ' — ' + t.city + '. Open team card.');
    el.innerHTML = '<img src="/static/images/squad_logos/' + t.code + '.png" alt="" draggable="false">' +
                   '<span class="hm-map__tag">' + t.city + '</span>';
    badgeLayer.appendChild(el);

    pins.push({ team: t, anchor: anchor, stem: stem, rings: rings, el: el, home: { x: p.x - CX, y: p.y - CY } });
  });

  /* ------------------------------------------------------------------- state */
  var S = {   // current values, eased towards the targets
    yaw: -0.55, tilt: DEFAULT_TILT, zoom: 1.45, uz: 1, px: 0, py: 0, shift: 0
  };
  var T = { yaw: 0, tilt: DEFAULT_TILT, zoom: 1, uz: 1, px: 0, py: 0, shift: 0 };
  var selected = null, idleSince = performance.now(), baseDist = 60, W = 0, H = 0;

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
  function isNarrow() { return W < 720; }

  function fit() {
    W = stage.clientWidth; H = stage.clientHeight;
    if (!W || !H) return;
    renderer.setSize(W, H, false);
    camera.aspect = W / H;
    var th = Math.tan(camera.fov * Math.PI / 360);
    var dH = (SPAN_H * 1.06) / (2 * th), dW = (SPAN_W * 1.12) / (2 * th * camera.aspect);
    baseDist = Math.max(dH, dW);
    if (selected) T.shift = focusShift();      // the stage changed shape under an open card
  }

  function applyView() {
    spinG.rotation.y = S.yaw + sway;          // drag right -> the near side of the map follows the pointer right
    tiltG.rotation.x = -S.tilt;
    land.position.set(-(S.px + CX), -(S.py + CY), 0);
    camera.position.set(0, 0, baseDist * S.zoom * S.uz);
    camera.lookAt(0, 0, 0);
    var ox = 0, oy = 0;
    if (S.shift) { if (isNarrow()) oy = S.shift * H; else ox = S.shift * W; }
    if (ox || oy) camera.setViewOffset(W, H, ox, oy, W, H); else camera.clearViewOffset();
    camera.updateProjectionMatrix();
  }

  /* ----------------------------------------------------------------- panel */
  function esc(s) { var d = document.createElement('div'); d.textContent = s == null ? '' : s; return d.innerHTML; }

  function openPanel(t) {
    var titles = t.titles && t.titles.length
      ? t.titles.length + '× · ' + t.titles.join(', ') : 'Yet to win';
    panel.style.setProperty('--tc', t.color);
    panel.style.setProperty('--team-a', t.grad_a);
    panel.style.setProperty('--team-b', t.grad_b);
    panel.innerHTML =
      '<button type="button" class="hm-map__close" aria-label="Close team card" data-map-close>' +
        '<span class="material-icons-round" aria-hidden="true">close</span></button>' +
      '<div class="hm-map__phead">' +
        '<span class="hm-map__crest"><img src="/static/images/squad_logos/' + esc(t.code) + '.png" alt=""></span>' +
        '<div><span class="hm-map__pcity"><span class="material-icons-round" aria-hidden="true">place</span>' + esc(t.city) + '</span>' +
        '<h3>' + esc(t.name) + '</h3></div></div>' +
      (t.rank ? '<div class="hm-map__pstats">' +
        '<div><b>#' + t.rank + '</b><span>Rank</span></div>' +
        '<div><b>' + t.played + '</b><span>P</span></div>' +
        '<div><b>' + t.won + '</b><span>W</span></div>' +
        '<div><b>' + t.lost + '</b><span>L</span></div>' +
        '<div><b>' + t.points + '</b><span>Pts</span></div>' +
        '<div><b>' + esc(t.nrr || '—') + '</b><span>NRR</span></div></div>' : '') +
      '<dl class="hm-map__pinfo">' +
        '<div><dt>Captain</dt><dd>' + esc(t.captain) + '</dd></div>' +
        '<div><dt>Head coach</dt><dd>' + esc(t.coach) + '</dd></div>' +
        '<div><dt>Home ground</dt><dd>' + esc(t.venue) + '</dd></div>' +
        '<div><dt>Owner</dt><dd>' + esc(t.owner) + '</dd></div>' +
        '<div><dt>Titles</dt><dd>' + esc(titles) + '</dd></div></dl>' +
      '<div class="hm-map__pcta">' +
        '<a href="' + esc(urlFor(TEAM_URL, t.code)) + '">Full squad</a>' +
        '<a class="is-ghost" href="' + esc(urlFor(FIXTURES_URL, t.code)) + '">Fixtures</a></div>';
    panel.hidden = false;
    requestAnimationFrame(function () { panel.classList.add('is-open'); });
  }

  function closePanel() {
    panel.classList.remove('is-open');
    setTimeout(function () { if (!selected) panel.hidden = true; }, 260);
  }

  /* --------------------------------------------------------------- selection */

  /* How far to slide the view so the chosen team sits in the middle of what the
     card leaves uncovered: left of it on a wide stage, above it on a narrow one.
     The numbers mirror the panel's CSS (width 340px, or 46% high on a phone). */
  function focusShift() {
    if (isNarrow()) return Math.min(360, 0.46 * H) / 2 / H;
    return Math.min(340 + 28, W * 0.8) / 2 / W;
  }

  function select(code) {
    var pin = pins.filter(function (p) { return p.team.code === code; })[0];
    if (!pin) return;
    selected = pin;
    T.px = pin.home.x; T.py = pin.home.y; T.zoom = 0.42; T.uz = 1; T.yaw = 0;
    T.tilt = Math.min(Math.max(S.tilt, 0.5), 0.95);
    T.shift = focusShift();
    root.classList.add('has-selection');
    pins.forEach(function (p) { p.el.classList.toggle('is-active', p === pin); });
    legendLinks.forEach(function (a) { a.classList.toggle('is-active', a.getAttribute('data-map-team') === code); });
    openPanel(pin.team);
    idleSince = performance.now();
  }

  function reset() {
    selected = null;
    T.px = 0; T.py = 0; T.zoom = 1; T.uz = 1; T.yaw = 0; T.tilt = DEFAULT_TILT; T.shift = 0;
    root.classList.remove('has-selection');
    pins.forEach(function (p) { p.el.classList.remove('is-active'); });
    legendLinks.forEach(function (a) { a.classList.remove('is-active'); });
    closePanel();
    idleSince = performance.now();
  }

  function toggle(code) {
    if (selected && selected.team.code === code) reset(); else select(code);
  }

  /* A mouse or touch press on a badge is resolved on pointerup (see endDrag):
     the stage captures the pointer for dragging, which re-targets the click
     away from the badge. This handler is for keyboard activation. */
  var lastPointerPick = 0;
  badgeLayer.addEventListener('click', function (e) {
    var b = e.target.closest('.hm-map__badge');
    if (!b || dragMoved > 6 || Date.now() - lastPointerPick < 500) return;
    toggle(b.getAttribute('data-team'));
  });
  panel.addEventListener('click', function (e) { if (e.target.closest('[data-map-close]')) reset(); });
  if (resetBtn) resetBtn.addEventListener('click', reset);
  legendLinks.forEach(function (a) {
    a.addEventListener('click', function (e) {
      e.preventDefault(); select(a.getAttribute('data-map-team'));
      stage.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'nearest' });
    });
  });
  root.addEventListener('keydown', function (e) { if (e.key === 'Escape' && selected) reset(); });

  /* ------------------------------------------------------------------- drag */
  var dragging = false, lastX = 0, lastY = 0, dragMoved = 0, velYaw = 0, sway = 0, downBadge = null;
  var pointers = {}, pinching = false, pinchDist = 0;

  function pointerCount() { return Object.keys(pointers).length; }
  function pinchSpan() {
    var ids = Object.keys(pointers), a = pointers[ids[0]], b = pointers[ids[1]];
    return Math.hypot(a.x - b.x, a.y - b.y) || 1;
  }

  stage.addEventListener('pointerdown', function (e) {
    if (e.target.closest('.hm-map__panel, .hm-map__reset, .hm-map__hint, .hm-map__zoom')) return;
    pointers[e.pointerId] = { x: e.clientX, y: e.clientY };
    try { stage.setPointerCapture(e.pointerId); } catch (err) { /* synthetic pointer */ }

    if (pointerCount() === 2) {                 // a second finger turns the drag into a pinch
      pinching = true; dragging = false; downBadge = null; dragMoved = 999;
      pinchDist = pinchSpan();
      return;
    }
    downBadge = e.target.closest('.hm-map__badge');
    dragging = true; dragMoved = 0; lastX = e.clientX; lastY = e.clientY; velYaw = 0;
    stage.classList.add('is-dragging');
  });

  stage.addEventListener('pointermove', function (e) {
    if (pointers[e.pointerId]) pointers[e.pointerId] = { x: e.clientX, y: e.clientY };

    if (pinching && pointerCount() >= 2) {
      var span = pinchSpan();
      setZoom(T.uz * pinchDist / span, true);   // fingers apart -> closer
      pinchDist = span;
      idleSince = performance.now();
      return;
    }
    if (!dragging) return;
    var dx = e.clientX - lastX, dy = e.clientY - lastY;
    lastX = e.clientX; lastY = e.clientY; dragMoved += Math.abs(dx) + Math.abs(dy);
    T.yaw = clamp(T.yaw + dx * 0.0045, -YAW_LIMIT, YAW_LIMIT);
    S.yaw = T.yaw; velYaw = dx * 0.0045;
    T.tilt = clamp(T.tilt - dy * 0.005, TILT_MIN, TILT_MAX); S.tilt = T.tilt;   // up/down, mouse and touch alike
    idleSince = performance.now();
  });

  function endDrag(e) {
    var wasTracked = !!pointers[e.pointerId];
    delete pointers[e.pointerId];
    try { stage.releasePointerCapture(e.pointerId); } catch (err) { /* already released */ }

    if (pinching) {                             // lifting one finger ends the pinch, not starts a drag
      if (pointerCount() < 2) { pinching = false; stage.classList.remove('is-dragging'); }
      setTimeout(function () { dragMoved = 0; }, 0);
      return;
    }
    if (!dragging || !wasTracked) return;
    dragging = false; stage.classList.remove('is-dragging');
    if (e.type === 'pointerup' && downBadge && dragMoved <= 6) {
      lastPointerPick = Date.now();
      toggle(downBadge.getAttribute('data-team'));
    } else if (!reduceMotion) {
      T.yaw = clamp(T.yaw + velYaw * 6, -YAW_LIMIT, YAW_LIMIT);
    }
    downBadge = null;
    setTimeout(function () { dragMoved = 0; }, 0);
  }
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);

  /* ------------------------------------------------------------------- zoom
     uz is the viewer's own zoom, on top of the fly-in zoom a selection sets:
     below 1 is closer. The wheel, the pinch and the +/- buttons all feed it. */
  function setZoom(v, instant) {
    T.uz = clamp(v, UZ_MIN, UZ_MAX);
    if (instant || reduceMotion) S.uz = T.uz;
  }

  stage.addEventListener('wheel', function (e) {
    if (e.target.closest('.hm-map__panel')) return;
    var dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
    var next = clamp(T.uz * Math.exp(dy * 0.0013), UZ_MIN, UZ_MAX);
    if (next === T.uz) return;                  // already at the limit: let the page scroll on
    e.preventDefault();
    T.uz = next; idleSince = performance.now();
  }, { passive: false });

  root.querySelectorAll('[data-map-zoom]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      setZoom(T.uz * (btn.getAttribute('data-map-zoom') === 'in' ? 0.78 : 1.28));
      idleSince = performance.now();
    });
  });

  /* ------------------------------------------------------------------- loop */
  var visible = true, last = performance.now(), v3 = new THREE.Vector3();

  function frame(now) {
    requestAnimationFrame(frame);
    if (!visible || document.hidden || !W) return;
    var dt = Math.min(0.05, (now - last) / 1000); last = now;
    var k = reduceMotion ? 1 : 1 - Math.exp(-dt * 6);
    ['yaw', 'tilt', 'zoom', 'uz', 'px', 'py', 'shift'].forEach(function (key) { S[key] += (T[key] - S[key]) * k; });

    sway = (!reduceMotion && !selected && !dragging && now - idleSince > 3500)
      ? Math.sin(now * 0.00042) * 0.11 : 0;
    applyView();

    var t = now * 0.00065;
    pins.forEach(function (p) {
      p.rings.forEach(function (r) {
        var f = (t + r.phase) % 1;
        r.mesh.scale.setScalar(1 + f * 2.3);
        r.mesh.material.opacity = 0.65 * (1 - f);
      });
    });

    scene.updateMatrixWorld(true);
    pins.forEach(function (p) {
      p.anchor.getWorldPosition(v3);
      var dist = camera.position.distanceTo(v3);
      v3.project(camera);
      var sx = (v3.x * 0.5 + 0.5) * W, sy = (-v3.y * 0.5 + 0.5) * H;
      var sc = clamp(baseDist / dist, 0.82, 1.18) * (isNarrow() ? 0.82 : 1);
      p.el.style.transform = 'translate3d(' + sx.toFixed(1) + 'px,' + sy.toFixed(1) + 'px,0) translate(-50%,-50%) scale(' + sc.toFixed(3) + ')';
      p.el.style.zIndex = (p === selected ? 20000 : 10000 - Math.round(dist * 40));
    });

    renderer.render(scene, camera);
  }

  /* ------------------------------------------------------------- lifecycle */
  if (window.ResizeObserver) new ResizeObserver(fit).observe(stage);
  else window.addEventListener('resize', fit);
  fit();

  if (window.IntersectionObserver) {
    new IntersectionObserver(function (en) { visible = en[0].isIntersecting; }, { rootMargin: '120px' }).observe(stage);
  }

  /* land on the default view with a short fly-in */
  if (reduceMotion) { S.yaw = 0; S.zoom = 1; }
  root.classList.add('is-ready');
  requestAnimationFrame(frame);
  }
})();
 