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
  var TOKEN = /^[A-Za-z0-9_-]{22}$/;
  // SVG 的命名空間識別字串（不是網址，不會發出請求）/ The SVG namespace identifier — not a request.
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var T = {
    'zh-Hant': {
      loading: '載入中…', notFound: '找不到這個溯源碼。請確認包裝上的 QR Code。', error: '暫時無法載入，請稍後再試。',
      demo: '這是作品集的示範資料，不是真實商品。', recallTitle: '召回通知', origin: '產地', roast: '烘焙',
      footer: 'BrewLine 是 AWS 架構作品集，不是商業網站。生產者名稱為虛構。', other: 'English',
      producer: '生產者', country: '國家', region: '產區', altitude: '海拔', variety: '品種', process: '處理法',
      cup: '杯測分數', harvest: '採收季', roastDate: '烘焙日期', roastLevel: '烘焙度', recalledAt: '公告時間',
      process_washed: '水洗', process_natural: '日曬', process_honey: '蜜處理', process_anaerobic: '厭氧', 'process_wet-hulled': '濕剝',
      level_light: '淺焙', 'level_medium-light': '中淺焙', level_medium: '中焙', 'level_medium-dark': '中深焙', level_dark: '深焙',
      CO: '哥倫比亞', ET: '衣索比亞', GT: '瓜地馬拉', ID: '印尼', KE: '肯亞', PA: '巴拿馬', TW: '台灣', DJ: '吉布地', BR: '巴西',
      voyage: '海運', voyageDemo: '航程為模擬資料：港口是真實港口，船名與航程是虛構的。',
      voyageDomestic: '國產，無海運。', voyageNone: '本批次的海運紀錄尚未提供。',
      pol: '出口港', pod: '抵達港', vessel: '船名', departedOn: '開航日', arrivedOn: '抵達日',
      voyageMap: '航跡示意圖', sources: '資料來源', colon: '：',
    },
    en: {
      loading: 'Loading…', notFound: 'This trace code was not found. Please check the QR code on the bag.', error: 'Could not load right now. Please try again later.',
      demo: 'Portfolio demo data, not a real product.', recallTitle: 'Recall notice', origin: 'Origin', roast: 'Roast',
      footer: 'BrewLine is an AWS architecture portfolio, not a commercial site. Producer names are fictional.', other: '中文',
      producer: 'Producer', country: 'Country', region: 'Region', altitude: 'Altitude', variety: 'Variety', process: 'Process',
      cup: 'Cup score', harvest: 'Harvest', roastDate: 'Roast date', roastLevel: 'Roast level', recalledAt: 'Issued',
      process_washed: 'Washed', process_natural: 'Natural', process_honey: 'Honey', process_anaerobic: 'Anaerobic', 'process_wet-hulled': 'Wet-hulled',
      level_light: 'Light', 'level_medium-light': 'Medium-light', level_medium: 'Medium', 'level_medium-dark': 'Medium-dark', level_dark: 'Dark',
      CO: 'Colombia', ET: 'Ethiopia', GT: 'Guatemala', ID: 'Indonesia', KE: 'Kenya', PA: 'Panama', TW: 'Taiwan', DJ: 'Djibouti', BR: 'Brazil',
      voyage: 'Ocean freight', voyageDemo: 'Simulated voyage: the ports are real; the vessel and voyage are fictional.',
      voyageDomestic: 'Grown in Taiwan; no ocean freight.', voyageNone: 'The ocean freight record for this batch is not available yet.',
      pol: 'Port of loading', pod: 'Port of discharge', vessel: 'Vessel', departedOn: 'Departed', arrivedOn: 'Arrived',
      voyageMap: 'Route sketch', sources: 'Sources', colon: ': ',
    },
  };
  var lang = /^zh/i.test(navigator.language || '') ? 'zh-Hant' : 'en';
  var data = null;
  var state = 'loading';

  function t(k) { var v = T[lang][k]; return v === undefined ? k : v; }
  function el(id) { return document.getElementById(id); }
  function row(dl, label, value) {
    if (value === undefined || value === null || value === '') return;
    var dt = document.createElement('dt'); dt.textContent = label;
    var dd = document.createElement('dd'); dd.textContent = String(value);
    dl.appendChild(dt); dl.appendChild(dd);
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function port(p) { return p.name + ' (' + p.code + '), ' + t(p.country); }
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
    var pad = Math.max(maxX - minX, maxY - minY, 1) * 0.08;
    var w = maxX - minX + 2 * pad, h = Math.max(maxY - minY + 2 * pad, w / 3);
    var cy = (minY + maxY) / 2;
    var root = svg('svg', { viewBox: [minX - pad, cy - h / 2, w, h].join(' '), role: 'img', 'aria-label': t('voyageMap'), class: 'track' });
    var title = svg('title', {}); title.textContent = t('voyageMap'); root.appendChild(title);
    root.appendChild(svg('polyline', { points: pts.map(function (q) { return q[0] + ',' + q[1]; }).join(' '), class: 'route', 'vector-effect': 'non-scaling-stroke' }));
    var r = Math.max(w, h) * 0.012;
    root.appendChild(svg('circle', { cx: pts[0][0], cy: pts[0][1], r: r, class: 'pol' }));
    root.appendChild(svg('circle', { cx: pts[pts.length - 1][0], cy: pts[pts.length - 1][1], r: r, class: 'pod' }));
    // 港口代碼標籤：靠右的點文字向左排，避免超出邊界 / Port code labels, anchored away from the edge.
    var fs = Math.max(w, h) * 0.045;
    [[pts[0], polCode], [pts[pts.length - 1], podCode]].forEach(function (lp) {
      var atRight = lp[0][0] > minX + (maxX - minX) / 2;
      var label = svg('text', { x: lp[0][0] + (atRight ? -1.8 : 1.8) * r, y: lp[0][1] - 1.5 * r, 'font-size': fs, 'text-anchor': atRight ? 'end' : 'start', class: 'label' });
      label.textContent = lp[1];
      root.appendChild(label);
    });
    box.appendChild(root);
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
    row(facts, t('pol'), port(v.pol));
    row(facts, t('pod'), port(v.pod));
    row(facts, t('vessel'), v.vessel_name);
    row(facts, t('departedOn'), v.departed_on);
    row(facts, t('arrivedOn'), v.arrived_on);
    drawTrack(map, v.track || [], v.pol.code, v.pod.code);
    var list = (data.attributions || []).map(function (a) {
      return a.source + ' (' + a.publisher + (a.license ? ', ' + a.license : '') + ')';
    });
    if (list.length) { src.hidden = false; src.textContent = t('sources') + t('colon') + list.join('; '); }
  }

  function render() {
    document.documentElement.lang = lang;
    var nodes = document.querySelectorAll('[data-i18n]');
    for (var i = 0; i < nodes.length; i++) nodes[i].textContent = t(nodes[i].getAttribute('data-i18n'));
    el('lang').textContent = t('other');
    var status = el('status');
    if (state !== 'ok') { status.hidden = false; status.textContent = t(state); el('trace').hidden = true; return; }
    status.hidden = true;
    el('trace').hidden = false;
    el('demo').hidden = !data.demo;
    el('product').textContent = lang === 'zh-Hant' && data.product.name_zh ? data.product.name_zh : data.product.name;
    var lot = el('lot'); clear(lot);
    row(lot, t('producer'), data.lot.producer_display_name);
    row(lot, t('country'), t(data.lot.origin_country));
    row(lot, t('region'), data.lot.region);
    row(lot, t('altitude'), data.lot.altitude_m + ' m');
    row(lot, t('variety'), data.lot.variety);
    row(lot, t('process'), t('process_' + data.lot.process));
    row(lot, t('cup'), data.lot.cup_score);
    row(lot, t('harvest'), data.lot.harvest);
    renderVoyage();
    var roast = el('roast'); clear(roast);
    row(roast, t('roastDate'), data.roast.roast_date);
    row(roast, t('roastLevel'), t('level_' + data.roast.roast_level));
    var recall = el('recall');
    recall.hidden = !data.recall;
    if (data.recall) {
      el('recall-notice').textContent = data.recall.notice;
      el('recall-at').textContent = t('recalledAt') + ': ' + data.recall.at.slice(0, 10);
    }
  }

  function load() {
    var token = (location.hash || '').slice(1);
    if (!TOKEN.test(token)) { state = 'notFound'; render(); return; }
    fetch('/v1/' + token + '.json', { credentials: 'omit', referrerPolicy: 'no-referrer' })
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
    el('lang').addEventListener('click', function () { lang = lang === 'en' ? 'zh-Hant' : 'en'; render(); });
    window.addEventListener('hashchange', function () { state = 'loading'; data = null; render(); load(); });
    render();
    load();
  });
})();
