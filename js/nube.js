/* =====================================================================
   NUBE.JS — Motor de guardado en la nube para Libro de Caja
   ---------------------------------------------------------------------
   Sincroniza cada sección (módulo) con un repositorio PRIVADO de GitHub,
   igual que la app de "Disponibilidad de Salario". La conexión (usuario,
   repositorio, rama y token) se guarda en localStorage bajo la clave
   compartida "agesp_gh_config", de modo que configurarla una vez la deja
   lista para todas las secciones y para todos los dispositivos.

   - Guarda SIEMPRE primero en el dispositivo (localStorage del módulo).
   - Sube a GitHub poco después del último cambio (agrupa ráfagas).
   - Si falla o no hay internet, queda pendiente y reintenta solo.
   - Control de versión: al abrir/poll consulta la nube y, si otro
     dispositivo escribió algo más reciente, lo descarga solo.
   - Un archivo por módulo dentro del repositorio: datos-<modulo>.json

   Uso:
     Nube.init({ modulo:'operaciones', datos:()=>DATA, alRecibir:d=>{...} });
     Nube.guardar();
   ===================================================================== */
(function () {
  'use strict';

  var CONFIG_KEY = 'agesp_gh_config';   // compartida con Disponibilidad de Salario
  var CARPETA = 'libro-caja/';          // subcarpeta dentro del repositorio
  var DEBOUNCE_MS = 1500;
  var POLL_MS = 60000;

  var cfg = null;          // { modulo, datos, alRecibir, alEstado }
  var timerGuardado = 0;
  var timerReintento = 0;
  var timerPoll = 0;
  var estado = 'local';
  var aplicando = false;
  var chip = null;
  var tituloChip = '';
  var mensajeError = '';

  function describirError(status) {
    if (status === 401) return 'El token de GitHub no es válido o venció (HTTP 401). Genera uno nuevo.';
    if (status === 403) return 'El token no tiene permiso "Contents: Read and write" en ese repositorio (HTTP 403).';
    if (status === 404) return 'No se encontró el repositorio o la rama, o el token no tiene acceso al repositorio privado (HTTP 404). Revisa Usuario, Repositorio y Rama.';
    if (status === 422) return 'La rama indicada no existe o el archivo cambió (HTTP 422). Revisa la Rama.';
    return status ? ('Error de GitHub (HTTP ' + status + ').') : 'No se pudo conectar con GitHub. Revisa tu internet o el token.';
  }

  /* ---------- claves ---------- */
  function claveDoc() { return 'lc_doc_' + cfg.modulo; }
  function claveMeta() { return 'lc_meta_' + cfg.modulo; }
  function nombreArchivo() { return CARPETA + 'datos-' + cfg.modulo + '.json'; }

  function leerMeta() {
    try { return JSON.parse(localStorage.getItem(claveMeta())) || {}; }
    catch (e) { return {}; }
  }
  function escribirMeta(m) {
    try { localStorage.setItem(claveMeta(), JSON.stringify(m)); } catch (e) {}
  }

  /* ---------- configuración de conexión ---------- */
  function leerConfig() {
    try { return JSON.parse(localStorage.getItem(CONFIG_KEY)) || {}; }
    catch (e) { return {}; }
  }
  function hayConfig() {
    var c = leerConfig();
    return !!(c.user && c.repo && c.token);
  }
  function rama() { return leerConfig().branch || 'main'; }
  function apiUrl() {
    var c = leerConfig();
    return 'https://api.github.com/repos/' + c.user + '/' + c.repo +
           '/contents/' + nombreArchivo();
  }
  function cabeceras(conJson) {
    var c = leerConfig();
    var h = { 'Authorization': 'token ' + c.token, 'Accept': 'vnd.github.v3+json' };
    if (conJson) h['Content-Type'] = 'application/json';
    return h;
  }

  /* ---------- estado visible ---------- */
  var TEXTOS = {
    'local':         'Solo en este equipo',
    'cargando':      'Conectando…',
    'sincronizando': 'Guardando en la nube…',
    'nube':          'Sincronizado ✓',
    'sin-red':       'Sin internet · guardado local',
    'sin-clave':     'Conectar nube ★',
    'error':         'Error · tocar para reintentar',
    'conflicto':     'Otra sesión cambió los datos'
  };

  function hayRed() { return navigator.onLine !== false; }

  function crearChip() {
    if (chip) return;
    chip = document.createElement('button');
    chip.id = 'nubeChip';
    chip.type = 'button';
    chip.innerHTML = '<i></i><span></span>';
    var css = document.createElement('style');
    css.textContent =
      '#nubeChip{position:fixed;left:12px;bottom:52px;z-index:81;display:inline-flex;align-items:center;gap:7px;' +
      'padding:7px 12px;border:0;border-radius:999px;background:rgba(31,41,55,.92);color:#fff;cursor:pointer;' +
      'font:600 11.5px/1 system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;box-shadow:0 6px 18px rgba(0,0,0,.25);' +
      'max-width:calc(100vw - 24px);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;opacity:.92;' +
      '-webkit-tap-highlight-color:transparent;transition:opacity .2s}' +
      '#nubeChip:hover{opacity:1}' +
      '#nubeChip i{width:8px;height:8px;border-radius:50%;background:#9ca3af;flex:0 0 auto}' +
      '#nubeChip.cargando i,#nubeChip.sincronizando i{background:#fbbf24}' +
      '#nubeChip.nube i{background:#34d399}' +
      '#nubeChip.sin-clave i{background:#60a5fa}' +
      '#nubeChip.error i,#nubeChip.conflicto i{background:#f87171}' +
      '@media print{#nubeChip{display:none!important}}';
    document.head.appendChild(css);
    document.body.appendChild(chip);
    chip.addEventListener('click', alPulsarChip);
    pintar();
  }

  function pintar() {
    if (!chip) return;
    var txt = TEXTOS[estado] || estado;
    if (tituloChip) txt = tituloChip;
    chip.className = estado;
    chip.querySelector('span').textContent = txt;
    chip.title = estado === 'sin-clave' ? 'Pulsa para conectar tu repositorio de GitHub'
             : estado === 'error'     ? 'Pulsa para reintentar la sincronización'
             : estado === 'conflicto' ? 'Pulsa para resolver el conflicto'
             : 'Estado de sincronización · pulsa para configurar';
    chip.style.cursor = 'pointer';
  }

  function ponerEstado(e) {
    estado = e;
    pintar();
    if (cfg && typeof cfg.alEstado === 'function') {
      try { cfg.alEstado(e); } catch (_) {}
    }
  }

  /* =====================================================================
     TRANSPORTE (GitHub Contents API)
     ===================================================================== */
  // Devuelve null si el archivo no existe (404); si no, { sha, doc }.
  function leerRemoto() {
    var url = apiUrl() + '?ref=' + encodeURIComponent(rama()) + '&t=' + Date.now();
    return fetch(url, { headers: cabeceras(), cache: 'no-store' }).then(function (r) {
      if (r.status === 404) return null;
      if (!r.ok) {
        var err = new Error('No se pudo leer de GitHub (HTTP ' + r.status + ')');
        err.status = r.status;
        throw err;
      }
      return r.json().then(function (fd) {
        var doc = null;
        try {
          if (fd && fd.content) {
            var decoded = decodeURIComponent(escape(atob(String(fd.content).replace(/\s/g, ''))));
            doc = JSON.parse(decoded);
          }
        } catch (e) { doc = null; }
        return {
          sha: fd && fd.sha,
          doc: (doc && typeof doc === 'object' && 'd' in doc) ? doc : null
        };
      });
    });
  }

  // Sube el documento. Devuelve { ok, status }.
  function escribirRemoto(doc, sha) {
    var body = {
      message: 'Libro de Caja · ' + cfg.modulo + ' · ' + new Date().toLocaleString('es-CU'),
      content: btoa(unescape(encodeURIComponent(JSON.stringify(doc)))),
      branch: rama()
    };
    if (sha) body.sha = sha;
    return fetch(apiUrl(), {
      method: 'PUT',
      headers: cabeceras(true),
      body: JSON.stringify(body)
    }).then(function (r) { return { ok: r.ok, status: r.status }; });
  }

  /* =====================================================================
     APLICAR / SUBIR / SINCRONIZAR
     ===================================================================== */
  function aplicar(doc) {
    aplicando = true;
    try {
      cfg.alRecibir(doc.d);
      escribirMeta({ base: doc.t || 0, t: doc.t || 0, v: doc.v || 0, pendiente: false });
      mensajeError = '';
      ponerEstado('nube');
    } catch (e) {
      ponerEstado('error');
    } finally {
      aplicando = false;
    }
  }

  function marcarPendiente() {
    var meta = leerMeta();
    meta.pendiente = true;
    escribirMeta(meta);
  }

  // Sube el estado local. Reintenta ante conflicto (otro dispositivo escribió antes).
  function subir() {
    if (!hayRed()) { ponerEstado('sin-red'); marcarPendiente(); return Promise.resolve(); }
    if (!hayConfig()) { ponerEstado('sin-clave'); marcarPendiente(); return Promise.resolve(); }

    var datos;
    try { datos = cfg.datos(); } catch (e) { datos = null; }
    if (datos === null || datos === undefined) { ponerEstado('local'); return Promise.resolve(); }

    var intentos = 0;
    function intento() {
      intentos++;
      return leerRemoto().then(function (rem) {
        var ahora = Date.now();
        var doc = {
          t: ahora,
          v: ((rem && rem.doc && rem.doc.v) || 0) + 1,
          d: datos
        };
        return escribirRemoto(doc, rem && rem.sha).then(function (res) {
          if (res.ok) {
            escribirMeta({ base: ahora, t: ahora, v: doc.v, pendiente: false });
            mensajeError = '';
            ponerEstado('nube');
            return;
          }
          // 409/422 => el archivo cambió en GitHub: reintentar con el sha nuevo.
          if ((res.status === 409 || res.status === 422) && intentos < 4) return intento();
          mensajeError = describirError(res.status);
          marcarPendiente();
          ponerEstado('error');
          programarReintento();
        });
      }).catch(function (e) {
        mensajeError = (e && e.status) ? describirError(e.status) : describirError(0);
        marcarPendiente();
        ponerEstado('error');
        programarReintento();
      });
    }
    ponerEstado('sincronizando');
    return intento();
  }

  // Consulta la nube: descarga si hay algo más nuevo; sube si aquí hay cambios.
  function sincronizar(manual) {
    if (!cfg || aplicando) return Promise.resolve();
    if (!hayRed()) { ponerEstado('sin-red'); if (manual) alert('Sin internet. Se guardará localmente y se subirá al reconectar.'); return Promise.resolve(); }
    if (!hayConfig()) { ponerEstado('sin-clave'); if (manual) abrirConfig(); return Promise.resolve(); }
    if (estado !== 'nube') ponerEstado('cargando');

    return leerRemoto().then(function (rem) {
      mensajeError = '';
      var meta = leerMeta();
      if (!rem) {
        if (meta.pendiente) return subir();
        ponerEstado('nube');
        return;
      }
      var remotoT = (rem.doc && rem.doc.t) || 0;
      if (remotoT > (meta.t || 0) + 50) {
        // La nube tiene algo más reciente.
        if (meta.pendiente) { ponerEstado('conflicto'); }
        else if (rem.doc) { aplicar(rem.doc); }
        else { ponerEstado('nube'); }
      } else if ((meta.t || 0) > remotoT + 50) {
        return subir();
      } else {
        escribirMeta({ base: remotoT, t: remotoT, v: (rem.doc && rem.doc.v) || 0, pendiente: false });
        ponerEstado('nube');
      }
    }).catch(function (e) {
      mensajeError = (e && e.status) ? describirError(e.status) : describirError(0);
      ponerEstado('error');
      if (manual) alert('No se pudo sincronizar.\n\n' + mensajeError);
      programarReintento();
    });
  }

  function programarReintento() {
    clearTimeout(timerReintento);
    timerReintento = setTimeout(function () {
      if (estado === 'error') sincronizar();
    }, 20000);
  }

  function alPulsarChip() {
    if (estado === 'sin-clave') { abrirConfig(); return; }
    if (estado === 'error') { abrirConfig(); return; }
    if (estado === 'conflicto') {
      if (confirm('Otra sesión cambió los datos en la nube y aquí tienes cambios sin guardar.\n\n' +
                  'Aceptar = descargar la versión de la nube (se pierde lo de este equipo).\n' +
                  'Cancelar = subir la versión de este equipo.')) {
        leerRemoto().then(function (r) { if (r && r.doc) aplicar(r.doc); else ponerEstado('error'); });
      } else {
        subir();
      }
      return;
    }
    abrirConfig();
  }

  /* =====================================================================
     MODAL DE CONFIGURACIÓN
     ===================================================================== */
  function codificarConexion(c) {
    return btoa(unescape(encodeURIComponent(JSON.stringify({
      user: c.user, repo: c.repo, branch: c.branch || 'main', token: c.token
    }))));
  }

  function abrirConfig() {
    var c = leerConfig();
    var ov = document.getElementById('nubeCfgOverlay');
    if (!ov) {
      ov = document.createElement('div');
      ov.id = 'nubeCfgOverlay';
      ov.innerHTML =
        '<style>' +
        '#nubeCfgOverlay{position:fixed;inset:0;z-index:200;display:none;align-items:center;justify-content:center;' +
        'padding:20px;background:rgba(10,10,20,.62);backdrop-filter:blur(4px)}' +
        '#nubeCfgOverlay.on{display:flex}' +
        '#nubeCfgCard{width:100%;max-width:520px;max-height:88vh;overflow:auto;background:#fff;color:#1a1a2e;' +
        'border-radius:16px;box-shadow:0 30px 70px rgba(0,0,0,.4);font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif}' +
        '#nubeCfgCard h2{margin:0;padding:16px 22px;background:#2d2d44;color:#fff;font-size:1.05rem;font-weight:800;' +
        'display:flex;justify-content:space-between;align-items:center}' +
        '#nubeCfgCard h2 button{background:transparent;border:0;color:#fff;font-size:1.4rem;cursor:pointer;line-height:1}' +
        '#nubeCfgBody{padding:20px 22px}' +
        '#nubeCfgBody p.lead{margin:0 0 14px;color:#52526b;font-size:.92rem}' +
        '.nube-field{margin-bottom:12px}' +
        '.nube-field label{display:block;font-size:.8rem;font-weight:700;color:#52526b;margin-bottom:4px}' +
        '.nube-field input{width:100%;padding:9px 12px;border:1px solid #d4d4dc;border-radius:8px;font-size:.92rem;' +
        'background:#f5f5f8;color:#1a1a2e;box-sizing:border-box}' +
        '.nube-field input:focus{outline:none;border-color:#6366f1;background:#fff;box-shadow:0 0 0 3px rgba(99,102,241,.15)}' +
        '.nube-hint{background:#eef2ff;border-left:3px solid #6366f1;padding:10px 12px;border-radius:8px;' +
        'font-size:.82rem;color:#3730a3;margin:4px 0 16px}' +
        '.nube-hint code{background:#e0e7ff;padding:1px 5px;border-radius:5px}' +
        '.nube-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}' +
        '.nube-actions button{padding:10px 16px;border:1px solid #d4d4dc;border-radius:9px;cursor:pointer;' +
        'font-size:.88rem;font-weight:700;background:#f2f2f5;color:#2d2d44}' +
        '.nube-actions button.primary{background:linear-gradient(135deg,#6366f1,#ec4899);color:#fff;border-color:transparent}' +
        '.nube-actions button.danger{color:#dc2626;border-color:#f3c4c4}' +
        '.nube-actions button:hover{filter:brightness(.97)}' +
        '</style>' +
        '<div id="nubeCfgCard" role="dialog" aria-modal="true">' +
          '<h2><span>☁️ Sincronización entre dispositivos</span>' +
          '<button type="button" id="nubeCfgClose" aria-label="Cerrar">×</button></h2>' +
          '<div id="nubeCfgBody">' +
            '<p class="lead">Conecta esta app con un <strong>repositorio privado de GitHub</strong> para ver los datos ' +
            'iguales en todos tus dispositivos. La conexión se guarda solo en este navegador.</p>' +
            '<p class="nube-hint">Se guardará el archivo <code id="nubeCfgFile">datos-…json</code> en el repositorio. ' +
            'En GitHub: <em>Settings → Developer settings → Personal access tokens</em> (Fine-grained con permiso ' +
            '<code>Contents: Read and write</code> en ese repo, o Classic con permiso <code>repo</code>).</p>' +
            '<p class="nube-hint" style="background:#e0f2fe;border-left-color:#0284c7;color:#075985">¿No tienes token? ' +
            '<a href="https://github.com/settings/tokens/new" target="_blank" rel="noopener" style="color:#0369a1;font-weight:700">Crear token clásico (permiso «repo»)</a> · ' +
            '<a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener" style="color:#0369a1;font-weight:700">Fine-grained («Contents: Read and write»)</a>.</p>' +
            '<div id="nubeCfgMsg" style="display:none;background:#fee2e2;border-left:3px solid #dc2626;color:#991b1b;padding:10px 12px;border-radius:8px;font-size:.85rem;margin:0 0 14px"></div>' +
            '<div class="nube-field"><label>Usuario de GitHub</label><input id="nubeCfgUser" type="text" placeholder="elieserduarte21-rgb" autocomplete="off"></div>' +
            '<div class="nube-field"><label>Repositorio (privado)</label><input id="nubeCfgRepo" type="text" placeholder="salario-datos" autocomplete="off"></div>' +
            '<div class="nube-field"><label>Rama</label><input id="nubeCfgBranch" type="text" placeholder="main" autocomplete="off"></div>' +
            '<div class="nube-field"><label>Token (PAT)</label><input id="nubeCfgToken" type="password" placeholder="github_pat_… o ghp_…" autocomplete="off"></div>' +
            '<div class="nube-actions">' +
              '<button type="button" class="primary" id="nubeCfgSave">Guardar y sincronizar</button>' +
              '<button type="button" id="nubeCfgSync">Sincronizar ahora</button>' +
              '<button type="button" id="nubeCfgCopy">Copiar conexión</button>' +
              '<button type="button" id="nubeCfgPaste">Pegar conexión</button>' +
              '<button type="button" class="danger" id="nubeCfgOff">Desconectar</button>' +
            '</div>' +
          '</div>' +
        '</div>';
      document.body.appendChild(ov);
      ov.addEventListener('click', function (e) { if (e.target === ov) cerrarConfig(); });
      document.getElementById('nubeCfgClose').addEventListener('click', cerrarConfig);
      document.getElementById('nubeCfgSave').addEventListener('click', guardarDesdeModal);
      document.getElementById('nubeCfgSync').addEventListener('click', function () { sincronizar(true); });
      document.getElementById('nubeCfgCopy').addEventListener('click', copiarConexion);
      document.getElementById('nubeCfgPaste').addEventListener('click', pegarConexion);
      document.getElementById('nubeCfgOff').addEventListener('click', desconectar);
    }
    document.getElementById('nubeCfgFile').textContent = nombreArchivo();
    document.getElementById('nubeCfgUser').value = c.user || 'elieserduarte21-rgb';
    document.getElementById('nubeCfgRepo').value = c.repo || 'salario-datos';
    document.getElementById('nubeCfgBranch').value = c.branch || 'main';
    document.getElementById('nubeCfgToken').value = c.token || '';
    var msg = document.getElementById('nubeCfgMsg');
    if (msg) {
      if (mensajeError) { msg.textContent = '⚠️ ' + mensajeError; msg.style.display = 'block'; }
      else { msg.textContent = ''; msg.style.display = 'none'; }
    }
    ov.classList.add('on');
  }

  function cerrarConfig() {
    var ov = document.getElementById('nubeCfgOverlay');
    if (ov) ov.classList.remove('on');
  }

  function guardarDesdeModal() {
    var c = {
      user: document.getElementById('nubeCfgUser').value.trim(),
      repo: document.getElementById('nubeCfgRepo').value.trim(),
      branch: document.getElementById('nubeCfgBranch').value.trim() || 'main',
      token: document.getElementById('nubeCfgToken').value.trim().replace(/^(token|bearer)\s+/i, '').trim()
    };
    if (!c.user || !c.repo || !c.token) {
      alert('Completa Usuario, Repositorio y Token.');
      return;
    }
    localStorage.setItem(CONFIG_KEY, JSON.stringify(c));
    cerrarConfig();
    sincronizar(true);
  }

  function copiarConexion() {
    var c = leerConfig();
    var enPantalla = {
      user: document.getElementById('nubeCfgUser').value.trim(),
      repo: document.getElementById('nubeCfgRepo').value.trim(),
      branch: document.getElementById('nubeCfgBranch').value.trim() || 'main',
      token: document.getElementById('nubeCfgToken').value.trim().replace(/^(token|bearer)\s+/i, '').trim()
    };
    var usar = hayConfig() ? c : enPantalla;
    if (!usar.user || !usar.repo || !usar.token) {
      alert('Completa Usuario, Repositorio y Token (o guarda primero la configuración).');
      return;
    }
    prompt('Código de conexión. Cópialo y pégalo en el otro dispositivo:', codificarConexion(usar));
  }

  function pegarConexion() {
    var code = prompt('Pega aquí el código de conexión que copiaste del otro dispositivo:');
    if (!code) return;
    try {
      var c = JSON.parse(decodeURIComponent(escape(atob(code.trim()))));
      if (!c.user || !c.repo || !c.token) throw new Error('incompleto');
      document.getElementById('nubeCfgUser').value = c.user;
      document.getElementById('nubeCfgRepo').value = c.repo;
      document.getElementById('nubeCfgBranch').value = c.branch || 'main';
      document.getElementById('nubeCfgToken').value = c.token;
      alert('Datos cargados. Pulsa "Guardar y sincronizar" para conectar en este dispositivo.');
    } catch (e) {
      alert('El código de conexión no es válido.');
    }
  }

  function desconectar() {
    if (confirm('¿Desconectar la nube? Se borrarán Usuario, Repositorio y Token guardados en este navegador (los datos locales y los de GitHub no se borran).')) {
      localStorage.removeItem(CONFIG_KEY);
      cerrarConfig();
      ponerEstado('sin-clave');
    }
  }

  /* ---------- API pública ---------- */
  var Nube = {
    init: function (opciones) {
      if (cfg) return Nube;
      cfg = {
        modulo: opciones.modulo,
        datos: typeof opciones.datos === 'function' ? opciones.datos : function () { return opciones.datos; },
        alRecibir: opciones.alRecibir || function () {},
        alEstado: opciones.alEstado
      };
      document.addEventListener('DOMContentLoaded', function () { crearChip(); });
      if (document.readyState !== 'loading') crearChip();

      window.addEventListener('online', function () {
        if (leerMeta().pendiente) subir(); else sincronizar();
      });
      window.addEventListener('offline', function () { ponerEstado('sin-red'); });
      document.addEventListener('visibilitychange', function () {
        if (document.hidden) {
          if (leerMeta().pendiente) subir();
        } else if (estado === 'sin-red' || estado === 'error') {
          sincronizar();
        } else if (estado === 'nube' && !leerMeta().pendiente) {
          sincronizar();
        }
      });
      window.addEventListener('beforeunload', function () {
        if (leerMeta().pendiente) subir();
      });

      clearInterval(timerPoll);
      timerPoll = setInterval(function () {
        if (document.hidden || aplicando) return;
        if (!leerMeta().pendiente) sincronizar();
      }, POLL_MS);

      setTimeout(function () {
        if (!hayConfig()) { ponerEstado('sin-clave'); return; }
        sincronizar();
      }, 600);
      return Nube;
    },

    guardar: function () {
      if (!cfg || aplicando) return;
      var meta = leerMeta();
      meta.t = Date.now();
      meta.pendiente = true;
      escribirMeta(meta);
      ponerEstado(hayRed() ? 'sincronizando' : 'sin-red');
      clearTimeout(timerGuardado);
      timerGuardado = setTimeout(function () { subir(); }, DEBOUNCE_MS);
    },

    estado: function () { return estado; },
    sincronizar: sincronizar,
    configurar: abrirConfig,
    chip: function (texto) { tituloChip = texto || ''; pintar(); }
  };

  window.Nube = Nube;
})();
