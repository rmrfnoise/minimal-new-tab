/* global chrome */
// noinspection JSDeprecatedSymbols

'use strict';

/* ============================================================
 * Minimal New Tab — newtab.js
 * ------------------------------------------------------------
 * 新标签页逻辑：
 *   - localStorage 里存上次的书签快照，打开新标签页时同步首绘，
 *     再与 chrome.bookmarks 对账，不再等书签模型 / 账号同步
 *   - 每个文件夹一张卡片；超过 10 条的长列表渲染成整行宽卡，
 *     内部按列横向铺开
 *   - 方式二（Fan）：默认只显示文件夹图标和名称，点开后在节点右侧
 *     向上、中、下放射出该文件夹的书签
 *   - 展开 / 收起、深浅色全部交给 CSS，JS 只切 class
 *   - 整体 zoom 适配视口，永不出现滚动条
 * ============================================================ */

/* ---------------- 常量 ---------------- */
const EXPANDED_MAX = 31; // 展开上限
const WIDE_AFTER = 10; // 超过即整行宽卡
const WIDE_COLLAPSED_MAX = 16; // 宽卡默认显示（4 列 × 4 行）
const RETRY_DELAYS = [1000, 3000, 7000]; // 书签模型 / 同步未就绪时的补读节奏
const SNAPSHOT_KEY = 'mnt.snapshot';
const SHOW_KEY = 'mnt.show';
const LAYOUT_KEY = 'mnt.layout';

/* 分列参数：与 CSS 的 --card-w、.content 的 gap / max-width 保持一致。 */
const CARD_W = 288;
const COL_GAP = 12;
const MAX_COLS = 4;
const CONTENT_MAX_W = 1200;

/* 方式二（Fan）的几何参数：与 CSS 里 .node / .fan-item 的尺寸保持一致。 */
const FAN_STEP = 32;                  // 书签条目垂直间距
const FAN_DIST = 320;                 // 中间条目离节点中心的水平距离
const FAN_ANGLE = 55 * Math.PI / 180; // 上下张角
const FAN_ITEM_W = 220;               // 单个书签条目最大宽度
const NODE_W = 104;
const NODE_H = 92;
const fanX = (y, span) => FAN_DIST * Math.cos(span ? (y / (span / 2)) * FAN_ANGLE : 0);

/* ---------------- DOM ---------------- */
const content = document.getElementById('content');
const stage = document.getElementById('stage');
const panel = document.getElementById('panel');
const gear = document.getElementById('gear');
const toggle = document.getElementById('toggleBookmarks');
const layoutButtons = [...panel.querySelectorAll('[data-layout]')];

/* ---------------- 运行时状态 ---------------- */
let settings = {showBookmarks: false, layout: 'grid'};
let signature = ''; // 当前画到页面上的数据签名
let cards = 0; // 当前卡片数
let narrow = 0; // 参与分列的窄卡数
let cols = 0; // 当前列数
let seq = 0; // 渲染序号：并发时只让最后一次结果落地
let retryTimer = null;
let retryStep = 0;
let cachedSig = ''; // 已写入缓存的签名
let fitTimer = null;
let resizeTimer = null;
let renderedMode = 'grid'; // 当前画在页面上的排列方式
let currentEntries = [];   // 最近一次渲染的文件夹列表
let lastData = null;       // 最近一次渲染的数据，关闭放射视图时复原用
let openFanState = null;   // 展开中的放射视图 DOM 引用（做反向动画用）
let fanBusy = false;       // 展开 / 收起动画进行中
let fanToken = 0;          // 动画令牌：视图被重建时让旧回调失效

/* ---------------- 图标（三级回退） ---------------- */
function localFaviconUrl(pageUrl, size = 64) {
    const u = new URL(chrome.runtime.getURL('/_favicon/'));
    u.searchParams.set('pageUrl', pageUrl);
    u.searchParams.set('size', String(size));
    return u.toString();
}

function remoteFaviconUrl(pageUrl, size = 64) {
    let host = '';
    try {
        host = new URL(pageUrl).hostname;
    } catch { /* URL 不合法 */ }

    const u = new URL('https://www.google.com/s2/favicons');
    u.searchParams.set('domain', host);
    u.searchParams.set('sz', String(size));
    return u.toString();
}

const FALLBACK_FAVICON = 'data:image/svg+xml;utf8,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
     <rect width="32" height="32" rx="8" fill="#8a8f99"/>
   </svg>`);

/* ---------------- 读取书签 ---------------- */
/**
 * 读取书签栏，按文件夹分组。兼容 Chrome 新的身份模型（同步 / 本地各一个
 * 书签栏）；书签栏为空时退回全部顶层根，避免整页空白。
 * 读取失败返回 null（交给调用方保留现有内容），不伪装成空树。
 */
function collectGroups() {
    return new Promise(resolve => {
        chrome.bookmarks.getTree(tree => {
            if (chrome.runtime.lastError || !tree) {
                resolve(null);
                return;
            }

            const roots = tree[0]?.children || [];
            const flatten = folder => {
                const out = [];
                const walk = ns => {
                    for (let i = 0; i < ns.length; i++) {
                        const n = ns[i];
                        if (n.url) out.push(n); else if (n.children) walk(n.children);
                    }
                };
                walk(folder.children);
                return out;
            };

            const collectFrom = topRoots => {
                const groups = [];
                const loose = [];
                for (let r = 0; r < topRoots.length; r++) {
                    const nodes = topRoots[r].children || [];
                    for (let i = 0; i < nodes.length; i++) {
                        const node = nodes[i];
                        if (node.url) loose.push(node);
                        else if (node.children) {
                            const items = flatten(node);
                            if (items.length) groups.push({title: node.title || '', items});
                        }
                    }
                }
                return {loose: loose.length ? loose : null, groups};
            };

            let bars = roots.filter(n => n.folderType === 'bookmarks-bar');
            if (!bars.length) bars = roots.filter(n => n.id === '1');

            let result = collectFrom(bars);
            const count = (result.loose?.length || 0) +
                result.groups.reduce((n, g) => n + g.items.length, 0);
            if (!count) result = collectFrom(roots);
            resolve(result);
        });
    });
}

/* ---------------- 数据签名 ---------------- */
function sigOf(data) {
    const slim = n => [n.id, n.title, n.url];
    return JSON.stringify([
        data.loose ? data.loose.map(slim) : null,
        data.groups.map(g => [g.title, g.items.map(slim)]),
    ]);
}

/* ---------------- 快照缓存（同步首绘用） ---------------- */
function readSnapshot() {
    try {
        const raw = localStorage.getItem(SNAPSHOT_KEY);
        return raw ? JSON.parse(raw) : null;
    } catch {
        return null;
    }
}

function writeSnapshot(data, sig) {
    if (sig === cachedSig) return;
    try {
        const slim = n => ({id: n.id, title: n.title, url: n.url});
        localStorage.setItem(SNAPSHOT_KEY, JSON.stringify({
            loose: data.loose ? data.loose.map(slim) : null,
            groups: data.groups.map(g => ({title: g.title, items: g.items.map(slim)})),
        }));
        cachedSig = sig;
    } catch { /* 空间不足或被禁用时忽略，下次打开照常走异步读取 */ }
}

/* ---------------- 渲染 ---------------- */
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

function folderHtml(entry, order, wide) {
    const items = entry.items;
    const total = items.length;
    // 窄卡最多 10 条，永远不需要折叠；只有宽卡会超过 16 条
    const collapsedMax = wide ? WIDE_COLLAPSED_MAX : EXPANDED_MAX;
    const hasMore = total > collapsedMax;

    let itemsHtml = '';
    for (let i = 0; i < total; i++) {
        const bm = items[i];
        const label = bm.title || bm.url;
        itemsHtml += `<a class="item${hasMore && i >= collapsedMax ? ' collapsed' : ''}"` +
            ` href="${esc(bm.url)}" title="${esc(label)}" draggable="false">` +
            `<img alt="" draggable="false" data-url="${esc(bm.url)}" src="${localFaviconUrl(bm.url, 64)}">` +
            `<span class="item-name">${esc(label)}</span></a>`;
    }

    const title = entry.title
        ? `<h2 class="folder-name" title="${esc(entry.title)}">${esc(entry.title)}</h2>` : '';
    const btn = `<button type="button" class="item more${hasMore ? '' : ' collapsed'}">` +
        `${hasMore ? '+' + (total - collapsedMax) : ''}</button>`;

    return `<section class="folder${wide ? ' wide' : ''}" style="animation-delay:${order * 55}ms">` +
        `${title}<div class="folder-items"${hasMore ? ' data-expanded="0"' : ''}>` +
        `${itemsHtml}${btn}<div class="more-hint" hidden></div></div></section>`;
}

const estimateHeight = n => 47 + n * 30; // 只用于窄卡（最多 10 条）

function columnCount(cardCount) {
    const style = getComputedStyle(stage);
    const padX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    const avail = Math.min(CONTENT_MAX_W, stage.clientWidth - padX);
    const fit = Math.floor((avail + COL_GAP) / (CARD_W + COL_GAP));
    return Math.max(1, Math.min(MAX_COLS, fit, cardCount));
}

/* ---------------- 方式二：文件夹节点 + 放射视图 ---------------- */
const FOLDER_ICON = `<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h4l2 2h7A2.5 2.5 0 0 1 21 9.5v8A2.5 2.5 0 0 1 18.5 20h-13A2.5 2.5 0 0 1 3 17.5v-10Z"/></svg>`;

function nodesHtml(entries) {
    let out = '';
    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (entry.loose) {
            // 没放进文件夹的书签各自作为一个链接节点
            for (let j = 0; j < entry.items.length; j++) {
                const bm = entry.items[j];
                const label = bm.title || bm.url;
                out += `<a class="node" href="${esc(bm.url)}" title="${esc(label)}">` +
                    `<img alt="" draggable="false" data-url="${esc(bm.url)}" src="${localFaviconUrl(bm.url, 64)}">` +
                    `<span class="node-name">${esc(label)}</span></a>`;
            }
        } else {
            out += `<button type="button" class="node" data-folder="${i}" title="${esc(entry.title)}">` +
                `${FOLDER_ICON}<span class="node-name">${esc(entry.title)}</span></button>`;
        }
    }
    return `<div class="nodes">${out}</div>`;
}

function fanHtml(entry) {
    const total = entry.items.length;
    const shown = Math.min(total, EXPANDED_MAX);
    const span = (shown - 1) * FAN_STEP;
    let right = NODE_W / 2;
    let maxY = NODE_H / 2;
    let out = '';

    for (let i = 0; i < shown; i++) {
        const bm = entry.items[i];
        const label = bm.title || bm.url;
        const y = -(span / 2) + i * FAN_STEP;
        const x = fanX(y, span);
        right = Math.max(right, x + FAN_ITEM_W / 2);
        maxY = Math.max(maxY, Math.abs(y) + 15);
        out += `<a class="fan-item" style="--x:${x.toFixed(1)}px;--y:${y.toFixed(1)}px;--i:${i}"` +
            ` href="${esc(bm.url)}" title="${esc(label)}">` +
            `<img alt="" draggable="false" data-url="${esc(bm.url)}" src="${localFaviconUrl(bm.url, 32)}">` +
            `<span>${esc(label)}</span></a>`;
    }

    if (total > shown) {
        const y = -(span / 2) + shown * FAN_STEP;
        const x = fanX(y, span);
        right = Math.max(right, x + 48);
        maxY = Math.max(maxY, Math.abs(y) + 15);
        out += `<div class="fan-more" style="--x:${x.toFixed(1)}px;--y:${y.toFixed(1)}px">+${total - shown} more</div>`;
    }

    const pad = 24;
    const w = NODE_W / 2 + right + pad * 2;
    const h = maxY * 2 + pad * 2;

    return `<div class="fan" style="width:${Math.ceil(w)}px;height:${Math.ceil(h)}px">` +
        `<div class="fan-origin" style="left:${pad + NODE_W / 2}px;top:${h / 2}px">` +
        `<button type="button" class="node fan-node" title="${esc(entry.title)}">${FOLDER_ICON}` +
        `<span class="node-name">${esc(entry.title)}</span></button>${out}</div></div>`;
}

function centerOffset(fromRect, toRect) {
    return {
        x: ((fromRect.left + fromRect.right) - (toRect.left + toRect.right)) / 2,
        y: ((fromRect.top + fromRect.bottom) - (toRect.top + toRect.bottom)) / 2,
    };
}

function resetFanState() {
    openFanState = null;
    fanBusy = false;
    fanToken++;
}

/**
 * 展开某个文件夹。节点从网格里的原位置飞到放射视图里的位置（FLIP），
 * 其他节点淡出；飞行期间书签就开始向外甩出。展开期间节点网格保留在
 * 下面（淡出），方便收起时原路飞回去。
 */
function openFan(node, index) {
    const entry = currentEntries[index];
    if (!entry || entry.loose || openFanState != null || fanBusy) return;

    const scene = content.querySelector('.scene');
    const nodesLayer = scene && scene.querySelector('.nodes-layer');
    if (!scene || !nodesLayer) return;
    const nodesEl = nodesLayer.querySelector('.nodes');

    const token = ++fanToken;
    fanBusy = true;
    if (nodesEl) nodesEl.style.pointerEvents = 'none';

    const fromRect = node.getBoundingClientRect();
    node.style.visibility = 'hidden';

    const layer = document.createElement('div');
    layer.className = 'fan-layer';
    layer.innerHTML = fanHtml(entry);
    scene.appendChild(layer);

    const fanEl = layer.querySelector('.fan');
    const origin = layer.querySelector('.fan-origin');
    const fanNode = layer.querySelector('.fan-node');

    // 放射视图比场景大时整体缩放，保证不出现滚动条
    const scale = Math.min(1, scene.clientWidth / fanEl.offsetWidth,
        scene.clientHeight / fanEl.offsetHeight);
    if (scale < 1) fanEl.style.transform = `scale(${scale})`;

    // 节点先以网格节点的样式（无卡片底色）出现在原位，移动过程中再过渡成卡片
    fanNode.classList.add('entering');
    const toRect = fanNode.getBoundingClientRect();
    const {x: dx, y: dy} = centerOffset(fromRect, toRect);
    const localX = dx / scale;
    const localY = dy / scale;
    origin.style.transform = `translate(${localX}px, ${localY}px)`;
    void origin.offsetWidth;

    const duration = 520;
    const ease = 'cubic-bezier(.2,.8,.2,1)';
    const move = origin.animate([
        {transform: `translate(${localX}px, ${localY}px)`},
        {transform: 'translate(0px, 0px)'},
    ], {duration, easing: ease, fill: 'both'});
    const nodeScale = scale < 1 ? fanNode.animate([
        {transform: `translate(-50%, -50%) scale(${(1 / scale).toFixed(4)})`},
        {transform: 'translate(-50%, -50%) scale(1)'},
    ], {duration, easing: ease}) : null;
    fanNode.classList.remove('entering');
    const fade = nodesLayer.animate([
        {opacity: 1},
        {opacity: 0},
    ], {duration: 260, easing: 'ease-out', fill: 'both'});

    openFanState = {node, nodesLayer, nodesEl, layer, fanEl, origin, fanNode, scale};

    Promise.all([move.finished, fade.finished]).then(() => {
        if (token !== fanToken) return;
        origin.style.transform = '';
        move.cancel();
        if (nodeScale) nodeScale.cancel();
        nodesLayer.style.visibility = 'hidden';
        fanBusy = false;
    }).catch(() => {
        if (token === fanToken) fanBusy = false;
    });
}

/**
 * 收起放射视图：书签收回节点中心，节点飞回网格里的原位，
 * 其他节点淡入回来。
 */
function closeFan() {
    if (!openFanState || fanBusy) return;

    const st = openFanState;
    if (!st.layer.isConnected) {
        openFanState = null;
        if (lastData) paint(lastData, signature);
        return;
    }

    const token = ++fanToken;
    fanBusy = true;

    const {node, nodesLayer, nodesEl, layer, fanEl, origin, fanNode, scale} = st;
    const fromRect = node.getBoundingClientRect();
    const toRect = fanNode.getBoundingClientRect();
    const {x: dx, y: dy} = centerOffset(fromRect, toRect);
    const localX = dx / scale;
    const localY = dy / scale;

    const duration = 480;
    const ease = 'cubic-bezier(.2,.8,.2,1)';

    fanNode.classList.add('entering');
    fanEl.classList.add('closing');
    fanEl.style.pointerEvents = 'none';
    nodesLayer.style.visibility = '';

    nodesLayer.animate([
        {opacity: 0},
        {opacity: 1},
    ], {duration: 320, easing: 'ease-out', fill: 'both'});
    const back = origin.animate([
        {transform: 'translate(0px, 0px)'},
        {transform: `translate(${localX}px, ${localY}px)`},
    ], {duration, easing: ease, fill: 'both'});
    const nodeScale = scale < 1 ? fanNode.animate([
        {transform: 'translate(-50%, -50%) scale(1)'},
        {transform: `translate(-50%, -50%) scale(${(1 / scale).toFixed(4)})`},
    ], {duration, easing: ease}) : null;

    back.finished.then(() => {
        if (token !== fanToken) return;
        node.style.visibility = '';
        if (nodesEl) nodesEl.style.pointerEvents = '';
        nodesLayer.style.visibility = '';
        nodesLayer.getAnimations().forEach(a => a.cancel());
        nodesLayer.style.opacity = '';
        layer.remove();
        openFanState = null;
        fanBusy = false;
    }).catch(() => {
        if (token !== fanToken) return;
        openFanState = null;
        fanBusy = false;
    });
}

function paint(data, sig) {
    const entries = [];
    if (data.loose && data.loose.length) entries.push({loose: true, items: data.loose, title: ''});
    for (let i = 0; i < data.groups.length; i++) entries.push(data.groups[i]);

    const first = !cards;
    let html;

    if (settings.layout === 'fan') {
        narrow = 0;
        cols = 0;
        html = `<div class="scene"><div class="nodes-layer">${nodesHtml(entries)}</div></div>`;
    } else {
        const narrowList = [];
        const wideList = [];
        for (let i = 0; i < entries.length; i++) {
            (entries[i].items.length > WIDE_AFTER ? wideList : narrowList).push(entries[i]);
        }

        let order = 0;
        const parts = [];
        const nCols = narrowList.length ? columnCount(narrowList.length) : 0;

        if (narrowList.length) {
            const heights = new Array(nCols).fill(0);
            const columnHtml = Array.from({length: nCols}, () => []);
            for (let i = 0; i < narrowList.length; i++) {
                const entry = narrowList[i];
                let best = 0;
                for (let c = 1; c < nCols; c++) {
                    if (heights[c] < heights[best]) best = c;
                }
                columnHtml[best].push(folderHtml(entry, order++, false));
                heights[best] += estimateHeight(entry.items.length);
            }
            parts.push('<div class="columns">' +
                columnHtml.map(list => '<div class="column">' + list.join('') + '</div>').join('') + '</div>');
        }

        // 宽卡统一排在网格下方
        for (let i = 0; i < wideList.length; i++) {
            parts.push(folderHtml(wideList[i], order++, true));
        }

        narrow = narrowList.length;
        cols = nCols;
        html = parts.join('');
    }

    content.innerHTML = html;
    content.classList.toggle('settled', !first);

    signature = sig;
    cards = entries.length;
    renderedMode = settings.layout;
    currentEntries = entries;
    lastData = data;
    resetFanState();
    requestAnimationFrame(fitContent);
}

function clearContent() {
    content.innerHTML = '';
    content.classList.remove('settled');
    signature = '';
    cards = 0;
    narrow = 0;
    cols = 0;
    resetFanState();
    requestAnimationFrame(fitContent);
}

/* ---------------- 视口适配 ---------------- */
function fitContent() {
    if (settings.layout === 'fan' || content.hidden || !content.children.length) {
        // 方式二的场景高度恒定（见 .scene），不需要缩放
        content.style.zoom = '';
        return;
    }

    content.style.zoom = '1';
    const style = getComputedStyle(stage);
    const maxH = stage.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    const h = content.offsetHeight;
    if (h > maxH && maxH > 0) {
        content.style.zoom = Math.max(0.5, maxH / h).toFixed(3);
    }
}

/* ---------------- 补读调度 ---------------- */
function scheduleSettle() {
    if (retryStep >= RETRY_DELAYS.length) return;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
        retryTimer = null;
        renderBookmarks();
    }, RETRY_DELAYS[retryStep++]);
}

function resetRetries() {
    clearTimeout(retryTimer);
    retryTimer = null;
    retryStep = 0;
}

/* ---------------- 设置读写 ---------------- */
function loadSettings() {
    return new Promise(resolve => chrome.storage.local.get({showBookmarks: false, layout: 'grid'}, resolve));
}

function saveSettings(show, layout) {
    return new Promise(resolve => chrome.storage.local.set({showBookmarks: show, layout}, resolve));
}

/* ---------------- 渲染入口 ---------------- */
/**
 * @param {{force?: boolean, authoritative?: boolean}} options
 *   force         窗口列数变了，数据没变也要重排
 *   authoritative 由书签变更事件触发：空结果可以直接清空页面
 */
async function renderBookmarks(options = {}) {
    const {force = false, authoritative = false} = options;
    if (!settings.showBookmarks) return;

    const mySeq = ++seq;
    const data = await collectGroups();
    if (mySeq !== seq || !settings.showBookmarks) return;

    // 读取失败：保留已有内容，稍后再试
    if (!data) {
        scheduleSettle();
        return;
    }

    const empty = (!data.loose || !data.loose.length) && !data.groups.length;
    if (empty) {
        // 空树可能只是模型 / 同步还没就绪：有内容就先留着，等下一次补读
        if (authoritative || !cards) clearContent();
        scheduleSettle();
        return;
    }

    const sig = sigOf(data);
    if (!force && cards && sig === signature && renderedMode === settings.layout) {
        // 数据没变：不重建 DOM
        resetRetries();
        writeSnapshot(data, sig);
        requestAnimationFrame(fitContent);
        return;
    }

    paint(data, sig);
    writeSnapshot(data, sig);
    resetRetries();
}

async function apply() {
    toggle.checked = settings.showBookmarks;
    for (let i = 0; i < layoutButtons.length; i++) {
        layoutButtons[i].setAttribute('aria-pressed', layoutButtons[i].dataset.layout === settings.layout ? 'true' : 'false');
    }
    try {
        localStorage.setItem(SHOW_KEY, settings.showBookmarks ? '1' : '0');
        localStorage.setItem(LAYOUT_KEY, settings.layout);
    } catch { /* localStorage 不可用时忽略 */ }

    if (settings.showBookmarks) {
        content.hidden = false;
        await renderBookmarks();
    } else {
        content.hidden = true;
        clearContent();
        resetRetries();
        seq++;
    }
}

async function commitSetting(key, value) {
    settings[key] = value;
    await saveSettings(settings.showBookmarks, settings.layout);
    await apply();
}

/* ---------------- 交互：展开 / 收起、图标回退 ---------------- */
function onClick(e) {
    if (settings.layout === 'fan') {
        const node = e.target.closest('[data-folder]');
        if (node) openFan(node, Number(node.dataset.folder));
        return;
    }

    const btn = e.target.closest('button.more');
    if (!btn) return;
    e.preventDefault();

    const grid = btn.closest('.folder-items');
    const wide = btn.closest('.folder').classList.contains('wide');
    const collapsedMax = wide ? WIDE_COLLAPSED_MAX : EXPANDED_MAX;
    const items = grid.querySelectorAll('a.item');
    if (items.length <= collapsedMax) return;

    const expanded = grid.dataset.expanded === '1';
    const limit = expanded ? collapsedMax : EXPANDED_MAX;
    for (let i = 0; i < items.length; i++) {
        items[i].classList.toggle('collapsed', i >= limit);
    }
    grid.dataset.expanded = expanded ? '0' : '1';

    const hidden = items.length - EXPANDED_MAX;
    const hint = grid.querySelector('.more-hint');
    if (!expanded && hidden > 0) {
        hint.textContent = `+${hidden} more`;
        hint.hidden = false;
    } else {
        hint.hidden = true;
    }
    btn.textContent = expanded ? `+${items.length - collapsedMax}` : '收起';

    // 等高度过渡结束再重新适配视口
    clearTimeout(fitTimer);
    fitTimer = setTimeout(fitContent, 350);
}

function onImgError(e) {
    const img = e.target;
    if (!img || img.tagName !== 'IMG') return;

    const step = img.dataset.fallback || '0';
    if (step === '0') {
        img.dataset.fallback = '1';
        img.src = remoteFaviconUrl(img.dataset.url, 64);
    } else if (step === '1') {
        img.dataset.fallback = '2';
        img.src = FALLBACK_FAVICON;
    }
}

/* ---------------- 启动 ---------------- */
(async () => {
    // 先注册书签事件，再读第一遍：账号同步可能在启动阶段就把变更写进模型
    let eventTimer = null;
    const refresh = () => {
        if (!settings.showBookmarks) return;
        clearTimeout(eventTimer);
        eventTimer = setTimeout(() => renderBookmarks({authoritative: true}), 400);
    };
    const b = chrome.bookmarks;
    for (const evt of [b.onCreated, b.onRemoved, b.onChanged, b.onMoved, b.onImportEnded, b.onChildrenReordered]) {
        if (evt) evt.addListener(refresh);
    }

    content.addEventListener('click', onClick);
    content.addEventListener('error', onImgError, true);

    // 同步缓存首绘：有快照就立刻画，不等待任何异步 API
    let cachedShow = false;
    let cachedLayout = 'grid';
    try {
        cachedShow = localStorage.getItem(SHOW_KEY) === '1';
        cachedLayout = localStorage.getItem(LAYOUT_KEY) || 'grid';
    } catch { /* localStorage 不可用时走异步读取 */ }
    settings.layout = cachedLayout === 'fan' ? 'fan' : 'grid';
    if (cachedShow) {
        settings.showBookmarks = true;
        const snap = readSnapshot();
        if (snap) {
            try {
                const sig = sigOf(snap);
                content.hidden = false;
                paint(snap, sig);
                cachedSig = sig;
            } catch { /* 快照损坏时忽略，等异步读取 */ }
        }
    }

    settings = await loadSettings();
    await apply();

    // 书签显示开关
    toggle.addEventListener('change', () => commitSetting('showBookmarks', toggle.checked));

    // 排列方式切换（设置面板里的 Grid / Fan）
    panel.addEventListener('click', e => {
        const btn = e.target.closest('[data-layout]');
        if (!btn || btn.dataset.layout === settings.layout) return;
        commitSetting('layout', btn.dataset.layout);
    });

    // 窗口大小变化：列数变了就重新分列，否则只重新适配尺寸
    window.addEventListener('resize', () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
            if (settings.showBookmarks && narrow && columnCount(narrow) !== cols) {
                renderBookmarks({force: true});
            } else {
                fitContent();
            }
        }, 120);
    });

    // 设置弹窗
    gear.addEventListener('click', () => {
        const willOpen = panel.hidden === true;
        panel.hidden = !willOpen;
        gear.classList.toggle('open', willOpen);
    });

    document.addEventListener('click', e => {
        // 方式二：点到放射视图以外（且不是设置面板）就收起
        if (openFanState && !fanBusy && !e.target.closest('.fan-item') &&
            !gear.contains(e.target) && !panel.contains(e.target)) {
            closeFan();
        }
        if (panel.hidden) return;
        if (panel.contains(e.target) || gear.contains(e.target)) return;
        panel.hidden = true;
        gear.classList.remove('open');
    });

    document.addEventListener('keydown', e => {
        if (e.key !== 'Escape') return;
        if (!panel.hidden) {
            panel.hidden = true;
            gear.classList.remove('open');
        }
        closeFan();
    });
})();
