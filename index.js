/*
 * 剧情手账 Story Journal — SillyTavern UI Extension
 * v0.1.0 foundation build
 * Storage: chatMetadata.extensions['story-journal'] (saved with the current chat)
 * No server plugin, external service, database, or browser storage.
 */
(() => {
    'use strict';

    const ID = 'story-journal';
    const LABEL = '剧情手账';
    const VERSION = '0.1.0';
    const DEFAULTS = {
        schemaVersion: 1,
        floors: {},       // message index -> { hash, summary, date, datePrecision, importance, protected, versions[] }
        events: [],       // independent cross-floor event records
        anniversaries: [],
        settings: {
            injectEnabled: true,
            injectPosition: 'in-chat',
            injectDepth: 2,
            injectRole: 0,
            tokenBudgetChars: 5000,
            recentFloorCount: 8,
            summaryPrompt: '你是剧情档案编辑。只根据提供的这一条聊天楼层原文提取已经发生的事实。不得使用原文之外的信息，不得把愿望、计划、猜测写成事实，不得擅自解读人物情感。保留事件经过、人物行动、地点、结果、重要对白和关系变化。时间不明确就返回 unknown，不要推算。只输出 JSON：{"date":"YYYY-MM-DD 或 YYYY-MM 或 YYYY 或 unknown","datePrecision":"day|month|year|unknown","summary":"简洁但保留有效剧情信息的摘要","events":[{"title":"事件名称","description":"已发生的事实","importance":1到4,"people":["人物"]}]}。'
        },
        updatedAt: new Date().toISOString()
    };

    let panel = null;
    let activeTab = 'timeline';
    let busy = false;
    let selectedFloor = null;
    let lastChatId = null;

    const clone = (v) => JSON.parse(JSON.stringify(v));
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
    const hash = (s) => {
        let h = 2166136261;
        for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
        return (h >>> 0).toString(16);
    };
    const messageHash = (m) => hash(`${m.role}|${m.name}|${m.swipeId ?? ''}|${m.text}`);
    const now = () => new Date().toISOString();

    function ctx() {
        if (!window.SillyTavern?.getContext) throw new Error('未检测到 SillyTavern.getContext()');
        return window.SillyTavern.getContext();
    }

    function currentChatId(c = ctx()) {
        return c.chatId || c.getCurrentChatId?.() || c.characterId || 'unknown-chat';
    }

    function getData(c = ctx()) {
        const meta = c.chatMetadata || (c.chat_metadata ?? {});
        meta.extensions ||= {};
        if (!meta.extensions[ID]) meta.extensions[ID] = clone(DEFAULTS);
        const data = meta.extensions[ID];
        data.floors ||= {};
        data.events ||= [];
        data.anniversaries ||= [];
        data.settings = Object.assign(clone(DEFAULTS.settings), data.settings || {});
        return data;
    }

    async function saveData(c = ctx()) {
        const data = getData(c);
        data.updatedAt = now();
        if (typeof c.saveChat === 'function') await c.saveChat();
        else if (typeof c.saveMetadata === 'function') await c.saveMetadata();
        else throw new Error('当前酒馆没有可用的聊天保存接口，已停止写入以避免假保存。');
    }

    function chatMessages(c = ctx()) {
        const chat = Array.isArray(c.chat) ? c.chat : [];
        return chat.map((m, i) => ({
            id: i,
            name: m.name || (m.is_user ? c.name1 : c.name2) || (m.is_system ? 'System' : '未知'),
            role: m.is_user ? 'user' : (m.is_system ? 'system' : 'assistant'),
            text: String(m.mes ?? m.message ?? ''),
            swipeId: Number.isInteger(m.swipe_id) ? m.swipe_id : null,
            raw: m
        }));
    }

    function validFloorRecord(record, message) {
        return !!record && record.hash === messageHash(message);
    }

    function refreshValidity(c = ctx()) {
        const data = getData(c);
        const messages = chatMessages(c);
        const validIds = new Set(messages.map(m => String(m.id)));
        for (const [id, rec] of Object.entries(data.floors)) {
            const m = messages[Number(id)];
            if (!validIds.has(id) || !m || !validFloorRecord(rec, m)) rec.stale = true;
            else rec.stale = false;
        }
        return { data, messages };
    }

    function notify(message, type = 'info') {
        const t = window.toastr;
        if (t?.[type]) t[type](message, LABEL);
        else console[type === 'error' ? 'error' : 'log'](`[${LABEL}] ${message}`);
    }

    function ensureButton() {
        if (document.getElementById(`${ID}-open`)) return;
        const host = document.querySelector('#extensions_settings') || document.querySelector('#extensions_settings2');
        if (!host) return;
        const btn = document.createElement('div');
        btn.id = `${ID}-open`;
        btn.className = 'menu_button';
        btn.textContent = '📖 剧情手账';
        btn.title = '打开剧情手账';
        btn.addEventListener('click', openPanel);
        host.appendChild(btn);
    }

    function ensurePanel() {
        if (document.getElementById(`${ID}-panel`)) {
            panel = document.getElementById(`${ID}-panel`);
            return panel;
        }
        const el = document.createElement('section');
        el.id = `${ID}-panel`;
        el.className = 'sj-panel sj-hidden';
        el.innerHTML = `
          <div class="sj-window">
            <header class="sj-head"><div><div class="sj-kicker">STORY JOURNAL</div><h2>剧情手账</h2><div class="sj-subtitle" id="sj-chat-name"></div></div><button class="sj-icon" id="sj-close" aria-label="关闭">×</button></header>
            <nav class="sj-tabs"><button data-tab="timeline" class="active">时间线</button><button data-tab="queue">待摘要</button><button data-tab="events">事件</button><button data-tab="settings">设置</button></nav>
            <main id="sj-content" class="sj-content"></main>
            <footer class="sj-foot"><span id="sj-status">历史完整，记忆有限。</span><span>v${VERSION}</span></footer>
          </div>`;
        document.body.appendChild(el);
        panel = el;
        el.querySelector('#sj-close').addEventListener('click', closePanel);
        el.addEventListener('click', e => { if (e.target === el) closePanel(); });
        el.querySelectorAll('[data-tab]').forEach(b => b.addEventListener('click', () => { activeTab = b.dataset.tab; render(); }));
        return el;
    }

    function openPanel() {
        ensurePanel();
        panel.classList.remove('sj-hidden');
        render();
    }
    function closePanel() { panel?.classList.add('sj-hidden'); }

    function setStatus(s) {
        const el = document.getElementById('sj-status');
        if (el) el.textContent = s;
    }

    function groupTimeline(data) {
        const groups = new Map();
        const entries = Object.entries(data.floors)
            .filter(([, r]) => r.summary && !r.stale)
            .sort((a, b) => Number(a[0]) - Number(b[0]));
        for (const [id, r] of entries) {
            const d = r.date && r.date !== 'unknown' ? r.date : '';
            const year = d.length >= 4 ? d.slice(0, 4) : '时间未确定';
            const month = d.length >= 7 ? d.slice(0, 7) : (year === '时间未确定' ? '未标注时间' : '月份未确定');
            if (!groups.has(year)) groups.set(year, new Map());
            const months = groups.get(year);
            if (!months.has(month)) months.set(month, []);
            months.get(month).push({ id: Number(id), ...r });
        }
        return groups;
    }

    function renderTimeline(data, messages) {
        const groups = groupTimeline(data);
        const count = Object.values(data.floors).filter(r => r.summary && !r.stale).length;
        let html = `<div class="sj-toolbar"><div><strong>${count}</strong><span> 条有效楼层记录</span></div><button class="sj-btn sj-primary" id="sj-summarize-missing">处理待摘要楼层</button></div>`;
        if (!count) html += `<div class="sj-empty"><div class="sj-empty-mark">✳</div><h3>这本手账还没有记录</h3><p>先从已经发生的聊天剧情开始整理。摘要只会在你主动操作时生成。</p><button class="sj-btn sj-primary" id="sj-go-queue">查看待摘要楼层</button></div>`;
        for (const [year, months] of [...groups.entries()].reverse()) {
            html += `<section class="sj-year"><h3>${esc(year)}</h3>`;
            for (const [month, rows] of [...months.entries()].reverse()) {
                html += `<div class="sj-month"><h4>${esc(month)}</h4><div class="sj-records">`;
                for (const r of [...rows].reverse()) {
                    const imp = Math.max(1, Math.min(4, Number(r.importance || 1)));
                    html += `<article class="sj-record" data-floor="${r.id}"><div class="sj-record-meta"><span>第 ${r.id + 1} 层</span><span class="sj-level">${'ⅠⅡⅢⅣ'[imp - 1]}${r.protected ? ' · 已保护' : ''}</span></div><div class="sj-record-text">${esc(r.summary)}</div><div class="sj-record-actions"><button data-edit="${r.id}">编辑</button><button data-source="${r.id}">查看原文</button></div></article>`;
                }
                html += `</div></div>`;
            }
            html += `</section>`;
        }
        return html;
    }

    function renderQueue(data, messages) {
        const pending = messages.filter(m => m.text.trim() && (!data.floors[m.id] || !validFloorRecord(data.floors[m.id], m) || data.floors[m.id].stale));
        let html = `<div class="sj-toolbar"><div><strong>${pending.length}</strong><span> 层待生成摘要</span></div><button class="sj-btn sj-primary" id="sj-run-queue" ${pending.length ? '' : 'disabled'}>按顺序批量处理</button></div>`;
        html += `<p class="sj-hint">每层独立保存。已完成的摘要不会重复生成；正文发生变化时，旧摘要会标记失效。</p>`;
        if (!pending.length) html += `<div class="sj-empty"><h3>没有待处理楼层</h3><p>当前聊天的非空楼层均已有有效摘要，或尚无需要处理的内容。</p></div>`;
        else html += `<div class="sj-queue">${pending.map(m => `<div class="sj-queue-row"><span class="sj-queue-id">#${m.id + 1}</span><span class="sj-queue-name">${esc(m.name)}</span><span class="sj-queue-preview">${esc(m.text.slice(0, 110))}</span><button data-one="${m.id}">摘要</button></div>`).join('')}</div>`;
        return html;
    }

    function renderEvents(data) {
        const events = data.events || [];
        let html = `<div class="sj-toolbar"><div><strong>${events.length}</strong><span> 个剧情事件</span></div><button class="sj-btn" id="sj-add-event">手动新增事件</button></div>`;
        html += `<p class="sj-hint">事件可以关联多个楼层。当前版本支持手动维护事件索引；自动跨楼层合并将在后续迭代加入。</p>`;
        if (!events.length) html += `<div class="sj-empty"><h3>还没有独立事件</h3><p>楼层摘要与跨楼层事件分开保存，不会为了建立事件而改写原始楼层摘要。</p></div>`;
        for (const ev of events) html += `<article class="sj-event"><div class="sj-record-meta"><strong>${esc(ev.title)}</strong><span>重要性 ${ev.importance || 2}</span></div><p>${esc(ev.description)}</p><small>来源楼层：${(ev.floorIds || []).map(x => `#${x + 1}`).join('、') || '未关联'}</small><div class="sj-record-actions"><button data-event-edit="${esc(ev.id)}">编辑</button><button data-event-delete="${esc(ev.id)}">删除</button></div></article>`;
        return html;
    }

    function renderSettings(data) {
        const s = data.settings;
        return `<div class="sj-settings">
          <label class="sj-switch"><input type="checkbox" id="sj-inject-enabled" ${s.injectEnabled ? 'checked' : ''}><span>启用剧情记忆注入</span></label>
          <label>注入位置<select id="sj-inject-position"><option value="in-chat" selected>Chat History 聊天深度</option></select></label>
          <label>聊天深度<input type="number" min="0" max="100" id="sj-inject-depth" value="${Number(s.injectDepth || 2)}"></label>
          <label>注入内容字符预算<input type="number" min="500" max="30000" step="500" id="sj-budget" value="${Number(s.tokenBudgetChars || 5000)}"></label>
          <label>近期楼层摘要数量<input type="number" min="1" max="50" id="sj-recent-count" value="${Number(s.recentFloorCount || 8)}"></label>
          <label>楼层摘要提示词<textarea id="sj-prompt" rows="9">${esc(s.summaryPrompt)}</textarea></label>
          <div class="sj-button-row"><button class="sj-btn sj-primary" id="sj-save-settings">保存设置</button><button class="sj-btn" id="sj-export">导出手账 JSON</button><label class="sj-btn sj-file">导入手账 JSON<input type="file" id="sj-import" accept="application/json"></label></div>
          <p class="sj-hint">数据保存在当前聊天的 chatMetadata.extensions 中，并随聊天文件保存/导出；不使用浏览器缓存。它不是独立插件目录文件，当前版本采用酒馆原生聊天持久化。</p>
        </div>`;
    }

    function render() {
        if (!panel || panel.classList.contains('sj-hidden')) return;
        let c;
        try { c = ctx(); } catch (e) { setStatus(e.message); return; }
        const { data, messages } = refreshValidity(c);
        const name = c.chatId || c.name2 || '当前聊天';
        panel.querySelector('#sj-chat-name').textContent = name;
        panel.querySelectorAll('[data-tab]').forEach(b => b.classList.toggle('active', b.dataset.tab === activeTab));
        const content = panel.querySelector('#sj-content');
        if (activeTab === 'timeline') content.innerHTML = renderTimeline(data, messages);
        if (activeTab === 'queue') content.innerHTML = renderQueue(data, messages);
        if (activeTab === 'events') content.innerHTML = renderEvents(data);
        if (activeTab === 'settings') content.innerHTML = renderSettings(data);
        bindContent(content, c);
        updateInjection(c, data).catch(err => console.warn(`[${LABEL}] injection`, err));
    }

    async function callSummary(message, c = ctx()) {
        const data = getData(c);
        if (typeof c.generateRaw !== 'function') throw new Error('当前酒馆未提供 generateRaw；无法在隔离剧情上下文的情况下生成摘要。');
        const prompt = `【本次唯一允许作为摘要依据的原始楼层】\n楼层编号：${message.id + 1}\n发言者：${message.name}\n身份：${message.role}\n原文：\n${message.text}\n\n请只依据以上原文输出 JSON，不要输出 Markdown 代码块。`;
        const raw = await c.generateRaw({ systemPrompt: data.settings.summaryPrompt, prompt });
        const text = typeof raw === 'string' ? raw : (raw?.text || raw?.content || '');
        const parsed = parseJson(text);
        if (!parsed || typeof parsed.summary !== 'string' || !parsed.summary.trim()) throw new Error(`第 ${message.id + 1} 层摘要结果无法解析，请检查提示词或模型输出。`);
        return parsed;
    }

    function parseJson(text) {
        const s = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
        try { return JSON.parse(s); } catch (_) {
            const a = s.indexOf('{'), b = s.lastIndexOf('}');
            if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch (_) {} }
        }
        return null;
    }

    async function summarizeFloor(id) {
        if (busy) return;
        busy = true;
        try {
            const c = ctx();
            const { data, messages } = refreshValidity(c);
            const m = messages.find(x => x.id === Number(id));
            if (!m) throw new Error('找不到对应楼层。');
            const parsed = await callSummary(m, c);
            // Re-read the current message after generation to avoid saving a summary for a changed/rolled message.
            const latest = chatMessages(c).find(x => x.id === m.id);
            if (!latest || messageHash(latest) !== messageHash(m)) throw new Error('摘要生成期间原文发生变化；结果未保存，请重新处理。');
            const previous = data.floors[m.id];
            const rec = {
                hash: messageHash(m), summary: parsed.summary.trim(),
                date: typeof parsed.date === 'string' ? parsed.date : 'unknown',
                datePrecision: parsed.datePrecision || 'unknown',
                importance: Math.max(1, Math.min(4, Number(parsed.importance || parsed.events?.[0]?.importance || previous?.importance || 1))),
                protected: !!previous?.protected,
                stale: false,
                source: { messageId: m.id, swipeId: m.swipeId, role: m.role, name: m.name },
                updatedAt: now(), versions: previous?.versions || []
            };
            if (previous?.summary) rec.versions.push({ summary: previous.summary, savedAt: previous.updatedAt || now(), reason: 'regenerated' });
            data.floors[m.id] = rec;
            for (const ev of (Array.isArray(parsed.events) ? parsed.events : [])) {
                const title = String(ev.title || '').trim();
                if (!title) continue;
                data.events.push({ id: `ev-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, title, description: String(ev.description || ''), importance: Math.max(1, Math.min(4, Number(ev.importance || 2))), people: Array.isArray(ev.people) ? ev.people : [], floorIds: [m.id], protected: false, updatedAt: now() });
            }
            await saveData(c);
            notify(`第 ${m.id + 1} 层摘要已保存。`, 'success');
            render();
        } catch (e) { notify(e.message || String(e), 'error'); }
        finally { busy = false; }
    }

    async function runQueue() {
        if (busy) return;
        const c = ctx();
        const { data, messages } = refreshValidity(c);
        const pending = messages.filter(m => m.text.trim() && (!data.floors[m.id] || !validFloorRecord(data.floors[m.id], m) || data.floors[m.id].stale));
        if (!pending.length) return notify('没有待处理楼层。');
        if (!confirm(`将按顺序处理 ${pending.length} 层。每层单独调用一次当前 API；中断后已保存的楼层不会重复处理。继续吗？`)) return;
        busy = true;
        try {
            for (let i = 0; i < pending.length; i++) {
                setStatus(`正在处理 ${i + 1}/${pending.length}：第 ${pending[i].id + 1} 层`);
                busy = false;
                await summarizeFloor(pending[i].id);
                busy = true;
            }
            notify('待摘要队列处理完成。', 'success');
        } finally { busy = false; setStatus('历史完整，记忆有限。'); render(); }
    }

    function editFloor(id) {
        const data = getData();
        const rec = data.floors[id];
        if (!rec) return;
        const text = prompt(`编辑第 ${Number(id) + 1} 层摘要：`, rec.summary);
        if (text === null) return;
        rec.versions ||= [];
        rec.versions.push({ summary: rec.summary, savedAt: rec.updatedAt || now(), reason: 'manual-edit' });
        rec.summary = text.trim();
        rec.manuallyEdited = true;
        rec.protected = true;
        rec.updatedAt = now();
        saveData().then(render).catch(e => notify(e.message, 'error'));
    }

    function viewSource(id) {
        const c = ctx();
        const m = chatMessages(c).find(x => x.id === Number(id));
        if (!m) return notify('原始楼层不存在。', 'warning');
        const text = `第 ${m.id + 1} 层 · ${m.name}\n\n${m.text}`;
        if (window.Popup?.show?.text) window.Popup.show.text(text, `原始聊天 · #${m.id + 1}`);
        else alert(text.slice(0, 12000));
    }

    async function updateInjection(c = ctx(), data = getData(c)) {
        if (typeof c.setExtensionPrompt !== 'function') return;
        const key = `${ID}-memory`;
        if (!data.settings.injectEnabled) {
            await c.setExtensionPrompt(key, '', -1, 0, false, 0);
            return;
        }
        const messages = chatMessages(c);
        const valid = Object.entries(data.floors)
            .filter(([id, r]) => r.summary && !r.stale && messages[Number(id)] && validFloorRecord(r, messages[Number(id)]))
            .map(([id, r]) => ({ id: Number(id), ...r }))
            .sort((a, b) => b.id - a.id);
        const recentN = Math.max(1, Number(data.settings.recentFloorCount || 8));
        const recent = valid.slice(0, recentN);
        const important = valid.filter(r => r.importance >= 3 || r.protected).filter(r => !recent.some(x => x.id === r.id));
        let body = `【剧情手账记忆｜历史资料，不代表人物此刻主动想起】\n以下内容仅为已发生历史。过去的关系、情绪和状态不自动等于当前状态；没有明确记载的细节不得补全。\n\n`;
        for (const r of [...recent, ...important]) {
            body += `［${r.date || '时间未确定'}｜第 ${r.id + 1} 层｜重要性 ${r.importance || 1}${r.protected ? '｜手动保护' : ''}］\n${r.summary}\n\n`;
        }
        const budget = Math.max(500, Number(data.settings.tokenBudgetChars || 5000));
        body = body.slice(0, budget);
        const depth = Math.max(0, Number(data.settings.injectDepth || 2));
        await c.setExtensionPrompt(key, body, 1, depth, false, Number(data.settings.injectRole || 0));
    }

    function bindContent(root, c) {
        root.querySelector('#sj-summarize-missing')?.addEventListener('click', () => { activeTab = 'queue'; render(); });
        root.querySelector('#sj-go-queue')?.addEventListener('click', () => { activeTab = 'queue'; render(); });
        root.querySelector('#sj-run-queue')?.addEventListener('click', runQueue);
        root.querySelectorAll('[data-one]').forEach(b => b.addEventListener('click', () => summarizeFloor(Number(b.dataset.one))));
        root.querySelectorAll('[data-edit]').forEach(b => b.addEventListener('click', () => editFloor(Number(b.dataset.edit))));
        root.querySelectorAll('[data-source]').forEach(b => b.addEventListener('click', () => viewSource(Number(b.dataset.source))));
        root.querySelector('#sj-save-settings')?.addEventListener('click', async () => {
            const d = getData(c);
            d.settings.injectEnabled = root.querySelector('#sj-inject-enabled').checked;
            d.settings.injectPosition = root.querySelector('#sj-inject-position').value;
            d.settings.injectDepth = Number(root.querySelector('#sj-inject-depth').value || 2);
            d.settings.tokenBudgetChars = Number(root.querySelector('#sj-budget').value || 5000);
            d.settings.recentFloorCount = Number(root.querySelector('#sj-recent-count').value || 8);
            d.settings.summaryPrompt = root.querySelector('#sj-prompt').value;
            await saveData(c); await updateInjection(c, d); notify('设置已保存。', 'success');
        });
        root.querySelector('#sj-export')?.addEventListener('click', () => exportData(c));
        root.querySelector('#sj-import')?.addEventListener('change', e => importData(e.target.files?.[0], c));
        root.querySelector('#sj-add-event')?.addEventListener('click', () => addEvent(c));
        root.querySelectorAll('[data-event-delete]').forEach(b => b.addEventListener('click', () => deleteEvent(b.dataset.eventDelete, c)));
        root.querySelectorAll('[data-event-edit]').forEach(b => b.addEventListener('click', () => editEvent(b.dataset.eventEdit, c)));
    }

    function addEvent(c) {
        const title = prompt('事件名称'); if (!title?.trim()) return;
        const description = prompt('事件经过（只写已发生事实）') || '';
        const floorText = prompt('关联楼层编号，多个用英文逗号分隔；例如 12,18,23（可留空）') || '';
        const floorIds = floorText.split(',').map(x => Number(x.trim()) - 1).filter(Number.isInteger).filter(x => x >= 0);
        const data = getData(c);
        data.events.push({ id: `manual-${Date.now()}`, title: title.trim(), description, importance: 2, people: [], floorIds, protected: false, manuallyEdited: true, updatedAt: now() });
        saveData(c).then(render);
    }
    function editEvent(id, c) {
        const data = getData(c), ev = data.events.find(x => x.id === id); if (!ev) return;
        const title = prompt('事件名称', ev.title); if (title === null) return;
        const description = prompt('事件经过', ev.description); if (description === null) return;
        ev.title = title.trim(); ev.description = description; ev.manuallyEdited = true; ev.protected = true; ev.updatedAt = now();
        saveData(c).then(render);
    }
    function deleteEvent(id, c) {
        if (!confirm('删除这条事件索引？不会删除来源楼层摘要。')) return;
        const d = getData(c); d.events = d.events.filter(x => x.id !== id); saveData(c).then(render);
    }

    function exportData(c) {
        const d = getData(c);
        const payload = { format: 'story-journal', version: VERSION, exportedAt: now(), sourceChatId: currentChatId(c), data: clone(d) };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a'); a.href = url; a.download = `story-journal-${new Date().toISOString().slice(0,10)}.json`; a.click();
        URL.revokeObjectURL(url);
    }
    async function importData(file, c) {
        if (!file) return;
        try {
            const payload = JSON.parse(await file.text());
            if (payload.format !== 'story-journal' || !payload.data?.floors) throw new Error('文件格式不正确。');
            const current = getData(c);
            const conflicts = Object.keys(payload.data.floors).filter(k => current.floors[k]);
            if (!confirm(`检测到 ${Object.keys(payload.data.floors).length} 条导入楼层，其中 ${conflicts.length} 条与当前档案编号冲突。导入将保留现有内容，冲突项跳过。继续？`)) return;
            for (const [id, rec] of Object.entries(payload.data.floors)) if (!current.floors[id]) current.floors[id] = rec;
            const eventIds = new Set(current.events.map(x => x.id));
            current.events.push(...payload.data.events.filter(x => !eventIds.has(x.id)));
            current.anniversaries.push(...(payload.data.anniversaries || []));
            await saveData(c); notify('导入完成；冲突项已保留当前版本。', 'success'); render();
        } catch (e) { notify(`导入失败：${e.message}`, 'error'); }
    }

    function onChatChanged() {
        const c = ctx();
        const id = currentChatId(c);
        if (id !== lastChatId) {
            lastChatId = id;
            if (panel && !panel.classList.contains('sj-hidden')) render();
            updateInjection(c, getData(c)).catch(e => console.warn(`[${LABEL}]`, e));
        }
    }

    function init() {
        ensureButton();
        const c = ctx();
        lastChatId = currentChatId(c);
        getData(c);
        updateInjection(c).catch(e => console.warn(`[${LABEL}] injection`, e));
        const events = c.eventTypes || {};
        const refreshEvents = ['CHAT_CHANGED', 'MESSAGE_EDITED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'MESSAGE_RECEIVED', 'GENERATION_ENDED'];
        for (const key of refreshEvents) if (events[key]) c.eventSource?.on(events[key], () => {
            if (key === 'CHAT_CHANGED') onChatChanged();
            else {
                const current = ctx(); refreshValidity(current);
                updateInjection(current).catch(e => console.warn(`[${LABEL}] injection`, e));
                if (panel && !panel.classList.contains('sj-hidden')) render();
            }
        });
        const observer = new MutationObserver(() => ensureButton());
        observer.observe(document.body, { childList: true, subtree: true });
        console.info(`[${LABEL}] v${VERSION} loaded`);
    }

    if (window.SillyTavern?.getContext) {
        const c = ctx();
        if (c.eventSource && c.eventTypes?.APP_READY) c.eventSource.on(c.eventTypes.APP_READY, init);
        else if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
        else init();
    } else {
        const timer = setInterval(() => {
            if (window.SillyTavern?.getContext) { clearInterval(timer); init(); }
        }, 500);
        setTimeout(() => clearInterval(timer), 30000);
    }
})();
