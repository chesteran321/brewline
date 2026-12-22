// BrewLine 公開溯源頁（S2c，ADR-031 D2）。QR 網址是 trace.<網域>/#<token>：
// token 在 fragment，瀏覽器不會送到伺服器，也不會出現在 Referer。
// 所有資料都用 textContent 輸出（不解析 HTML），召回文字即使含標記也只會顯示成文字。
// Public trace page. The token lives in the URL fragment (never sent to the server or in the Referer);
// every value is written with textContent; nothing is parsed as HTML.
// P2c：schema 2 加上海運旅程（voyage：sea／domestic／none）。航跡用同源 SVG（D11，不載地圖圖磚，CSP 不變）；
// schema 1 的舊投影照常顯示、沒有航程區塊（F7）。
// P2c adds the ocean journey (schema 2), drawn as same-origin SVG; schema 1 pages render without it.
'use strict';
(function () {
  var FETCH_OPTS = { credentials: 'omit', referrerPolicy: 'no-referrer' };
  // 首頁的範例批次：固定檔名的白名單，不是 token / Home page samples: an allow-list of fixed files, not tokens.
  var SAMPLES = ['sample-ethiopia', 'sample-colombia', 'sample-taiwan'];
  var TOKEN = /^[A-Za-z0-9_-]{22}$/;
  // SVG 的命名空間識別字串（不是網址，不會發出請求）/ The SVG namespace identifier — not a request.
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var T = {
    'zh-Hant': {
      loading: '載入中…', notFound: '找不到這個溯源碼。請確認包裝上的 QR Code。', error: '暫時無法載入，請稍後再試。',
      homeTitle: '每一批豆子，都有來歷',
      homeLead: '掃描包裝上的 QR Code，查看這批咖啡的產地、海運航程與烘焙紀錄。',
      homeCta: '範例批次',
      sample1: '高地水洗一號', sample1Note: '衣索比亞，經印度洋到基隆', sample2: '河谷蜜處理', sample2Note: '哥倫比亞，跨太平洋到高雄',
      sample3: '高山厭氧', sample3Note: '台灣阿里山，國產無海運',
      homeSeeTitle: '紀錄內容',
      homeOrigin: '國家與產區、海拔、品種、處理法、杯測分數。',
      homeVoyage: '出口港、抵達港、開航與抵達日期、航線。',
      homeRoast: '烘焙日期與烘焙度。批次若被召回，通知會顯示在頁面最上方。',
      homeAboutTitle: '關於這個專案',
      homeAbout: 'BrewLine 是虛構的精品咖啡供應平台，用來展示 AWS 無伺服器架構。這個頁面是預先產生的靜態內容，由 Amazon S3 和 CloudFront 提供，讀取時不經過 API 或資料庫。',
      fictional: '（虛構）',
      demo: '這是作品集的示範資料，不是真實商品。', recallTitle: '召回通知', origin: '產地', roast: '烘焙',
      footer: 'BrewLine 是 AWS 架構作品集，不是商業網站。生產者名稱為虛構。',
      producer: '生產者', country: '國家', region: '產區', altitude: '海拔', variety: '品種', process: '處理法',
      cup: '杯測分數', harvest: '採收季', roastDate: '烘焙日期', roastLevel: '烘焙度', recalledAt: '公告時間',
      process_washed: '水洗', process_natural: '日曬', process_honey: '蜜處理', process_anaerobic: '厭氧', 'process_wet-hulled': '濕剝',
      level_light: '淺焙', 'level_medium-light': '中淺焙', level_medium: '中焙', 'level_medium-dark': '中深焙', level_dark: '深焙',
      CO: '哥倫比亞', ET: '衣索比亞', GT: '瓜地馬拉', ID: '印尼', KE: '肯亞', PA: '巴拿馬', TW: '台灣', DJ: '吉布地', BR: '巴西',
      voyage: '海運', voyageDemo: '航程為模擬資料：港口是真實港口，船名與航程是虛構的。',
      voyageDomestic: '國產，無海運。', voyageNone: '本批次的海運紀錄尚未提供。',
      pol: '出口港', pod: '抵達港', vessel: '船名', departedOn: '開航', arrivedOn: '抵達', day: ' 天', days: ' 天',
      voyageMap: '航跡示意圖', sources: '資料來源', colon: '：',
    },
    en: {
      loading: 'Loading…', notFound: 'This trace code was not found. Please check the QR code on the bag.', error: 'Could not load right now. Please try again later.',
      homeTitle: 'Every batch has a record',
      homeLead: 'Scan the QR code on the bag to see where this coffee was grown, how it was shipped and when it was roasted.',
      homeCta: 'Sample batches',
      sample1: 'Highland Washed Lot 1', sample1Note: 'Ethiopia, via the Indian Ocean to Keelung', sample2: 'Valley Honey', sample2Note: 'Colombia, across the Pacific to Kaohsiung',
      sample3: 'Mountain Anaerobic', sample3Note: 'Alishan, Taiwan. No ocean freight',
      homeSeeTitle: 'What the record covers',
      homeOrigin: 'Country and region, altitude, variety, process and cup score.',
      homeVoyage: 'Ports, departure and arrival dates, and the route.',
      homeRoast: 'Roast date and level. A recall notice, if any, appears at the top of the page.',
      homeAboutTitle: 'About this project',
      homeAbout: 'BrewLine is a fictional specialty coffee supply platform that demonstrates a serverless architecture on AWS. This page is pre-generated static content served from Amazon S3 and CloudFront; reading it involves no API or database.',
      fictional: ' (fictional)',
      demo: 'Portfolio demo data, not a real product.', recallTitle: 'Recall notice', origin: 'Origin', roast: 'Roast',
      footer: 'BrewLine is an AWS architecture portfolio, not a commercial site. Producer names are fictional.',
      producer: 'Producer', country: 'Country', region: 'Region', altitude: 'Altitude', variety: 'Variety', process: 'Process',
      cup: 'Cup score', harvest: 'Harvest', roastDate: 'Roast date', roastLevel: 'Roast level', recalledAt: 'Issued',
      process_washed: 'Washed', process_natural: 'Natural', process_honey: 'Honey', process_anaerobic: 'Anaerobic', 'process_wet-hulled': 'Wet-hulled',
      level_light: 'Light', 'level_medium-light': 'Medium-light', level_medium: 'Medium', 'level_medium-dark': 'Medium-dark', level_dark: 'Dark',
      CO: 'Colombia', ET: 'Ethiopia', GT: 'Guatemala', ID: 'Indonesia', KE: 'Kenya', PA: 'Panama', TW: 'Taiwan', DJ: 'Djibouti', BR: 'Brazil',
      voyage: 'Ocean freight', voyageDemo: 'Simulated voyage: the ports are real; the vessel and voyage are fictional.',
      voyageDomestic: 'Grown in Taiwan; no ocean freight.', voyageNone: 'The ocean freight record for this batch is not available yet.',
      pol: 'Port of loading', pod: 'Port of discharge', vessel: 'Vessel', departedOn: 'Departed', arrivedOn: 'Arrived', day: ' day', days: ' days',
      voyageMap: 'Route sketch', sources: 'Sources', colon: ': ',
    },
  };
  // 語言：先用上次的選擇，否則依瀏覽器；瀏覽器不讓存就只在這一頁有效 / Remembered choice first, then the browser language.
  var lang = /^zh/i.test(navigator.language || '') ? 'zh-Hant' : 'en';
  try { var saved = localStorage.getItem('brewline-lang'); if (saved === 'en' || saved === 'zh-Hant') lang = saved; } catch (e) { /* 沒有儲存權限 / storage unavailable */ }
  var data = null;
  var state = 'loading';
  // 陸地輪廓（land.json，Natural Earth，公有領域，座標單位 0.1 度）：只在有航跡時讀取；讀不到就只畫航線。
  // Land outline, fetched only when there is a route; if it fails, the route is drawn alone.
  var land = null, landAsked = false;

  function t(k) { var v = T[lang][k]; return v === undefined ? k : v; }
  function el(id) { return document.getElementById(id); }
  function row(dl, label, value) {
    if (value === undefined || value === null || value === '') return;
    var dt = document.createElement('dt'); dt.textContent = label;
    var dd = document.createElement('dd'); dd.textContent = String(value);
    var item = document.createElement('div');
    item.appendChild(dt); item.appendChild(dd); dl.appendChild(item);
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function place(p) { return p.name + (lang === 'en' ? ', ' : '，') + t(p.country); }
  function svg(name, attrs) {
    var n = document.createElementNS(SVG_NS, name);
    for (var k in attrs) if (Object.prototype.hasOwnProperty.call(attrs, k)) n.setAttribute(k, String(attrs[k]));
    return n;
  }

  // 航跡：等距圓柱投影（x＝經度、y＝−緯度），viewBox 依航跡範圍加邊距；經度已在投影時連續化（跨 180° 不會折返）。
  // Equirectangular sketch (x = lon, y = −lat); longitudes were unwrapped server-side.
  function drawTrack(box, track, polCode, podCode) {
    clear(box);
    var pts = [];
    for (var i = 0; i < track.length; i++) {
      var p = track[i];
      if (!p || typeof p[0] !== 'number' || typeof p[1] !== 'number' || !isFinite(p[0]) || !isFinite(p[1])) return;
      pts.push([p[0], -p[1]]);
    }
    if (pts.length < 2) return;
    var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (var j = 0; j < pts.length; j++) {
      minX = Math.min(minX, pts[j][0]); maxX = Math.max(maxX, pts[j][0]);
      minY = Math.min(minY, pts[j][1]); maxY = Math.max(maxY, pts[j][1]);
    }
    // 圖框固定像素高度，viewBox 用同樣的長寬比 → 1 個座標單位 = k 像素，字級與圓點不會隨航線長短變大變小。
    // The frame has a pixel height and the viewBox shares its aspect ratio, so labels keep a constant screen size.
    var pw = Math.max(box.clientWidth, 200), ph = Math.min(320, Math.max(200, Math.round(pw * 0.45)));
    var k = Math.min((pw - 64) / Math.max(maxX - minX, 0.5), (ph - 72) / Math.max(maxY - minY, 0.5));
    var w = pw / k, h = ph / k, left = (minX + maxX - w) / 2, top = (minY + maxY - h) / 2;
    var root = svg('svg', { viewBox: [left, top, w, h].join(' '), height: ph, role: 'img', 'aria-label': t('voyageMap'), class: 'track' });
    var title = svg('title', {}); title.textContent = t('voyageMap'); root.appendChild(title);
    if (land) {
      // 跨 180° 的航線經度會超出 ±180：把同一份輪廓平移 360° 補上 / Repeat the outline for routes across the antimeridian.
      [-360, 0, 360].forEach(function (dx) {
        if (dx + 200 < left || dx - 200 > left + w) return;
        root.appendChild(svg('path', { d: land.d, class: 'land', transform: 'translate(' + dx + ' 0) scale(0.1)' }));
      });
    }
    root.appendChild(svg('polyline', { points: pts.map(function (q) { return q[0] + ',' + q[1]; }).join(' '), class: 'glow', 'vector-effect': 'non-scaling-stroke' }));
    root.appendChild(svg('polyline', { points: pts.map(function (q) { return q[0] + ',' + q[1]; }).join(' '), class: 'route', 'vector-effect': 'non-scaling-stroke' }));
    [[pts[0], polCode, 'pol'], [pts[pts.length - 1], podCode, 'pod']].forEach(function (lp) {
      root.appendChild(svg('circle', { cx: lp[0][0], cy: lp[0][1], r: 5 / k, class: lp[2] }));
      // 靠右的點文字向左排，避免超出邊界 / Labels near the right edge are anchored to the left.
      var atRight = lp[0][0] > left + w / 2;
      var label = svg('text', { x: lp[0][0] + (atRight ? -9 : 9) / k, y: lp[0][1] - 9 / k, 'font-size': 13 / k, 'stroke-width': 3 / k, 'text-anchor': atRight ? 'end' : 'start', class: 'label' });
      label.textContent = lp[1];
      root.appendChild(label);
    });
    box.appendChild(root);
  }

  function askLand() {
    if (landAsked) return;
    landAsked = true;
    fetch('/land.json', FETCH_OPTS)
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { if (j && typeof j.d === 'string') { land = j; if (state === 'ok') renderVoyage(); } })
      .catch(function () { /* 只畫航線 / route only */ });
  }

  // 五段色階由淺到深，標出這一批；文字列已有烘焙度，所以對螢幕閱讀器隱藏。
  // Five steps from light to dark; the level is also in text, so this is hidden from screen readers.
  var LEVELS = ['light', 'medium-light', 'medium', 'medium-dark', 'dark'];
  function drawScale(box, level) {
    clear(box);
    if (LEVELS.indexOf(level) < 0) return;
    LEVELS.forEach(function (name) {
      var step = document.createElement('span');
      step.className = name + (name === level ? ' on' : '');
      step.textContent = t('level_' + name);
      box.appendChild(step);
    });
  }

  // 航程的一站：一個標籤、多行內容 / One stop of the voyage: a label and several lines.
  function stop(dl, label, lines) {
    var item = document.createElement('div');
    var dt = document.createElement('dt'); dt.textContent = label; item.appendChild(dt);
    lines.forEach(function (line) { var dd = document.createElement('dd'); dd.textContent = line; item.appendChild(dd); });
    dl.appendChild(item);
  }

  function renderVoyage() {
    var sec = el('voyage');
    var v = data.schema === 2 ? data.voyage : null;
    sec.hidden = !v;
    if (!v) return;
    var note = el('voyage-note'), facts = el('voyage-facts'), map = el('voyage-map'), src = el('voyage-sources');
    clear(facts); clear(map);
    el('voyage-demo').hidden = !(v.kind === 'sea' && v.demo);
    note.hidden = v.kind === 'sea';
    src.hidden = true;
    if (v.kind === 'domestic') { note.textContent = t('voyageDomestic'); return; }
    if (v.kind !== 'sea') { note.textContent = t('voyageNone'); return; }
    stop(facts, t('pol'), [v.pol.code, place(v.pol), t('departedOn') + ' ' + v.departed_on]);
    var days = Math.round((Date.parse(v.arrived_on) - Date.parse(v.departed_on)) / 86400000);
    stop(facts, t('vessel'), [v.vessel_name].concat(days > 0 ? [days + t(days === 1 ? 'day' : 'days')] : []));
    stop(facts, t('pod'), [v.pod.code, place(v.pod), t('arrivedOn') + ' ' + v.arrived_on]);
    drawTrack(map, v.track || [], v.pol.code, v.pod.code);
    askLand();
    var list = (data.attributions || []).map(function (a) {
      return a.source + ' (' + a.publisher + (a.license ? ', ' + a.license : '') + ')';
    });
    if (land) list.push(land.source + ' (' + land.license + ')');
    if (list.length) { src.hidden = false; src.textContent = t('sources') + t('colon') + list.join('; '); }
  }

  function render() {
    document.documentElement.lang = lang;
    var nodes = document.querySelectorAll('[data-i18n]');
    for (var i = 0; i < nodes.length; i++) nodes[i].textContent = t(nodes[i].getAttribute('data-i18n'));
    var langs = document.querySelectorAll('[data-lang]');
    for (var n = 0; n < langs.length; n++) langs[n].setAttribute('aria-pressed', String(langs[n].getAttribute('data-lang') === lang));
    el('home').hidden = el('home-intro').hidden = state !== 'home';
    el('trace').hidden = el('trace-intro').hidden = el('key-band').hidden = state !== 'ok';
    el('recall').hidden = !(state === 'ok' && data.recall);
    // 樣式依狀態與烘焙度換色（CSS 屬性選擇器，沒有 inline style）/ CSS keys off these; no inline styles.
    document.documentElement.setAttribute('data-state', state);
    document.documentElement.toggleAttribute('data-recalled', state === 'ok' && !!data.recall);
    document.documentElement.setAttribute('data-roast', state === 'ok' ? data.roast.roast_level : 'medium');
    var status = el('status');
    if (state === 'home') { status.hidden = true; return; }
    if (state !== 'ok') { status.hidden = false; status.textContent = t(state); return; }
    status.hidden = true;
    el('demo').hidden = !data.demo;
    el('product').textContent = lang === 'zh-Hant' && data.product.name_zh ? data.product.name_zh : data.product.name;
    el('place').textContent = t(data.lot.origin_country) + (lang === 'en' ? ', ' : ' ') + data.lot.region;
    var lot = el('lot'); clear(lot);
    row(lot, t('producer'), String(data.lot.producer_display_name).replace(/ \(fictional\)$/, t('fictional')));
    row(lot, t('variety'), data.lot.variety);
    row(lot, t('harvest'), data.lot.harvest);
    // 四個重點數字放大顯示；國家與產區在標題下方 / Four headline figures; country and region sit under the title.
    var key = el('key'); clear(key);
    row(key, t('altitude'), data.lot.altitude_m + ' m');
    row(key, t('process'), t('process_' + data.lot.process));
    row(key, t('cup'), Number(data.lot.cup_score).toFixed(1));
    row(key, t('roastLevel'), t('level_' + data.roast.roast_level));
    renderVoyage();
    drawScale(el('roast-scale'), data.roast.roast_level);
    var roast = el('roast'); clear(roast);
    row(roast, t('roastDate'), data.roast.roast_date);
    if (data.recall) {
      el('recall-notice').textContent = data.recall.notice;
      el('recall-at').textContent = t('recalledAt') + ': ' + data.recall.at.slice(0, 10);
    }
  }

  function load() {
    var token = (location.hash || '').slice(1);
    // 沒有 token → 首頁；#sample-… → 固定的範例資料；其他（含格式錯誤）照舊，錯誤訊息都相同。
    // No token → home; #sample-… → a fixed sample; anything else behaves as before with one identical message.
    if (token === '') { state = 'home'; render(); return; }
    var sample = SAMPLES.indexOf(token) >= 0;
    if (!sample && !TOKEN.test(token)) { state = 'notFound'; render(); return; }
    (sample ? fetch('/' + token + '.json', FETCH_OPTS) : fetch('/v1/' + token + '.json', FETCH_OPTS))
      .then(function (r) {
        if (r.status === 404 || r.status === 403) { state = 'notFound'; return null; }
        if (!r.ok) { state = 'error'; return null; }
        return r.json();
      })
      .then(function (json) {
        if (json && (json.schema === 1 || (json.schema === 2 && json.voyage)) && json.product && json.lot && json.roast) { data = json; state = 'ok'; }
        else if (state === 'loading') state = 'error';
        render();
      })
      .catch(function () { state = 'error'; render(); });
  }

  document.addEventListener('DOMContentLoaded', function () {
    var langs = document.querySelectorAll('[data-lang]');
    for (var i = 0; i < langs.length; i++) langs[i].addEventListener('click', function (e) {
      lang = e.currentTarget.getAttribute('data-lang');
      try { localStorage.setItem('brewline-lang', lang); } catch (err) { /* 只影響這一頁 / this page only */ }
      render();
    });
    window.addEventListener('hashchange', function () { state = 'loading'; data = null; render(); load(); window.scrollTo(0, 0); });
    // 寬度改變時重畫航跡（標籤字級以實際像素計算）/ Redraw on resize: label sizes are computed in screen pixels.
    window.addEventListener('resize', function () { if (state === 'ok') renderVoyage(); });
    render();
    load();
  });
})();
