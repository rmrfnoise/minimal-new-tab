/* global chrome */
// noinspection JSDeprecatedSymbols

'use strict';

/* ============================================================
 * Minimal New Tab — newtab.js
 * ------------------------------------------------------------
 * 新标签页的核心逻辑：
 *   - 通过 chrome.bookmarks 读取书签栏（兼容同步 / 本地双存储模型）
 *   - 每个文件夹渲染成一张带名称的书签列表
 *   - 超过 10 条的文件夹渲染成整行宽卡，内部横向铺开
 *   - 支持折叠（普通卡 15 个 / 宽卡 16 个）和展开（31 个）
 *   - 跟随系统深浅色模式
 *   - 整体缩放内容，保证永不出现滚动条
 *
 * 性能取向：
 *   - el.hidden / classList 等原生属性访问（比 setAttribute 快）
 *   - DocumentFragment 批量插入 DOM（只触发一次 reflow）
 *   - for 循环代替 forEach（避免每次迭代的函数调用开销）
 *   - 内容签名去重：数据没变就不重建 DOM
 * ============================================================ */


/* ------------------------------------------------------------
 * 常量
 * ---------------------------------------------------------- */

/** 深色模式下的背景色。 */
const BG_DARK = '#3C3C3C';

/** 浅色模式下的背景色。 */
const BG_LIGHT = '#FFFFFF';

/** 普通卡片折叠时最多显示的书签数。 */
const COLLAPSED_MAX = 15;

/**
 * 文件夹展开时最多显示的书签数。
 * 列表布局下每行一个书签，展开后卡片会比较高，保留原有上限。
 */
const EXPANDED_MAX = 31;

/** 超过这个条数的书签夹改渲染成整行宽卡，不再挤在一列里。 */
const WIDE_AFTER = 10;

/** 宽卡折叠时显示的书签数：刚好铺满 4 列 × 4 行。 */
const WIDE_COLLAPSED_MAX = 16;

/** 持久化设置的默认值，与 storage 里的内容合并使用。 */
const DEFAULTS = {showBookmarks: false};


/* ------------------------------------------------------------
 * DOM 引用
 * ---------------------------------------------------------- */
const content = document.getElementById('content');
const panel = document.getElementById('panel');
const gear = document.getElementById('gear');
const toggle = document.getElementById('toggleBookmarks');
const stage = document.getElementById('stage');


/* ------------------------------------------------------------
 * 运行时状态
 * ---------------------------------------------------------- */
let settings = {...DEFAULTS};

/**
 * 追踪每张卡片正在进行的展开/收起动画。快速连点同一张卡片时，
 * 需要用上一次的取消函数把上一次的 rAF / 定时器 / 监听器清理掉，
 * 否则上一次的 transitionend 会干扰本次动画。
 */
const pendingAnimations = new WeakMap();  // folder -> cancel 函数


/* ------------------------------------------------------------
 * 设置的读写
 * ---------------------------------------------------------- */

/** 从 chrome.storage.local 读取设置。 */
const loadSettings = () => new Promise(resolve => chrome.storage.local.get(DEFAULTS, resolve));

/** 写入部分设置字段。 */
const saveSettings = patch => new Promise(resolve => chrome.storage.local.set(patch, resolve));


/* ------------------------------------------------------------
 * 深浅色模式
 * ---------------------------------------------------------- */

const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
const systemIsDark = () => darkQuery.matches;

/**
 * 把 "#RGB" 或 "#RRGGBB" 格式的十六进制颜色
 * 解析成 [r, g, b] 数组。只在内部用已知合法的输入。
 */
function hexToRgb(hex) {
    const h = hex.replace('#', '');
    const s = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
    return [0, 2, 4].map(i => parseInt(s.slice(i, i + 2), 16));
}

/**
 * 判断一个颜色在视觉上是否偏暗。
 * 使用 ITU-R BT.601 相对亮度公式。
 */
function isDark(hex) {
    const [r, g, b] = hexToRgb(hex);
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.5;
}

/**
 * 应用当前背景色以及所有派生的 CSS 变量。
 * 在以下三种时机调用：
 *   - 启动时（apply 里）
 *   - 系统深浅色切换时（onSchemeChange）
 *   - 书签开关切换时（toggle change → apply）
 */
function applyBg() {
    const hex = systemIsDark() ? BG_DARK : BG_LIGHT;
    const dark = isDark(hex);
    const root = document.documentElement;

    root.style.setProperty('--bg', hex);
    root.style.setProperty('--fg', dark ? '#eaeaf0' : '#202124');
    root.style.setProperty('--fg-muted', dark ? 'rgba(255,255,255,.5)' : 'rgba(0,0,0,.5)');
    root.style.setProperty('--card-bg', dark ? 'rgba(255,255,255,.04)' : 'rgba(0,0,0,.03)');
    root.style.setProperty('--card-border', dark ? 'rgba(255,255,255,.07)' : 'rgba(0,0,0,.06)');
    root.style.setProperty('--item-hover', dark ? 'rgba(255,255,255,.09)' : 'rgba(0,0,0,.06)');
    root.style.setProperty('--panel-bg', dark ? 'rgba(36,36,38,.78)' : 'rgba(255,255,255,.78)');
    root.style.setProperty('--panel-border', dark ? 'rgba(255,255,255,.12)' : 'rgba(0,0,0,.08)');
    root.style.setProperty('--panel-shadow', dark ? '0 24px 60px rgba(0,0,0,.55)' : '0 24px 60px rgba(0,0,0,.18)');
    root.style.setProperty('--switch-bg', dark ? 'rgba(255,255,255,.2)' : 'rgba(0,0,0,.15)');

    // 让原生控件（滚动条、表单控件等）切换到匹配风格
    root.style.colorScheme = dark ? 'dark' : 'light';
}


/* ------------------------------------------------------------
 * 图标（favicon）获取
 * ------------------------------------------------------------
 * 三级回退：
 *   1. Chrome 本地图标缓存 —— 快，不走网络
 *   2. Google 公开图标服务 —— 覆盖本地没缓存到的站点
 *   3. 一个灰色的 SVG 占位图
 * ---------------------------------------------------------- */

/** Chrome 本地缓存的图标地址。 */
function localFaviconUrl(pageUrl, size = 64) {
    const u = new URL(chrome.runtime.getURL('/_favicon/'));
    u.searchParams.set('pageUrl', pageUrl);
    u.searchParams.set('size', String(size));
    return u.toString();
}

/** Google 公开图标服务地址。 */
function remoteFaviconUrl(pageUrl, size = 64) {
    let host = '';
    try {
        host = new URL(pageUrl).hostname;
    } catch { /* URL 不合法 */
    }

    const u = new URL('https://www.google.com/s2/favicons');
    u.searchParams.set('domain', host);
    u.searchParams.set('sz', String(size));
    return u.toString();
}

/** 无法获取图标时使用的内联 SVG 占位图。 */
const FALLBACK_FAVICON = 'data:image/svg+xml;utf8,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
     <rect width="32" height="32" rx="8" fill="#8a8f99"/>
   </svg>`);


/* ------------------------------------------------------------
 * 读取书签
 * ---------------------------------------------------------- */

/**
 * 读取书签栏，按文件夹分组返回。
 *
 * 兼容 Chrome 新的身份模型：同步书签和本地书签会被拆成两个顶层
 * 子树，此时树里可能出现两个 folderType 为 "bookmarks-bar" 的节点
 *（syncing 分别为 true / false），而且 id 也不再固定。所以这里按
 * folderType 收集所有书签栏，而不是写死 id "1"。
 *
 * 如果所有书签栏里都没有内容（例如书签在「其他书签」或
 * 「移动设备书签」里），则退回到全部顶层根，避免整页空白。
 *
 * 返回：
 *   {
 *     loose:  Array<BookmarkTreeNode> | null,
 *     groups: Array<{title: string, items: Array<BookmarkTreeNode>}>
 *   }
 *
 * 说明：
 *   - loose 是直接放在书签栏上、没有放进任何文件夹的书签。
 *   - 嵌套文件夹会被拍平：某个顶层文件夹下的所有后代书签
 *     都会归到这个顶层文件夹的书签列表里。
 */
function collectGroups() {
    return new Promise(resolve => {
        chrome.bookmarks.getTree(tree => {
            // 读取失败时返回 null，交给调用方保留现状并重试。
            // 不能伪装成空树：那会把已经画好的内容清掉，闪一下再回来。
            if (chrome.runtime.lastError || !tree) {
                resolve(null);
                return;
            }

            const roots = tree[0]?.children || [];

            /** 递归收集一个文件夹节点下所有书签。 */
            const flatten = folder => {
                const out = [];
                const walk = ns => {
                    if (!ns) return;
                    for (let i = 0; i < ns.length; i++) {
                        const n = ns[i];
                        if (n.url) out.push(n); else if (n.children) walk(n.children);
                    }
                };
                walk(folder.children);
                return out;
            };

            /** 从一组顶层根里收集散书签和文件夹组。 */
            const collectFrom = topRoots => {
                const groups = [];
                const looseItems = [];

                for (let r = 0; r < topRoots.length; r++) {
                    const nodes = topRoots[r].children || [];
                    for (let i = 0; i < nodes.length; i++) {
                        const node = nodes[i];
                        if (node.url) {
                            looseItems.push(node);
                        } else if (node.children) {
                            const items = flatten(node);
                            if (items.length) {
                                groups.push({title: node.title || '', items});
                            }
                        }
                    }
                }

                return {loose: looseItems.length ? looseItems : null, groups};
            };

            // 新版 Chrome：同步 / 本地各有一个书签栏，两个都要读
            let bars = roots.filter(n => n.folderType === 'bookmarks-bar');
            // 旧版 Chrome 没有 folderType，退回固定 id "1"
            if (!bars.length) bars = roots.filter(n => n.id === '1');

            let result = collectFrom(bars);
            const count = (result.loose?.length || 0) +
                result.groups.reduce((n, g) => n + g.items.length, 0);

            // 书签栏是空的：退回到全部顶层根，至少把同步来的书签显示出来
            if (!count) result = collectFrom(roots);

            resolve(result);
        });
    });
}


/* ------------------------------------------------------------
 * 渲染
 * ---------------------------------------------------------- */

/**
 * 创建一个书签 <a> 元素，附带一个懒加载的 favicon。
 * <a> 的 title 属性提供了无障碍名称；图标本身标记为装饰性。
 */
function makeItem(bm) {
    const a = document.createElement('a');
    a.className = 'item';
    a.href = bm.url;
    a.title = bm.title || bm.url;
    a.draggable = false;

    const img = document.createElement('img');
    img.alt = '';
    img.draggable = false;
    img.src = localFaviconUrl(bm.url, 64);

    // 错误回退状态机：
    //   0 → 尝试用远程图标服务
    //   1 → 换成内联占位图
    //   2 → 放弃（占位图已经显示）
    let attempt = 0;
    img.addEventListener('error', () => {
        if (attempt === 0) {
            attempt = 1;
            img.src = remoteFaviconUrl(bm.url, 64);
        } else if (attempt === 1) {
            attempt = 2;
            img.src = FALLBACK_FAVICON;
        }
    });

    a.appendChild(img);

    // 书签名称：图标下方一行，超长由 CSS 省略
    const name = document.createElement('span');
    name.className = 'item-name';
    name.textContent = bm.title || bm.url;
    a.appendChild(name);

    return a;
}

/**
 * 把折叠 / 展开状态应用到某个文件夹网格上，不做动画。
 * 只是纯粹地切换 .collapsed 类，可以在测量阶段或首次
 * 渲染时安全调用。
 *
 * 性能：
 *   - 用 for 循环代替 forEach
 *   - 用 classList.toggle(name, force) 一步到位，避免分支
 */
function applyExpanded(grid, expanded, collapsedMax = COLLAPSED_MAX) {
    const items = grid.querySelectorAll('a.item');
    const btn = grid.querySelector('button.more');
    const hint = grid.querySelector('.more-hint');
    const total = items.length;

    if (total <= collapsedMax) {
        // 书签很少，不需要切换按钮
        for (let i = 0; i < total; i++) {
            items[i].classList.remove('collapsed');
        }
        btn.classList.add('collapsed');
        hint.hidden = true;
        return;
    }

    // 阈值：折叠时是 collapsedMax（普通卡 15 / 宽卡 16），展开时是 EXPANDED_MAX
    const limit = expanded ? EXPANDED_MAX : collapsedMax;

    for (let i = 0; i < total; i++) {
        items[i].classList.toggle('collapsed', i >= limit);
    }

    btn.classList.remove('collapsed');

    if (expanded) {
        btn.textContent = '收起';

        const hidden = total - EXPANDED_MAX;
        if (hidden > 0) {
            hint.textContent = `+${hidden} more`;
            hint.hidden = false;
        } else {
            hint.hidden = true;
        }
    } else {
        btn.textContent = `+${total - collapsedMax}`;
        hint.hidden = true;
    }

    grid.dataset.expanded = expanded ? '1' : '0';
}

/**
 * 在折叠 / 展开状态之间切换，可选动画。
 *
 * 动画分四步实现：
 *   1. 冻结当前高度；
 *   2. 临时禁用过渡，测出目标高度；
 *   3. 恢复到起始状态；
 *   4. 下一帧重新启用过渡并启动动画。
 *
 * 用一个超时作为兜底：防止高度没变化时 transitionend
 * 不触发，导致内联 height 卡在固定值上。过渡结束后重新
 * 执行 fitContent，因为整体布局可能已经改变。
 *
 * 同张卡片上重复调用会先取消上一次的动画回调，避免两次
 * 动画的 transitionend 互相干扰。
 */
function setExpanded(grid, expanded, animate = true, collapsedMax = COLLAPSED_MAX) {
    const folder = grid.closest('.folder');
    if (!folder) return;

    // 如果同一张卡片上一次动画还没结束，先取消它的回调
    const prevCancel = pendingAnimations.get(folder);
    if (prevCancel) prevCancel();

    // 不需要动画（首次渲染）：直接应用状态
    if (!animate) {
        applyExpanded(grid, expanded, collapsedMax);
        folder.style.height = '';
        return;
    }

    const startHeight = folder.offsetHeight;

    // 1. 冻结起始高度，并禁用所有过渡，保证测量准确
    folder.style.height = startHeight + 'px';
    folder.classList.add('no-anim');

    // 2. 测量目标高度
    applyExpanded(grid, expanded, collapsedMax);
    folder.style.height = 'auto';
    const endHeight = folder.offsetHeight;

    // 3. 恢复到起始状态
    applyExpanded(grid, !expanded, collapsedMax);
    folder.style.height = startHeight + 'px';

    // 强制重排，让浏览器把冻结的高度当作过渡的起点
    void folder.offsetHeight;

    // 4. 重新启用过渡，在下一帧开始动画
    folder.classList.remove('no-anim');

    let rafId = null;
    let guard = null;
    let onEnd = null;

    const cancel = () => {
        if (rafId) cancelAnimationFrame(rafId);
        if (guard) clearTimeout(guard);
        if (onEnd) folder.removeEventListener('transitionend', onEnd);
    };

    const finish = () => {
        cancel();
        pendingAnimations.delete(folder);
        folder.style.height = '';
        fitContent();
    };

    onEnd = e => {
        if (e.propertyName === 'height') finish();
    };

    rafId = requestAnimationFrame(() => {
        rafId = null;
        applyExpanded(grid, expanded, collapsedMax);
        folder.style.height = endHeight + 'px';
    });

    pendingAnimations.set(folder, cancel);

    // 兜底超时：比 300ms 的过渡稍长一点
    guard = setTimeout(finish, 400);
    folder.addEventListener('transitionend', onEnd);
}

/**
 * 向文件夹网格里填充所有书签、"+N" 切换按钮、以及一个隐藏
 * 的溢出提示。绑定按钮点击事件，并设置初始折叠状态。
 *
 * 性能：所有节点先加入 DocumentFragment，最后一次性 append，
 * 避免每本书签一次 reflow。
 */
function setupFolder(grid, items, wide = false) {
    const collapsedMax = wide ? WIDE_COLLAPSED_MAX : COLLAPSED_MAX;
    const frag = document.createDocumentFragment();

    for (let i = 0; i < items.length; i++) {
        frag.appendChild(makeItem(items[i]));
    }

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'item more';
    frag.appendChild(btn);

    const hint = document.createElement('div');
    hint.className = 'more-hint';
    hint.hidden = true;
    frag.appendChild(hint);

    // 一次性插入
    grid.appendChild(frag);

    btn.addEventListener('click', e => {
        e.preventDefault();

        if (items.length <= collapsedMax) return;

        const expanded = grid.dataset.expanded === '1';
        setExpanded(grid, !expanded, true, collapsedMax);
    });

    // 首次渲染不做动画
    setExpanded(grid, false, false, collapsedMax);
}

/** 根据一组书签创建一张文件夹卡片。 */
function makeFolder(items, order, title = '', wide = false) {
    const section = document.createElement('section');
    section.className = wide ? 'folder wide' : 'folder';
    // 按顺序错开入场动画，产生层叠效果
    section.style.animationDelay = `${order * 55}ms`;

    // 文件夹名称：超长时 CSS 省略显示，hover 可看完整名称
    if (title) {
        const name = document.createElement('h2');
        name.className = 'folder-name';
        name.textContent = title;
        name.title = title;
        section.appendChild(name);
    }

    const grid = document.createElement('div');
    grid.className = 'folder-items';
    section.appendChild(grid);

    setupFolder(grid, items, wide);
    return section;
}

/** 空结果时的补读节奏（毫秒）：账号同步可能比首屏慢。 */
const SETTLE_DELAYS = [1000, 3000, 7000];

/**
 * 已经画出卡片后遇到空结果时的复核延迟。
 * 空树可能只是同步正在改写模型的瞬时中间态（或者读取失败），
 * 直接清空会让整页闪一下，所以先隔一会儿确认再清。
 */
const EMPTY_CONFIRM_DELAY = 300;

/** 渲染序号：并发渲染时让旧结果作废。 */
let renderSeq = 0;

/** 空结果补读用的定时器和重试次数。 */
let settleTimer = null;
let settleAttempts = 0;

/** 空结果复核定时器。 */
let confirmTimer = null;

/**
 * 把书签数据压成一个字符串，用来判断内容是否真的变了。
 * 每次重复渲染都会重建 DOM 并重放入场动画，看起来就像书签又加载
 * 了一遍，所以数据没变时直接跳过绘制。
 */
function signatureOf(loose, groups) {
    const parts = [];
    if (loose) {
        for (let i = 0; i < loose.length; i++) {
            const n = loose[i];
            parts.push(n.id, n.url, n.title || '');
        }
    }
    for (let g = 0; g < groups.length; g++) {
        const group = groups[g];
        parts.push('◆', group.title);
        const items = group.items;
        for (let i = 0; i < items.length; i++) {
            const n = items[i];
            parts.push(n.id, n.url, n.title || '');
        }
    }
    return parts.join('\u0001');
}

/** 只取消待执行的补读 / 复核，不动退避计数。 */
function clearReadTimers() {
    clearTimeout(settleTimer);
    settleTimer = null;
    clearTimeout(confirmTimer);
    confirmTimer = null;
}

/** 内容已经画好：取消补读，并重置退避计数。 */
function cancelRetries() {
    clearReadTimers();
    settleAttempts = 0;
}

/** 结果为空时按退避再读几次，避免同步还没落地就停在空白页。 */
function scheduleSettleCheck() {
    if (settleAttempts >= SETTLE_DELAYS.length) return;
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
        settleTimer = null;
        settleAttempts++;
        renderBookmarks();
    }, SETTLE_DELAYS[settleAttempts]);
}

/** 已显示卡片时拿到空结果：先快速复核一次，仍为空才真的清空。 */
function scheduleEmptyConfirm() {
    clearTimeout(confirmTimer);
    confirmTimer = setTimeout(() => {
        confirmTimer = null;
        renderBookmarks({confirmEmpty: true});
    }, EMPTY_CONFIRM_DELAY);
}

/* 分列参数：与 CSS 里的 --card-w、.content 的 gap / max-width 保持一致。 */
const CARD_W = 288;
const COL_GAP = 12;
const MAX_COLS = 4;
const CONTENT_MAX_W = 1200;

/** 当前列数、卡片总数、参与分列的窄卡数，resize 时用来判断是否需要重排。 */
let currentCols = 0;
let renderedCards = 0;
let renderedNarrow = 0;

/** 上次真正画到页面上的内容签名，用来跳过数据未变的重复渲染。 */
let renderedSignature = '';

/** 根据窗口宽度和卡片数量，决定分成几列。 */
function columnCount(cardCount) {
    const stageStyle = getComputedStyle(stage);
    const padX = parseFloat(stageStyle.paddingLeft) + parseFloat(stageStyle.paddingRight);
    const avail = Math.min(CONTENT_MAX_W, stage.clientWidth - padX);
    const fit = Math.floor((avail + COL_GAP) / (CARD_W + COL_GAP));
    return Math.max(1, Math.min(MAX_COLS, fit, cardCount));
}

/**
 * 粗略估算卡片高度，用来把卡片分到当前最矮的一列。
 * 数值对应 CSS：上下 padding 24 + 标题约 23 + 每行 30。
 */
function estimateCardHeight(card) {
    const total = card.querySelectorAll('a.item').length;
    const rows = Math.min(total, COLLAPSED_MAX);
    return 47 + rows * 30 + (total > COLLAPSED_MAX ? 30 : 0);
}

/**
 * 把所有书签卡片按列渲染到 content 容器里。
 *
 * 启动阶段这个方法会被调用多次（首次加载、空结果补读、同步事件
 * 防抖刷新、窗口 resize 重排），所以有两条重要规则：
 *   - 数据没变就不重建 DOM，否则入场动画重放，看起来像书签又加载了一遍；
 *   - 空结果先复核，别把已经画好的内容清掉。
 *
 * options.force       窗口宽度变了，必须重排（即使数据没变）
 * options.confirmEmpty 这是对空结果的复核：仍为空就真的清空
 */
async function renderBookmarks(options = {}) {
    const {force = false, confirmEmpty = false} = options;

    // 书签开关可能已在防抖等待期间被关掉，此时直接跳过
    if (!settings.showBookmarks) return;

    // 多次渲染并发时，只让最后一次的 getTree 结果落到 DOM 上
    const seq = ++renderSeq;
    const data = await collectGroups();
    if (seq !== renderSeq || !settings.showBookmarks) return;

    // 读取失败：保留现有内容，稍后重试。不能当成「没有书签」清空。
    if (!data) {
        if (renderedCards) scheduleEmptyConfirm();
        else scheduleSettleCheck();
        return;
    }

    const {loose, groups} = data;

    // 没有书签
    if (!loose && !groups.length) {
        // 已经画出卡片：可能只是同步改写模型的瞬时中间态，先复核一次
        if (renderedCards && !confirmEmpty) {
            scheduleEmptyConfirm();
            return;
        }

        // 确实没有书签：清空，并等账号同步补读
        content.textContent = '';
        content.classList.remove('settled');
        renderedSignature = '';
        currentCols = 0;
        renderedCards = 0;
        renderedNarrow = 0;
        requestAnimationFrame(fitContent);
        clearReadTimers();
        scheduleSettleCheck();
        return;
    }

    // 数据没变：不动 DOM（重建会重放入场动画、重新加载 favicon）
    const signature = signatureOf(loose, groups);
    if (!force && renderedCards && signature === renderedSignature) {
        cancelRetries();
        requestAnimationFrame(fitContent);
        return;
    }

    // 超过 WIDE_AFTER 条的书签夹算「长列表」：渲染成整行宽卡；
    // 其余卡片继续按列瀑布流排在上面。
    const entries = [];
    if (loose) entries.push({items: loose, title: ''});
    for (let i = 0; i < groups.length; i++) entries.push(groups[i]);

    const narrow = [];
    const wide = [];
    for (let i = 0; i < entries.length; i++) {
        if (entries[i].items.length > WIDE_AFTER) wide.push(entries[i]);
        else narrow.push(entries[i]);
    }

    let order = 0;
    const parts = [];

    // 分列：先铺满各列，再往当前最矮的列追加，避免行与行之间留空
    const cols = narrow.length ? columnCount(narrow.length) : 0;

    if (narrow.length) {
        const columnsBlock = document.createElement('div');
        columnsBlock.className = 'columns';
        const columns = [];
        const heights = [];

        for (let c = 0; c < cols; c++) {
            const col = document.createElement('div');
            col.className = 'column';
            columns.push(col);
            heights.push(0);
            columnsBlock.appendChild(col);
        }

        for (let i = 0; i < narrow.length; i++) {
            const card = makeFolder(narrow[i].items, order++, narrow[i].title);
            let best = 0;
            for (let c = 1; c < cols; c++) {
                if (heights[c] < heights[best]) best = c;
            }
            columns[best].appendChild(card);
            heights[best] += estimateCardHeight(card);
        }

        parts.push(columnsBlock);
    }

    // 宽卡统一排在网格下方，保证每一行都是完整的横向列表
    for (let i = 0; i < wide.length; i++) {
        parts.push(makeFolder(wide[i].items, order++, wide[i].title, true));
    }

    // 第一次画出内容：保留入场动画。
    // 之后的重建（同步把新书签写进模型等）：直接替换，不再重放动画，
    // 否则每张卡片重新上浮，看起来就像书签又加载了一遍。
    const isFirstPaint = !renderedCards;

    currentCols = cols;
    renderedCards = entries.length;
    renderedNarrow = narrow.length;
    renderedSignature = signature;

    // 一次性替换全部内容：清空 + 插入，只触发一次 reflow
    content.textContent = '';
    for (let i = 0; i < parts.length; i++) content.appendChild(parts[i]);

    // settled 必须在插入后的同一个任务里设置：这一帧的样式计算就会带上它。
    // 首次渲染不设，rise 正常播放；后续重建设上，避免重放动画。
    if (isFirstPaint) content.classList.remove('settled');
    else content.classList.add('settled');

    // 等布局稳定后再测量尺寸
    requestAnimationFrame(fitContent);

    // 已经画出内容，取消还没执行的补读
    cancelRetries();
}


/* ------------------------------------------------------------
 * 视口适配
 * ------------------------------------------------------------
 * 用 zoom 缩放整个 content 块，保证它永远装得下舞台，
 * 这样页面就永远不会出现滚动条。
 * ---------------------------------------------------------- */

function fitContent() {
    const el = content;
    if (!el || el.hidden || !el.children.length) {
        el.style.zoom = '';
        return;
    }

    // 先重置 zoom，量出真实尺寸
    el.style.zoom = '1';

    const stageStyle = getComputedStyle(stage);
    const padY = parseFloat(stageStyle.paddingTop) + parseFloat(stageStyle.paddingBottom);
    const maxH = stage.clientHeight - padY;

    const h = el.offsetHeight;
    if (h > maxH && maxH > 0) {
        // 最小缩放到 0.5，保证文字仍然可读
        const scale = Math.max(0.5, maxH / h);
        el.style.zoom = scale.toFixed(3);
    }
}


/* ------------------------------------------------------------
 * 设置 → UI
 * ---------------------------------------------------------- */

/** 把当前设置应用到界面上。 */
async function apply() {
    toggle.checked = settings.showBookmarks;
    applyBg();

    if (settings.showBookmarks) {
        content.hidden = false;
        await renderBookmarks();
    } else {
        content.hidden = true;
        content.textContent = '';
        content.classList.remove('settled');
        content.style.zoom = '';
        renderedSignature = '';
        currentCols = 0;
        renderedCards = 0;
        renderedNarrow = 0;
        // 关掉开关后不再补读；同时让还在路上的渲染作废
        cancelRetries();
        renderSeq++;
    }
}


/* ------------------------------------------------------------
 * 启动
 * ---------------------------------------------------------- */

(async () => {
    // 先注册书签事件，再读第一遍：账号同步可能在页面启动阶段就把
    // 书签写进模型，晚注册会漏掉这批变更。
    let bookmarkTimer = null;
    const refresh = () => {
        if (!settings.showBookmarks) return;
        clearTimeout(bookmarkTimer);
        bookmarkTimer = setTimeout(renderBookmarks, 400);
    };

    // 四个增量事件都走同一个防抖刷新
    const bookmarkEvents = [
        chrome.bookmarks.onCreated,
        chrome.bookmarks.onRemoved,
        chrome.bookmarks.onChanged,
        chrome.bookmarks.onMoved,
    ];
    for (let i = 0; i < bookmarkEvents.length; i++) {
        bookmarkEvents[i].addListener(refresh);
    }

    // 批量导入 / 同步结束时 Chrome 会发这个事件，收尾再读一次
    if (chrome.bookmarks.onImportEnded) {
        chrome.bookmarks.onImportEnded.addListener(refresh);
    }
    if (chrome.bookmarks.onChildrenReordered) {
        chrome.bookmarks.onChildrenReordered.addListener(refresh);
    }

    settings = await loadSettings();
    await apply();

    // 书签显示开关
    toggle.addEventListener('change', async () => {
        settings.showBookmarks = toggle.checked;
        await saveSettings({showBookmarks: settings.showBookmarks});
        await apply();
    });

    // 跟随系统深浅色切换
    const onSchemeChange = () => applyBg();
    if (darkQuery.addEventListener) {
        darkQuery.addEventListener('change', onSchemeChange);
    } else {
        darkQuery.addListener(onSchemeChange);   // 老版本浏览器
    }

    // 窗口大小变化：列数变了就重新分列，否则只重新适配尺寸
    let resizeTimer = null;
    window.addEventListener('resize', () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
            if (settings.showBookmarks && renderedNarrow &&
                columnCount(renderedNarrow) !== currentCols) {
                // 列数变了必须重排：数据没变也要重绘
                renderBookmarks({force: true});
            } else {
                fitContent();
            }
        }, 120);
    });

    // 设置弹窗开关
    gear.addEventListener('click', () => {
        const willOpen = panel.hidden === true;
        panel.hidden = !willOpen;
        gear.classList.toggle('open', willOpen);
    });

    // 点击弹窗外部时关闭
    document.addEventListener('click', e => {
        if (panel.hidden) return;
        if (panel.contains(e.target) || gear.contains(e.target)) return;
        panel.hidden = true;
        gear.classList.remove('open');
    });

    // 按 Escape 关闭弹窗
    document.addEventListener('keydown', e => {
        if (e.key === 'Escape' && !panel.hidden) {
            panel.hidden = true;
            gear.classList.remove('open');
        }
    });
})();