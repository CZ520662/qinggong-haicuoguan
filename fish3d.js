/* 清宫海错馆 · 跃鱼三维模型渲染层
   作用：仅用于「动态垂钓」收竿时跃起的那条鱼——把原来的 PNG 鱼体换成 Tripo 生成的 3D 模型。
   约束：
     · 若 fish3d-data.js 的索引里没有该物种，调用方必须回退到原 PNG，此文件不生效；
     · 物种模型按需加载（fish3d/<id>.js），避免一次读入全部模型拖慢页面；
     · 水花、运镜、落水判定仍由 dynamic-fishing.js 负责，本文件只负责“鱼体画面”；
     · 删除本文件并从 HTML 移除 <script> 即可完全回滚。 */
(function () {
  if (window.FISH3D) return;
  var T = window.THREE;
  if (!T) return;

  var INDEX = window.FISH3D_INDEX || {};
  var MODEL_DIR = "fish3d-m10/";
  /* 构建标记：可在控制台确认页面是否已载入最新模型代码 */
  if (window.console && console.info) console.info("FISH3D build 2026-12-26b / models " + MODEL_DIR);
  var MODEL_VER = 10;
  var loading = {};
  var pendingId = null;

  var renderer = null;
  var scene = null;
  var camera = null;
  var canvas = null;
  var host = null;
  var group = null;
  var scene = null;
  var currentId = null;
  var rafId = 0;
  var started = 0;
  var observer = null;
  var built = {};

  // 每个物种模型的朝向微调（弧度），按实际渲染效果补
  var ORIENT = window.FISH3D_ORIENT || {};

  /* 贴图与几何都取自 Tripo 导出的原始 GLB（见 3D模型/ 目录），UV 与图集一一对应，
     因此直接用烘好的彩色贴图；把它改成 false 则回退为按物种生成的单色皮肤。 */
  var USE_BAKED_TEXTURE = true;
  var SKIN = window.FISH3D_SKIN || {};
  var skinCache = {};

  function hexToRgb(hex) {
    var v = parseInt(String(hex).replace("#", ""), 16);
    return { r: (v >> 16) & 255, g: (v >> 8) & 255, b: v & 255 };
  }

  /* 皮肤细节层：只用中性灰度画鳞片与斑驳，颜色交给顶点色，
     这样贴图提供的是表面质感，而不是把整条鱼染成一色泥塑。 */
  function skinFor(id) {
    if (skinCache[id]) return skinCache[id];
    var canvas = document.createElement("canvas");
    canvas.width = 512;
    canvas.height = 512;
    var ctx = canvas.getContext("2d");
    ctx.fillStyle = "rgb(242,239,232)";
    ctx.fillRect(0, 0, 512, 512);
    var seed = (parseInt(id, 10) || 7) * 9301 + 49297;
    var rnd = function () { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; };
    for (var i = 0; i < 1100; i += 1) {
      var x = rnd() * 512;
      var y = rnd() * 512;
      var rad = 4 + rnd() * 9;
      ctx.fillStyle = rnd() < 0.52 ? "rgba(255,255,255,0.16)" : "rgba(60,66,72,0.10)";
      ctx.beginPath();
      ctx.ellipse(x, y, rad, rad * 0.68, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    /* 大块淡斑：给表面增加不均匀的明暗 */
    for (var k = 0; k < 26; k += 1) {
      var bx = rnd() * 512;
      var by = rnd() * 512;
      var br = 34 + rnd() * 70;
      var grad = ctx.createRadialGradient(bx, by, br * 0.1, bx, by, br);
      var dark = rnd() < 0.55;
      grad.addColorStop(0, dark ? "rgba(52,58,64,0.13)" : "rgba(255,255,255,0.17)");
      grad.addColorStop(1, dark ? "rgba(52,58,64,0)" : "rgba(255,255,255,0)");
      ctx.fillStyle = grad;
      ctx.fillRect(bx - br, by - br, br * 2, br * 2);
    }
    for (var j = 0; j < 2600; j += 1) {
      ctx.fillStyle = rnd() < 0.5 ? "rgba(255,255,255,0.15)" : "rgba(46,52,58,0.10)";
      ctx.fillRect(rnd() * 512, rnd() * 512, 1 + rnd() * 2, 1 + rnd() * 2);
    }
    var tex = new T.CanvasTexture(canvas);
    tex.flipY = false;
    tex.wrapS = T.ClampToEdgeWrapping;
    tex.wrapT = T.ClampToEdgeWrapping;
    if (renderer && renderer.capabilities && renderer.capabilities.getMaxAnisotropy) tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
    if ("colorSpace" in tex && T.SRGBColorSpace) tex.colorSpace = T.SRGBColorSpace;
    else if ("encoding" in tex && T.sRGBEncoding) tex.encoding = T.sRGBEncoding;
    tex.needsUpdate = true;
    skinCache[id] = tex;
    return tex;
  }

  function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
  function srgbToLinear(c) { return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }

  /* 按物种体色做“背深腹浅”的分层配色：真实鱼类的反荫蔽（countershading） */
  function speciesPalette(id) {
    var base = hexToRgb(SKIN[id] || "#8a9498");
    var r = base.r / 255, g = base.g / 255, b = base.b / 255;
    var l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    r = clamp01(l + (r - l) * 1.3);
    g = clamp01(l + (g - l) * 1.3);
    b = clamp01(l + (b - l) * 1.3);
    return {
      mid: [r * 1.06, g * 1.05, b * 1.02],
      back: [r * 0.42, g * 0.46, b * 0.52],
      belly: [r + (0.99 - r) * 0.88, g + (0.98 - g) * 0.88, b + (0.93 - b) * 0.84]
    };
  }

  /* 顶点色：同一张贴图下，靠体高方向的渐变把背部压深、腹部提亮 */
  function paintVertexColors(geo, id) {
    var pos = geo.getAttribute("position");
    if (!pos) return;
    var count = pos.count;
    var minY = Infinity;
    var maxY = -Infinity;
    for (var i = 0; i < count; i += 1) {
      var y = pos.getY(i);
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    var span = maxY - minY || 1;
    var pal = USE_BAKED_TEXTURE
      ? { mid: [1, 1, 1], back: [0.86, 0.87, 0.88], belly: [1, 1, 1] }
      : speciesPalette(id);
    var colors = new Float32Array(count * 3);
    for (var j = 0; j < count; j += 1) {
      var t = (pos.getY(j) - minY) / span;
      var up = clamp01((t - 0.4) / 0.6);
      var down = clamp01((0.4 - t) / 0.4);
      var mixBack = Math.pow(up, 0.85) * 0.92;
      var mixBelly = Math.pow(down, 1.15) * 0.9;
      for (var c = 0; c < 3; c += 1) {
        var v = pal.mid[c] + (pal.back[c] - pal.mid[c]) * mixBack;
        v = v + (pal.belly[c] - v) * mixBelly;
        colors[j * 3 + c] = srgbToLinear(clamp01(v));
      }
    }
    geo.setAttribute("color", new T.BufferAttribute(colors, 3));
  }

  function entryOf(id) {
    var models = window.FISH3D_MODELS || {};
    return models[id] || null;
  }

  /* 按需取回单个物种的模型数据 */
  function loadEntry(id, cb) {
    var ready = entryOf(id);
    if (ready) { cb(ready); return; }
    if (loading[id]) { loading[id].push(cb); return; }
    loading[id] = [cb];
    var s = document.createElement("script");
    s.src = MODEL_DIR + id + ".js?v=" + MODEL_VER;
    s.async = true;
    s.onload = function () {
      var q = loading[id] || [];
      delete loading[id];
      var e = entryOf(id);
      for (var i = 0; i < q.length; i += 1) q[i](e);
    };
    s.onerror = function () {
      var q = loading[id] || [];
      delete loading[id];
      for (var i = 0; i < q.length; i += 1) q[i](null);
    };
    document.head.appendChild(s);
  }

  function decodeBase64(b64) {
    var bin = atob(b64);
    var len = bin.length;
    var bytes = new Uint8Array(len);
    for (var i = 0; i < len; i += 1) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  function buildGeometry(entry, id) {
    var buf = decodeBase64(entry.buf);
    var v = entry.v;
    var ic = entry.ic;
    var posBytes = v * 12;
    var nrmBytes = v * 12;
    var uvBytes = v * 8;
    var geo = new T.BufferGeometry();
    geo.setAttribute("position", new T.BufferAttribute(new Float32Array(buf, 0, v * 3), 3));
    geo.setAttribute("normal", new T.BufferAttribute(new Float32Array(buf, posBytes, v * 3), 3));
    geo.setAttribute("uv", new T.BufferAttribute(new Float32Array(buf, posBytes + nrmBytes, v * 2), 2));
    var idx = entry.idx32
      ? new Uint32Array(buf, posBytes + nrmBytes + uvBytes, ic)
      : new Uint16Array(buf, posBytes + nrmBytes + uvBytes, ic);
    geo.setIndex(new T.BufferAttribute(idx, 1));
    paintVertexColors(geo, id);
    geo.computeBoundingSphere();
    return geo;
  }

  function buildModel(id) {
    if (built[id]) return built[id];
    var entry = entryOf(id);
    if (!entry) return null;
    var mat = materialFor(id);
    var mesh = new T.Mesh(buildGeometry(entry, id), mat);
    /* 贴图还没就绪时先不显示，避免用上一条鱼的皮肤顶替 */
    if (!mat.map) { mesh.visible = false; pendingReveal[id] = mesh; }
    var wrap = new T.Group();
    wrap.add(mesh);
    built[id] = wrap;
    return wrap;
  }

  function ensureRenderer() {
    if (renderer) return;
    canvas = document.createElement("canvas");
    canvas.setAttribute("aria-hidden", "true");
    renderer = new T.WebGLRenderer({ canvas: canvas, antialias: true, alpha: true, premultipliedAlpha: true });
    renderer.setClearAlpha(0);
    if ("outputColorSpace" in renderer && T.SRGBColorSpace) renderer.outputColorSpace = T.SRGBColorSpace;
    else if ("outputEncoding" in renderer && T.sRGBEncoding) renderer.outputEncoding = T.sRGBEncoding;
    scene = new T.Scene();
    camera = new T.PerspectiveCamera(30, 1.5, 0.05, 40);
    camera.position.set(0, 0, 1.36);
    /* 压低环境光、加强定向光，靠明暗差把鱼体的厚度读出来 */
    scene.add(new T.AmbientLight(0xffffff, 0.52));
    var key = new T.DirectionalLight(0xffffff, 1.15);
    key.position.set(1.2, 1.8, 2.2);
    scene.add(key);
    var fill = new T.DirectionalLight(0xcfe8ff, 0.4);
    fill.position.set(-1.8, 0.4, 1.1);
    scene.add(fill);
    var rim = new T.DirectionalLight(0x9fd8ff, 0.34);
    rim.position.set(-0.6, -1.2, -1.6);
    scene.add(rim);
  }

  /* 多个物种共用同一个材质，贴图按物种切换；缓存已解码的贴图，避免重复建纹理 */
  var texCache = {};
  var currentTexSrc = null;
  /* 每个物种一份独立材质：共用一个材质时，切换物种的瞬间会把上一条鱼的贴图
     留在鱼身上（于是河豚身上出现鲽形目的花纹），所以这里按 id 分开持有 */
  var mats = {};
  var pendingReveal = {};

  function reveal(id) {
    var mesh = pendingReveal[id];
    if (mesh) { mesh.visible = true; delete pendingReveal[id]; }
  }

  function materialFor(id) {
    if (!mats[id]) {
      mats[id] = addSurfaceGrain(new T.MeshStandardMaterial({
        color: 0xffffff, roughness: 0.5, metalness: 0.04,
        transparent: true, alphaTest: 0.01, depthWrite: true, vertexColors: true
      }));
    }
    return mats[id];
  }


  /* 3D 颗粒：不依赖 UV，直接在物体空间叠一层细鳞与斑驳，
     这样即使图集是拼贴的，鱼身也有连续的表面质感 */
  function addSurfaceGrain(mat) {
    mat.onBeforeCompile = function (shader) {
      shader.vertexShader = shader.vertexShader
        .replace("#include <common>", "#include <common>\nvarying vec3 vObjP;")
        .replace("#include <begin_vertex>", "#include <begin_vertex>\nvObjP = position;");
      shader.fragmentShader = shader.fragmentShader
        .replace("#include <common>", "#include <common>\nvarying vec3 vObjP;\nfloat h31(vec3 p){return fract(sin(dot(p, vec3(12.9898, 78.233, 37.719))) * 43758.5453);}")
        .replace("#include <color_fragment>", "#include <color_fragment>\n{ vec3 q = vObjP * 46.0; float n = h31(floor(q)); float m = h31(floor(q * 0.23) + 3.7); diffuseColor.rgb *= (0.93 + 0.15 * n) * (0.95 + 0.10 * m); }");
    };
    mat.needsUpdate = true;
    return mat;
  }

  function applyTexture(entry, id) {
    var mat = materialFor(id);
    if (!USE_BAKED_TEXTURE && SKIN[id]) {
      var skin = skinFor(id);
      if (mat.map !== skin) { mat.map = skin; mat.needsUpdate = true; }
      currentTexSrc = "skin:" + id;
      reveal(id);
      return;
    }
    if (!entry.tex) return;
    if (mat.map && currentTexSrc === entry.tex) return;
    var cached = texCache[entry.tex];
    if (cached) {
      currentTexSrc = entry.tex;
      mat.map = cached;
      mat.needsUpdate = true;
      reveal(id);
      return;
    }
    var src = entry.tex;
    var img = new Image();
    img.onload = function () {
      var tex = new T.Texture(img);
      tex.flipY = false;
      tex.wrapS = T.ClampToEdgeWrapping;
      tex.wrapT = T.ClampToEdgeWrapping;
      /* 各向异性过滤：鱼体斜着看时，鳞片纹理不会被糊成一片 */
      if (renderer && renderer.capabilities && renderer.capabilities.getMaxAnisotropy) {
        tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
      }
      if ("colorSpace" in tex && T.SRGBColorSpace) tex.colorSpace = T.SRGBColorSpace;
      else if ("encoding" in tex && T.sRGBEncoding) tex.encoding = T.sRGBEncoding;
      tex.needsUpdate = true;
      texCache[src] = tex;
      /* 材质按物种独立，加载完成后直接挂上，不会被别的物种覆盖 */
      mat.map = tex;
      mat.needsUpdate = true;
      if (currentId === id || currentId == id) currentTexSrc = src;
      reveal(id);
    };
    img.src = src;
  }

  var lastW = 0, lastH = 0, lastDpr = 0;

  function fitCanvas() {
    if (!renderer || !host) return;
    var w = Math.max(1, Math.round(host.clientWidth || 160));
    var h = Math.max(1, Math.round(w / 1.5));
    /* 鱼体在页面里的显示尺寸偏小，按 1.5 倍超采样渲染，避免被 CSS 拉伸后发虚 */
    var dpr = Math.min((window.devicePixelRatio || 1) * 1.5, 3);
    canvas.style.width = "100%";
    canvas.style.height = "auto";
    canvas.style.display = "block";
    /* 尺寸变化不足 2px 就不重建缓冲区，避免逐帧改分辨率带来的闪烁 */
    if (Math.abs(w - lastW) < 2 && Math.abs(h - lastH) < 2 && dpr === lastDpr) return;
    lastW = w; lastH = h; lastDpr = dpr;
    renderer.setPixelRatio(dpr);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }

  function renderFrame(now) {
    rafId = requestAnimationFrame(renderFrame);
    if (!renderer || !group) return;
    var t = (now - started) / 1000;
    var o = ORIENT[currentId] || {};
    /* 平缓地转出 3/4 侧面，幅度收敛，避免高光在体表来回扫动 */
    group.rotation.y = (o.y || 0) + Math.sin(t * 1.05) * 0.16;
    group.rotation.x = (o.x || 0) + Math.sin(t * 0.9 + 0.7) * 0.05;
    group.rotation.z = (o.z || 0) + Math.sin(t * 0.75) * 0.04;
    renderer.render(scene, camera);
  }

  function start() {
    if (rafId) return;
    started = performance.now();
    rafId = requestAnimationFrame(renderFrame);
  }

  function stop() {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
  }

  function attach(container, id, entry) {
    ensureRenderer();
    currentId = id;
    applyTexture(entry, id);
    var model = buildModel(id);
    if (!model) return false;
    if (host !== container) {
      if (canvas.parentNode) canvas.parentNode.removeChild(canvas);
      host = container;
      host.appendChild(canvas);
      if (observer) observer.disconnect();
      if (window.ResizeObserver) {
        observer = new ResizeObserver(function () { fitCanvas(); });
        observer.observe(host);
      }
    }
    if (group && group !== model && group.parent) group.parent.remove(group);
    group = model;
    if (!group.parent) scene.add(group);
    currentId = id;
    fitCanvas();
    start();
    return true;
  }

  function mount(container, id) {
    pendingId = id;
    var entry = entryOf(id);
    if (entry) return attach(container, id, entry);
    if (!INDEX[id]) return false;
    /* 首次出场：先把该物种模型取回来，到位后再挂载（通常几十毫秒） */
    loadEntry(id, function (e) {
      if (!e || pendingId !== id) return;
      attach(container, id, e);
    });
    return true;
  }

  function preload(id) {
    if (!entryOf(id) && INDEX[id]) loadEntry(id, function () {});
  }

  function unmount() {
    stop();
    if (canvas && canvas.parentNode) canvas.parentNode.removeChild(canvas);
    /* 关键：把上一只鱼的模型从场景里摘掉，否则新旧两条鱼会叠在一起，
       看起来就像“鱼身上掺了别的鱼的轮廓/碎块” */
    if (group && group.parent) group.parent.remove(group);
    host = null;
    group = null;
    currentId = null;
    pendingId = null;
  }

  /* ───────── 捕获弹窗里的模型查看器：独立渲染器，可拖动旋转、双击跳转 ───────── */
  var viewer = null;
  var viewerBuilt = {};

  function ensureViewer() {
    if (viewer) return viewer;
    var v = { renderer: null, scene: null, camera: null, canvas: null, host: null, group: null, raf: 0, yaw: 0.55, pitch: 0.06, dragging: false, lastX: 0, lastY: 0, onOpen: null, id: null, w: 0, h: 0, dpr: 0 };
    v.canvas = document.createElement("canvas");
    v.canvas.setAttribute("aria-hidden", "true");
    v.renderer = new T.WebGLRenderer({ canvas: v.canvas, antialias: true, alpha: true, premultipliedAlpha: true });
    v.renderer.setClearAlpha(0);
    if ("outputColorSpace" in v.renderer && T.SRGBColorSpace) v.renderer.outputColorSpace = T.SRGBColorSpace;
    else if ("outputEncoding" in v.renderer && T.sRGBEncoding) v.renderer.outputEncoding = T.sRGBEncoding;
    v.scene = new T.Scene();
    v.camera = new T.PerspectiveCamera(32, 1.35, 0.05, 40);
    v.camera.position.set(0, 0, 1.38);
    v.scene.add(new T.AmbientLight(0xffffff, 0.52));
    var key = new T.DirectionalLight(0xffffff, 1.15);
    key.position.set(1.2, 1.8, 2.2);
    v.scene.add(key);
    var fill = new T.DirectionalLight(0xcfe8ff, 0.4);
    fill.position.set(-1.8, 0.4, 1.1);
    v.scene.add(fill);
    var rim = new T.DirectionalLight(0x9fd8ff, 0.34);
    rim.position.set(-0.6, -1.2, -1.6);
    v.scene.add(rim);

    v.fit = function () {
      var host = v.host;
      if (!host) return;
      var w = Math.max(1, Math.round(host.clientWidth || 320));
      var h = Math.max(1, Math.round(w / (window.innerWidth < 560 ? 1.02 : 1.35)));
      var dpr = Math.min((window.devicePixelRatio || 1) * 1.6, 3);
      v.canvas.style.width = "100%";
      v.canvas.style.height = "auto";
      v.canvas.style.display = "block";
      if (w === v.w && h === v.h && dpr === v.dpr) return;
      v.w = w; v.h = h; v.dpr = dpr;
      v.renderer.setPixelRatio(dpr);
      v.renderer.setSize(w, h, false);
      v.camera.aspect = w / h;
      v.camera.updateProjectionMatrix();
    };

    v.frame = function () {
      v.raf = requestAnimationFrame(v.frame);
      if (!v.group) return;
      if (!v.dragging) v.yaw += 0.0032;
      var o = ORIENT[v.id] || {};
      v.group.rotation.y = v.yaw + (o.y || 0);
      v.group.rotation.x = v.pitch + (o.x || 0);
      v.group.rotation.z = (o.z || 0) + Math.sin(v.yaw * 0.7) * 0.03;
      v.renderer.render(v.scene, v.camera);
    };

    v.attachModel = function (id) {
      var entry = entryOf(id);
      if (!entry) return false;
      if (!viewerBuilt[id]) {
        var wrap = new T.Group();
        wrap.add(new T.Mesh(buildGeometry(entry, id), materialFor(id)));
        viewerBuilt[id] = wrap;
      }
      if (v.group && v.group.parent) v.group.parent.remove(v.group);
      v.group = viewerBuilt[id];
      v.scene.add(v.group);
      applyViewerTexture(entry, id);
      v.fit();
      if (!v.raf) v.raf = requestAnimationFrame(v.frame);
      return true;
    };

    function applyViewerTexture(entry, id) {
      var mat = materialFor(id);
      if (!USE_BAKED_TEXTURE && SKIN[id]) {
        var skin = skinFor(id);
        if (mat.map !== skin) { mat.map = skin; mat.needsUpdate = true; }
        reveal(id);
        return;
      }
      if (!entry.tex) return;
      var cached = texCache[entry.tex];
      if (cached) {
        if (mat.map !== cached) { mat.map = cached; mat.needsUpdate = true; }
        reveal(id);
        return;
      }
      var img = new Image();
      img.onload = function () {
        var tex = new T.Texture(img);
        tex.flipY = false;
        tex.wrapS = T.ClampToEdgeWrapping;
        tex.wrapT = T.ClampToEdgeWrapping;
        if (v.renderer.capabilities && v.renderer.capabilities.getMaxAnisotropy) tex.anisotropy = v.renderer.capabilities.getMaxAnisotropy();
        if ("colorSpace" in tex && T.SRGBColorSpace) tex.colorSpace = T.SRGBColorSpace;
        else if ("encoding" in tex && T.sRGBEncoding) tex.encoding = T.sRGBEncoding;
        tex.needsUpdate = true;
        texCache[entry.tex] = tex;
        mat.map = tex;
        mat.needsUpdate = true;
        reveal(id);
      };
      img.src = entry.tex;
    }

    v.canvas.addEventListener("pointerdown", function (event) {
      v.dragging = true;
      v.lastX = event.clientX;
      v.lastY = event.clientY;
      try { v.canvas.setPointerCapture(event.pointerId); } catch (_) { /* 某些浏览器不支持指针捕获 */ }
    });
    v.canvas.addEventListener("pointermove", function (event) {
      if (!v.dragging) return;
      v.yaw += (event.clientX - v.lastX) * 0.009;
      v.pitch = Math.max(-1.15, Math.min(1.15, v.pitch + (event.clientY - v.lastY) * 0.006));
      v.lastX = event.clientX;
      v.lastY = event.clientY;
    });
    v.canvas.addEventListener("pointerup", function () { v.dragging = false; });
    v.canvas.addEventListener("pointercancel", function () { v.dragging = false; });
    v.canvas.addEventListener("pointerleave", function () { v.dragging = false; });
    v.canvas.addEventListener("dblclick", function () { if (v.onOpen) v.onOpen(); });
    viewer = v;
    return v;
  }

  function mountViewer(host, id, onOpen) {
    var v = ensureViewer();
    v.onOpen = onOpen || null;
    v.id = id;
    v.pitch = 0.06;
    if (v.host !== host) {
      if (v.canvas.parentNode) v.canvas.parentNode.removeChild(v.canvas);
      v.host = host;
      host.appendChild(v.canvas);
      v.w = 0; v.h = 0;
      if (v.observer) v.observer.disconnect();
      if (window.ResizeObserver) {
        v.observer = new ResizeObserver(function () { v.fit(); });
        v.observer.observe(host);
      }
    }
    var entry = entryOf(id);
    if (entry) return v.attachModel(id);
    if (!INDEX[id]) return false;
    loadEntry(id, function (e) {
      if (!e || v.host !== host) return;
      v.attachModel(id);
    });
    return true;
  }

  function unmountViewer() {
    if (!viewer) return;
    if (viewer.raf) cancelAnimationFrame(viewer.raf);
    viewer.raf = 0;
    if (viewer.observer) { viewer.observer.disconnect(); viewer.observer = null; }
    if (viewer.canvas.parentNode) viewer.canvas.parentNode.removeChild(viewer.canvas);
    if (viewer.group && viewer.group.parent) viewer.group.parent.remove(viewer.group);
    viewer.group = null;
    viewer.host = null;
    viewer.id = null;
    viewer.onOpen = null;
  }

  window.FISH3D = {
    has: function (id) { return !!(entryOf(id) || INDEX[id]); },
    mount: mount,
    preload: preload,
    unmount: unmount,
    mountViewer: mountViewer,
    unmountViewer: unmountViewer,
    ids: function () { return Object.keys(INDEX); }
  };

})();
