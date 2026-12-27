(function () {
  'use strict';

  var CFG = Object.assign({ endpoint: '', intervaloMs: 300, datoViejoMs: 3000 }, window.RADAR_CONFIG || {});
  var SIN_CONFIG = !CFG.endpoint;   // config.js sin URL, o con un error que impide cargarlo
  var VENTANA_MS = 60000;
  var MAX_PLAZAS = 5;

  var $ = function (id) { return document.getElementById(id); };
  var body = document.body;

  var BOARD = { libre: '#4C9A2A', quieto: '#2F45B5', movimiento: '#E35E24', calibrando: '#F2B705', viejo: '#8C877C', espera: '#8C877C' };
  var LEAF = [250, 248, 242];
  var TEXTO = { libre: 'Zona libre', quieto: 'Persona quieta', movimiento: 'En movimiento', calibrando: 'Calibrando', espera: 'Esperando datos' };
  var ICONO = { libre: '#ico-libre', quieto: '#fig-quieto', movimiento: '#fig-paso-a', calibrando: '#ico-calibrando', espera: '#ico-espera' };

  var nf1 = new Intl.NumberFormat('es-ES', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  var nf0 = new Intl.NumberFormat('es-ES', { maximumFractionDigits: 0 });

  var hist = [];
  var ultimo = null;        // último dato recibido
  var ultimoTs = 0;         // cuándo llegó el último dato NUEVO (reloj de este navegador)
  var ultimoTsServidor = 0; // "ts" de ese dato (reloj de AWS): solo sirve para saber si el dato cambió.
                            // No se compara con Date.now(): los relojes del PC y de AWS pueden diferir segundos.
  var errorEndpoint = false;
  var anunciado = '';
  var boardActual = '';
  var hoverX = null;

  // ---------- Hoja de acetato: alfa resuelto para cada separador ----------
  function hexRgb(h) { return [1, 3, 5].map(function (i) { return parseInt(h.substr(i, 2), 16); }); }
  function lum(rgb) {
    var c = rgb.map(function (v) { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  }
  function mezcla(a, board) { return LEAF.map(function (v, i) { return Math.round(a * v + (1 - a) * board[i]); }); }
  function resolverHoja(hex) {
    if (hex === boardActual) return;
    boardActual = hex;
    var board = hexRgb(hex), lo = 0.5, hi = 1;
    for (var k = 0; k < 14; k++) {           // búsqueda binaria: la hoja cae en una banda fija de luminancia
      var mid = (lo + hi) / 2;
      if (lum(mezcla(mid, board)) >= 0.8) hi = mid; else lo = mid;
    }
    var solid = mezcla(hi, board);
    var root = document.documentElement.style;
    root.setProperty('--leaf-a', hi.toFixed(3));
    root.setProperty('--leaf-solid', 'rgb(' + solid.join(' ') + ')');
  }

  // ---------- Plazas con monigotes ----------
  var plazas = [];
  (function crearPlazas() {
    var ol = $('slots'), html = '';
    for (var i = 0; i < MAX_PLAZAS; i++) {
      html += '<li class="slot vacia" style="--i:' + i + '"><div class="fig"><svg viewBox="0 0 60 140" aria-hidden="true">' +
        '<use class="pq" href="#fig-quieto"/><use class="pa" href="#fig-paso-a"/><use class="pb" href="#fig-paso-b"/>' +
        '</svg></div><div class="num">' + (i + 1) + '<small></small></div></li>';
    }
    ol.innerHTML = html;
    plazas = Array.prototype.slice.call(ol.children);
  })();

  function pintarPlazas(n) {
    plazas.forEach(function (li, i) {
      var ocupada = i < n, est = ocupada && i > 0;
      var antes = li.classList.contains('ocupada');
      li.classList.toggle('ocupada', ocupada);
      li.classList.toggle('vacia', !ocupada);
      li.classList.toggle('est', est);
      li.querySelector('small').textContent = est ? 'estimada' : '';
      if (ocupada && !antes) {
        li.classList.remove('entra'); void li.offsetWidth; li.classList.add('entra');
      }
    });
    $('slots').setAttribute('aria-label', n === 0 ? 'Plazas de la zona: todas vacías' :
      'Plazas de la zona: ' + n + ' ocupada' + (n > 1 ? 's, de la 2 en adelante estimadas' : ''));
  }

  // ---------- Formato ----------
  function fmt1(v) { return (v == null || !isFinite(v)) ? '–' : nf1.format(v); }
  function fmtDur(ms) {
    if (!ms || ms < 0) return '–';
    var s = Math.floor(ms / 1000), m = Math.floor(s / 60);
    return m ? m + ' min ' + (s % 60) + ' s' : s + ' s';
  }
  function fmtHace(ms) {
    if (ms < 0) ms = 0;
    if (ms < 10000) return 'hace ' + nf1.format(ms / 1000) + ' s';
    if (ms < 60000) return 'hace ' + Math.round(ms / 1000) + ' s';
    return 'hace ' + fmtDur(ms);
  }
  function tsDe(d) {
    if (d.ts == null) return Date.now();
    var t = typeof d.ts === 'number' ? d.ts : Date.parse(d.ts);
    if (t && t < 1e11) t *= 1000;            // segundos → ms
    return isFinite(t) && t > 0 ? t : Date.now();
  }

  // ---------- Pintado ----------
  function estadoVisible() { return ultimo ? ultimo.estado : 'espera'; }

  function pintar() {
    var ahora = Date.now();
    var edad = ultimoTs ? ahora - ultimoTs : Infinity;
    var viejo = !!ultimo && edad > CFG.datoViejoMs;
    var estado = estadoVisible();
    var d = ultimo || {};
    var calib = estado === 'calibrando';

    body.dataset.estado = estado;
    body.classList.toggle('viejo', viejo);
    body.classList.toggle('en-vivo', !!ultimo && !viejo);
    resolverHoja(BOARD[viejo ? 'viejo' : estado] || BOARD.espera);

    // Cabecera
    var haceHtml = '<span class="nw">' + fmtHace(edad) + '</span>';
    $('liveTexto').innerHTML = !ultimo ? (errorEndpoint ? 'Sin respuesta del endpoint' : 'Conectando…')
      : viejo ? 'Sin datos · último ' + haceHtml : 'En vivo · último dato ' + haceHtml;

    // Personas
    var n = (!ultimo || calib) ? 0 : Math.max(0, Math.min(MAX_PLAZAS, d.ahora | 0));
    var count = $('count');
    count.classList.toggle('calib', calib);
    if (calib) count.innerHTML = Math.round(d.calib || 0) + '<small>%</small>';
    else if (n > 1) count.innerHTML = n + '<small class="aprox">aprox.</small>';   // de 2 en adelante es una estimación
    else count.textContent = ultimo ? String(n) : '·';
    var palabra = TEXTO[estado] || estado;
    if (estado === 'quieto' && n > 1) palabra = 'Personas quietas';
    $('stateWord').textContent = palabra;
    $('stateIco').setAttribute('href', ICONO[estado] || ICONO.espera);
    pintarPlazas(n);

    $('calib').hidden = !calib;
    $('nota').hidden = calib;
    if (calib) {
      $('calibFill').style.width = (d.calib || 0) + '%';
      $('calibBar').setAttribute('aria-valuenow', Math.round(d.calib || 0));
    }

    // Fe de erratas
    var errata = $('errata');
    if (viejo) {
      errata.innerHTML = 'Sin datos del ESP32 desde ' + fmtHace(edad).replace('hace ', 'hace ') +
        '<small>Las cifras son el último valor recibido. Comprueba que la placa está encendida y tiene conexión.</small>';
      errata.hidden = false;
    } else if (SIN_CONFIG) {
      errata.innerHTML = 'Falta la URL del endpoint' +
        '<small>Pon la URL de la Lambda, entre comillas, en config.js.</small>';
      errata.hidden = false;
    } else if (!ultimo && errorEndpoint) {
      errata.innerHTML = 'No se puede leer el endpoint' +
        '<small>Revisa la URL en config.js y que el servidor permita peticiones desde este dominio (CORS).</small>';
      errata.hidden = false;
    } else {
      errata.hidden = true;
    }

    // Enlace
    $('dUltimo').textContent = ultimo ? fmtHace(edad) : '–';
    $('dTasa').textContent = ultimo ? nf0.format(d.tasa || 0) : '–';
    $('dCalidad').textContent = !ultimo ? '–' : d.tasa >= 20 ? 'Buena' : d.tasa >= 10 ? 'Justa' : 'Débil: revisa el hotspot';
    $('dOcupado').textContent = (ultimo && (estado === 'quieto' || estado === 'movimiento')) ? fmtDur(d.ocupadoMs) : '–';

    // Medidores
    medidor('mSenal', 'vSenal', 'uSenal', calib ? null : d.senal, d.umbralAlto);
    medidor('mDesplaz', 'vDesplaz', 'uDesplaz', calib ? null : d.desplaz, d.umbralDesplaz);

    pintarRiel(estado, viejo);
    dibujarGrafica();
    anunciar(estado, n, viejo);
  }

  function medidor(id, idV, idU, v, umbral) {
    var el = $(id);
    var max = Math.max((umbral || 1) * 2, v || 0, 1);
    el.querySelector('.meter-fill').style.width = (v == null ? 0 : Math.min(100, v / max * 100)) + '%';
    el.querySelector('.meter-mark').style.left = (umbral ? Math.min(100, umbral / max * 100) : 0) + '%';
    el.classList.toggle('sobre', v != null && umbral != null && v > umbral);
    $(idV).textContent = fmt1(v);
    $(idU).textContent = fmt1(umbral);
  }

  function pintarRiel(estado, viejo) {
    var lim = Date.now() - VENTANA_MS, cuenta = {}, total = 0;
    hist.forEach(function (p) { if (p.t >= lim) { cuenta[p.estado] = (cuenta[p.estado] || 0) + 1; total++; } });
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (tab) {
      var k = tab.dataset.tab, pct = total ? (cuenta[k] || 0) / total * 100 : 0;
      tab.style.setProperty('--share', (pct / 10 + 0.001).toFixed(3));
      tab.querySelector('.tab-pct').textContent = Math.round(pct) + ' %';
      tab.classList.toggle('actual', k === estado && !viejo);
      tab.classList.toggle('corta', pct < 12 && !(k === estado && !viejo));
      tab.setAttribute('aria-label', (TEXTO[k] || k) + ': ' + Math.round(pct) + ' % del último minuto' + (k === estado ? ', estado actual' : ''));
    });
  }

  function anunciar(estado, n, viejo) {
    var t = viejo ? 'Sin datos recientes del ESP32' :
      estado === 'libre' ? 'Zona libre' :
      estado === 'calibrando' ? 'Calibrando' :
      estado === 'espera' ? '' :
      (n === 1 ? '1 persona, ' : 'unas ' + n + ' personas (estimación), ') + (estado === 'movimiento' ? 'en movimiento' : 'quieta' + (n > 1 ? 's' : ''));
    if (t !== anunciado) { anunciado = t; $('anuncio').textContent = t; }
  }

  // ---------- Gráfica ----------
  function pasoBonito(raw) {
    var p = Math.pow(10, Math.floor(Math.log10(raw))), op = [1, 2, 2.5, 5, 10];
    for (var i = 0; i < op.length; i++) if (op[i] * p >= raw) return op[i] * p;
    return 10 * p;
  }
  var SERIES = [
    { k: 'senal', color: 'var(--ink)', nombre: 'Movimiento' },
    { k: 'desplaz', color: 'var(--sienna)', nombre: 'Persona quieta' }
  ];

  function dibujarGrafica() {
    var wrap = $('chart'), svg = wrap.querySelector('svg'), tip = wrap.querySelector('.tip');
    var W = Math.max(280, wrap.clientWidth), H = 200;
    if (innerWidth > 1180) {   // en proyector, la gráfica cabe entera en la primera pantalla
      var arriba = wrap.getBoundingClientRect().top + scrollY;
      H = Math.round(Math.max(100, Math.min(260, innerHeight - arriba - 54)));
    }
    var m = { l: 38, r: 6, t: 14, b: 26 }, pw = W - m.l - m.r, ph = H - m.t - m.b;
    var now = Date.now(), t0 = now - VENTANA_MS;
    var X = function (t) { return m.l + (t - t0) / VENTANA_MS * pw; };
    var pts = hist.filter(function (p) { return p.estado !== 'calibrando'; });
    var refs = [];
    if (ultimo && ultimo.estado !== 'calibrando') {
      if (isFinite(ultimo.umbralAlto)) refs.push({ v: ultimo.umbralAlto, nombre: 'Umbral de movimiento' });
      if (isFinite(ultimo.umbralDesplaz)) refs.push({ v: ultimo.umbralDesplaz, nombre: 'Umbral de persona quieta' });
    }
    var max = 1;
    pts.forEach(function (p) { SERIES.forEach(function (s) { if (p[s.k] > max) max = p[s.k]; }); });
    refs.forEach(function (r) { if (r.v > max) max = r.v; });
    var paso = pasoBonito(max / 4), yMax = Math.ceil(max * 1.05 / paso) * paso;
    var Y = function (v) { return m.t + ph - Math.max(0, Math.min(v, yMax)) / yMax * ph; };

    var o = '<defs><clipPath id="clipG"><rect x="' + m.l + '" y="0" width="' + pw + '" height="' + H + '"/></clipPath></defs>';
    for (var v = 0; v <= yMax + 1e-9; v += paso) {
      var y = Y(v);
      o += '<line x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + y + '" y2="' + y + '" stroke="var(--ink)" stroke-opacity="' + (v === 0 ? 0.6 : 0.12) + '"/>';
      o += '<text x="' + (m.l - 7) + '" y="' + (y + 4) + '" text-anchor="end">' + nf1.format(v).replace(',0', '') + '</text>';
    }
    [60, 45, 30, 15, 0].forEach(function (s) {
      o += '<text x="' + X(now - s * 1000) + '" y="' + (H - 6) + '" text-anchor="' + (s === 60 ? 'start' : s === 0 ? 'end' : 'middle') + '">' + (s === 0 ? 'ahora' : '−' + s + ' s') + '</text>';
    });
    var ry = refs.map(function (r) { return { r: r, y: Y(r.v) }; }).sort(function (a, b) { return a.y - b.y; });
    ry.forEach(function (it, i) {
      var below = i > 0 && Math.abs(it.y - ry[i - 1].y) < 18;
      o += '<line x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + it.y + '" y2="' + it.y + '" stroke="var(--ink-2)" stroke-width="1.5" stroke-dasharray="6 5"/>';
      o += '<text class="ref-label" x="' + (m.l + 8) + '" y="' + (below ? it.y + 16 : it.y - 7) + '" text-anchor="start">' + it.r.nombre + ' · ' + fmt1(it.r.v) + '</text>';
    });
    o += '<g clip-path="url(#clipG)">';
    SERIES.forEach(function (s) {
      var d = '';
      pts.forEach(function (p, i) {
        var corte = i === 0 || p.t - pts[i - 1].t > 2000;
        d += (corte ? 'M' : 'L') + X(p.t).toFixed(1) + ' ' + Y(p[s.k]).toFixed(1);
      });
      if (d) o += '<path d="' + d + '" fill="none" stroke="' + s.color + '" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>';
    });
    o += '</g>';
    var last = pts[pts.length - 1];
    if (last && now - last.t < CFG.datoViejoMs) {
      SERIES.forEach(function (s) {
        o += '<circle cx="' + X(last.t) + '" cy="' + Y(last[s.k]) + '" r="4.5" fill="' + s.color + '" stroke="var(--leaf-solid)" stroke-width="2"/>';
      });
    }

    tip.hidden = true;
    if (hoverX != null && hoverX >= m.l && hoverX <= W - m.r && pts.length) {
      var th = t0 + (hoverX - m.l) / pw * VENTANA_MS, best = null, bd = Infinity;
      pts.forEach(function (p) { var dd = Math.abs(p.t - th); if (dd < bd) { bd = dd; best = p; } });
      if (best && bd < 2000) {
        var bx = X(best.t);
        o += '<line x1="' + bx + '" x2="' + bx + '" y1="' + m.t + '" y2="' + (m.t + ph) + '" stroke="var(--ink)" stroke-width="1"/>';
        var html = '<div class="t">hace ' + Math.max(0, Math.round((now - best.t) / 1000)) + ' s · ' + (TEXTO[best.estado] || '') + '</div>';
        SERIES.forEach(function (s) {
          o += '<circle cx="' + bx + '" cy="' + Y(best[s.k]) + '" r="4.5" fill="' + s.color + '" stroke="var(--leaf-solid)" stroke-width="2"/>';
          html += '<div class="row"><span>' + s.nombre + '</span><b>' + fmt1(best[s.k]) + '</b></div>';
        });
        tip.innerHTML = html;
        tip.hidden = false;
        var tw = tip.offsetWidth;
        tip.style.left = (bx + 14 + tw > W ? bx - 14 - tw : bx + 14) + 'px';
        tip.style.top = m.t + 'px';
      }
    }
    o += '<rect x="' + m.l + '" y="0" width="' + pw + '" height="' + H + '" fill="transparent"/>';
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.setAttribute('height', H);
    svg.innerHTML = o;
  }

  var gsvg = $('chart').querySelector('svg');
  function mover(e) { var r = gsvg.getBoundingClientRect(); hoverX = (e.clientX - r.left) * (gsvg.viewBox.baseVal.width / r.width); dibujarGrafica(); }
  gsvg.addEventListener('pointermove', mover);
  gsvg.addEventListener('pointerdown', mover);
  gsvg.addEventListener('pointerleave', function () { hoverX = null; dibujarGrafica(); });
  window.addEventListener('resize', dibujarGrafica);

  // ---------- Datos ----------
  function recibir(d) {
    var t = tsDe(d);
    if (ultimo && t === ultimoTsServidor) return;   // mismo dato que ya teníamos: el ESP32 no ha enviado nada nuevo
    ultimo = d;
    ultimoTsServidor = t;
    ultimoTs = Date.now();
    hist.push({ t: Date.now(), estado: d.estado, senal: +d.senal || 0, desplaz: +d.desplaz || 0, ahora: d.ahora | 0 });
    var lim = Date.now() - VENTANA_MS - 3000;
    while (hist.length && hist[0].t < lim) hist.shift();
  }

  function consultar() {
    var ctl = new AbortController();
    var to = setTimeout(function () { ctl.abort(); }, 2500);
    return fetch(CFG.endpoint, { cache: 'no-store', signal: ctl.signal })
      .then(function (r) {
        clearTimeout(to);
        if (r.status === 404) return null;           // el endpoint responde, pero el ESP32 aún no ha enviado nada
        if (!r.ok) throw new Error(r.status);
        return r.json();
      });
  }

  function bucle() {
    consultar()
     .then(function (d) { errorEndpoint = false; if (d) recibir(d); })
     .catch(function () { errorEndpoint = true; })
     .then(function () { pintar(); setTimeout(bucle, CFG.intervaloMs); });
  }

  setInterval(pintar, 250);                    // "hace X s" y detección de silencio aunque no lleguen datos
  pintar();
  if (!SIN_CONFIG) bucle();
})();
