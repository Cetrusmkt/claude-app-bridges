// Biblioteca da ponte Claude ⇄ After Effects (ExtendScript, ES3).
// É carregada com $.evalFile a cada chamada, então editar este arquivo vale na chamada seguinte (hot reload).
// Cada comando recebe um objeto de argumentos e devolve um objeto simples (convertido em JSON pelo servidor).
// Regras: nada de alert(); escrita só em projeto liberado (CLB.requireWrite); tudo dentro de um undo group.

var CLB = (function () {
  var SECTION = "ClaudeBridge";
  var KEY_ALLOWED = "allowed_v1";
  var KEY_CREATED = "created_v1";

  // ---------- utilidades ----------
  function has(arr, x) {
    for (var i = 0; i < arr.length; i++) if (arr[i] === x) return true;
    return false;
  }
  function err(msg) {
    var e = new Error(msg);
    e.clb = true; // erro "de negócio" da ponte: a linha da biblioteca não interessa a quem chamou
    throw e;
  }
  function round(n) {
    return typeof n === "number" ? Math.round(n * 10000) / 10000 : n;
  }
  function projPath() {
    return app.project && app.project.file ? app.project.file.fsName : null;
  }
  function readList(key) {
    if (!app.settings.haveSetting(SECTION, key)) return [];
    try {
      var v = JSON.parse(app.settings.getSetting(SECTION, key));
      return v instanceof Array ? v : [];
    } catch (e) {
      return [];
    }
  }
  function writeList(key, list) {
    app.settings.saveSetting(SECTION, key, JSON.stringify(list));
  }
  function addTo(key, p) {
    var l = readList(key);
    if (!has(l, p)) {
      l.push(p);
      writeList(key, l);
    }
  }
  function isAllowed(p) {
    return !!p && has(readList(KEY_ALLOWED), p);
  }
  function itemFolderPath(item) {
    var parts = [];
    var f = item.parentFolder;
    while (f && f !== app.project.rootFolder) {
      parts.unshift(f.name);
      f = f.parentFolder;
    }
    return parts.join("/");
  }

  // ---------- serialização de valores ----------
  function ser(v) {
    if (v === null || v === undefined) return null;
    var t = typeof v;
    if (t === "number") return round(v);
    if (t === "string" || t === "boolean") return v;
    if (v instanceof Array) {
      var a = [];
      for (var i = 0; i < v.length; i++) a.push(ser(v[i]));
      return a;
    }
    if (v instanceof TextDocument) {
      var o = { text: v.text };
      try { o.font = v.font; o.fontSize = round(v.fontSize); } catch (e) {}
      try { o.fillColor = ser(v.fillColor); } catch (e) {}
      try { o.justification = String(v.justification); } catch (e) {}
      return o;
    }
    if (v instanceof Shape) {
      return { shape: true, closed: v.closed, vertices: ser(v.vertices) };
    }
    if (t === "object") {
      // objeto simples (vindo de run_jsx): copia só valores serializáveis
      var out = {};
      for (var k in v) {
        try {
          var x = v[k];
          if (typeof x !== "function") out[k] = ser(x);
        } catch (e) {}
      }
      return out;
    }
    return String(v);
  }

  function toAEValue(prop, v) {
    if (prop.propertyValueType === PropertyValueType.TEXT_DOCUMENT) {
      var td = prop.value;
      if (typeof v === "string") td.text = v;
      else {
        if (v.text !== undefined) td.text = v.text;
        if (v.fontSize !== undefined) td.fontSize = v.fontSize;
        if (v.font !== undefined) td.font = v.font;
        if (v.fillColor !== undefined) td.fillColor = v.fillColor;
      }
      return td;
    }
    return v;
  }

  // ---------- localizar comp, camada e propriedade ----------
  function findComp(ref) {
    if (ref === undefined || ref === null || ref === "") {
      var a = app.project.activeItem;
      if (a && a instanceof CompItem) return a;
      err("nenhuma comp ativa; informe comp (nome ou id)");
    }
    var found = [];
    for (var i = 1; i <= app.project.numItems; i++) {
      var it = app.project.item(i);
      if (!(it instanceof CompItem)) continue;
      if ((typeof ref === "number" && it.id === ref) || it.name === ref) found.push(it);
    }
    if (!found.length) err("comp não encontrada: " + ref);
    if (found.length > 1) err("mais de uma comp com o nome '" + ref + "'; use o id (veja ae_project_info)");
    return found[0];
  }

  function findLayer(comp, ref) {
    if (typeof ref === "number") {
      if (ref < 1 || ref > comp.numLayers) err("camada " + ref + " não existe em " + comp.name + " (1.." + comp.numLayers + ")");
      return comp.layer(ref);
    }
    var hit = null, n = 0;
    for (var i = 1; i <= comp.numLayers; i++) {
      if (comp.layer(i).name === ref) {
        hit = comp.layer(i);
        n++;
      }
    }
    if (!hit) err("camada não encontrada em " + comp.name + ": " + ref);
    if (n > 1) err("mais de uma camada '" + ref + "' em " + comp.name + "; use o índice");
    return hit;
  }

  // path: array de matchNames, nomes ou índices; ou string "Transform/Position"
  function resolveProp(layer, path) {
    if (typeof path === "string") path = path.split("/");
    var p = layer;
    for (var i = 0; i < path.length; i++) {
      var step = path[i];
      var next = null;
      try { next = p.property(step); } catch (e) { next = null; }
      if (!next && typeof step === "string" && /^\d+$/.test(step)) {
        try { next = p.property(parseInt(step, 10)); } catch (e2) {}
      }
      if (!next) err("propriedade não encontrada: " + path.slice(0, i + 1).join(" > ") + " (em " + p.name + ")");
      p = next;
    }
    return p;
  }

  function propEntry(prop, withKeys) {
    var o = { name: prop.name, matchName: prop.matchName };
    if (prop.propertyType === PropertyType.PROPERTY) {
      try { if (prop.propertyValueType !== PropertyValueType.NO_VALUE && prop.propertyValueType !== PropertyValueType.CUSTOM_VALUE) o.value = ser(prop.value); } catch (e) {}
      if (prop.numKeys > 0) {
        o.numKeys = prop.numKeys;
        if (withKeys) {
          o.keys = [];
          for (var k = 1; k <= prop.numKeys && k <= 200; k++) {
            var kv = null;
            try { kv = ser(prop.keyValue(k)); } catch (e3) {}
            o.keys.push({ t: round(prop.keyTime(k)), v: kv });
          }
        }
      }
      if (prop.canSetExpression && prop.expression !== "") {
        o.expression = prop.expression;
        o.expressionEnabled = prop.expressionEnabled;
        if (prop.expressionError) o.expressionError = prop.expressionError;
      }
    }
    return o;
  }

  function walkProps(group, depth, maxDepth, withKeys, onlyInteresting) {
    var out = [];
    for (var i = 1; i <= group.numProperties; i++) {
      var p = group.property(i);
      if (!p) continue;
      if (p.propertyType === PropertyType.PROPERTY) {
        var interesting = p.numKeys > 0 || (p.canSetExpression && p.expression !== "");
        if (onlyInteresting && !interesting) continue;
        out.push(propEntry(p, withKeys));
      } else {
        var e = { name: p.name, matchName: p.matchName, group: true };
        if (depth < maxDepth) {
          e.children = walkProps(p, depth + 1, maxDepth, withKeys, onlyInteresting);
          if (onlyInteresting && !e.children.length) continue;
        }
        out.push(e);
      }
    }
    return out;
  }

  function layerType(l) {
    if (l instanceof TextLayer) return "text";
    if (l instanceof ShapeLayer) return "shape";
    if (l instanceof CameraLayer) return "camera";
    if (l instanceof LightLayer) return "light";
    if (l instanceof AVLayer) {
      if (l.nullLayer) return "null";
      if (l.adjustmentLayer) return "adjustment";
      if (l.source instanceof CompItem) return "precomp";
      if (l.source && l.source.mainSource instanceof SolidSource) return "solid";
      return "footage";
    }
    return "other";
  }

  // ---------- trava de escrita ----------
  function requireWrite(args) {
    var p = projPath();
    if (!p) err("o projeto aberto não está salvo; use ae_new_project ou salve-o antes de alterar");
    if (args && args.__expect && args.__expect !== p) err("o projeto ativo mudou (esperado " + args.__expect + ", aberto " + p + ")");
    if (!isAllowed(p)) err("projeto não liberado para escrita: " + p);
    return p;
  }

  function guardOpen(args) {
    // Abrir/criar projeto substitui o atual: nunca descartar trabalho não salvo.
    if (app.project && app.project.dirty) {
      var p = projPath();
      if (!(p && has(readList(KEY_CREATED), p) && args.discard_bridge_changes)) {
        err("o projeto aberto tem alterações não salvas" + (p ? " (" + p + ")" : " (sem título)") + "; salve-o no AE antes");
      }
    }
  }

  // ---------- keyframes ----------
  function easeDims(prop) {
    if (prop.isSpatial) return 1;
    var v = prop.value;
    return v instanceof Array ? v.length : 1;
  }
  function mkEase(spec, dims) {
    // spec: [speed, influence] ou [[s,i],[s,i]...] por dimensão
    var out = [];
    for (var d = 0; d < dims; d++) {
      var s = spec[0] instanceof Array ? spec[Math.min(d, spec.length - 1)] : spec;
      out.push(new KeyframeEase(s[0], Math.max(0.1, Math.min(100, s[1]))));
    }
    return out;
  }
  function padTangent(prop, t) {
    var n = prop.value instanceof Array ? prop.value.length : 3;
    var a = [];
    for (var i = 0; i < n; i++) a.push(i < t.length ? t[i] : 0);
    return a;
  }
  var INTERP = { linear: KeyframeInterpolationType.LINEAR, bezier: KeyframeInterpolationType.BEZIER, hold: KeyframeInterpolationType.HOLD };

  // ---------- comandos ----------
  var C = {};
  var WRITES = {};

  C.status = function () {
    var p = projPath();
    return {
      version: app.version,
      scriptsCanWriteFiles: app.preferences.getPrefAsLong("Main Pref Section", "Pref_SCRIPTING_FILE_NETWORK_SECURITY") === 1,
      project: p,
      untitled: !p,
      dirty: app.project ? app.project.dirty : null,
      numItems: app.project ? app.project.numItems : 0,
      released: isAllowed(p),
      createdByBridge: !!p && has(readList(KEY_CREATED), p),
      activeComp: app.project && app.project.activeItem instanceof CompItem ? app.project.activeItem.name : null,
      rendering: app.project ? app.project.renderQueue.rendering : false
    };
  };

  C.write_check = function () {
    var p = projPath();
    return { project: p, released: isAllowed(p) };
  };

  // Mostra o diálogo Permitir/Negar no AE. Não executa nada além de gravar a liberação.
  C.ask_release = function (args) {
    var p = projPath();
    if (!p) err("projeto sem título: salve-o antes de liberar");
    if (args.__expect && args.__expect !== p) err("o projeto ativo mudou (esperado " + args.__expect + ", aberto " + p + ")");
    if (isAllowed(p)) return { project: p, released: true, asked: false };
    var yes = confirm(
      "O Claude quer ALTERAR o projeto:\n" + p + "\n\nAção: " + (args.action || "?") + "\n\nPermitir alterações neste projeto (até revogar)?",
      true,
      "Claude Bridge"
    );
    if (yes) addTo(KEY_ALLOWED, p);
    return { project: p, released: !!yes, asked: true };
  };

  C.list_released = function () {
    return { released: readList(KEY_ALLOWED), createdByBridge: readList(KEY_CREATED) };
  };

  C.revoke = function (args) {
    var l = readList(KEY_ALLOWED), out = [], removed = false;
    for (var i = 0; i < l.length; i++) {
      if (l[i] === args.path) removed = true;
      else out.push(l[i]);
    }
    writeList(KEY_ALLOWED, out);
    return { removed: removed, released: out };
  };

  C.project_info = function () {
    var comps = [], footage = [], folders = [];
    for (var i = 1; i <= app.project.numItems; i++) {
      var it = app.project.item(i);
      var base = { id: it.id, name: it.name, folder: itemFolderPath(it) };
      if (it instanceof CompItem) {
        base.width = it.width; base.height = it.height; base.fps = round(it.frameRate);
        base.duration = round(it.duration); base.numLayers = it.numLayers;
        comps.push(base);
      } else if (it instanceof FolderItem) {
        folders.push(base);
      } else if (it instanceof FootageItem) {
        try { base.file = it.file ? it.file.fsName : null; } catch (e) {}
        base.missing = it.footageMissing;
        footage.push(base);
      }
    }
    var rq = [];
    var q = app.project.renderQueue;
    for (var r = 1; r <= q.numItems; r++) {
      var ri = q.item(r);
      var outs = [];
      for (var m = 1; m <= ri.numOutputModules; m++) {
        try { outs.push(ri.outputModule(m).file ? ri.outputModule(m).file.fsName : null); } catch (e2) {}
      }
      rq.push({ index: r, comp: ri.comp.name, status: String(ri.status), outputs: outs });
    }
    return { project: projPath(), dirty: app.project.dirty, comps: comps, folders: folders, footage: footage, renderQueue: rq };
  };

  C.list_layers = function (args) {
    var comp = findComp(args.comp);
    var out = [];
    for (var i = 1; i <= comp.numLayers; i++) {
      var l = comp.layer(i);
      var e = {
        index: i, name: l.name, type: layerType(l), enabled: l.enabled, locked: l.locked, shy: l.shy,
        inPoint: round(l.inPoint), outPoint: round(l.outPoint), startTime: round(l.startTime)
      };
      if (l.parent) e.parent = l.parent.name;
      try { if (l.threeDLayer) e.threeD = true; } catch (x) {}
      try { if (l.source) e.source = l.source.name; } catch (x2) {}
      out.push(e);
    }
    return { comp: comp.name, id: comp.id, width: comp.width, height: comp.height, fps: round(comp.frameRate), duration: round(comp.duration), layers: out };
  };

  C.get_layer = function (args) {
    var comp = findComp(args.comp);
    var l = findLayer(comp, args.layer);
    var tree;
    if (args.path) {
      var p = resolveProp(l, args.path);
      tree = p.propertyType === PropertyType.PROPERTY ? [propEntry(p, true)] : walkProps(p, 0, args.depth || 3, true, false);
    } else {
      tree = walkProps(l, 0, args.depth || 2, true, !!args.only_animated);
    }
    return { comp: comp.name, layer: l.name, index: l.index, type: layerType(l), properties: tree };
  };

  function collectExpr(group, layerName, out, onlyProblems) {
    for (var i = 1; i <= group.numProperties; i++) {
      var p = group.property(i);
      if (!p) continue;
      if (p.propertyType === PropertyType.PROPERTY) {
        if (p.canSetExpression && p.expression !== "") {
          var bad = !p.expressionEnabled || !!p.expressionError;
          if (!onlyProblems || bad) {
            var e = { layer: layerName, property: p.name, matchName: p.matchName, enabled: p.expressionEnabled };
            if (p.expressionError) e.error = p.expressionError;
            out.push(e);
          }
        }
      } else collectExpr(p, layerName, out, onlyProblems);
    }
  }

  C.check_expressions = function (args) {
    var comp = findComp(args.comp);
    var out = [];
    // força a avaliação no tempo pedido, para o AE preencher expressionError
    try { comp.time = args.time || 0; } catch (e) {}
    for (var i = 1; i <= comp.numLayers; i++) collectExpr(comp.layer(i), comp.layer(i).name, out, args.only_problems !== false);
    return { comp: comp.name, count: out.length, expressions: out };
  };

  C.preview_frames = function (args) {
    var comp = findComp(args.comp);
    var dir = new Folder(args.out_dir);
    if (!dir.exists) dir.create();
    var files = [];
    for (var i = 0; i < args.times.length; i++) {
      var t = args.times[i];
      var f = new File(dir.fsName + "/" + args.prefix + "_" + i + ".png");
      if (f.exists) f.remove();
      comp.saveFrameToPng(t, f);
      files.push({ time: t, file: f.fsName });
    }
    return { comp: comp.name, files: files };
  };

  C.run_jsx = function (args) {
    var __logs = [];
    var log = function (x) { __logs.push(typeof x === "string" ? x : JSON.stringify(ser(x))); };
    var result;
    try {
      result = eval(args.code);
    } catch (e) {
      var ne = new Error(String(e.message || e) + " (linha " + e.line + " do código)" + (__logs.length ? " | log até o erro: " + __logs.join(" / ") : ""));
      ne.clb = true;
      throw ne;
    }
    return { result: ser(result), log: __logs };
  };
  WRITES.run_jsx = true;

  C.run_jsx_file = function (args) {
    var f = new File(args.path);
    if (!f.exists) err("arquivo não existe: " + args.path);
    var result = $.evalFile(f);
    return { result: ser(result) };
  };
  WRITES.run_jsx_file = true;

  C.set_property = function (args) {
    var comp = findComp(args.comp);
    var l = findLayer(comp, args.layer);
    var p = resolveProp(l, args.path);
    var v = toAEValue(p, args.value);
    if (args.time !== undefined && args.time !== null) p.setValueAtTime(args.time, v);
    else {
      if (p.numKeys > 0) err(p.name + " tem keyframes; informe time (vira keyframe) ou use ae_set_keyframes com clear_existing");
      p.setValue(v);
    }
    return { layer: l.name, property: p.name, value: ser(p.value) };
  };
  WRITES.set_property = true;

  C.set_keyframes = function (args) {
    var comp = findComp(args.comp);
    var l = findLayer(comp, args.layer);
    var p = resolveProp(l, args.path);
    if (args.clear_existing) while (p.numKeys > 0) p.removeKey(p.numKeys);
    var dims = easeDims(p);
    var done = [];
    for (var i = 0; i < args.keys.length; i++) {
      var k = args.keys[i];
      var idx = p.addKey(k.t);
      p.setValueAtKey(idx, toAEValue(p, k.v));
      done.push(k.t);
    }
    // segunda passada: interpolação/ease (índices já estáveis)
    for (var j = 0; j < args.keys.length; j++) {
      var kk = args.keys[j];
      var ki = p.nearestKeyIndex(kk.t);
      var interp = kk.interp || args.interp;
      var easy = kk.easy !== undefined ? kk.easy : args.easy;
      if (easy) {
        p.setInterpolationTypeAtKey(ki, KeyframeInterpolationType.BEZIER, KeyframeInterpolationType.BEZIER);
        p.setTemporalEaseAtKey(ki, mkEase([0, 33.33], dims), mkEase([0, 33.33], dims));
      }
      if (interp) p.setInterpolationTypeAtKey(ki, INTERP[interp], INTERP[interp]);
      if (kk.ease_in || kk.ease_out) {
        p.setInterpolationTypeAtKey(ki, KeyframeInterpolationType.BEZIER, KeyframeInterpolationType.BEZIER);
        p.setTemporalEaseAtKey(ki, mkEase(kk.ease_in || [0, 33.33], dims), mkEase(kk.ease_out || [0, 33.33], dims));
      }
      if (p.isSpatial && (kk.spatial_in || kk.spatial_out)) {
        p.setSpatialTangentsAtKey(ki, padTangent(p, kk.spatial_in || [0, 0, 0]), padTangent(p, kk.spatial_out || [0, 0, 0]));
      }
    }
    return { layer: l.name, property: p.name, numKeys: p.numKeys, set: done };
  };
  WRITES.set_keyframes = true;

  C.set_expression = function (args) {
    var comp = findComp(args.comp);
    var l = findLayer(comp, args.layer);
    var p = resolveProp(l, args.path);
    if (!p.canSetExpression) err(p.name + " não aceita expressão");
    p.expression = args.expression;
    if (args.enabled !== undefined) p.expressionEnabled = args.enabled;
    var check = null;
    try { check = ser(p.valueAtTime(args.check_time || 0, false)); } catch (e) {}
    return { layer: l.name, property: p.name, enabled: p.expressionEnabled, error: p.expressionError || null, valueAtCheck: check };
  };
  WRITES.set_expression = true;

  function getFolder(path) {
    if (!path) return app.project.rootFolder;
    var parts = path.split("/");
    var cur = app.project.rootFolder;
    for (var i = 0; i < parts.length; i++) {
      var hit = null;
      for (var j = 1; j <= cur.numItems; j++) {
        var it = cur.item(j);
        if (it instanceof FolderItem && it.name === parts[i]) { hit = it; break; }
      }
      cur = hit || cur.items.addFolder(parts[i]);
    }
    return cur;
  }

  C.import_files = function (args) {
    var folder = getFolder(args.folder);
    var out = [];
    for (var i = 0; i < args.files.length; i++) {
      var f = new File(args.files[i]);
      if (!f.exists) err("arquivo não existe: " + args.files[i]);
      var io = new ImportOptions(f);
      if (args.sequence && io.canImportAs(ImportAsType.FOOTAGE)) io.sequence = true;
      var item = app.project.importFile(io);
      item.parentFolder = folder;
      out.push({ id: item.id, name: item.name });
    }
    return { folder: args.folder || "", items: out };
  };
  WRITES.import_files = true;

  C.new_project = function (args) {
    guardOpen(args);
    var f = new File(args.path);
    if (f.exists) err("já existe: " + args.path + " (o projeto novo precisa ser um arquivo NOVO)");
    var proj = app.newProject();
    if (!proj) err("o AE não criou o projeto (diálogo cancelado?)");
    app.project.save(f);
    var p = projPath();
    addTo(KEY_CREATED, p);
    addTo(KEY_ALLOWED, p);
    return { project: p, released: true };
  };

  C.open_project = function (args) {
    guardOpen(args);
    var f = new File(args.path);
    if (!f.exists) err("não existe: " + args.path);
    var proj = app.open(f);
    if (!proj) err("o AE não abriu o projeto");
    var p = projPath();
    return { project: p, released: isAllowed(p) };
  };

  C.save_project = function (args) {
    var p = requireWrite(args);
    if (args.save_as) {
      var f = new File(args.save_as);
      if (f.exists) err("já existe: " + args.save_as + " (salvar como só cria arquivo novo)");
      app.project.save(f);
      var np = projPath();
      addTo(KEY_CREATED, np);
      addTo(KEY_ALLOWED, np);
      return { project: np, from: p };
    }
    app.project.save();
    return { project: p };
  };

  C.close_project = function (args) {
    var p = projPath();
    if (!p || !has(readList(KEY_CREATED), p)) err("close_project só fecha projetos criados pela ponte (aberto: " + (p || "sem título") + ")");
    app.project.close(args.save ? CloseOptions.SAVE_CHANGES : CloseOptions.DO_NOT_SAVE_CHANGES);
    return { closed: p };
  };

  // ---------- dispatcher ----------
  function dispatch(cmd, args) {
    var fn = C[cmd];
    if (!fn) err("comando desconhecido: " + cmd);
    args = args || {};
    if (WRITES[cmd]) {
      requireWrite(args);
      app.beginUndoGroup("Claude: " + (args.__label || cmd));
      try {
        return fn(args);
      } finally {
        app.endUndoGroup();
      }
    }
    return fn(args);
  }

  return { dispatch: dispatch, ser: ser, findComp: findComp, findLayer: findLayer, resolveProp: resolveProp, version: "0.1.0" };
})();
