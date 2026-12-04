// ==UserScript==
// @name         Cmd+Shift+F 拾取元素下载样式（v1.1 动画采集版）
// @namespace    https://github.com/ChenRue/tampermonkey
// @version      1.3
// @description  Cmd+Shift+F 原地冻结页面（暂停 CSS/WAAPI/transition/SMIL/音视频 + 拦截 rAF + 把页面的 DOM 改动暂存、解冻时补放，所以 hover 二级菜单/canvas/shadow DOM 都保持原样）；点击套用固定模板（标题=页面 URL + body 居中重置）打包成完整 .html 文档直接下载，Shift+点击锁定元素后用 ←父级 →子级 ↑↓同级 导航、Enter 下载，另有浮动操作条；下载内容含通用样式 + 命中样式（含 :hover/:focus/::before 等伪类伪元素）+ 被引用的 @keyframes/@font-face/@property 动画与字体；递归覆盖 @layer/@import/@container/@scope 与 CSS 嵌套、adoptedStyleSheets；祖先元素上定义的 CSS 变量提升到 :root 保证 var() 可解析；跨域样式表不再只能退回计算值——用 fetch 或可选的 GM_xmlhttpRequest 把 CSS 文本抓回来，按来源地址绝对化 url()、递归内联 @import，再用 constructable stylesheet 解析成同源可读的样式表，规则照常参与收集，抓不到才按计算值兜底；URL 全量绝对化——CSS 的 url() 与 HTML 的 src/href/srcset/poster/style 等属性都会被补全：协议相对 //host/x → https://host/x，根相对 /obj/x → 当前域名 + /obj/x，其余相对路径按样式表地址/页面地址解析；CSS变量只保留被引用的、相同选择器合并、空块丢弃、HTML剥脚本/嵌套style、规则去重、格式化缩进；依赖片段外祖先/兄弟或 html 属性的选择器（.theme .flex、[data-theme=dark] 这类）在导出前按「片段内命中同一批元素」改写成等价形式，避免导出后整批规则失配；v1.1 起额外把脚本动画（element.animate / new Animation / 动画库内部的 WAAPI）读 getKeyframes()+getTiming() 还原成 @keyframes + animation 长写带出，导出后由 CSS 重播（rAF/canvas/WebGL/Lottie 这类逐帧绘制没有时间轴可还原，只剩静态帧）；导出样式按选择器合并去重（同一选择器只输出一条、重复声明后写覆盖、完全相同的规则只留一份），HTML 按块级结构缩进格式化（行内元素与文本保持原样，不改动有语义的空格）
// @author       ChenRue
// @match        *://*/*
// @homepageURL  https://github.com/ChenRue/tampermonkey
// @supportURL   https://github.com/ChenRue/tampermonkey/issues
// @downloadURL  https://raw.githubusercontent.com/ChenRue/tampermonkey/main/src/shift-f-pick-element-style.js
// @updateURL    https://raw.githubusercontent.com/ChenRue/tampermonkey/main/src/shift-f-pick-element-style.js
// 跨域样式表默认用 fetch 抓文本（CDN 返回 Access-Control-Allow-Origin 即可）。
// 若控制台提示某条 CSS「抓取失败 → 退回计算值兜底」，把下面两行前面的「// 」去掉再刷新页面：
// // @grant GM_xmlhttpRequest
// // @connect *
// 注意：启用 @grant 后脚本跑在油猴沙箱里，window.__lastPickElement 会挂在沙箱 window 上。
// ==/UserScript==

(function() {
    'use strict';

    let pickerActive = false;
    let highlightOverlay = null;
    let lockedEl = null;        // Shift+点击锁定的元素（锁定后 ↑↓←→ 导航、Enter 下载）
    let hoverEl = null;         // 当前鼠标悬停的元素
    let pickerBar = null;       // 浮动操作条
    let barInfo = null;
    let lockHintShown = false;

    // 冻结期间会拦截 window.requestAnimationFrame，自己的 UI 走这份原生引用
    const nativeRAF = window.requestAnimationFrame
        ? window.requestAnimationFrame.bind(window)
        : function (fn) { return setTimeout(fn, 16); };

    // 把结果直接下载成 .html 文件（不再写入剪贴板）
    function downloadHtml(text, filename) {
        try {
            const blob = new Blob([text], { type: 'text/html;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = filename;
            a.style.display = 'none';
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
            return true;
        } catch (e) {
            return false;
        }
    }

    // 文件名：标签 + id/首个类名 + 时间戳，剔除非法字符
    function buildFileName(el) {
        const tag = el.tagName ? el.tagName.toLowerCase() : 'element';
        const id = el.id ? '-' + el.id : '';
        const cls = (typeof el.className === 'string' && el.className.trim())
            ? '-' + el.className.trim().split(/\s+/)[0]
            : '';
        const d = new Date();
        const p = n => String(n).padStart(2, '0');
        const ts = '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate())
            + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
        return (tag + id + cls + '-' + ts).replace(/[\\/:*?"<>|\s]+/g, '_') + '.html';
    }

    function kebab(name) {
        return name.replace(/[A-Z]/g, m => '-' + m.toLowerCase());
    }

    // 抓取一个元素的计算样式（全部属性，固化最终值，仅兜底用）
    function snapshotComputed(el) {
        const c = getComputedStyle(el);
        const map = {};
        for (let i = 0; i < c.length; i++) {
            const k = kebab(c[i]);
            const v = c.getPropertyValue(k);
            if (v) map[k] = v;
        }
        return map;
    }

    // 从一段 cssText 解析所有属性名（用于"已声明"集合）
    function propsOfText(cssText) {
        const s = new Set();
        const re = /([A-Za-z-]+)\s*:/g;
        let m;
        while ((m = re.exec(cssText))) s.add(kebab(m[1]));
        return s;
    }

    // 把一段 cssText 解析成 [属性, 值] 有序列表（按分号切，忽略空段）
    // 按括号/引号层级切：url(data:image/svg+xml;base64,...) 里的分号不能当声明分隔符
    function parseDecls(cssText) {
        const out = [];
        const s = String(cssText);
        let depth = 0, quote = '', start = 0;
        const push = function (part) {
            part = part.trim();
            if (!part) return;
            const idx = part.indexOf(':');
            if (idx <= 0) return;
            const prop = part.slice(0, idx).trim();
            const val = part.slice(idx + 1).trim();
            if (prop) out.push([prop, val]);
        };
        for (let i = 0; i < s.length; i++) {
            const c = s[i];
            if (quote) {
                if (c === quote && s[i - 1] !== '\\') quote = '';
                continue;
            }
            if (c === '"' || c === "'") { quote = c; continue; }
            if (c === '(') depth++;
            else if (c === ')') depth = Math.max(0, depth - 1);
            else if (c === ';' && depth === 0) { push(s.slice(start, i)); start = i + 1; }
        }
        push(s.slice(start));
        return out;
    }

    // 把若干 {selectorText, cssText} 按选择器合并：相同选择器声明合并（后写覆盖先写），空块丢弃
    function mergeRulesBySelector(rules) {
        const map = new Map();
        for (const r of rules) {
            if (!r || !r.selectorText) continue;
            const decls = parseDecls(r.cssText);
            if (!decls.length) continue;
            let bucket = map.get(r.selectorText);
            if (!bucket) { bucket = new Map(); map.set(r.selectorText, bucket); }
            for (const [p, v] of decls) bucket.set(p, v);
        }
        const out = [];
        for (const [sel, bucket] of map) {
            let cssText = '';
            for (const [p, v] of bucket) cssText += '  ' + p + ': ' + v + ';\n';
            out.push({ selectorText: sel, cssText: cssText.trimEnd() });
        }
        return out;
    }

    // 浏览器各 CSS 属性的「初始值」（CSS 规范）。用于判定兜底里哪些属性能被浏览器自动计算、可安全省略
    const INITIAL = {
        'accent-color': 'auto', 'align-content': 'normal', 'align-items': 'normal', 'align-self': 'auto',
        'alignment-baseline': 'auto', 'anchor-name': 'none', 'anchor-scope': 'none',
        'animation-composition': 'replace', 'animation-delay': '0s', 'animation-direction': 'normal', 'animation-duration': '0s',
        'animation-fill-mode': 'none', 'animation-iteration-count': '1', 'animation-name': 'none', 'animation-play-state': 'running',
        'animation-range-end': 'normal', 'animation-range-start': 'normal', 'animation-timeline': 'auto', 'animation-timing-function': 'ease',
        'animation-trigger': 'none', 'app-region': 'none', 'appearance': 'auto', 'aspect-ratio': 'auto',
        'backdrop-filter': 'none', 'backface-visibility': 'visible', 'background-attachment': 'scroll', 'background-blend-mode': 'normal',
        'background-clip': 'border-box', 'background-image': 'none', 'background-origin': 'padding-box', 'background-position': '0% 0%',
        'background-repeat': 'repeat', 'background-size': 'auto', 'baseline-shift': '0px', 'baseline-source': 'auto',
        'border-collapse': 'separate', 'border-image-outset': '0', 'border-image-repeat': 'stretch', 'border-image-slice': '100%',
        'border-image-source': 'none', 'border-image-width': '1', 'border-shape': 'none', 'bottom': 'auto',
        'box-decoration-break': 'slice', 'box-shadow': 'none', 'break-after': 'auto', 'break-before': 'auto', 'break-inside': 'auto',
        'buffered-rendering': 'auto', 'caption-side': 'top', 'caret-animation': 'auto', 'clear': 'none', 'clip': 'auto',
        'clip-path': 'none', 'clip-rule': 'nonzero', 'color-interpolation': 'srgb', 'color-interpolation-filters': 'linearrgb',
        'color-rendering': 'auto', 'color-scheme': 'normal', 'column-count': 'auto', 'column-fill': 'balance', 'column-gap': 'normal',
        'column-rule-style': 'none', 'column-rule-width': '0px', 'column-span': 'none', 'column-width': 'auto', 'contain': 'none',
        'container-name': 'none', 'container-type': 'normal', 'content-visibility': 'visible', 'cursor': 'auto', 'direction': 'ltr',
        'display': 'inline', 'empty-cells': 'show', 'filter': 'none', 'flex-basis': 'auto', 'flex-grow': '0', 'flex-shrink': '1',
        'float': 'none', 'flood-opacity': '1', 'font-kerning': 'auto', 'font-optical-sizing': 'auto', 'font-palette': 'normal',
        'font-stretch': 'normal', 'font-style': 'normal', 'font-variant-caps': 'normal', 'font-variant-east-asian': 'normal',
        'font-variant-ligatures': 'normal', 'font-variant-numeric': 'normal', 'font-variant-position': 'normal', 'font-weight': '400',
        'forced-color-adjust': 'auto', 'grid-auto-columns': 'auto', 'grid-auto-flow': 'row', 'grid-auto-rows': 'auto',
        'grid-column-end': 'auto', 'grid-column-start': 'auto', 'grid-row-end': 'auto', 'grid-row-start': 'auto',
        'grid-template-areas': 'none', 'grid-template-columns': 'none', 'grid-template-rows': 'none', 'hanging-punctuation': 'none',
        'height': 'auto', 'hyphens': 'manual', 'image-orientation': 'from-image', 'image-rendering': 'auto', 'inline-size': 'auto',
        'inset-block-end': 'auto', 'inset-block-start': 'auto', 'inset-inline-end': 'auto', 'inset-inline-start': 'auto', 'isolation': 'auto',
        'justify-content': 'normal', 'justify-items': 'legacy', 'justify-self': 'auto', 'left': 'auto', 'letter-spacing': 'normal',
        'line-break': 'auto', 'line-height': 'normal', 'list-style-image': 'none', 'list-style-position': 'outside', 'list-style-type': 'disc',
        'margin-block-end': '0px', 'margin-block-start': '0px', 'margin-inline-end': '0px', 'margin-inline-start': '0px',
        'margin-bottom': '0px', 'margin-left': '0px', 'margin-right': '0px', 'margin-top': '0px', 'marker-end': 'none', 'marker-mid': 'none',
        'marker-start': 'none', 'max-block-size': 'none', 'max-height': 'none', 'max-inline-size': 'none', 'max-width': 'none',
        'min-block-size': 'auto', 'min-height': 'auto', 'min-inline-size': 'auto', 'min-width': 'auto', 'mix-blend-mode': 'normal',
        'object-fit': 'fill', 'object-position': '50% 50%', 'opacity': '1', 'order': '0', 'orphans': '2', 'outline-offset': '0px',
        'outline-style': 'none', 'outline-width': '0px', 'overflow': 'visible', 'overflow-anchor': 'auto', 'overflow-block': 'visible',
        'overflow-inline': 'visible', 'overflow-wrap': 'normal', 'overflow-x': 'visible', 'overflow-y': 'visible',
        'overscroll-behavior-block': 'auto', 'overscroll-behavior-inline': 'auto', 'overscroll-behavior-x': 'auto', 'overscroll-behavior-y': 'auto',
        'padding-block-end': '0px', 'padding-block-start': '0px', 'padding-inline-end': '0px', 'padding-inline-start': '0px',
        'padding-bottom': '0px', 'padding-left': '0px', 'padding-right': '0px', 'padding-top': '0px', 'page-break-after': 'auto',
        'page-break-before': 'auto', 'page-break-inside': 'auto', 'paint-order': 'normal', 'perspective': 'none', 'perspective-origin': '50% 50%',
        'pointer-events': 'auto', 'position': 'static', 'quotes': 'normal', 'resize': 'none', 'right': 'auto', 'rotate': 'none',
        'ruby-position': 'over', 'scale': 'none', 'scroll-behavior': 'auto', 'scroll-snap-align': 'none', 'scroll-snap-stop': 'normal',
        'scroll-snap-type': 'none', 'shape-image-threshold': '0', 'shape-margin': '0px', 'shape-outside': 'none', 'tab-size': '8',
        'table-layout': 'auto', 'text-align': 'start', 'text-align-last': 'auto', 'text-combine-upright': 'none', 'text-decoration-line': 'none',
        'text-decoration-style': 'solid', 'text-decoration-thickness': 'auto', 'text-indent': '0px', 'text-justify': 'auto',
        'text-orientation': 'mixed', 'text-overflow': 'clip', 'text-rendering': 'auto', 'text-shadow': 'none', 'text-transform': 'none',
        'text-underline-offset': 'auto', 'text-underline-position': 'auto', 'top': 'auto', 'touch-action': 'auto', 'transform': 'none',
        'transform-origin': '50% 50% 0', 'transform-style': 'flat', 'transition-delay': '0s', 'transition-duration': '0s',
        'transition-property': 'all', 'transition-timing-function': 'ease', 'translate': 'none', 'unicode-bidi': 'normal',
        'user-select': 'auto', 'vector-effect': 'none', 'vertical-align': 'baseline', 'visibility': 'visible', 'white-space': 'normal',
        'widows': '2', 'width': 'auto', 'will-change': 'auto', 'word-break': 'normal', 'word-spacing': 'normal',
        'writing-mode': 'horizontal-tb', 'z-index': 'auto'
    };

    // 兜底现在会连厂商属性一起带上（-webkit-line-clamp / -webkit-mask / -webkit-text-fill-color 这些
    // 全是特效本体），这里补上它们各自的初始值，否则每个元素都会多写几十条无意义的声明
    Object.assign(INITIAL, {
        '-webkit-app-region': 'none', '-webkit-border-horizontal-spacing': '0px', '-webkit-border-vertical-spacing': '0px',
        '-webkit-box-align': 'stretch', '-webkit-box-direction': 'normal', '-webkit-box-flex': '0',
        '-webkit-box-ordinal-group': '1', '-webkit-box-orient': 'horizontal', '-webkit-box-pack': 'start',
        '-webkit-font-smoothing': 'auto', '-webkit-highlight': 'none', '-webkit-line-clamp': 'none',
        '-webkit-mask-box-image-source': 'none', '-webkit-mask-clip': 'border-box', '-webkit-mask-composite': 'source-over',
        '-webkit-mask-image': 'none', '-webkit-mask-origin': 'border-box', '-webkit-mask-position': '0% 0%',
        '-webkit-mask-repeat': 'repeat', '-webkit-mask-size': 'auto', '-webkit-rtl-ordering': 'logical',
        '-webkit-tap-highlight-color': 'rgba(0, 0, 0, 0)', '-webkit-text-fill-color': 'currentcolor',
        '-webkit-text-security': 'none', '-webkit-text-stroke-color': 'currentcolor', '-webkit-text-stroke-width': '0px',
        '-webkit-text-orientation': 'mixed', '-webkit-user-drag': 'auto', '-webkit-user-modify': 'read-only',
        '-webkit-writing-mode': 'horizontal-tb'
    });

    // 该属性值是否等于浏览器初始值（可被浏览器自动计算，孤立片段里省略不影响渲染）
    function isInitial(prop, val) {
        return Object.prototype.hasOwnProperty.call(INITIAL, prop) && INITIAL[prop] === val;
    }

    function escapeHtml(str) {
        return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    function escapeAttr(str) {
        return str.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    }

    const VOID_TAGS = new Set(['area','base','br','col','embed','hr','img','input','link','meta','param','source','track','wbr']);

    // 行内（含 inline-block）元素：元素之间的空白有语义，不能再插入换行缩进
    const INLINE_TAGS = new Set([
        'a','abbr','audio','b','bdi','bdo','br','button','canvas','cite','code','data','dfn','em','i',
        'img','input','kbd','label','map','mark','meter','object','output','picture','progress','q',
        'ruby','s','samp','select','slot','small','span','strong','sub','sup','textarea','time','u',
        'var','video','wbr','iframe','embed'
    ]);

    // 内容空白有语义或不能改写的元素：整块原样输出
    const RAW_TEXT_TAGS = new Set(['pre', 'textarea', 'script', 'style']);

    function isSvgNode(node) {
        return node.namespaceURI === 'http://www.w3.org/2000/svg';
    }

    function isInlineNode(node) {
        if (node.nodeType !== 1) return true;
        if (isSvgNode(node)) return true;              // SVG 内部空白可能影响绘制
        const tag = node.tagName.toLowerCase();
        if (tag.indexOf('-') !== -1) return true;      // 自定义元素默认 display:inline
        return INLINE_TAGS.has(tag);
    }

    // 只有「子节点全是块级元素/注释、没有实际文本、也没有行内元素」时才换行缩进；
    // 混了文本或行内元素就保持原样，避免凭空多出/吃掉有语义的空格
    function canIndentChildren(node) {
        const tag = node.tagName.toLowerCase();
        if (RAW_TEXT_TAGS.has(tag) || isSvgNode(node)) return false;
        if (isInlineNode(node)) return false;          // 行内容器内部的空白同样不能动
        let hasElement = false;
        for (const ch of Array.from(node.childNodes)) {
            if (ch.nodeType === 3) {
                if (ch.textContent.trim()) return false;
            } else if (ch.nodeType === 1) {
                if (isInlineNode(ch)) return false;
                hasElement = true;
            }
        }
        return hasElement;
    }

    function serializeChildren(node, depth) {
        if (canIndentChildren(node)) {
            const childPad = '  '.repeat(depth + 1);
            let inner = '';
            for (const ch of Array.from(node.childNodes)) {
                if (ch.nodeType === 3 && !ch.textContent.trim()) continue;   // 纯空白缩进用新缩进替代
                inner += '\n' + childPad + serializeNode(ch, depth + 1);
            }
            return inner + '\n' + '  '.repeat(depth);
        }
        let inner = '';
        for (const ch of Array.from(node.childNodes)) inner += serializeNode(ch, depth);
        return inner;
    }

    function attrsOf(node) {
        let attrs = '';
        for (const a of node.attributes) {
            attrs += ' ' + a.name + '="' + escapeAttr(fixAttrValue(a.name, a.value)) + '"';
        }
        return attrs;
    }

    // 递归输出 HTML：块级结构按层级缩进，行内内容/文本原样保留，不改变有语义的空格。
    function serializeNode(node, depth) {
        depth = depth || 0;
        if (node.nodeType === Node.TEXT_NODE) {
            return escapeHtml(node.textContent);
        }
        if (node.nodeType === Node.COMMENT_NODE) {
            return '<!--' + node.textContent + '-->';
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return '';

        const tag = node.tagName.toLowerCase();
        const attrs = attrsOf(node);

        // <template> 的内容在 content（DocumentFragment）里，不在 childNodes：不特判会输出空模板
        if (tag === 'template') {
            let inner = '';
            for (const ch of Array.from(node.content.childNodes)) inner += serializeNode(ch, depth + 1);
            return '<template' + attrs + '>' + inner + '</template>';
        }

        if (VOID_TAGS.has(tag)) return '<' + tag + attrs + '>';

        // <style>/<script> 是 raw text 元素：实体不会被解码，转义了反而破坏内容（@media (width < 600px)）
        if (tag === 'style' || tag === 'script') {
            let raw = '';
            for (const ch of Array.from(node.childNodes)) raw += ch.textContent || '';
            return '<' + tag + attrs + '>' + raw + '</' + tag + '>';
        }

        const inner = serializeChildren(node, depth);
        return '<' + tag + attrs + '>' + inner + '</' + tag + '>';
    }

    // 剥掉克隆体里无用的脚本与本脚本自己的 UI
    function stripJunk(clone) {
        clone.querySelectorAll('script').forEach(n => n.remove());
        // SVG 里的 <style> 是图标/插画本身的一部分，原样留着
        clone.querySelectorAll('style').forEach(function (n) {
            if (n.namespaceURI === 'http://www.w3.org/2000/svg') return;
            n.remove();
        });
        clone.querySelectorAll('[data-ce-ui]').forEach(n => n.remove());
    }

    // 本脚本注入的样式表（冻结样式）不参与规则收集
    function isOwnSheet(sheet) {
        const owner = sheet.ownerNode || sheet.owningElement;
        if (!owner || !owner.getAttribute) return false;
        return owner.getAttribute('data-ce-freeze') !== null;
    }

    // 逗号分隔的选择器，逐段测试是否命中集合中任一元素
    function selectorMatchesAny(selectorText, matchesAny) {
        return selectorText
            .split(',')
            .map(s => s.trim())
            .some(function (part) {
                try { return matchesAny(part); } catch (e) { return false; }
            });
    }

    // 动态状态伪类 / 伪元素（:hover、:focus、::before…）：不决定「命中哪些元素」，可剥离后再判断基础选择器
    const STATE_PSEUDO_RE = /::?(?:focus-visible|focus-within|placeholder-shown|file-selector-button|picture-in-picture|target-within|volume-locked|first-letter|first-line|spelling-error|grammar-error|target-text|user-invalid|user-valid|read-write|read-only|popover-open|indeterminate|-webkit-autofill|any-link|details-content|search-text|view-transition|autofill|backdrop|buffering|selection|highlight|fullscreen|placeholder|marker|defined|visited|checked|disabled|enabled|required|optional|invalid|in-range|out-of-range|default|user-error|local-link|playing|paused|seeking|stalled|muted|current|future|modal|blank|active|before|after|hover|focus|link|target|open|past|part|slotted|cue)(?:\([^()]*\))?(?![-\w])/g;

    function stripStatePseudo(sel) {
        return sel.replace(STATE_PSEUDO_RE, '');
    }

    // 先按原选择器匹配；未命中（如 :hover / ::before 当前未生效）则剥离状态伪类再匹配
    function matchesWithPseudo(el, sel) {
        try { if (el.matches(sel)) return true; } catch (e) {}
        const base = stripStatePseudo(sel);
        if (base === sel || !base.trim() || /\(\s*\)/.test(base)) return false;
        try { return el.matches(base); } catch (e) { return false; }
    }

    // 规则归类：@layer/@container/@scope 等新规则的 type 数字各浏览器不一致，故以构造函数名为主、特征属性为辅
    function ruleKind(r) {
        const ctor = (r.constructor && r.constructor.name) || '';
        if (r.selectorText != null && r.style) return 'style';          // 含 CSS Nesting 的嵌套规则
        if (ctor === 'CSSImportRule' || (r.type === 3 && r.styleSheet)) return 'import';
        if (ctor === 'CSSFontFaceRule' || r.type === 5) return 'fontface';
        if (ctor === 'CSSKeyframesRule' || (r.type === 7 && r.cssRules)) return 'keyframes';
        if (ctor === 'CSSPropertyRule' || r.type === 36) return 'property';
        if (ctor === 'CSSMediaRule' || (r.type === 4 && r.media)) return 'media';
        if (ctor === 'CSSSupportsRule' || r.type === 12) return 'supports';
        if (ctor === 'CSSContainerRule' || r.containerName !== undefined) return 'container';
        if (ctor === 'CSSScopeRule' || r.start !== undefined || r.end !== undefined) return 'scope';
        if (ctor === 'CSSStartingStyleRule' || r.type === 37) return 'starting';
        if (ctor === 'CSSLayerBlockRule' || ctor === 'CSSLayerStatementRule') return 'layer';
        if (r.cssRules) return 'group';
        return 'other';
    }

    function safeCssText(r) {
        try { return r.cssText || ''; } catch (e) { return ''; }
    }

    // 所有可读样式表：document.styleSheets 之外还有 constructable 的 adoptedStyleSheets
    function allSheets() {
        const out = [];
        Array.from(document.styleSheets || []).forEach(function (s) { out.push(s); });
        Array.from(document.adoptedStyleSheets || []).forEach(function (s) {
            if (out.indexOf(s) === -1) out.push(s);
        });
        return out;
    }

    // ===== 跨域样式表 =====
    // 跨域时 sheet.cssRules 抛 SecurityError，读不到规则只能退回「按计算值逐个固化」。
    // 这里改从网络层把 CSS 文本抓回来：先按来源地址把 url() 绝对化、把 @import 递归内联，
    // 再用 constructable stylesheet 重新解析——构造样式表是同源的，cssRules 可读，
    // 于是后面 walkRules 那套（@media/@container/@layer/@keyframes 判定）可以原样复用。
    // 抓取优先级：GM_xmlhttpRequest（不受 CORS 限制，需脚本头显式 @grant）→ fetch（CDN 带 CORS 头即可）
    const proxySheets = new Map();      // 原 sheet -> 代理 sheet（同源可读）
    const proxyBases = new Map();       // 原 sheet -> 代理 sheet 的来源地址
    let sheetCache = new Map();         // url -> Promise<string|null>，一次导出内复用，避免重复请求
    const IMPORT_RE_SRC = '@import\\s+(?:url\\(\\s*)?([\'"]?)([^\'");\\s]+)\\1\\s*\\)?([^;]*);';

    // 抓一段 CSS 文本：能用 GM_xmlhttpRequest 就用（绕过 CORS），否则退到 fetch
    function fetchText(url) {
        return new Promise(function (resolve) {
            if (typeof GM_xmlhttpRequest === 'function') {
                try {
                    GM_xmlhttpRequest({
                        method: 'GET',
                        url: url,
                        timeout: 20000,
                        onload: function (r) { resolve(r.status >= 200 && r.status < 300 ? r.responseText : null); },
                        onerror: function () { resolve(null); },
                        ontimeout: function () { resolve(null); }
                    });
                    return;
                } catch (e) { /* 落到 fetch */ }
            }
            // fetch 没有超时参数，用 AbortController 兜一下，免得个别 CDN 无限期拖住整次导出
            let signal;
            try {
                const ctl = new AbortController();
                signal = ctl.signal;
                setTimeout(function () { try { ctl.abort(); } catch (e) {} }, 15000);
            } catch (e) { signal = undefined; }
            fetch(url, { credentials: 'omit', mode: 'cors', signal: signal })
                .then(function (r) { return r.ok ? r.text() : null; })
                .catch(function () { return null; })
                .then(resolve);
        });
    }

    // 拿到一份样式表文本并处理完 @import：url() 按本文件地址绝对化，@import 递归内联
    // chain 防循环引用，depth 防 @import 套娃，sheetCache 让同一地址只抓一次
    function loadSheetText(url, chain, depth) {
        if (!url || depth > 6 || chain.has(url)) return Promise.resolve('');
        if (sheetCache.has(url)) return sheetCache.get(url);
        const task = (async function () {
            let text = await fetchText(url);
            if (text == null) return null;
            text = text.replace(/^\uFEFF/, '');
            // 绝对化后再扫 @import：这样 @import url(//cdn/x.css) 也会先补成 https
            const body = absolutizeUrls(text.replace(/^\s*@charset\s+[^;]+;/i, ''), url);
            const subChain = new Set(chain);
            subChain.add(url);
            const re = new RegExp(IMPORT_RE_SRC, 'gi');
            let out = '';
            let last = 0;
            let m;
            while ((m = re.exec(body)) !== null) {
                out += body.slice(last, m.index);
                last = m.index + m[0].length;
                const sub = await loadSheetText(absolutizeUrl(m[2], url), subChain, depth + 1);
                if (!sub) continue;                     // 这条 @import 抓不到就直接丢掉，不残留无效规则
                const cond = (m[3] || '').trim();
                if (!cond || /^(layer|supports)\b/i.test(cond)) out += sub + '\n';
                else out += '@media ' + cond + ' {\n' + sub + '\n}\n';
            }
            return out + body.slice(last);
        })();
        sheetCache.set(url, task);
        return task;
    }

    // 需要走网络抓取吗：cssRules 抛错（跨域），或有 href 但规则为空（还没加载完/被拦）
    function sheetNeedsProxy(sheet) {
        try {
            const rules = sheet.cssRules;
            if (rules && rules.length) return false;
            return !!sheet.href;
        } catch (e) { return true; }
    }

    // 导出前把所有跨域样式表抓成同源代理；返回 { ok: [url], fail: [url] }
    async function prepareCrossOriginSheets() {
        proxySheets.clear();
        proxyBases.clear();
        sheetCache = new Map();
        const report = { ok: [], fail: [] };
        const targets = allSheets().filter(function (s) {
            return s && !s.disabled && !isOwnSheet(s) && sheetNeedsProxy(s) && s.href;
        });
        await Promise.all(targets.map(async function (sheet) {
            const url = sheet.href;
            const text = await loadSheetText(url, new Set(), 0);
            if (text == null) { report.fail.push(url); return; }
            let sh = null;
            try { sh = new CSSStyleSheet(); sh.replaceSync(text); } catch (e) { sh = null; }
            if (!sh) { report.fail.push(url); return; }
            proxySheets.set(sheet, sh);
            proxyBases.set(sheet, url);
            report.ok.push(url);
        }));
        return report;
    }

    // 样式表基址：相对 url() 要按它转绝对地址，否则导出后图片/字体加载不到
    function sheetBase(sheet) {
        return sheet.href || location.href;
    }

    // 单个 URL 补成绝对地址（导出后不依赖原站点的相对路径）：
    //   //lf-flow-web-cdn.doubao.com/obj/x  → https://lf-flow-web-cdn.doubao.com/obj/x   协议相对 → 补 https
    //   /obj/x                             → https://当前域名/obj/x                      根相对 → 补当前域名
    //   ./a.png / a.png                    → 按 base（样式表地址 / 页面地址）解析
    //   http(s)://…、data:、blob:、#锚点、javascript: 等 → 原样保留
    function absolutizeUrl(u, base) {
        if (u == null) return u;
        const raw = String(u);
        const v = raw.trim();
        if (!v) return raw;
        if (/^(?:data|blob|javascript|mailto|tel|sms|about|chrome|file):/i.test(v)) return raw;
        if (v.charAt(0) === '#' || /^https?:\/\//i.test(v)) return raw;
        if (/^\/\//.test(v)) return 'https:' + v;                  // 协议相对 → https
        if (/^[a-z][a-z0-9+.\-]*:/i.test(v)) return raw;           // 其他协议原样
        try { return new URL(v, base || location.href).href; } catch (e) {}
        if (v.charAt(0) === '/' && /^https?:/.test(location.protocol)) return location.origin + v;
        return raw;
    }

    // srcset / data-srcset：'a.png 1x, b.png 2x' 每段地址逐个补绝对
    function absolutizeSrcset(value, base) {
        const s = String(value == null ? '' : value);
        if (!s) return value;
        return s.split(',').map(function (part) {
            const m = part.replace(/^\s+/, '').match(/^(\S+)([\s\S]*)$/);
            if (!m) return part;
            const fixed = absolutizeUrl(m[1], base);
            return fixed === m[1] ? part : fixed + m[2];
        }).join(', ');
    }

    // 把 CSS 文本里所有 url(...) 的地址补绝对（含协议相对 // 补 https、根相对 / 补域名）
    function absolutizeUrls(cssText, base) {
        if (!cssText || cssText.indexOf('url(') === -1) return cssText;
        return cssText.replace(/url\(\s*(['"]?)([^'")]*)\1\s*\)/g, function (m, q, u) {
            const fixed = absolutizeUrl(u, base);
            return fixed === u ? m : 'url(' + q + fixed + q + ')';
        });
    }

    // 需要补绝对地址的属性名；srcset 类单独处理，style 里的 url() 复用 CSS 逻辑
    const URL_ATTRS = new Set([
        'src', 'href', 'xlink:href', 'poster', 'background', 'cite',
        'data-src', 'data-original', 'data-lazy', 'data-lazy-src', 'data-url',
        'data-bg', 'data-background', 'data-background-image', 'data-image', 'data-cover'
    ]);
    const SRCSET_ATTRS = new Set(['srcset', 'data-srcset', 'imagesrcset']);

    // 按属性名决定怎么补：srcset → 逐段补；style → 走 css 的 url()；src/href/… → 直接补；其余原样
    function fixAttrValue(name, value) {
        if (!value) return value;
        const n = String(name).toLowerCase();
        if (SRCSET_ATTRS.has(n)) return absolutizeSrcset(value, location.href);
        if (n === 'style') return absolutizeUrls(value, location.href);
        if (URL_ATTRS.has(n)) return absolutizeUrl(value, location.href);
        return value;
    }

    // @container 条件求值（尽力而为）：找最近的容器祖先按尺寸比对；解析不了的条件按“生效”处理，宁多带不丢
    function containerQueryMatches(rule, target) {
        const name = rule.containerName || '';
        const cond = String(rule.conditionText || '').trim();
        let node = target.parentElement;
        let container = null;
        while (node && node.nodeType === 1) {
            const cs = getComputedStyle(node);
            if ((cs.containerType || 'normal') !== 'normal'
                && (!name || (cs.containerName || '').split(/\s+/).indexOf(name) !== -1)) { container = node; break; }
            node = node.parentElement;
        }
        if (!container) return false;                 // 源页面里没有匹配的容器，规则本来就不生效
        if (!cond) return true;
        const cs = getComputedStyle(container);
        const px = function (raw) {
            const t = String(raw).trim();
            let m = t.match(/^(-?[\d.]+)px$/i);
            if (m) return parseFloat(m[1]);
            m = t.match(/^(-?[\d.]+)(em|rem)$/i);
            if (m) {
                const base = m[2].toLowerCase() === 'rem'
                    ? (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16)
                    : (parseFloat(cs.fontSize) || 16);
                return parseFloat(m[1]) * base;
            }
            m = t.match(/^(-?[\d.]+)$/);
            return m ? parseFloat(m[1]) : null;
        };
        const size = {
            width: parseFloat(cs.width) || 0, 'inline-size': parseFloat(cs.width) || 0,
            height: parseFloat(cs.height) || 0, 'block-size': parseFloat(cs.height) || 0
        };
        const clauses = cond.split(/\s+and\s+/i);
        for (const clause of clauses) {
            const c = clause.trim().replace(/^\((.*)\)$/s, '$1').trim();
            const cmp = c.match(/^(width|height|inline-size|block-size)\s*(>=|<=|>|<|=)\s*(.+)$/i);
            const minmax = c.match(/^(min|max)-(width|height|inline-size|block-size)\s*:\s*(.+)$/i);
            let ok = null;
            if (cmp && size[cmp[1].toLowerCase()] !== undefined) {
                const v = px(cmp[3]);
                if (v !== null) {
                    const cur = size[cmp[1].toLowerCase()];
                    ok = cmp[2] === '>=' ? cur >= v : cmp[2] === '<=' ? cur <= v
                        : cmp[2] === '>' ? cur > v : cmp[2] === '<' ? cur < v : cur === v;
                }
            } else if (minmax && size[minmax[2].toLowerCase()] !== undefined) {
                const v = px(minmax[3]);
                if (v !== null) {
                    const cur = size[minmax[2].toLowerCase()];
                    ok = minmax[1].toLowerCase() === 'min' ? cur >= v : cur <= v;
                }
            }
            if (ok === false) return false;            // 有一条不满足 → 规则不生效
        }
        return true;
    }

    // 分组规则（@scope 等）内部是否有命中通用样式/片段的规则
    function blockHasMatch(rule, ctx) {
        let rules;
        try { rules = rule.cssRules; } catch (e) { return false; }
        if (!rules) return false;
        for (const r of rules) {
            if (ruleKind(r) === 'style') {
                if (selectorMatchesAny(r.selectorText, ctx.matchesGlobal)) return true;
                if (selectorMatchesAny(r.selectorText, ctx.matchesSubtree)) return true;
            } else if (r.cssRules && blockHasMatch(r, ctx)) return true;
        }
        return false;
    }

    function addCollectedRule(map, url, entry) {
        let g = map.get(url);
        if (!g) { g = { url: url, rules: [] }; map.set(url, g); }
        g.rules.push(entry);
    }

    // 兼容仍返回未展开 & 的浏览器：把嵌套选择器里的 & 换成父选择器（已展开的原样返回）
    function resolveNesting(selectorText, parentSelector) {
        const sel = String(selectorText || '');
        if (!parentSelector || sel.indexOf('&') === -1) return sel;
        const parents = parentSelector.split(',').map(s => s.trim()).filter(Boolean);
        const out = [];
        sel.split(',').forEach(function (part) {
            const p = part.trim();
            parents.forEach(function (par) {
                out.push(p.indexOf('&') === -1 ? par + ' ' + p : p.split('&').join(par));
            });
        });
        return out.join(', ');
    }

    function collectStyleRule(r, out, ctx, base, nestParent) {
        const selectorText = resolveNesting(r.selectorText, nestParent);
        const entry = { selectorText: selectorText, cssText: r.style.cssText, base: base };
        if (selectorMatchesAny(selectorText, ctx.matchesGlobal)) {
            addCollectedRule(out.globalGroups, base, entry);
        } else if (selectorMatchesAny(selectorText, ctx.matchesSubtree)) {
            addCollectedRule(out.subtreeGroups, base, entry);
        } else {
            const depth = ctx.ancestorDepth(selectorText);
            if (depth >= 0) out.ancestorRules.push({ depth: depth, selectorText: selectorText, cssText: r.style.cssText });
        }
        // CSS Nesting：嵌套规则单独判定，& 用父选择器展开
        if (r.cssRules && r.cssRules.length) walkRules(r, out, ctx, base, selectorText);
    }

    // 递归收集：只取当前生效的 @media/@supports/@container；@layer/@starting-style 直接下钻；@import 跟随
    // 返回 false 表示该样式表跨域不可读
    function walkRules(parent, out, ctx, base, nestParent) {
        let rules;
        try { rules = parent.cssRules; } catch (e) { return false; }
        if (!rules) return true;
        for (const r of rules) {
            switch (ruleKind(r)) {
                case 'media': {
                    const q = r.conditionText || (r.media && r.media.mediaText) || '';
                    if (!q || window.matchMedia(q).matches) walkRules(r, out, ctx, base, nestParent);
                    // 当前视口没命中的分支也要带上：导出文件可能在别的窗口尺寸下打开，
                    // 整块丢掉等于把响应式样式删了。块内一条命中规则都没有的不要，免得整站媒体查询全被拖进来
                    else if (blockHasMatch(r, ctx)) out.rawBlocks.push({ url: base, text: safeCssText(r) });
                    break;
                }
                case 'supports': {
                    const c = r.conditionText || '';
                    if (!c || (window.CSS && CSS.supports(c))) walkRules(r, out, ctx, base, nestParent);
                    break;
                }
                case 'container':
                    if (containerQueryMatches(r, ctx.target)) walkRules(r, out, ctx, base, nestParent);
                    else if (blockHasMatch(r, ctx)) out.rawBlocks.push({ url: base, text: safeCssText(r) });
                    break;
                case 'layer':
                case 'starting':
                case 'group':
                    walkRules(r, out, ctx, base, nestParent);
                    break;
                case 'scope':
                    // @scope 的命中依赖作用域根，展开会误伤其他元素，整块原样带上
                    if (blockHasMatch(r, ctx)) out.rawBlocks.push({ url: base, text: safeCssText(r) });
                    break;
                case 'import': {
                    const sub = r.styleSheet;
                    if (sub && !ctx.visited.has(sub)) {
                        ctx.visited.add(sub);          // @import 互相引用时防死循环
                        if (walkRules(sub, out, ctx, sheetBase(sub)) === false) out.unreadableUrls.push(sheetBase(sub));
                    } else if (!sub) {
                        // 跨域 @import 拿不到 styleSheet（CSSOM 里是 null）。之前是静默跳过：
                        // 规则一条没收到、也没记进 unreadableUrls，于是连计算值兜底都不会触发
                        out.unreadableUrls.push(base);
                    }
                    break;
                }
                case 'style':
                    collectStyleRule(r, out, ctx, base, nestParent);
                    break;
                case 'fontface':
                    out.fontFaces.push({
                        family: String((r.style && r.style.getPropertyValue('font-family')) || '').replace(/["']/g, '').trim(),
                        text: safeCssText(r), base: base
                    });
                    break;
                case 'keyframes':
                    out.keyframes.set(r.name, { text: safeCssText(r) || serializeKeyframes(r), base: base });
                    break;
                case 'property':
                    out.properties.push({ name: r.name, text: safeCssText(r), base: base });
                    break;
            }
        }
        return true;
    }

    // 收集：global = 命中 html/body 的通用样式；subtree = 命中选中元素及其内容的样式；
    // ancestor = 命中祖先链的样式（只用来提升 CSS 变量）；unreadableUrls = 跨域读不到的样式表
    function collectAll(target) {
        const subtree = [target, ...target.querySelectorAll('*')];
        const globalEls = [document.documentElement, document.body].filter(Boolean);
        const chain = [];
        for (let n = target.parentElement; n && n.nodeType === 1; n = n.parentElement) chain.push(n);
        const out = {
            globalGroups: new Map(), subtreeGroups: new Map(), ancestorRules: [],
            unreadableUrls: [], rawBlocks: [], fontFaces: [], properties: [], keyframes: new Map()
        };
        const visited = new Set();
        const ctx = {
            target: target,
            visited: visited,
            matchesSubtree: function (sel) {
                for (const el of subtree) if (matchesWithPseudo(el, sel)) return true;
                return false;
            },
            matchesGlobal: function (sel) {
                for (const el of globalEls) if (matchesWithPseudo(el, sel)) return true;
                return false;
            },
            // 命中祖先链时返回层深（0 = 直接父元素，越大越远）
            ancestorDepth: function (sel) {
                for (let i = 0; i < chain.length; i++) if (matchesWithPseudo(chain[i], sel)) return i;
                return -1;
            }
        };
        for (const sheet of allSheets()) {
            if (!sheet || sheet.disabled || isOwnSheet(sheet) || visited.has(sheet)) continue;
            visited.add(sheet);
            // 跨域样式表已在 prepareCrossOriginSheets 里抓成同源代理，这里换成代理来遍历
            const proxy = proxySheets.get(sheet);
            const src = proxy || sheet;
            const base = proxy ? (proxyBases.get(sheet) || sheetBase(sheet)) : sheetBase(sheet);
            if (walkRules(src, out, ctx, base) === false) out.unreadableUrls.push(base);
        }
        out.unreadableUrls = Array.from(new Set(out.unreadableUrls));
        return out;
    }

    // 把一条 @keyframes 规则还原成文本
    function serializeKeyframes(kf) {
        try {
            if (kf.cssText) return kf.cssText;
        } catch (e) {}
        let out = '@keyframes ' + kf.name + ' {\n';
        try {
            for (const r of kf.cssRules) out += '  ' + r.keyText + ' { ' + r.style.cssText + ' }\n';
        } catch (e) {}
        return out + '}';
    }

    // animation / animation-name 里除动画名之外的合法取值（关键字、时间、次数、缓动函数）
    const ANIM_KEYWORDS = new Set([
        'none', 'infinite', 'normal', 'reverse', 'alternate', 'alternate-reverse',
        'forwards', 'backwards', 'both', 'running', 'paused',
        'ease', 'ease-in', 'ease-out', 'ease-in-out', 'linear', 'step-start', 'step-end',
        'initial', 'inherit', 'unset', 'revert', 'revert-layer', 'auto'
    ]);

    // 从 CSS 文本里解析出用到的动画名（支持 animation 简写与 animation-name，多组逗号分隔）
    function collectAnimationNames(text) {
        const names = new Set();
        const declRe = /(?:^|[;{])\s*(?:-[a-z]+-)?animation(?:-name)?\s*:\s*([^;}]*)/gi;
        let m;
        while ((m = declRe.exec(text))) {
            for (let part of m[1].split(',')) {
                part = part.trim();
                if (!part || part.indexOf('var(') !== -1) continue;
                for (const raw of part.split(/\s+/)) {
                    const t = raw.trim();
                    if (!t) continue;
                    if (ANIM_KEYWORDS.has(t.toLowerCase())) continue;
                    if (/^[\d.]+m?s$/.test(t)) continue;              // 时间
                    if (/^[\d.]+$/.test(t)) continue;                 // 迭代次数
                    if (/^[a-z-]+\(/.test(t)) continue;               // cubic-bezier()/steps() 等函数
                    names.add(t);
                }
            }
        }
        return names;
    }

    // 运行时真正在跑的动画名：animation: var(--x)、后代 inline style、伪元素动画都不会出现在导出的
    // CSS 规则文本里，只扫文本会漏名字 → 对应 @keyframes 不导出 → 导出页里动画静默不跑
    function collectLiveAnimationNames(target) {
        const names = new Set();
        const subtree = new Set([target].concat(Array.from(target.querySelectorAll('*'))));
        try {
            document.getAnimations().forEach(function (a) {
                const ctor = (a.constructor && a.constructor.name) || '';
                if (ctor !== 'CSSAnimation' && typeof a.animationName !== 'string') return;
                if (!a.animationName || a.animationName === 'none') return;
                const t = a.effect && a.effect.target;
                if (t && subtree.has(t)) names.add(a.animationName);
            });
        } catch (e) {}
        subtree.forEach(function (el) {
            const inline = el.getAttribute && el.getAttribute('style');
            if (inline) collectAnimationNames(inline).forEach(function (n) { names.add(n); });
        });
        return names;
    }

    // 取被引用到的 @keyframes：从动画名出发，连带 keyframes 内部再引用到的动画名（传递闭包）
    function pickKeyframes(byName, names) {
        if (!names.size) return [];
        const picked = new Map();
        const queue = Array.from(names);
        while (queue.length) {
            const n = queue.shift();
            if (picked.has(n)) continue;
            const kf = byName.get(n);
            if (!kf) continue;
            picked.set(n, kf);
            collectAnimationNames(kf.text).forEach(function (x) { if (!picked.has(x)) queue.push(x); });
        }
        const out = [];
        for (const [n, kf] of picked) out.push({ name: n, text: kf.text, base: kf.base });
        return out;
    }

    // ===== 脚本动画（WAAPI）采集 =====
    // CSS 动画/过渡由上面的样式规则 + @keyframes 负责；这里处理 element.animate() / new Animation()
    // 这类只活在 JS 里的动画：读 effect.getKeyframes() 与 getTiming()，还原成 @keyframes + animation 长写。
    // rAF / canvas / WebGL / Lottie 是逐帧绘制，没有可还原的时间轴，不在采集范围（导出后只剩静态帧）。

    // 只认脚本创建的 Animation：CSSAnimation（@keyframes）和 CSSTransition（transition）已经由规则带出，避免重复
    function isScriptDrivenAnimation(anim) {
        if (!anim || !anim.effect) return false;
        const ctor = (anim.constructor && anim.constructor.name) || '';
        if (ctor === 'CSSAnimation' || ctor === 'CSSTransition') return false;
        if (typeof anim.animationName === 'string') return false;        // CSSAnimation 独有
        if (typeof anim.transitionProperty === 'string') return false;   // CSSTransition 独有
        return typeof anim.playbackRate === 'number';
    }

    // getKeyframes() 给的是 camelCase 属性名，这里转回 CSS 写法
    function cssPropName(name) {
        if (name === 'cssFloat') return 'float';
        if (/^(webkit|moz|ms|o)[A-Z]/.test(name)) return '-' + kebab(name);
        return kebab(name);
    }

    function keyframesToCss(name, keyframes) {
        let out = '@keyframes ' + name + ' {\n';
        keyframes.forEach(function (kf) {
            const offset = typeof kf.computedOffset === 'number' ? kf.computedOffset
                : (typeof kf.offset === 'number' ? kf.offset : null);
            if (offset === null) return;
            let body = '';
            for (const key in kf) {
                if (key === 'offset' || key === 'computedOffset' || key === 'easing' || key === 'composite') continue;
                const v = kf[key];
                if (v === null || v === undefined || v === '') continue;
                body += '    ' + cssPropName(key) + ': ' + v + ';\n';
            }
            if (kf.easing && kf.easing !== 'linear') body += '    animation-timing-function: ' + kf.easing + ';\n';
            out += '  ' + +(offset * 100).toFixed(4) + '% {\n' + body + '  }\n';
        });
        return out + '}\n';
    }

    function fmtCssTime(ms) {
        return (+Number(ms).toFixed(3)) + 'ms';
    }

    // playbackRate 为负 = 倒放，对应方向取反（iterationStart/endDelay 无法用 CSS 等价表达，这里忽略）
    function reverseDirection(dir) {
        if (dir === 'normal') return 'reverse';
        if (dir === 'reverse') return 'normal';
        if (dir === 'alternate') return 'alternate-reverse';
        if (dir === 'alternate-reverse') return 'alternate';
        return dir || 'normal';
    }

    // 遍历原树与克隆体的配对，把每个元素上的脚本动画转成 CSS；顺带在克隆体上打 data-ce-waapi 标记。
    // 必须在 mirrorShadow 之前调用：插入声明式 shadow 的 <template> 会打乱配对。
    // 统一从 document.getAnimations() 取：Element.getAnimations() 不含伪元素动画（effect.pseudoElement），
    // 只取一次再按 effect.target 归到对应配对元素，也避免同名动画被后代重复采集
    function collectScriptAnimations(origin, clone) {
        if (typeof document.getAnimations !== 'function') {
            return { css: '', count: 0 };
        }
        const blocks = [];
        const pairs = pairSubtree(origin, clone);
        const bySrc = new Map();
        let allAnims = [];
        try { allAnims = document.getAnimations(); } catch (e) { allAnims = []; }
        allAnims.forEach(function (anim) {
            const target = anim && anim.effect && anim.effect.target;
            if (!target) return;
            let list = bySrc.get(target);
            if (!list) { list = []; bySrc.set(target, list); }
            list.push(anim);
        });
        let keyframeSeq = 0;
        let tagSeq = 0;
        let count = 0;

        pairs.forEach(function (p) {
            const src = p[0], dst = p[1];
            if (!dst || !dst.tagName || !dst.setAttribute) return;
            const anims = bySrc.get(src);
            if (!anims || !anims.length) return;

            const byPseudo = new Map();
            anims.forEach(function (anim) {
                if (!isScriptDrivenAnimation(anim)) return;
                const effect = anim.effect;
                if (!effect || typeof effect.getKeyframes !== 'function' || typeof effect.getTiming !== 'function') return;
                let timing, keyframes;
                try { timing = effect.getTiming(); } catch (e) { return; }
                // 'auto' 是滚动/进度驱动的时间轴，没有固定时长，CSS animation 表达不了
                if (typeof timing.duration !== 'number' || !isFinite(timing.duration) || timing.duration <= 0) return;
                try { keyframes = effect.getKeyframes(); } catch (e) { return; }
                if (!keyframes || !keyframes.length) return;
                const pseudo = effect.pseudoElement || '';
                let list = byPseudo.get(pseudo);
                if (!list) { list = []; byPseudo.set(pseudo, list); }
                list.push({ anim: anim, timing: timing, keyframes: keyframes });
            });
            if (!byPseudo.size) return;

            const tag = 'a' + (++tagSeq);
            byPseudo.forEach(function (list, pseudo) {
                const names = [], durations = [], delays = [], iterations = [];
                const directions = [], fills = [], easings = [];
                list.forEach(function (item) {
                    const rate = typeof item.anim.playbackRate === 'number' && item.anim.playbackRate !== 0
                        ? item.anim.playbackRate : 1;
                    const speed = Math.abs(rate);
                    const name = 'ce-waapi-' + (++keyframeSeq);
                    blocks.push(keyframesToCss(name, item.keyframes));
                    names.push(name);
                    durations.push(fmtCssTime(item.timing.duration / speed));
                    delays.push(fmtCssTime((item.timing.delay || 0) / speed));
                    iterations.push(item.timing.iterations === Infinity ? 'infinite'
                        : String(item.timing.iterations == null ? 1 : item.timing.iterations));
                    directions.push(rate < 0 ? reverseDirection(item.timing.direction) : (item.timing.direction || 'normal'));
                    fills.push(item.timing.fill && item.timing.fill !== 'auto' ? item.timing.fill : 'none');
                    easings.push(item.timing.easing || 'linear');
                    count++;
                });
                blocks.push('[data-ce-waapi="' + tag + '"]' + pseudo + ' {\n'
                    + '  animation-name: ' + names.join(', ') + ';\n'
                    + '  animation-duration: ' + durations.join(', ') + ';\n'
                    + '  animation-delay: ' + delays.join(', ') + ';\n'
                    + '  animation-iteration-count: ' + iterations.join(', ') + ';\n'
                    + '  animation-direction: ' + directions.join(', ') + ';\n'
                    + '  animation-fill-mode: ' + fills.join(', ') + ';\n'
                    + '  animation-timing-function: ' + easings.join(', ') + ';\n'
                    + '  animation-play-state: running;\n'
                    + '}');
            });
            dst.setAttribute('data-ce-waapi', tag);
        });

        if (!count) return { css: '', count: 0 };
        return {
            css: '\n/* ============ 脚本动画 WAAPI → CSS（导出后由 CSS 重播） ============ */\n'
                + blocks.join('\n') + '\n',
            count: count
        };
    }

    // 同一段内容只保留一次（@font-face / @property 去重）
    function dedupeByText(list) {
        const seen = new Set();
        const out = [];
        list.forEach(function (item) {
            if (!item.text || seen.has(item.text)) return;
            seen.add(item.text);
            out.push(item);
        });
        return out;
    }

    // 选择器特异性（只用于同一个祖先元素内部的声明比较，粗略但够用）
    function specificity(selectorText) {
        let max = 0;
        String(selectorText).split(',').forEach(function (sel) {
            const s = sel.replace(/::[a-z-]+(\([^()]*\))?/gi, '');        // 伪元素不参与
            const ids = (s.match(/#[\w-]+/g) || []).length;
            const cls = (s.match(/\.[\w-]+|\[[^\]]*\]|:(?!:)[\w-]+(\([^()]*\))?/g) || []).length;
            const tag = (s.match(/(^|[\s>+~])[a-z][\w-]*/gi) || []).length;
            const v = ids * 10000 + cls * 100 + tag;
            if (v > max) max = v;
        });
        return max;
    }

    // 祖先链上命中的规则 → 取出真正生效的 CSS 变量：同一祖先内按特异性（同则后写优先），祖先之间近者优先
    function pickAncestorVars(ancestorRules, refs) {
        const byDepth = new Map();
        ancestorRules.forEach(function (r) {
            const decls = parseDecls(r.cssText).filter(function (d) { return d[0].indexOf('--') === 0; });
            if (!decls.length) return;
            const spec = specificity(r.selectorText);
            let m = byDepth.get(r.depth);
            if (!m) { m = new Map(); byDepth.set(r.depth, m); }
            decls.forEach(function (d) {
                const prev = m.get(d[0]);
                if (!prev || spec >= prev.spec) m.set(d[0], { spec: spec, value: d[1] });
            });
        });
        const out = new Map();
        Array.from(byDepth.keys()).sort(function (a, b) { return b - a; }).forEach(function (d) {
            byDepth.get(d).forEach(function (info, name) {
                if (refs.has(name)) out.set(name, info.value);            // 只提升被引用到的变量
            });
        });
        return out;
    }

    // 祖先链上实际生效的自定义属性：inline style / body.style.setProperty('--x', …) /
    // html.dark、body.theme-x 这类选择器上的变量，光靠「解析祖先规则」拿不到（导出文档也没有那些类名），
    // 直接读计算值最可靠；从近到远取，近者优先（先取到的不会被更远的覆盖）
    function collectAncestorVarValues(target, refs) {
        const values = new Map();
        if (!refs.size) return values;
        const take = function (el) {
            if (!el || el.nodeType !== 1) return;
            let cs;
            try { cs = getComputedStyle(el); } catch (e) { return; }
            refs.forEach(function (name) {
                if (values.has(name)) return;
                const v = cs.getPropertyValue(name).trim();
                if (v) values.set(name, v);
            });
        };
        for (let n = target.parentElement; n && n.nodeType === 1; n = n.parentElement) take(n);
        take(document.documentElement);     // 选中 body/html 时补查一层
        return values;
    }

    // 兜底里不带的属性：伪元素专用的 content（由 snapshotPseudo 单独处理），以及少数没有视觉意义的
    // 浏览器内部厂商属性。其余厂商属性一律保留——-webkit-line-clamp（多行截断）、-webkit-mask、
    // -webkit-text-fill-color（渐变文字）这类特效本体就在厂商属性里，之前按白名单过滤会把它们整批丢掉
    const FALLBACK_SKIP = new Set(['content']);
    const VENDOR_SKIP_RE = /^-(?:webkit|moz|ms|o)-(?:locale|rtl-ordering|user-drag|user-modify|highlight|marquee-|overflow-scrolling|touch-callout|app-region)/;

    function isFallbackProp(k) {
        if (k.indexOf('--') === 0) return false;
        if (FALLBACK_SKIP.has(k)) return false;
        if (k.charCodeAt(0) === 45 && VENDOR_SKIP_RE.test(k)) return false;
        return true;
    }

    // 跨域兜底用：给克隆体里的元素打序号（与原元素一一对应），最多 PER_ELEMENT_MAX 个
    const PER_ELEMENT_MAX = 1200;

    function tagSubtree(origin, clone) {
        const els = [];
        const walk = function (a, b) {
            if (els.length >= PER_ELEMENT_MAX) return;
            if (!a || !b || a.nodeType !== 1 || b.nodeType !== 1) return;
            if (els.length > 0) b.setAttribute('data-ce-n', String(els.length));   // 0 是主元素，走 data-copied
            els.push(a);
            const ac = a.children, bc = b.children;
            const n = Math.min(ac.length, bc.length);
            for (let i = 0; i < n; i++) walk(ac[i], bc[i]);
        };
        walk(origin, clone);
        return els;
    }

    // 收集组件/内联中引用的 CSS 变量（含传递闭包：var(--a) 引用了 var(--b) 也要保留）
    function collectReferencedVars(groups, inlineStyle, extraTexts) {
        const refs = new Set();
        const varRe = /var\(\s*(--[A-Za-z0-9_-]+)/g;
        const scan = function (txt) {
            let m;
            while ((m = varRe.exec(txt))) refs.add(m[1]);
        };
        groups.subtreeGroups.forEach(g => g.rules.forEach(r => scan(r.cssText)));
        // 通用样式（body/:root 那批）同样会被导出，漏扫它们 → 变量定义会被当成"没被引用"裁掉，
        // 导出后 var(--x) 解析失败直接失色（--bg-body / --text-title 这类就是这么丢的）
        groups.globalGroups.forEach(g => g.rules.forEach(r => scan(r.cssText)));
        scan(inlineStyle);
        // @keyframes/@font-face/@property/@scope 原样块与祖先变量块里的 var() 同样会被导出，
        // 漏扫它们会把变量定义当成"没被引用"裁掉，导出后这些块里的 var() 解析失败
        (extraTexts || []).forEach(scan);

        const deps = {};
        const all = [];
        groups.globalGroups.forEach(g => g.rules.forEach(r => all.push(r.cssText)));
        groups.subtreeGroups.forEach(g => g.rules.forEach(r => all.push(r.cssText)));
        all.push(inlineStyle);
        (extraTexts || []).forEach(t => all.push(t));
        all.forEach(function (txt) {
            const declRe = /--[A-Za-z0-9_-]+\s*:\s*[^;]*/g;
            let d;
            while ((d = declRe.exec(txt))) {
                const body = d[0];
                const nm = body.match(/^\s*(--[A-Za-z0-9_-]+)/);
                if (!nm) continue;
                const dep = body.match(/var\(\s*(--[A-Za-z0-9_-]+)/);
                if (dep) (deps[nm[1]] = deps[nm[1]] || new Set()).add(dep[1]);
            }
        });
        let changed = true;
        while (changed) {
            changed = false;
            for (const v of Array.from(refs)) {
                if (deps[v]) deps[v].forEach(function (dep) {
                    if (!refs.has(dep)) { refs.add(dep); changed = true; }
                });
            }
        }
        return refs;
    }

    // 全局变量块（html/:root）裁剪：未被子树引用的 --变量 丢弃（普通属性保留），相对 url() 转绝对地址
    function normalizeVarRule(r, refs) {
        const sel = String(r.selectorText).trim();
        const isVarBlock = /^(html|:root)$/.test(sel) && r.cssText.indexOf('--') !== -1;
        if (!isVarBlock) return { selectorText: r.selectorText, cssText: absolutizeUrls(r.cssText, r.base) };
        const kept = [];
        String(r.cssText).split(';').forEach(function (part) {
            const idx = part.indexOf(':');
            if (idx === -1) return;
            const name = part.slice(0, idx).trim();
            if (name.indexOf('--') !== 0 || refs.has(name)) kept.push(absolutizeUrls(part.trim(), r.base));
        });
        return { selectorText: r.selectorText, cssText: kept.join(';\n') };
    }

    // ===== 选择器改写：让「原页面命中」的规则在导出片段里继续命中 =====
    // 命中判定是在原页面上做的，导出片段却只包含选中元素的子树：形如 ".theme .flex" 的选择器
    // 依赖片段外的祖先，"[data-theme=dark]" 依赖 html 上的属性——导出后这些都不存在，整批规则失配。
    // 这里把它们改写成「片段内命中同一批元素」的等价形式（.theme .flex → .flex、[data-theme] → html），
    // 每个候选都以「改写前后命中的元素集合完全一致」为准，改不出等价形式就保留原样。

    // 把复合选择器拆成 [前导连接符, 单元] 序列：'div.a > .b :is(c, d)' →
    //   [{comb:'',text:'div.a'}, {comb:'>',text:'.b'}, {comb:' ',text:':is(c, d)'}]
    // 括号/方括号/引号里的组合符不拆，反斜杠转义按字面处理
    function splitCompoundUnits(sel) {
        const units = [];
        let cur = '', comb = '', sq = 0, pa = 0, quote = '';
        const flush = function () {
            if (cur.trim()) units.push({ comb: comb, text: cur.trim() });
            cur = ''; comb = '';
        };
        for (let i = 0; i < sel.length; i++) {
            const ch = sel.charAt(i);
            if (ch === '\\') { cur += ch + sel.charAt(i + 1); i++; continue; }
            if (quote) { cur += ch; if (ch === quote) quote = ''; continue; }
            if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
            if (ch === '[') sq++;
            else if (ch === ']') { if (sq) sq--; }
            else if (ch === '(') pa++;
            else if (ch === ')') { if (pa) pa--; }
            if (sq || pa) { cur += ch; continue; }
            if (ch === '>' || ch === '+' || ch === '~' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') {
                let j = i, op = '';
                while (j < sel.length) {
                    const c = sel.charAt(j);
                    if (c === '>' || c === '+' || c === '~') { op = c; j++; continue; }
                    if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f') { j++; continue; }
                    break;
                }
                flush();
                comb = op || ' ';
                i = j - 1;
                continue;
            }
            cur += ch;
        }
        flush();
        return units;
    }

    // 把 units[from..] 拼回选择器；head 非空时作为整段的新开头（替换被剥掉的部分）
    function joinUnitsFrom(units, from, head) {
        let s = head != null ? head : units[from].text;
        for (let k = head != null ? from : from + 1; k < units.length; k++) {
            s += units[k].comb === ' ' ? ' ' : ' ' + units[k].comb + ' ';
            s += units[k].text;
        }
        return s;
    }

    // 顶层逗号切分：:is(a, b)、[x="1,2"] 引号里的逗号不切（逐字匹配用的 split(',') 会把 :is 拆碎）
    function splitTopLevelCommas(sel) {
        const parts = [];
        let cur = '', sq = 0, pa = 0, quote = '';
        for (let i = 0; i < sel.length; i++) {
            const ch = sel.charAt(i);
            if (ch === '\\') { cur += ch + sel.charAt(i + 1); i++; continue; }
            if (quote) { cur += ch; if (ch === quote) quote = ''; continue; }
            if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
            if (ch === '[') sq++;
            else if (ch === ']') { if (sq) sq--; }
            else if (ch === '(') pa++;
            else if (ch === ')') { if (pa) pa--; }
            if (ch === ',' && !sq && !pa) { parts.push(cur.trim()); cur = ''; continue; }
            cur += ch;
        }
        parts.push(cur.trim());
        return parts.filter(Boolean);
    }

    // 被剥掉的单元里带状态伪类（:hover 之类）就不能剥：那会改变规则的生效条件
    function unitsPseudoFree(units, upto) {
        for (let k = 0; k < upto; k++) {
            if (stripStatePseudo(units[k].text) !== units[k].text) return false;
        }
        return true;
    }

    // stripJunk 会移除的节点：配对、镜像时都要跳过（SVG 内的 <style> 会被保留，不算 junk）
    function isJunkEl(el) {
        const t = (el.tagName || '').toLowerCase();
        if (t === 'style' && el.namespaceURI === 'http://www.w3.org/2000/svg') return false;
        if (t === 'script' || t === 'style') return true;
        return !!(el.getAttribute && el.getAttribute('data-ce-ui') !== null);
    }

    // 原子树与克隆子树的元素一一配对（跳过 stripJunk 会移除的节点），供改写校验/状态镜像用
    function pairSubtree(origin, clone) {
        const pairs = [];
        const walk = function (a, b) {
            pairs.push([a, b]);
            const keep = function (c) { return !isJunkEl(c); };
            const ac = Array.prototype.filter.call(a.children, keep);
            const bc = Array.prototype.filter.call(b.children, keep);
            const n = Math.min(ac.length, bc.length);
            for (let i = 0; i < n; i++) walk(ac[i], bc[i]);
        };
        walk(origin, clone);
        return pairs;
    }

    // ===== 克隆体补全：HTML 属性带不走的运行时状态 =====

    // 用户在页面上的操作状态（输入值、勾选、选中项、展开态）只存在于 property，cloneNode 只搬属性：
    // 不补的话下载出来的表单/折叠面板全是"出厂状态"，看起来就是结构不对
    function mirrorLiveState(origin, clone) {
        pairSubtree(origin, clone).forEach(function (p) {
            const a = p[0], b = p[1];
            if (!b.tagName) return;
            switch (b.tagName.toLowerCase()) {
                case 'input': {
                    const type = (a.getAttribute('type') || 'text').toLowerCase();
                    if (type === 'checkbox' || type === 'radio') {
                        if (a.checked) b.setAttribute('checked', '');
                        else b.removeAttribute('checked');
                    } else if (type !== 'file' && type !== 'image') {
                        // file 的值设不回去，image 的 value 无意义，其余按当前输入值固化
                        if (a.value !== (b.getAttribute('value') || '')) b.setAttribute('value', a.value);
                    }
                    break;
                }
                case 'textarea':
                    b.textContent = a.value;
                    break;
                case 'option':
                    if (a.selected) b.setAttribute('selected', '');
                    else b.removeAttribute('selected');
                    break;
                case 'select': {
                    const bOpts = Array.from(b.options);
                    Array.from(a.options).forEach(function (o, i) {
                        if (!bOpts[i]) return;
                        if (o.selected) bOpts[i].setAttribute('selected', '');
                        else bOpts[i].removeAttribute('selected');
                    });
                    break;
                }
                case 'details':
                case 'dialog':
                    if (a.open) b.setAttribute('open', '');
                    else b.removeAttribute('open');
                    break;
                case 'img':
                    // 懒加载的图在离线打开的静态文件里可能一直不加载，改成立即加载
                    if ((a.getAttribute('loading') || '').toLowerCase() === 'lazy') b.setAttribute('loading', 'eager');
                    break;
                case 'iframe':
                    if ((a.getAttribute('loading') || '').toLowerCase() === 'lazy') b.setAttribute('loading', 'eager');
                    break;
            }
        });
    }

    // shadow root 上的构造样式表（adoptedStyleSheets）：没有对应的 <style> 元素，
    // 只能把规则原文取出来重新包一个 <style>，否则导出后这批样式整批丢失
    function adoptedCssText(root) {
        let out = '';
        Array.from((root && root.adoptedStyleSheets) || []).forEach(function (s) {
            try {
                for (const r of s.cssRules) out += r.cssText + '\n';
            } catch (e) {}
        });
        return out;
    }

    // 克隆一个节点（含它的 shadow 树）：open shadow root 转成声明式 shadow DOM
    //（<template shadowrootmode="open">），嵌套 shadow 递归处理。这样 shadow 内的内容、
    // <style>、<slot> 分配、:host 规则在离线文件里都还在（cloneNode 完全不带 shadow 内容）
    function cloneWithShadows(node) {
        const clone = node.cloneNode(false);
        if (node.nodeType !== 1) return clone;
        const tag = node.tagName.toLowerCase();
        if (tag === 'template') {
            Array.from(node.content.childNodes).forEach(function (ch) { clone.content.appendChild(cloneWithShadows(ch)); });
            return clone;
        }
        const root = node.shadowRoot;
        if (root) {
            const tpl = document.createElement('template');
            tpl.setAttribute('shadowrootmode', root.mode || 'open');
            const adopted = adoptedCssText(root);
            if (adopted) {
                const st = document.createElement('style');
                st.textContent = adopted;
                tpl.content.appendChild(st);
            }
            Array.from(root.childNodes).forEach(function (ch) { tpl.content.appendChild(cloneWithShadows(ch)); });
            clone.appendChild(tpl);
        }
        Array.from(node.childNodes).forEach(function (ch) { clone.appendChild(cloneWithShadows(ch)); });
        return clone;
    }

    // 把子树里所有 open shadow root 镜像成声明式 shadow DOM。
    // 必须放在选择器改写之后：改写依赖「子元素一一配对」，往克隆体里插 template 会打乱配对
    function mirrorShadow(origin, clone) {
        const pairs = pairSubtree(origin, clone);
        let count = 0;
        pairs.forEach(function (p) {
            const a = p[0], b = p[1];
            if (!a.shadowRoot || !b.tagName) return;
            const tag = b.tagName.toLowerCase();
            if (tag === 'template' || VOID_TAGS.has(tag)) return;   // 这两类元素的子节点进不了 HTML 输出
            const tpl = document.createElement('template');
            tpl.setAttribute('shadowrootmode', a.shadowRoot.mode || 'open');
            const adopted = adoptedCssText(a.shadowRoot);
            if (adopted) {
                const st = document.createElement('style');
                st.textContent = adopted;
                tpl.content.appendChild(st);
            }
            Array.from(a.shadowRoot.childNodes).forEach(function (ch) { tpl.content.appendChild(cloneWithShadows(ch)); });
            b.insertBefore(tpl, b.firstChild);
            count++;
        });
        return count;
    }

    // ::before/::after 的样式不在元素自身的计算值里（跨域样式表读不到规则时整批丢失），
    // 这里单独按计算值快照一份；返回属性列表（body），调用方拼成 [data-copied]::before { } 块
    function snapshotPseudo(el, pseudo) {
        let c;
        try { c = getComputedStyle(el, pseudo); } catch (e) { return ''; }
        if (!c || !c.length) return '';
        const content = c.getPropertyValue('content');
        if (!content || content === 'none' || content === 'normal') return '';   // 该伪元素不存在
        let body = '';
        for (let i = 0; i < c.length; i++) {
            const k = kebab(c[i]);
            const v = c.getPropertyValue(k);
            if (!v) continue;
            if (k === 'content') { body += '  content: ' + v + ';\n'; continue; }
            if (isInitial(k, v)) continue;
            if (!isFallbackProp(k)) continue;
            body += '  ' + k + ': ' + v + ';\n';
        }
        return body;
    }

    // 逗号分段改写：在导出环境里命中不了任何元素的段直接丢弃，其余逐段改写
    function rewriteSelectorText(selectorText, universe, cache) {
        if (cache.has(selectorText)) return cache.get(selectorText);
        const parts = splitTopLevelCommas(selectorText);
        let result = selectorText;
        if (parts.length) {
            const out = [];
            for (const p of parts) {
                const r = rewriteSelectorPart(p, universe);
                if (r !== null && out.indexOf(r) === -1) out.push(r);
            }
            if (out.length) result = out.join(', ');
        }
        cache.set(selectorText, result);
        return result;
    }

    // 一段选择器的改写。universe = [[原元素, 导出环境里的对应物], ...]：
    // 子树规则的对应物是克隆元素，全局规则还带上 html/body 替身。
    // expected = 原页面上命中的那些「对应物」；候选（剥前缀/换根）必须在导出环境里
    // 命中完全相同的集合才算等价。返回 null 表示这段在导出环境里命中不了任何元素（整段丢弃）
    function rewriteSelectorPart(part, universe) {
        const expected = [];
        for (let i = 0; i < universe.length; i++) {
            if (matchesWithPseudo(universe[i][0], part)) expected.push(universe[i][1]);
        }
        if (!expected.length) return null;
        const hitSame = function (sel) {
            const got = [];
            for (let i = 0; i < universe.length; i++) {
                if (matchesWithPseudo(universe[i][1], sel)) got.push(universe[i][1]);
            }
            if (got.length !== expected.length) return false;
            const want = new Set(expected);
            for (const el of got) if (!want.has(el)) return false;
            return true;
        };
        if (hitSame(part)) return part;
        const units = splitCompoundUnits(part);
        for (let i = 1; i < units.length; i++) {
            if (!unitsPseudoFree(units, i)) break;      // 剥掉的部分带状态伪类会改变生效条件
            const cand = joinUnitsFrom(units, i);
            if (hitSame(cand)) return cand;
        }
        // 剥不动时把片段外的根换成导出文档真实存在的 html/body（[data-theme=dark] 这类主题块靠它存活）
        if (unitsPseudoFree(units, 1)) {
            for (const root of ['html', 'body']) {
                const cand = joinUnitsFrom(units, 1, root);
                if (hitSame(cand)) return cand;
            }
        }
        return part;                                    // 改不出等价形式，保留原样
    }

    // 入口：把 collected 两组规则的选择器改写成片段内等价形式（原地修改 selectorText）。
    // 克隆片段挂到 html/body 替身下面组出与导出文档同构的匹配环境：
    // 全局规则（[data-theme] 这类）的校验需要 html/body，片段选择器也可能依赖 body 上下文
    function rewriteExportSelectors(target, clone, collected) {
        const simHtml = document.createElement('html');
        simHtml.setAttribute('lang', 'zh-CN');
        const simBody = document.createElement('body');
        simHtml.appendChild(simBody);
        simBody.appendChild(clone);
        const pairs = pairSubtree(target, clone);
        const universeSub = pairs;
        const universeGlob = pairs.concat([[document.documentElement, simHtml], [document.body, simBody]]);
        const cacheSub = new Map(), cacheGlob = new Map();
        collected.subtreeGroups.forEach(function (g) {
            g.rules.forEach(function (r) { r.selectorText = rewriteSelectorText(r.selectorText, universeSub, cacheSub); });
        });
        collected.globalGroups.forEach(function (g) {
            g.rules.forEach(function (r) { r.selectorText = rewriteSelectorText(r.selectorText, universeGlob, cacheGlob); });
        });
    }

    // 构建片段：返回 { styleBlock, html }，由 wrapHtmlDocument 拼成完整文档
    function buildRendered(target) {
        const hook = 'ce-' + Math.random().toString(36).slice(2, 8);

        const clone = target.cloneNode(true);
        const collected = collectAll(target);
        // 跨域样式表读不到规则：给片段内每个元素打序号，稍后按计算值逐个固化
        const fallbackEls = collected.unreadableUrls.length ? tagSubtree(target, clone) : null;

        clone.setAttribute('data-copied', hook);
        const inlineStyle = target.getAttribute('style') || '';
        clone.removeAttribute('style');
        stripJunk(clone);
        // 输入值/勾选/选中项/展开态、懒加载图片这些只活在 property 里的状态，写回克隆体
        mirrorLiveState(target, clone);

        // 命中判定发生在原页面，导出片段里片段外的祖先/兄弟、html 属性都不在了：
        // 依赖它们的选择器（.theme .flex、[data-theme=dark] 这类）导出后必然失配，先改写
        rewriteExportSelectors(target, clone, collected);

        // 脚本动画（WAAPI）：必须在 mirrorShadow 之前配对，之后再插入 <template> 会打乱一一配对
        let scriptAnim = { css: '', count: 0 };
        try {
            scriptAnim = collectScriptAnimations(target, clone);
        } catch (e) {
            console.warn('[拾取器] 脚本动画采集失败：', e);
        }

        // open shadow root 不会被 cloneNode 带走，镜像成声明式 shadow DOM。
        // 放在改写之后：改写靠「子元素一一配对」，插入 template 会打乱配对
        const shadowCount = mirrorShadow(target, clone);

        const groups = {
            globalGroups: Array.from(collected.globalGroups.values()),
            subtreeGroups: Array.from(collected.subtreeGroups.values())
        };
        // @keyframes/@property/@font-face/@scope 原样块都会被带出去，里面的 var() 也要算引用来源
        const extraTexts = collected.ancestorRules.map(r => r.cssText)
            .concat(collected.rawBlocks.map(function (b) { return b.text; }))
            .concat(collected.properties.map(function (p) { return p.text; }))
            .concat(collected.fontFaces.map(function (f) { return f.text; }));
        collected.keyframes.forEach(function (k) { extraTexts.push(k.text); });
        const refs = collectReferencedVars(groups, inlineStyle, extraTexts);
        const hoistedVars = pickAncestorVars(collected.ancestorRules, refs);
        // 规则里拿不到的变量（inline/JS 设置、html.dark/body.theme 上的定义）用祖先链上的计算值补齐，
        // 否则导出后 var() 解析失败，颜色等会直接回落到继承值（表现就是「失色」）
        collectAncestorVarValues(target, refs).forEach(function (v, k) { hoistedVars.set(k, v); });

        // 规范化：全局变量块裁剪到只含被引用变量；相对 url() 按来源样式表转绝对地址
        const normGlobal = groups.globalGroups
            .map(function (g) {
                return { url: g.url, rules: g.rules.map(function (r) { return normalizeVarRule(r, refs); }) };
            });

        const normSubtree = groups.subtreeGroups
            .map(function (g) {
                return {
                    url: g.url,
                    rules: g.rules.map(function (r) {
                        return { selectorText: r.selectorText, cssText: absolutizeUrls(r.cssText, r.base) };
                    })
                };
            });

        // 按选择器合并相同规则（后写覆盖先写），丢弃空块
        const mergedGlobal = normGlobal
            .map(function (g) { return { url: g.url, rules: mergeRulesBySelector(g.rules) }; })
            .filter(function (g) { return g.rules.length > 0; });
        const mergedSubtree = normSubtree
            .map(function (g) { return { url: g.url, rules: mergeRulesBySelector(g.rules) }; })
            .filter(function (g) { return g.rules.length > 0; });

        // ===== 样式输出缓冲 =====
        // 同一选择器的多条规则（跨来源、或选择器改写后撞车）合并成一条：属性后写覆盖先写，
        // 输出位置取最后一次出现；声明完全相同的规则只输出一次。
        const cssParts = [];                  // { kind:'text' } / { kind:'rule' } / { kind:'moved' }
        const ruleDecls = new Map();          // selector -> Map(prop -> value)
        const ruleSlots = new Map();          // selector -> 当前输出槽位
        const ruleSignatures = new Set();     // 归一化后的「选择器 + 声明」去重

        function addText(text) {
            if (text) cssParts.push({ kind: 'text', text: text });
        }
        function addRule(selectorText, cssText) {
            if (!selectorText) return;
            const decls = parseDecls(cssText);
            if (!decls.length) return;
            const signature = selectorText + '\u0000'
                + decls.map(function (d) { return d[0] + ':' + d[1]; }).join(';');
            if (ruleSignatures.has(signature)) return;
            ruleSignatures.add(signature);

            let bucket = ruleDecls.get(selectorText);
            if (!bucket) { bucket = new Map(); ruleDecls.set(selectorText, bucket); }
            decls.forEach(function (d) { bucket.set(d[0], d[1]); });

            const prev = ruleSlots.get(selectorText);
            if (prev) prev.kind = 'moved';           // 旧位置不再输出，统一放到最后一次出现处
            const slot = { kind: 'rule', selector: selectorText };
            ruleSlots.set(selectorText, slot);
            cssParts.push(slot);
        }
        function renderCss() {
            let out = '';
            cssParts.forEach(function (p) {
                if (p.kind === 'text') { out += p.text; return; }
                if (p.kind === 'moved') return;
                const bucket = ruleDecls.get(p.selector);
                if (!bucket || !bucket.size) return;
                let body = '';
                bucket.forEach(function (v, k) { body += '  ' + k + ': ' + v + ';\n'; });
                out += p.selector + ' {\n' + body + '}\n';
            });
            return out;
        }

        // 已声明属性集合：用于剔除兜底里的重复项
        const declared = new Set();
        mergedGlobal.forEach(g => g.rules.forEach(r => propsOfText(r.cssText).forEach(p => declared.add(p))));
        // 对着导出片段的根元素判（选择器已改写为片段内形式；原选择器依赖的祖先已不在片段里）
        const matchesTarget = sel => sel.split(',').map(s => s.trim()).some(p => matchesWithPseudo(clone, p));
        mergedSubtree.forEach(g => g.rules.forEach(r => {
            if (matchesTarget(r.selectorText)) propsOfText(r.cssText).forEach(p => declared.add(p));
        }));
        if (inlineStyle.trim()) propsOfText(inlineStyle).forEach(p => declared.add(p));

        if (shadowCount) {
            addText('\n/* 已镜像 ' + shadowCount + ' 个 open shadow root（声明式 shadow DOM，需 Chrome 111+/Safari 16.4+/Firefox 123+） */\n');
        }

        // 通用样式（只保留被引用的变量；非变量通用规则全留，保主题）
        addText('\n/* ============ 通用样式 ============ */\n');
        mergedGlobal.forEach(function (g) {
            addText('/* 来源: ' + g.url + ' */\n');
            g.rules.forEach(function (r) { addRule(r.selectorText, r.cssText); });
        });

        // 祖先元素上定义的 CSS 变量：片段里没有那些祖先，var() 会解析失败导致颜色/字号回落，这里提升到 :root
        if (hoistedVars.size) {
            addText('\n/* ============ 祖先元素上定义的 CSS 变量（已提升到 :root，保证 var() 可解析） ============ */\n');
            let varsText = '';
            hoistedVars.forEach(function (v, k) { varsText += '  ' + k + ': ' + v + ';\n'; });
            addRule(':root', varsText);
        }

        // 组件样式（命中选中元素及其内容，含 :hover/:focus/::before 等伪类伪元素）
        addText('\n/* ============ 组件样式（含伪类/伪元素） ============ */\n');
        mergedSubtree.forEach(function (g) {
            addText('/* 来源: ' + g.url + ' */\n');
            g.rules.forEach(function (r) { addRule(r.selectorText, r.cssText); });
        });

        // @scope / 未命中的 @media·@container：各自内部命中子树但无法安全展开，整块原样保留
        collected.rawBlocks.forEach(function (b) {
            addText('\n/* 来源: ' + b.url + '（@scope / 未命中的 @media·@container，原样保留） */\n' + absolutizeUrls(b.text, b.url) + '\n');
        });

        // 内联样式
        if (inlineStyle.trim()) {
            addText('\n/* === 内联样式 === */\n');
            addRule('[data-copied="' + hook + '"]', absolutizeUrls(inlineStyle, location.href));
        }

        // 兜底：主元素上「未声明」且「非浏览器初始值」的属性
        const comp = withFreezeSuspended(function () { return snapshotComputed(target); });
        const unfiltered = !!fallbackEls;      // 有跨域样式表时收集到的规则不可信，不再按「已声明」过滤
        let fb = '';
        for (const k in comp) {
            if (!unfiltered && declared.has(k)) continue;
            const v = comp[k];
            if (isInitial(k, v)) continue;
            if (!isFallbackProp(k)) continue;
            fb += '  ' + k + ': ' + v + ';\n';
        }
        // 模板 body 是 flex 居中：片段根元素会变成 flex item，钉住尺寸行为避免被拉伸/压缩变形
        fb += '  flex-shrink: 0;\n';
        addText('\n/* === 兜底：主元素未覆盖且浏览器无法自动计算的值 === */\n');
        addRule('[data-copied="' + hook + '"]', absolutizeUrls(fb, location.href));

        // 跨域样式表读不到规则：对片段内每个元素按计算值固化（索引 0 是主元素，上面已处理）
        if (fallbackEls) {
            addText('\n/* ============ 跨域兜底（读不到规则的样式表） ============ */\n');
            addText('/* 无法读取: ' + collected.unreadableUrls.join(' , ') + ' */\n');
            addText('/* 以下按每个元素当时的计算值固化，因此颜色/尺寸不再依赖外部样式 */\n');
            withFreezeSuspended(function () {
                for (let i = 1; i < fallbackEls.length; i++) {
                    const c = snapshotComputed(fallbackEls[i]);
                    let body = '';
                    for (const k in c) {
                        const v = c[k];
                        if (isInitial(k, v)) continue;
                        if (!isFallbackProp(k)) continue;
                        body += '  ' + k + ': ' + v + ';\n';
                    }
                    if (body) addRule('[data-ce-n="' + i + '"]', absolutizeUrls(body, location.href));
                }
                return null;
            });
            // 伪元素兜底只做根元素：::before/::after 的样式不在元素自身计算值里，规则又读不到，
            // 之前连接口图标、装饰角标这类都会整块消失；每个元素都做的话体积会失控
            withFreezeSuspended(function () {
                ['::before', '::after'].forEach(function (pseudo) {
                    const body = snapshotPseudo(target, pseudo);
                    if (body) {
                        addRule('[data-copied="' + hook + '"]' + pseudo, absolutizeUrls(body, location.href));
                    }
                });
                return null;
            });
        }

        // 字体：@font-face 原样带上（未被用到的字体浏览器不会下载）
        const fontFaces = dedupeByText(collected.fontFaces);
        if (fontFaces.length) {
            addText('\n/* ============ 字体 @font-face ============ */\n');
            fontFaces.forEach(function (f) { addText(absolutizeUrls(f.text, f.base) + '\n'); });
        }

        // @property 注册的自定义属性（动画与类型检查依赖它）
        const propRules = dedupeByText(collected.properties);
        if (propRules.length) {
            addText('\n/* ============ @property ============ */\n');
            propRules.forEach(function (p) { addText(absolutizeUrls(p.text, p.base) + '\n'); });
        }

        // 动画：把被引用到的 @keyframes 原样带上（含简写、变量、计算值里出现过的动画名）
        const animNames = collectAnimationNames(renderCss() + '\n' + inlineStyle);
        // 变量动画名 / 后代 inline / 伪元素动画：按运行时动画补齐名字，避免 @keyframes 漏导出
        collectLiveAnimationNames(target).forEach(function (n) { animNames.add(n); });
        const compAnim = comp['animation-name'] || '';
        if (compAnim && compAnim !== 'none') {
            compAnim.split(',').forEach(function (n) { n = n.trim(); if (n && n !== 'none') animNames.add(n); });
        }
        const keyframes = pickKeyframes(collected.keyframes, animNames);
        if (keyframes.length) {
            addText('\n/* ============ 动画 @keyframes（被引用的） ============ */\n');
            keyframes.forEach(function (k) { addText(absolutizeUrls(k.text, k.base) + '\n'); });
        }

        // 脚本动画：上面从原元素 getAnimations() 取到的 WAAPI 已转成 @keyframes + animation 长写
        if (scriptAnim.css) addText(scriptAnim.css);

        const css = renderCss();
        const styleBlock = '<style>' + css + '</style>';
        const html = serializeNode(clone);
        return { styleBlock: styleBlock, html: html, scriptAnimCount: scriptAnim.count };
    }

    // 套用 a.html 模板包成完整文档：重置样式 + 抓到的样式进 head，元素进 body
    function wrapHtmlDocument(styleBlock, content) {
        return '<!DOCTYPE html>\n' +
            '<html lang="zh-CN">\n' +
            '<head>\n' +
            '  <meta charset="UTF-8">\n' +
            '  <title>' + escapeHtml(location.href) + '</title>\n' +
            '  <style>\n' +
            '    body {\n' +
            '      margin: 0;\n' +
            '      padding: 0;\n' +
            '\n' +
            '      display: flex;\n' +
            '      justify-content: center;\n' +
            '      align-items: center;\n' +
            '    }\n' +
            '  </style>\n' +
            '\n' +
            '  ' + styleBlock + '\n' +
            '</head>\n' +
            '<body>\n' +
            content + '\n' +
            '</body>\n' +
            '</html>\n';
    }

    // ===== 页面冻结（原地冻结，不替换 DOM）=====
    // 1) 暂停 CSS/WAAPI/transition/SMIL/媒体动画  2) 拦截 rAF
    // 3) DOM 写入屏障：页面 JS 对实时文档的改动先暂存进队列，解冻时按顺序补放
    // 原地冻结的好处：hover 二级菜单、canvas、iframe、shadow DOM、top-layer 都保持原样
    let freezeState = null;
    const FROZEN_MAX_OPS = 5000;

    // 本脚本自己的 UI（高亮框/操作条/toast）不受屏障约束
    function isOwnNode(node) {
        if (!node) return false;
        if (node.getAttribute && node.getAttribute('data-ce-ui') !== null) return true;
        return !!(node.closest && node.closest('[data-ce-ui]'));
    }

    // 只有「挂在实时文档里、又不属于本脚本」的节点才需要冻结；离屏节点（如刚从页面上克隆出来的副本）照常可改
    function isFrozenTarget(node) {
        if (!node) return false;
        if (node.nodeType !== 1) {
            const p = node.parentNode;
            return !!(p && p.isConnected && !isOwnNode(p));
        }
        return !!(node.isConnected && !isOwnNode(node));
    }

    function installDomBarrier(state) {
        const queue = state.queue;
        const put = function (op) {
            if (queue.length < FROZEN_MAX_OPS) queue.push(op);
            else state.dropped = true;
        };
        // 插入类：父节点在实时文档里、且插进来的不是本脚本的节点 → 暂存
        const GUARD_INSERT = function (self, args) { return isFrozenTarget(self) && !isOwnNode(args[0]); };
        // 删除/属性/类名类：作用对象本身在实时文档里 → 暂存
        const GUARD_SELF = function (self) { return isFrozenTarget(self); };

        const patchMethod = function (proto, name, guard, result) {
            const orig = proto && proto[name];
            if (typeof orig !== 'function') return;
            state.restore.push([proto, name, 'method', orig]);
            proto[name] = function () {
                const args = Array.prototype.slice.call(arguments);
                if (!freezeState || !guard(this, args)) return orig.apply(this, args);
                put({ kind: 'call', obj: this, method: name, args: args });
                return result ? result(args) : undefined;
            };
        };

        const patchSetter = function (proto, prop) {
            const desc = proto && Object.getOwnPropertyDescriptor(proto, prop);
            if (!desc || !desc.set) return;
            state.restore.push([proto, prop, 'accessor', desc]);
            Object.defineProperty(proto, prop, {
                configurable: true,
                enumerable: desc.enumerable,
                get: desc.get,
                set: function (value) {
                    if (!freezeState || !isFrozenTarget(this)) {
                        desc.set.call(this, value);
                        return;
                    }
                    put({ kind: 'set', obj: this, prop: prop, value: value });
                },
            });
        };

        // 节点增删
        patchMethod(Node.prototype, 'appendChild', GUARD_INSERT, function (a) { return a[0]; });
        patchMethod(Node.prototype, 'insertBefore', GUARD_INSERT, function (a) { return a[0]; });
        patchMethod(Node.prototype, 'replaceChild', GUARD_INSERT, function (a) { return a[1]; });
        patchMethod(Node.prototype, 'removeChild', GUARD_SELF, function (a) { return a[0]; });
        ['append', 'prepend', 'replaceChildren'].forEach(function (n) { patchMethod(Element.prototype, n, GUARD_INSERT); });
        ['remove', 'before', 'after', 'replaceWith'].forEach(function (n) { patchMethod(Element.prototype, n, GUARD_SELF); });
        ['insertAdjacentHTML', 'insertAdjacentElement', 'insertAdjacentText'].forEach(function (n) { patchMethod(Element.prototype, n, GUARD_SELF); });

        // 属性与类名
        ['setAttribute', 'setAttributeNS', 'removeAttribute', 'removeAttributeNS', 'toggleAttribute'].forEach(function (n) {
            patchMethod(Element.prototype, n, GUARD_SELF);
        });
        ['add', 'remove', 'toggle', 'replace'].forEach(function (n) {
            patchMethod(DOMTokenList.prototype, n, GUARD_SELF, function () { return n === 'toggle' ? true : undefined; });
        });

        // 冻结期间新建的 WAAPI 动画直接拦掉，返回一个空壳对象免得页面报错
        patchMethod(Element.prototype, 'animate', GUARD_SELF, function () {
            return {
                cancel: function () {}, finish: function () {}, pause: function () {}, play: function () {},
                reverse: function () {}, commit: function () {}, addEventListener: function () {}, removeEventListener: function () {},
                finished: Promise.resolve(), ready: Promise.resolve(),
            };
        });

        // 文本/HTML/类名等 setter
        [[Node.prototype, 'textContent'], [Node.prototype, 'nodeValue'], [CharacterData.prototype, 'data'],
        [Element.prototype, 'innerHTML'], [Element.prototype, 'outerHTML'],
        [Element.prototype, 'className'], [Element.prototype, 'id'],
        [HTMLElement.prototype, 'innerText']].forEach(function (p) { patchSetter(p[0], p[1]); });
    }

    // 解冻时把暂存的改动按原顺序补放，让页面回到「本该是」的状态
    function replayDomOps(state) {
        const queue = state.queue;
        state.queue = [];
        let done = 0;
        queue.forEach(function (op) {
            try {
                if (op.kind === 'set') op.obj[op.prop] = op.value;
                else op.obj[op.method].apply(op.obj, op.args);
                done++;
            } catch (e) {}
        });
        return done;
    }

    function freezePage() {
        if (freezeState || !document.body) return;
        const state = {
            styleEl: null,
            animations: [],
            svgs: [],
            media: [],
            raf: null,
            caf: null,
            restore: [],
            queue: [],
            dropped: false,
        };

        // 1) 暂停 CSS 动画与过渡：画面定住，但保留当前姿态（骨架屏的微光不会跑掉）
        const styleEl = document.createElement('style');
        styleEl.setAttribute('data-ce-freeze', '1');
        styleEl.textContent = '*, *::before, *::after { animation-play-state: paused !important; transition: none !important; }';
        (document.head || document.documentElement).appendChild(styleEl);
        state.styleEl = styleEl;

        // 2) 统一 pause 文档里所有动画：覆盖正在跑的 transition、WAAPI(element.animate) 以及
        //    shadow DOM 里的动画（* 选择器进不去 shadow root）
        try {
            document.getAnimations().forEach(function (anim) {
                try {
                    if (anim.playState !== 'paused') { anim.pause(); state.animations.push(anim); }
                } catch (e) {}
            });
        } catch (e) {}

        // 3) SVG SMIL 动画（<animate>/<animateTransform> 这类暂停不了也影响不到）
        document.querySelectorAll('svg').forEach(function (svg) {
            if (typeof svg.pauseAnimations === 'function') {
                try { svg.pauseAnimations(); state.svgs.push(svg); } catch (e) {}
            }
        });

        // 4) JS 驱动的动画：冻结期间不再调度新的 rAF 回调（解冻时还原）
        if (window.requestAnimationFrame) {
            state.raf = window.requestAnimationFrame;
            state.caf = window.cancelAnimationFrame;
            window.requestAnimationFrame = function () { return 0; };
            window.cancelAnimationFrame = function () {};
        }

        // 5) 音视频
        document.querySelectorAll('video, audio').forEach(function (m) {
            if (m.paused) return;
            try { m.pause(); state.media.push(m); } catch (e) {}
        });

        // 6) DOM 写入屏障：之后页面再怎么更新（骨架屏换成内容、hover 菜单关闭）都只进队列，画面停在当前状态
        installDomBarrier(state);

        freezeState = state;
        console.log('[拾取器] 已冻结（原地）：动画 ' + state.animations.length + ' 个 / SVG ' + state.svgs.length +
            ' 个 / 媒体 ' + state.media.length + ' 个，rAF 已拦截，DOM 改动已暂存；hover 菜单、canvas、shadow DOM 保持原样');
    }

    function unfreezePage() {
        const state = freezeState;
        if (!state) return;
        freezeState = null;

        // 1) 先还原原型，让补放的改动真正落地
        state.restore.forEach(function (r) {
            if (r[2] === 'method') r[0][r[1]] = r[3];
            else Object.defineProperty(r[0], r[1], r[3]);
        });

        // 2) 补放冻结期间页面想做但被暂存的 DOM 改动
        const replayed = replayDomOps(state);

        // 3) 恢复动画 / 媒体 / rAF
        if (state.styleEl) state.styleEl.remove();
        state.animations.forEach(function (a) { try { a.play(); } catch (e) {} });
        state.svgs.forEach(function (s) { try { s.unpauseAnimations(); } catch (e) {} });
        if (state.raf) {
            window.requestAnimationFrame = state.raf;
            window.cancelAnimationFrame = state.caf;
        }
        state.media.forEach(function (m) { try { m.play(); } catch (e) {} });

        if (replayed || state.dropped) {
            console.log('[拾取器] 已解冻：补放 ' + replayed + ' 个 DOM 改动' + (state.dropped ? '（超过 ' + FROZEN_MAX_OPS + ' 上限，多余部分丢弃）' : ''));
        }
    }

    // 取计算值前临时挂起冻结样式，避免 paused / transition:none 混进下载结果
    function withFreezeSuspended(fn) {
        const styleEl = freezeState && freezeState.styleEl;
        const sheet = styleEl && styleEl.sheet;
        const prev = sheet ? sheet.disabled : null;
        if (sheet) sheet.disabled = true;
        try { return fn(); } finally { if (sheet) sheet.disabled = prev; }
    }

    let toastEl = null;
    let toastTimer = null;
    function showToast(text, ok) {
        if (!toastEl) {
            toastEl = document.createElement('div');
            toastEl.setAttribute('data-ce-ui', '1');   // 先打标记：冻结期间本脚本的 UI 才能绕过 DOM 写入屏障
            toastEl.style.cssText = `
                position: fixed;
                right: 16px;
                bottom: 16px;
                max-width: 340px;
                padding: 10px 14px;
                border-radius: 8px;
                font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
                color: #fff;
                background: rgba(20,20,22,0.95);
                border-left: 3px solid #0096ff;
                box-shadow: 0 4px 16px rgba(0,0,0,0.4);
                z-index: 9999999999;
                opacity: 0;
                transform: translateY(8px);
                transition: opacity .18s ease, transform .18s ease;
                pointer-events: none;
            `;
            document.body.appendChild(toastEl);
        }
        toastEl.style.borderLeftColor = ok ? '#22c55e' : '#ef4444';
        toastEl.textContent = text;
        nativeRAF(function () {
            toastEl.style.opacity = '1';
            toastEl.style.transform = 'translateY(0)';
        });
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(function () {
            toastEl.style.opacity = '0';
            toastEl.style.transform = 'translateY(8px)';
        }, 2600);
    }

    function createHighlightOverlay() {
        const overlay = document.createElement('div');
        overlay.setAttribute('data-ce-ui', '1');   // 先打标记：冻结期间本脚本的 UI 才能绕过 DOM 写入屏障
        overlay.style.cssText = `
            position: fixed;
            background: rgba(0,150,255,0.25);
            border: 2px solid #0096ff;
            pointer-events: none;
            z-index: 9999999999;
            transition: all 0.08s ease;
        `;
        document.body.appendChild(overlay);
        return overlay;
    }

    // 高亮框：锁定态换个配色，区分「鼠标悬停」与「已锁定」
    function paintHighlight(el, locked) {
        if (!el || !highlightOverlay) return;
        const rect = el.getBoundingClientRect();
        highlightOverlay.style.left = rect.left + 'px';
        highlightOverlay.style.top = rect.top + 'px';
        highlightOverlay.style.width = rect.width + 'px';
        highlightOverlay.style.height = rect.height + 'px';
        highlightOverlay.style.borderColor = locked ? '#f59e0b' : '#0096ff';
        highlightOverlay.style.background = locked ? 'rgba(245,158,11,0.22)' : 'rgba(0,150,255,0.25)';
    }

    // 当前元素的简短描述：tag#id.class
    function describeEl(el) {
        if (!el || el.nodeType !== 1) return '—';
        const id = el.id ? '#' + el.id : '';
        let cls = '';
        if (typeof el.className === 'string' && el.className.trim()) {
            cls = '.' + el.className.trim().split(/\s+/).slice(0, 3).join('.');
        }
        return el.tagName.toLowerCase() + id + cls;
    }

    function updatePickerBar() {
        if (!barInfo) return;
        const el = lockedEl || hoverEl;
        barInfo.textContent = el ? (lockedEl ? '已锁定 ' : '悬停 ') + describeEl(el) : 'Shift+点击锁定元素';
    }

    // 浮动操作条：显示当前元素 + 层级导航 + 下载/退出
    function createPickerBar() {
        const bar = document.createElement('div');
        bar.setAttribute('data-ce-ui', '1');
        bar.style.cssText = `
            position: fixed;
            left: 50%;
            bottom: 16px;
            transform: translateX(-50%);
            display: flex;
            align-items: center;
            gap: 6px;
            padding: 7px 10px;
            border-radius: 10px;
            font: 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
            color: #fff;
            cursor: default;
            background: rgba(20,20,22,0.95);
            border: 1px solid rgba(255,255,255,0.14);
            box-shadow: 0 6px 20px rgba(0,0,0,0.45);
            z-index: 9999999999;
        `;
        const mkBtn = function (label, title, onClick) {
            const b = document.createElement('button');
            b.type = 'button';
            b.textContent = label;
            b.title = title;
            b.style.cssText = 'all: unset; cursor: pointer; padding: 4px 8px; border-radius: 6px; background: rgba(255,255,255,0.1); font: inherit; color: inherit;';
            b.addEventListener('mouseenter', function () { b.style.background = 'rgba(255,255,255,0.22)'; });
            b.addEventListener('mouseleave', function () { b.style.background = 'rgba(255,255,255,0.1)'; });
            b.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); onClick(); });
            return b;
        };

        barInfo = document.createElement('span');
        barInfo.style.cssText = 'max-width: 280px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #9fd0ff;';
        barInfo.textContent = 'Shift+点击锁定元素';

        bar.appendChild(barInfo);
        bar.appendChild(mkBtn('← 父级', '上一层：父元素（←）', function () { navigate('parent'); }));
        bar.appendChild(mkBtn('→ 子级', '下一层：第一个子元素（→）', function () { navigate('child'); }));
        bar.appendChild(mkBtn('↑ 上一个', '同级上一个（↑）', function () { navigate('prev'); }));
        bar.appendChild(mkBtn('↓ 下一个', '同级下一个（↓）', function () { navigate('next'); }));
        bar.appendChild(mkBtn('下载 ⏎', '把当前元素下载成 .html 文件（Enter 或直接点击）', downloadCurrent));
        bar.appendChild(mkBtn('退出 esc', '退出拾取（锁定状态下 ESC 先解锁）', stopPicker));

        bar.addEventListener('mousedown', function (e) { e.stopPropagation(); });
        bar.addEventListener('click', function (e) { e.stopPropagation(); });
        document.body.appendChild(bar);
        return bar;
    }

    function setLocked(el) {
        lockedEl = el;
        paintHighlight(el, true);
        updatePickerBar();
        if (!lockHintShown) {
            lockHintShown = true;
            showToast('已锁定元素：← 父级 / → 子级 / ↑↓ 同级切换，Enter 下载，ESC 解锁', true);
        }
    }

    // 层级导航：← 上一层(父) → 下一层(子) ↑ 同级上一个 ↓ 同级下一个，到头保持不动
    function navigate(dir) {
        const cur = lockedEl || hoverEl;
        if (!cur) return;
        const next = dir === 'parent' ? cur.parentElement
            : dir === 'child' ? cur.firstElementChild
                : dir === 'prev' ? cur.previousElementSibling
                    : cur.nextElementSibling;
        if (next) setLocked(next);
    }

    async function downloadCurrent() {
        const el = lockedEl || hoverEl;
        if (!el) return;
        const label = describeEl(el);
        const filename = buildFileName(el);
        // 先把跨域样式表抓成同源代理：抓成功的会照常参与规则收集，不再退化成一堆固化值
        // 大站可能有几十个跨域样式表，给个提示，别让人以为卡死了
        showToast('正在处理样式表…', true);
        let report = { ok: [], fail: [] };
        try {
            report = await prepareCrossOriginSheets();
        } catch (e) {
            console.warn('🌐 跨域样式表抓取异常，已退回计算值兜底：', e);
        }
        // 抓取期间页面结构被换掉：也要收尾退出，别把页面留在冻结状态
        if (!el.isConnected) { stopPicker(); return; }
        // 取值必须在解冻前完成：快照节点脱离文档后 getComputedStyle 会失效
        const parts = buildRendered(el);
        stopPicker();
        const doc = wrapHtmlDocument(parts.styleBlock, parts.html);
        window.__lastPickElement = doc;
        const ok = downloadHtml(doc, filename);
        if (report.ok.length || report.fail.length) {
            console.log('🌐 跨域样式表 ' + report.ok.length + ' 个已抓回、' + report.fail.length + ' 个失败' +
                (report.ok.length ? '\n  ✓ ' + report.ok.join('\n  ✓ ') : '') +
                (report.fail.length ? '\n  ✗ 已退回计算值兜底\n  ✗ ' + report.fail.join('\n  ✗ ') : ''));
        }
        const xo = report.ok.length ? '；跨域样式表已抓回 ' + report.ok.length + ' 个' : '';
        const xf = report.fail.length ? '；' + report.fail.length + ' 个仍靠计算值兜底' : '';
        const xa = parts.scriptAnimCount ? '；脚本动画 ' + parts.scriptAnimCount + ' 个已转 CSS' : '';
        showToast(ok
            ? '已下载 ' + label + '（' + doc.length + ' 字符 → ' + filename + '）' + xo + xf + xa
            : '下载失败，内容已存到 window.__lastPickElement', ok);
    }

    function startPicker() {
        if (pickerActive) return;
        pickerActive = true;
        lockedEl = null;
        hoverEl = null;
        freezePage();
        highlightOverlay = createHighlightOverlay();
        pickerBar = createPickerBar();
        document.body.style.cursor = 'crosshair';
        console.log('✅拾取器开启（Cmd+Shift+F）：页面已原地冻结（动画暂停 + DOM 改动暂存）' +
            '；点击=下载，Shift+点击=锁定元素后 ←父级 →子级 ↑同级上一个 ↓同级下一个，Enter 下载，ESC 解锁/退出');
    }

    function stopPicker() {
        pickerActive = false;
        lockedEl = null;
        hoverEl = null;
        document.body.style.cursor = '';
        if (highlightOverlay) {
            highlightOverlay.remove();
            highlightOverlay = null;
        }
        if (pickerBar) {
            pickerBar.remove();
            pickerBar = null;
            barInfo = null;
        }
        unfreezePage();
    }

    document.addEventListener('keydown', function(e) {
        if (e.metaKey && e.shiftKey && e.code === 'KeyF' && !e.repeat && !pickerActive) {
            e.preventDefault();
            e.stopPropagation();
            startPicker();
            return;
        }
        if (!pickerActive) return;

        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            if (lockedEl) {                       // 先解锁，再按一次才退出
                lockedEl = null;
                if (hoverEl) paintHighlight(hoverEl, false);
                updatePickerBar();
                console.log('🔓 已解除锁定，再按 ESC 退出');
            } else {
                stopPicker();
                console.log('⏹️拾取器已退出');
            }
            return;
        }

        const NAV = { ArrowLeft: 'parent', ArrowRight: 'child', ArrowUp: 'prev', ArrowDown: 'next' };
        if (NAV[e.key]) {
            e.preventDefault();
            e.stopPropagation();
            navigate(NAV[e.key]);
            return;
        }

        if (e.key === 'Enter' || e.code === 'NumpadEnter') {
            e.preventDefault();
            e.stopPropagation();
            downloadCurrent();
        }
    }, true);

    document.addEventListener('mousemove', function(e) {
        if (!pickerActive) return;
        if (e.target && e.target.closest && e.target.closest('[data-ce-ui]')) return;
        const target = document.elementFromPoint(e.clientX, e.clientY);
        if (!target) return;
        hoverEl = target;
        if (lockedEl) return;                     // 锁定后高亮不再跟着鼠标跑
        paintHighlight(target, false);
        updatePickerBar();
    });

    document.addEventListener('click', function(e) {
        if (!pickerActive) return;
        if (e.target && e.target.closest && e.target.closest('[data-ce-ui]')) return;   // 操作条自身的点击
        e.preventDefault();
        e.stopPropagation();
        const target = document.elementFromPoint(e.clientX, e.clientY);
        if (!target) {
            stopPicker();
            return;
        }
        hoverEl = target;

        // Shift+点击：只锁定元素（进入层级导航），不下载
        if (e.shiftKey) {
            setLocked(target);
            return;
        }

        // 普通点击：直接下载（已锁定时下载锁定元素）
        downloadCurrent();
    }, true);

})();
