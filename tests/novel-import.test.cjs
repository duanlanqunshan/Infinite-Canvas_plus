const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const first = 'FIRST_ONLY 林舟关上木门。'.repeat(40);
const second = 'SECOND_ONLY 林舟听见远处的钟声。'.repeat(40);
const novel = `第一章 木门\n${first}\n\n第二章 钟声\n${second}`;

function reply(status, data) {
    return { status, ok: status >= 200 && status < 300, json: async () => data };
}

function storyboard(count) {
    return {
        characters: [{ name: '林舟', description: '灰色外套' }],
        scenes: [{ name: '山屋', description: '黄昏' }],
        shots: Array.from({ length: count }, (_, i) => ({
            id: `shot_${i + 1}`, title: `镜头 ${i + 1}`,
            prompt_zh: '一人走在傍晚的山路上', prompt_en: 'A person on a mountain path at dusk',
            shot_size: 'MS', camera: 'Static',
        })),
    };
}

function fixture(page, fetch, { save = () => true, confirm = () => true, language = 'zh', existing = [], existingLinks = [], beforeScripts = () => {}, initialTestSelection = true } = {}) {
    const html = readFileSync(path.join(root, `static/${page}.html`), 'utf8');
    const elements = new Map();
    function element(id) {
        assert.ok(html.includes(`id="${id}"`), `${page} contains #${id}`);
        if (!elements.has(id)) {
            const classes = new Set();
            elements.set(id, { value: '', disabled: false, files: [], style: {}, onclick: null,
                click() { if (!this.disabled) return this.onclick?.({ currentTarget: this, target: this }); },
                classList: {
                    add: key => classes.add(key), remove: key => classes.delete(key),
                    contains: key => classes.has(key),
                    toggle: (key, on) => on ? classes.add(key) : classes.delete(key),
                }});
        }
        return elements.get(id);
    }
    const nodes = structuredClone(existing);
    const connections = structuredClone(existingLinks);
    const downloads = [];
    const errors = [];
    let nextUid = 0;
    let saves = 0;
    const surface = { querySelectorAll() {
        return nodes.map(node => {
            const {w, h} = simulatedCardRect(node, page);
            return {dataset:{id:node.id}, offsetWidth:w, offsetHeight:h};
        });
    } };
    const context = vm.createContext({
        fetch, document: { getElementById: element, createElement: () => ({ click() {} }), addEventListener() {} }, setTimeout, clearTimeout,
        Blob, URL: { createObjectURL(blob) { downloads.push(blob); return 'blob:sandbox'; } },
        localStorage: { getItem: () => language },
        console: { error(...args) { errors.push(args.map(value => typeof value === 'string' ? value : (value?.stack || String(value))).join(' ')); } }, alert() {}, confirm,
        canvas: { id: 'sandbox-canvas', connections }, canvasId: 'sandbox-canvas', nodes, connections,
        defaultPoint: () => ({ x: 0, y: 0 }), viewportCenter: () => ({ x: 500, y: 200 }),
        canvasNodeBounds: node => simulatedCardRect(node, page),
        nodeRect: node => {
            const {x, y, w, h} = simulatedCardRect(node, page);
            return {x, y, width:w, height:h};
        },
        SMART_LOG_PREVIEW_NODE_ID: '__smart_log_preview__',
        nodesEl: surface, world: surface, CSS: { escape: value => value },
        centerViewportOnWorldPoint(point) { context.viewport.lastCenteredOn = point; },
        viewport: {scale: 1},
        uid: key => `${key}-${++nextUid}`, escapeHtml: text => text, safeParseLLMJson: JSON.parse,
        resolveChatProviderId: () => 'test', resolveChatModel: () => 'test-model',
        chatProviderOptions: () => '', chatModelOptions: () => '',
        imageProviders: () => [], providerImageModels: () => [], imageApiProviders: () => [], allImageModels: () => [],
        render() {}, scheduleSave() { saves++; }, saveCanvas() { return Promise.resolve(save(++saves)); },
        saveTimer: 0, localCanvasDirty: false, canvasSyncInFlight: false, setStatus() {}, refreshIcons() {},
    });
    context.window = context;
    beforeScripts(context, nodes);
    const scriptTags = [...html.matchAll(/<script src="\/static\/js\/([^"?]+)(?:\?[^"\n]*)?"/g)].map(match => match[1]);
    for (const name of scriptTags) {
        if (name === 'i18n.js') {
            for (const lang of ['i18n-core.js', 'i18n/common.js']) {
                vm.runInContext(readFileSync(path.join(root, 'static/js', lang), 'utf8'), context, { filename: lang });
            }
        }
        if (name === 'novel-import.js') {
            vm.runInContext(readFileSync(path.join(root, 'static/js', name), 'utf8'), context, { filename: name });
        }
        if (name === `${page}.js`) {
            const source = readFileSync(path.join(root, 'static/js', name), 'utf8');
            const begin = source.indexOf('const novelImportController =');
            const end = source.indexOf('window.exportNovelScript = exportNovelScript;', begin);
            assert.ok(begin >= 0 && end > begin, `${page} has a novel import entry point`);
            vm.runInContext(source.slice(begin, end), context, { filename: name });
        }
    }
    context.openNovelImportModal();
    element('novelTextArea').value = novel;
    if (initialTestSelection) {
        element('novelLlmProviderSelect').value = 'test';
        element('novelLlmModelSelect').value = 'test-model';
    }
    element('novelShotCountMode').value = 'custom';
    element('novelShotCount').value = '6';
    element('novelImageEngine').value = 'generator';
    return { element, context, downloads, nodes, connections, errors, get saves() { return saves; },
        shots: () => nodes.filter(node => node.type === (page === 'canvas' ? 'group' : 'smart-image')) };
}

const testChatProviders = [
    {id:'modelscope', models:['qwen-default', 'qwen-code', 'glm-selected']},
    {id:'nvidia', models:['glm-default', 'glm-selected']},
];

function llmSelectionFixture(page, storage, providers = testChatProviders, {actualCanvasOptions = false} = {}) {
    const available = providers.filter(provider => provider.enabled !== false);
    const defaultOption = (options, selected) => options.includes(selected) ? selected : options[0] || '';
    const optionsHTML = (options, selected) => options.map(value => `<option value="${value}"${value === selected ? ' selected' : ''}>${value}</option>`).join('');
    let requestCount = 0;
    const ui = fixture(page, () => { requestCount++; assert.fail('choosing a model must not call any API'); }, {initialTestSelection:false, beforeScripts(context) {
        for (const id of ['novelLlmProviderSelect', 'novelLlmModelSelect']) {
            let options = [];
            let value = '';
            Object.defineProperties(context.document.getElementById(id), {
                options: {get: () => options},
                value: {get: () => value, set: choice => { value = options.some(option => option.value === choice) ? choice : ''; }},
                innerHTML: {set: markup => {
                    options = [...markup.matchAll(/<option value="([^"]*)"([^>]*)>/g)].map(([, value, attrs]) => ({value, disabled:/\bdisabled\b/.test(attrs), selected:/\bselected\b/.test(attrs)}));
                    value = (options.find(option => option.selected) ?? options.find(option => !option.disabled))?.value ?? '';
                }},
            });
        }
        const providerIds = available.map(provider => provider.id);
        const modelsFor = id => available.find(provider => provider.id === id)?.models ?? [];
        Object.assign(context, {
            localStorage:{getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value)},
            resolveChatProviderId:selected => defaultOption(providerIds, selected),
            chatProviderOptions:selected => optionsHTML(providerIds, selected),
            resolveChatModel:(selected, id) => defaultOption(modelsFor(id), selected),
            chatModelOptions:(selected, id) => optionsHTML(modelsFor(id), selected),
        });
        if (actualCanvasOptions) {
            assert.equal(page, 'canvas');
            Object.assign(context, {
                apiProviders:providers.map(({models, ...provider}) => ({...provider, chat_models:models})),
                defaultApiProviders: () => [{id:'comfly', name:'Comfly'}],
                allChatModels:() => [], chatModels:[], uniqueModels:items => [...new Set(items)], tr:key => key,
            });
            const source = readFileSync(path.join(root, 'static/js/canvas.js'), 'utf8');
            for (const [first, next] of [['chatApiProviders', 'resolveImageProviderId'], ['resolveChatModel', 'showErrorModal'], ['chatModelOptions', 'formatCanvasTime']]) {
                const start = source.indexOf(`function ${first}(`);
                const end = source.indexOf(`function ${next}(`, start);
                assert.ok(start >= 0 && end > start);
                vm.runInContext(source.slice(start, end), context);
            }
        }
    }});
    const provider = ui.element('novelLlmProviderSelect');
    const model = ui.element('novelLlmModelSelect');
    return {
        selected: () => [provider.value, model.value],
        chooseProvider: value => { provider.value = value; provider.onchange(); },
        chooseModel: value => { model.value = value; model.onchange?.(); },
        reopen: () => { ui.context.closeNovelImportModal(); ui.context.openNovelImportModal(); },
        start: () => ui.element('novelStartBtn').click(),
        ordinaryProviderOptions: () => ui.context.chatProviderOptions(),
        requestCount: () => requestCount,
    };
}

test('novel LLM selection is remembered before splitting and shared across page loads and canvas types', () => {
    const storage = new Map();
    const smart = llmSelectionFixture('smart-canvas', storage);
    assert.deepEqual(smart.selected(), ['modelscope', 'qwen-default']);
    smart.chooseModel('qwen-code');
    smart.reopen();
    assert.deepEqual(smart.selected(), ['modelscope', 'qwen-code']);

    smart.chooseProvider('nvidia');
    assert.deepEqual(llmSelectionFixture('smart-canvas', storage).selected(), ['nvidia', 'glm-default']);
    smart.chooseModel('glm-selected');
    const canvas = llmSelectionFixture('canvas', storage);
    assert.deepEqual(canvas.selected(), ['nvidia', 'glm-selected']);
    assert.deepEqual([...storage.values()].map(value => JSON.parse(value)), [{provider:'nvidia', model:'glm-selected'}]);

    canvas.chooseModel('glm-default');
    smart.reopen();
    assert.deepEqual(smart.selected(), ['nvidia', 'glm-default']);
});

test('novel LLM selection falls back only where its remembered option is no longer available', () => {
    const storage = new Map();
    const canvas = llmSelectionFixture('canvas', storage);
    canvas.chooseProvider('nvidia');
    canvas.chooseModel('glm-selected');
    const [modelscope, nvidia] = testChatProviders;
    assert.deepEqual(llmSelectionFixture('smart-canvas', storage, [modelscope, {...nvidia, models:['glm-default']}]).selected(), ['nvidia', 'glm-default']);
    assert.deepEqual(llmSelectionFixture('smart-canvas', storage, [modelscope, {...nvidia, enabled:false}]).selected(), ['modelscope', 'qwen-default']);
    assert.deepEqual(llmSelectionFixture('canvas', storage).selected(), ['nvidia', 'glm-selected'], 'opening with a temporary fallback does not erase the user choice');
});

test('disabled last Comfly provider is not restored through the ordinary canvas fallback', async () => {
    const storage = new Map();
    const comfly = {id:'comfly', models:['comfly-default', 'comfly-remembered'], enabled:true};
    const useActual = {actualCanvasOptions:true};
    llmSelectionFixture('canvas', storage, [comfly], useActual).chooseModel('comfly-remembered');

    const disabled = llmSelectionFixture('canvas', storage, [{...comfly, enabled:false}], useActual);
    assert.deepEqual(disabled.selected(), ['', ''], 'no enabled provider means no selectable model');
    assert.match(disabled.ordinaryProviderOptions(), /value="comfly"/, 'legacy nodes still use their original fallback');
    await disabled.start();
    assert.equal(disabled.requestCount(), 0);
    assert.deepEqual(llmSelectionFixture('canvas', storage, [comfly], useActual).selected(), ['comfly', 'comfly-remembered']);
});

function simulatedCardRect(node, page) {
    if (page === 'canvas') {
        const size = {
            image: [260, 336], prompt: [310, 280], group: [1280, 380],
            generator: [380, 420], msgen: [380, 420], comfy: [420, 460], output: [460, 280],
        }[node.type] || [node.w || 300, node.h || 220];
        return { x: node.x || 0, y: node.y || 0, w: node.w || size[0], h: node.h || size[1] };
    }
    const size = node.type === 'smart-image' ? [360, 340] : [node.w || 316, node.h || 240];
    return { x: node.x || 0, y: node.y || 0, w: node.w || size[0], h: node.h || size[1] };
}

function assertFreshRunAvoidsExisting(fresh, occupied, page, gap = 48) {
    const bounds = nodes => {
        const rects = nodes.map(node => simulatedCardRect(node, page));
        return {
            x: Math.min(...rects.map(rect => rect.x)),
            y: Math.min(...rects.map(rect => rect.y)),
            right: Math.max(...rects.map(rect => rect.x + rect.w)),
            bottom: Math.max(...rects.map(rect => rect.y + rect.h)),
        };
    };
    const region = bounds(fresh);
    for (const node of occupied) {
        const rect = simulatedCardRect(node, page);
        const separated = region.right + gap <= rect.x || rect.x + rect.w + gap <= region.x
            || region.bottom + gap <= rect.y || rect.y + rect.h + gap <= region.y;
        assert.ok(separated, `${page}: import footprint ${JSON.stringify(region)} overlaps existing ${JSON.stringify({id:node.id,title:node.title,...rect})}`);
    }
}

function rangeOf(payload) {
    const numbered = payload.message.match(/镜头编号：([0-9]+(?:、[0-9]+)*)。/);
    assert.ok(numbered, 'the request lists its exact shot numbers');
    const numbers = numbered[1].split('、').map(Number);
    return { from: numbers[0], to: numbers.at(-1), count: numbers.length };
}

for (const page of ['canvas', 'smart-canvas']) {
    test(`${page}: 524 after chapter one pauses, resumes smaller, and keeps its first cards`, async () => {
        let firstRequests = 0;
        let secondRequests = 0;
        const reattempts = [];
        const ui = fixture(page, async (url, options) => {
            if (url === '/api/novel-import/limits') return reply(200, { max_message_chars: 20000 });
            assert.equal(url, '/api/canvas-llm');
            const payload = JSON.parse(options.body);
            if (payload.message.includes('FIRST_ONLY') && payload.message.includes('SECOND_ONLY')) {
                // Old workflow asks the model to rewrite the whole novel into chapters.
                return reply(200, { text: JSON.stringify({ story_title: '测试故事', chapters: [
                    { title: '木门', text_content: first }, { title: '钟声', text_content: second },
                ] }) });
            }
            if (payload.message.includes('FIRST_ONLY')) {
                firstRequests++;
                return reply(200, { text: JSON.stringify(storyboard(3)) });
            }
            assert.match(payload.message, /SECOND_ONLY/);
            if (++secondRequests === 1) return reply(524, { detail: { code: 'upstream_gateway_timeout' } });
            const { count } = rangeOf(payload);
            reattempts.push(count);
            return reply(200, { text: JSON.stringify(storyboard(count)) });
        });
        await ui.element('novelStartBtn').onclick();
        const firstIds = ui.shots().map(shot => shot.id);
        assert.equal(firstIds.length, 3);
        assert.equal(ui.connections.length, page === 'canvas' ? 6 : 3);
        assert.match(ui.element('novelProgressText').textContent, /第\s*2\s*章.*524/);
        assert.match(ui.element('novelStartBtn').textContent || '', /重试第\s*2\s*章/);
        assert.match(ui.context.lastImportedMarkdown, /木门/);
        ui.context.downloadMarkdownFile();
        assert.match(await ui.downloads[0].text(), /未完成：已生成 1\/2 章/);
        assert.ok(ui.saves > 0);
        await ui.element('novelStartBtn').onclick();
        assert.equal(firstRequests, 1);
        assert.equal(ui.shots().length, 6);
        assert.equal(ui.connections.length, page === 'canvas' ? 12 : 6);
        assert.ok(ui.connections.every(link => [link.from, link.to].every(id => ui.nodes.some(node => node.id === id))));
        assert.deepEqual(ui.shots().slice(0, 3).map(shot => shot.id), firstIds);
        assert.equal(reattempts.reduce((sum, count) => sum + count, 0), 3);
        assert.ok(reattempts.every(count => count < 3));
        ui.context.exportNovelScript();
        assert.match(await ui.downloads[1].text(), /第 1 章: 第一章 木门/);
    });

    test(`${page}: five consecutive imports avoid previous runs and preserve existing nodes`, async () => {
        let requests = 0;
        const existing = page === 'canvas'
            ? [{id:'old-group', type:'group', x:-1300, y:-650, w:5100, h:1900, items:['old-source', 'old-dest']},
                {id:'old-source', type:'image', x:-1250, y:-550}, {id:'old-dest', type:'prompt', x:-1240, y:80}]
            : [{id:'old-source', type:'smart-prompt', x:-680, y:-450, w:600, h:400},
                {id:'old-dest', type:'smart-image', x:170, y:110, w:620, h:660}];
        const existingLinks = [{id:'old-link', from:'old-source', to:'old-dest'}];
        const ui = fixture(page, async (url, options) => {
            if (!options) return reply(200, { max_message_chars: 20000 });
            assert.equal(url, '/api/canvas-llm');
            requests++;
            const payload = JSON.parse(options.body);
            assert.notEqual(payload.message.includes('FIRST_ONLY'), payload.message.includes('SECOND_ONLY'));
            return reply(200, { text: JSON.stringify(storyboard(rangeOf(payload).count)) });
        }, { existing, existingLinks });
        for (let run = 1; run <= 5; run++) {
            const oldNodes = JSON.stringify(ui.nodes);
            const oldLinks = JSON.stringify(ui.connections);
            const nodeCount = ui.nodes.length;
            const linkCount = ui.connections.length;
            ui.context.openNovelImportModal();
            ui.element('novelTextArea').value = novel;
            ui.element('novelLlmProviderSelect').value = 'test';
            ui.element('novelLlmModelSelect').value = 'test-model';
            ui.element('novelShotCountMode').value = 'custom';
            ui.element('novelShotCount').value = '6';
            ui.element('novelImageEngine').value = 'comfy';
            await ui.element('novelStartBtn').click();
            assert.match(ui.element('novelProgressText').textContent, /分镜完成/, ui.errors.join('\n'));
            const fresh = ui.nodes.slice(nodeCount);
            const shots = fresh.filter(node => /章\d+-镜\d+:/.test(node.title || ''));
            assert.equal(shots.length, 6);
            assert.equal(fresh.length, 6 * (page === 'canvas' ? 4 : 2) + 3, 'includes chapter notes and summary');
            assertFreshRunAvoidsExisting(fresh, JSON.parse(oldNodes), page);
            assert.equal(JSON.stringify(ui.nodes.slice(0, nodeCount)), oldNodes);
            assert.equal(JSON.stringify(ui.connections.slice(0, linkCount)), oldLinks);
        }
        assert.equal(requests, 10);
        assert.equal(ui.saves, 10);
        assert.ok(ui.context.viewport.lastCenteredOn, 'new cards are brought into view');
    });

    test(`${page}: placement sees cards added while the novel request was pending`, async () => {
        let releaseModel;
        let modelStarted;
        const waiting = new Promise(resolve => { modelStarted = resolve; });
        const ui = fixture(page, async (url, options) => {
            if (!options) return reply(200, { max_message_chars: 20000 });
            modelStarted();
            return new Promise(resolve => { releaseModel = resolve; });
        });
        ui.element('novelTextArea').value = '三镜短篇：推开门，点亮灯，发现书。';
        ui.element('novelShotCount').value = '3';
        const importing = ui.element('novelStartBtn').click();
        await waiting;
        const late = {id:'late-card', type:page === 'canvas' ? 'image' : 'smart-image', x:-500, y:-250, w:1250, h:900};
        ui.nodes.push(late);
        releaseModel(reply(200, { text: JSON.stringify(storyboard(3)) }));
        await importing;
        assert.match(ui.element('novelProgressText').textContent, /分镜完成/);
        assertFreshRunAvoidsExisting(ui.nodes.slice(1), [late], page);
        assert.deepEqual(ui.nodes[0], late);
    });

    test(`${page}: distant cards do not change an already free placement`, async () => {
        const type = page === 'canvas' ? 'image' : 'smart-image';
        const existing = [{id:'far-down', type, x:0, y:100000, w:600, h:400},
            {id:'far-right', type, x:100000, y:0, w:600, h:400}];
        const ui = fixture(page, async (_url, options) => options
            ? reply(200, {text: JSON.stringify(storyboard(3))}) : reply(200, {max_message_chars:20000}), {existing});
        ui.element('novelTextArea').value = '推门，读信，出发。';
        ui.element('novelShotCount').value = '3';
        await ui.element('novelStartBtn').click();
        assert.match(ui.element('novelProgressText').textContent, /分镜完成/);
        assert.equal(ui.shots().find(node => /^【1】/.test(node.title || '')).y, 0);
        assert.equal(ui.context.viewport.lastCenteredOn, undefined);
    });

    test(`${page}: the later chapter avoids a card added after chapter one was saved`, async () => {
        let releaseModel;
        let modelStarted;
        const waiting = new Promise(resolve => { modelStarted = resolve; });
        const ui = fixture(page, async (url, options) => {
            if (!options) return reply(200, {max_message_chars:20000});
            const payload = JSON.parse(options.body);
            if (payload.message.includes('FIRST_ONLY')) return reply(200, {text: JSON.stringify(storyboard(3))});
            modelStarted();
            return new Promise(resolve => { releaseModel = resolve; });
        });
        const importing = ui.element('novelStartBtn').click();
        await waiting;
        assert.equal(ui.saves, 1);
        const firstY = ui.shots()[0].y;
        const late = {id:'late-for-chapter-two', type:page === 'canvas' ? 'image' : 'smart-image', x:0, y:firstY + 500, w:2400, h:850};
        ui.nodes.push(late);
        const oldNodes = JSON.stringify(ui.nodes);
        const oldLinks = JSON.stringify(ui.connections);
        const nodeCount = ui.nodes.length;
        const linkCount = ui.connections.length;
        releaseModel(reply(200, {text: JSON.stringify(storyboard(3))}));
        await importing;
        assert.match(ui.element('novelProgressText').textContent, /分镜完成/);
        for (const node of ui.nodes.slice(nodeCount)) assertFreshRunAvoidsExisting([node], [late], page);
        assert.equal(JSON.stringify(ui.nodes.slice(0, nodeCount)), oldNodes);
        assert.equal(JSON.stringify(ui.connections.slice(0, linkCount)), oldLinks);
    });
}

function loadSmartCanvasSave(context, { composer = false, placement = false } = {}) {
    const source = readFileSync(path.join(root, 'static/js/smart-canvas.js'), 'utf8');
    const sections = [['function canvasForStorage(){', 'function apiErrorMessage('],
        ['async function saveCanvas(', 'function imageMetaFromNode(']];
    if (composer) sections.push(['function savePromptDraftForCurrent(){', 'function setPromptDraftForNode(']);
    if (placement) sections.push(['function scheduleSave(){', 'async function saveCanvas('],
        ['function centerViewportOnWorldPoint(', 'function fitAllNodesViewport(']);
    for (const [begin, end] of sections) {
        const start = source.indexOf(begin);
        const stop = source.indexOf(end, start);
        assert.ok(start >= 0 && stop > start, `smart canvas contains ${begin}`);
        vm.runInContext(source.slice(start, stop), context);
    }
}

test('smart canvas save serializes clean copies without changing legacy cards', async () => {
    const nodes = [{id:'old-prompt', type:'smart-prompt', x:10, y:20},
        {id:'old-image', type:'smart-image', x:40, y:50, images:[{url:'example.png', temporary:true}], runSettings:{engine:'comfy', transient:true}}];
    const saved = [];
    const context = vm.createContext({
        nodes, canvas:{title:'Snapshot QA', updated_at:1, connections:[]}, canvasId:'qa', canvasSyncInFlight:false,
        canvasDefaultSmartSettings:{}, initialSmartSettings:{}, viewport:{x:0,y:0,scale:1}, SMART_LOG_PREVIEW_NODE_ID:'__smart_log_preview__', smartClientId:'qa-client',
        savePromptDraftForCurrent(){}, settingsForStorage: ({transient, ...settings}) => settings,
        stripImageGenerationMeta: ({temporary, ...image}) => image, mediaItemForStorage: image => image,
        fetch: async (_url, options) => { saved.push(JSON.parse(options.body)); return reply(200, {canvas:{updated_at:2}}); },
    });
    loadSmartCanvasSave(context);
    const before = structuredClone(nodes);
    assert.equal(await context.saveCanvas(), true);
    assert.deepEqual(nodes, before);
    assert.ok(!Object.hasOwn(saved[0].nodes[0], 'images'));
    assert.deepEqual(saved[0].nodes[1].images, [{url:'example.png'}]);
    assert.deepEqual(saved[0].nodes[1].runSettings, {engine:'comfy'});
});

for (const conflict of [false, true]) {
    test(`smart novel autosave preserves the selected old card${conflict ? ' through conflict retry' : ''}`, async () => {
        const old = {id:'selected-old-card', type:'smart-image', x:80, y:20, w:360, h:340, images:[],
            promptDraftHtml:'<b>旧草稿</b>', promptDraftText:'旧草稿', runSettings:{engine:'api', ratio:'1:1'}};
        const composer = {html:'<i>当前编辑内容</i>', text:'当前编辑内容', settings:{engine:'comfy', ratio:'9:16'}};
        const saved = [];
        const retries = [];
        let modelRequests = 0;
        const ui = fixture('smart-canvas', async (url, options) => {
            if (url === '/api/novel-import/limits') return reply(200, {max_message_chars:20000});
            if (url === '/api/canvas-llm') {
                modelRequests++;
                return reply(200, {text:JSON.stringify(storyboard(3))});
            }
            assert.equal(url, '/api/canvases/sandbox-canvas');
            assert.equal(options.method, 'PUT');
            saved.push(JSON.parse(options.body));
            return conflict && saved.length === 1
                ? reply(409, {detail:{updated_at:2}}) : reply(200, {canvas:{updated_at:saved.length + 1}});
        }, {existing:[old]});
        Object.assign(ui.context.canvas, {title:'Composer QA', updated_at:1});
        Object.assign(ui.context, {
            initialSmartSettings:{}, canvasDefaultSmartSettings:{}, smartClientId:'qa-client',
            settings:composer.settings, settingsForStorage:structuredClone, cloneSmartSettings:structuredClone,
            mediaItemForStorage: image => image, stripImageGenerationMeta: image => image,
            activeComposerNode: () => ui.nodes[0], promptInput:{dataset:{}, innerHTML:composer.html}, promptPlainText: () => composer.text,
            clearTimeout(){}, setTimeout(callback, delay){ retries.push({callback, delay}); return retries.length; },
        });
        loadSmartCanvasSave(ui.context, {composer:true});
        ui.element('novelTextArea').value = '推门，读信，出发。';
        ui.element('novelShotCount').value = '3';
        await ui.element('novelStartBtn').click();
        assert.equal(saved.length, 1);
        assert.deepEqual(ui.nodes[0], old, 'import must not flush the composer into the old card');
        assert.deepEqual(saved[0].nodes.find(node => node.id === old.id), old);

        if (conflict) {
            assert.match(ui.element('novelProgressText').textContent, /保存暂停/);
            assert.deepEqual(retries.map(item => item.delay), [300]);
            await retries[0].callback();
            assert.deepEqual(ui.nodes[0], old, 'the delayed conflict retry must also leave the draft alone');
            assert.deepEqual(saved[1].nodes.find(node => node.id === old.id), old);
            await ui.element('novelStartBtn').click();
            assert.deepEqual(saved[2].nodes.find(node => node.id === old.id), old);
        }
        assert.match(ui.element('novelProgressText').textContent, /分镜完成/);
        assert.equal(modelRequests, 1);

        await ui.context.saveCanvas();
        assert.deepEqual(saved.at(-1).nodes.find(node => node.id === old.id), {
            ...old, promptDraftHtml:composer.html, promptDraftText:composer.text, runSettings:composer.settings,
        }, 'ordinary save still captures edits from the composer');
    });
}

for (const normalSavePending of [false, true]) {
    test(`smart import focus while saving ${normalSavePending ? 'keeps an existing ordinary timer' : 'does not queue an ordinary save'}`, async () => {
        const old = {id:'selected-old-card', type:'smart-image', x:80, y:20, w:360, h:340, images:[],
            promptDraftHtml:'<b>已保存</b>', promptDraftText:'已保存', runSettings:{engine:'api'}};
        const current = {promptDraftHtml:'<i>编辑中的草稿</i>', promptDraftText:'编辑中的草稿', runSettings:{engine:'comfy'}};
        const timers = new Map();
        const saved = [];
        let sequence = 0;
        let modelRequests = 0;
        let moved = 0;
        const ui = fixture('smart-canvas', async (url, options) => {
            if (url === '/api/novel-import/limits') return reply(200, {max_message_chars:20000});
            if (url === '/api/canvas-llm') {
                modelRequests++;
                return reply(200, {text:JSON.stringify(storyboard(3))});
            }
            assert.equal(url, '/api/canvases/sandbox-canvas');
            assert.equal(options.method, 'PUT');
            saved.push(JSON.parse(options.body));
            return reply(200, {canvas:{updated_at:saved.length + 1}});
        }, {existing:[old], beforeScripts(context, nodes) {
            Object.assign(context.canvas, {title:'Viewport QA', updated_at:1});
            Object.assign(context, {
                canvasSyncInFlight:true, initialSmartSettings:{}, canvasDefaultSmartSettings:{}, smartClientId:'qa-client',
                shell:{clientWidth:1440, clientHeight:980}, applyViewport(){ moved++; },
                settings:current.runSettings, settingsForStorage:structuredClone, cloneSmartSettings:structuredClone,
                promptInput:{dataset:{}, innerHTML:current.promptDraftHtml}, promptPlainText:() => current.promptDraftText,
                activeComposerNode:() => nodes[0], mediaItemForStorage:image => image, stripImageGenerationMeta:image => image,
                clearTimeout(id){ timers.delete(id); }, setTimeout(callback, delay){ timers.set(++sequence, {callback, delay}); return sequence; },
            });
            loadSmartCanvasSave(context, {composer:true, placement:true});
        }});
        if (normalSavePending) ui.context.scheduleSave();
        const originalTimers = [...timers.keys()];

        ui.element('novelTextArea').value = '拾起信件，打开窗户，等待。';
        ui.element('novelShotCount').value = '3';
        await ui.element('novelStartBtn').click();
        assert.match(ui.element('novelProgressText').textContent, /保存暂停/);
        assert.equal(moved, 1, 'the actual focus function did move the viewport');
        assert.deepEqual([...timers.keys()], originalTimers, 'import focus may not replace or create an ordinary save timer');
        assert.deepEqual(ui.nodes[0], old);
        assert.equal(saved.length, 0);

        const runOrdinaryTimer = async () => {
            assert.equal(timers.size, 1);
            const [id, task] = timers.entries().next().value;
            assert.equal(task.delay, 450);
            timers.delete(id);
            await task.callback();
            assert.deepEqual(saved.at(-1).nodes.find(n => n.id === old.id), {...old, ...current});
        };
        ui.context.canvasSyncInFlight = false;
        if (normalSavePending) await runOrdinaryTimer();
        await ui.element('novelStartBtn').click();
        assert.match(ui.element('novelProgressText').textContent, /分镜完成/);
        assert.equal(modelRequests, 1);
        assert.deepEqual(saved.at(-1).nodes.find(n => n.id === old.id), normalSavePending ? {...old, ...current} : old);

        if (!normalSavePending) {
            ui.context.centerViewportOnWorldPoint({x:600, y:480});
            await runOrdinaryTimer();
        }
    });
}

test('length-stopped output is discarded and rebuilt in smaller batches, preserving all requested shots', async () => {
    const secondRanges = [];
    const ui = fixture('smart-canvas', async (url, options) => {
        if (!options) return reply(200, { max_message_chars: 20000 });
        const payload = JSON.parse(options.body);
        const { from, to, count } = rangeOf(payload);
        assert.equal(payload.diagnostics, true);
        const result = storyboard(count);
        if (payload.message.includes('FIRST_ONLY')) {
            result.characters[0].description = '灰色外套，' + '身形挺拔'.repeat(100);
            result.characters.push({ name: '只在上一章出场', description: '蓝衫' });
        } else {
            assert.match(payload.message, /沿用人设：林舟/);
            assert.doesNotMatch(payload.message, /只在上一章出场/);
            assert.doesNotMatch(payload.message, /(?:身形挺拔){20}/);
            secondRanges.push([from, to]);
            if (count === 3) {
                result.shots[0].title = 'MUST_NOT_BE_COMMITTED';
                return reply(200, { text: JSON.stringify(result), diagnostics: { finish_reason: 'length' } });
            }
        }
        return reply(200, { text: JSON.stringify(result) });
    });
    await ui.element('novelStartBtn').onclick();
    assert.deepEqual(secondRanges, [[1, 3], [1, 2], [3, 3]]);
    assert.equal(ui.shots().length, 6);
    assert.ok(ui.shots().every(shot => !shot.title.includes('MUST_NOT_BE_COMMITTED')));
});

test('a transient 429 gets one short retry; exhausted quota pauses and can resume with a different platform', async () => {
    const secondProviders = [];
    const ui = fixture('canvas', async (url, options) => {
        if (!options) return reply(200, { max_message_chars: 20000 });
        const payload = JSON.parse(options.body);
        const { count } = rangeOf(payload);
        if (payload.message.includes('SECOND_ONLY')) {
            secondProviders.push(payload.provider);
            if (secondProviders.length === 1) return reply(429, { detail: { code: 'upstream_rate_limit', retry_after: 0 } });
            if (payload.provider === 'test') return reply(429, { detail: { code: 'upstream_quota', retry_after: 0 } });
        }
        return reply(200, { text: JSON.stringify(storyboard(count)) });
    });
    await ui.element('novelStartBtn').onclick();
    assert.deepEqual(secondProviders, ['test', 'test']);
    assert.match(ui.element('novelProgressText').textContent, /额度或余额不足/);
    ui.context.closeNovelImportModal();
    ui.context.openNovelImportModal();
    ui.element('novelLlmProviderSelect').value = 'replacement';
    await ui.element('novelStartBtn').onclick();
    assert.deepEqual(secondProviders, ['test', 'test', 'replacement']);
    assert.equal(ui.shots().length, 6);
});

test('a long document without headings sends each original paragraph span within the local limit', async () => {
    const body = ['序言 🕯️\r\n\r\n', '夜路🌙。'.repeat(100), '\r\n\r\n转身。', '城门🏮。'.repeat(130), '\r\n\r\n到家。'].join('');
    const sources = new Set();
    let requests = 0;
    const ui = fixture('smart-canvas', async (url, options) => {
        if (!options) return reply(200, { max_message_chars: 620 });
        const payload = JSON.parse(options.body);
        assert.ok(Array.from(payload.message).length <= 620);
        sources.add(payload.message.split('\n正文：\n')[1]);
        requests++;
        return reply(200, { text: JSON.stringify(storyboard(rangeOf(payload).count)) });
    });
    ui.element('novelTextArea').value = body;
    ui.element('novelShotCountMode').value = 'auto';
    await ui.element('novelStartBtn').onclick();
    assert.ok(requests >= 3);
    assert.equal([...sources].join(''), body);
            assert.match(ui.element('novelProgressText').textContent, /分镜完成/, ui.errors.join('\n'));
});

test('repairs presentational JSON errors without showing reply fragments in diagnostics', async () => {
    const ui = fixture('smart-canvas', async (url, options) => {
        if (!options) return reply(200, { max_message_chars: 20000 });
        const payload = JSON.parse(options.body);
        const result = storyboard(rangeOf(payload).count);
        result.shots[0].title = '她喊“快走”';
        const text = JSON.stringify(result).replace('“快走”', '"快走"').replace('人走在傍晚', '人走在\n傍晚').replace(']}', '],}');
        return reply(200, { text: '分镜如下：\n```json\n' + text + '\n```' });
    });
    await ui.element('novelStartBtn').onclick();
    assert.equal(ui.shots().length, 6);
    assert.match(ui.shots()[0].title, /她喊"快走"/);
});

test('520 preserves completed batches and exposes the wait hint without retrying or exposing the upstream body', async () => {
    const secondRanges = [];
    const ui = fixture('smart-canvas', async (url, options) => {
        if (!options) return reply(200, { max_message_chars: 20000 });
        const payload = JSON.parse(options.body);
        const { from, to, count } = rangeOf(payload);
        if (payload.message.includes('SECOND_ONLY')) {
            secondRanges.push([from, to]);
            if (secondRanges.length === 2) return reply(520, { detail: { code: 'upstream_gateway_error', retry_after: 60, message: 'PRIVATE_UPSTREAM_BODY' } });
        }
        return reply(200, { text: JSON.stringify(storyboard(count)) });
    });
    ui.element('novelShotCount').value = '12';
    await ui.element('novelStartBtn').onclick();
    assert.deepEqual(secondRanges, [[1, 4], [5, 6]]);
    assert.equal(ui.shots().length, 6);
    assert.match(ui.element('novelProgressText').textContent, /520.*60 秒/);
    assert.doesNotMatch(ui.element('novelProgressText').textContent, /PRIVATE_UPSTREAM_BODY/);
    await ui.element('novelStartBtn').onclick();
    assert.deepEqual(secondRanges, [[1, 4], [5, 6]], 'same platform observes its explicit backoff');
    ui.element('novelLlmProviderSelect').value = 'replacement';
    await ui.element('novelStartBtn').onclick();
    assert.deepEqual(secondRanges, [[1, 4], [5, 6], [5, 6]]);
    assert.equal(ui.shots().length, 12);
});

test('failed canvas save leaves cards exportable and retries only persistence, not model requests', async () => {
    let calls = 0;
    const ui = fixture('canvas', async (url, options) => {
        if (!options) return reply(200, { max_message_chars: 20000 });
        calls++;
        return reply(200, { text: JSON.stringify(storyboard(rangeOf(JSON.parse(options.body)).count)) });
    }, { save: attempt => attempt > 1 });
    ui.element('novelTextArea').value = '林舟推开木门，走进老房。';
    ui.element('novelShotCount').value = '3';
    await ui.element('novelStartBtn').onclick();
    const shotIds = ui.shots().map(shot => shot.id);
    assert.equal(shotIds.length, 3);
    assert.match(ui.element('novelProgressText').textContent, /保存.*未确认/);
    assert.equal(ui.element('novelStartBtn').textContent, '重试保存');
    ui.context.downloadMarkdownFile();
    assert.match(await ui.downloads[0].text(), /镜头 3/);
    await ui.element('novelStartBtn').onclick();
    assert.equal(calls, 1);
    assert.equal(ui.saves, 2);
    assert.deepEqual(ui.shots().map(shot => shot.id), shotIds);
    assert.match(ui.element('novelProgressText').textContent, /分镜完成/);
});

test('diagnostics and resume button follow the active English locale', async () => {
    const ui = fixture('smart-canvas', async (url, options) => {
        if (!options) return reply(200, { max_message_chars: 20000 });
        const payload = JSON.parse(options.body);
        if (payload.message.includes('SECOND_ONLY')) return reply(524, { detail: { code: 'upstream_gateway_timeout' } });
        return reply(200, { text: JSON.stringify(storyboard(rangeOf(payload).count)) });
    }, { language: 'en' });
    await ui.element('novelStartBtn').onclick();
    assert.match(ui.element('novelProgressText').textContent, /Chapter 2.+timed out.+HTTP 524/i);
    assert.equal(ui.element('novelStartBtn').textContent, 'Retry chapter 2');
});

test('paragraph boundaries and leading and trailing source text are preserved', async () => {
    const spans = ['  \r\n\r\n' + '首段。'.repeat(40) + '\r\n\r\n', '后段。'.repeat(94) + ' \r\n'];
    const sent = [];
    const ui = fixture('smart-canvas', async (url, options) => {
        if (!options) return reply(200, { max_message_chars: 620 });
        const payload = JSON.parse(options.body);
        sent.push(payload.message.split('\n正文：\n')[1]);
        return reply(200, { text: JSON.stringify(storyboard(rangeOf(payload).count)) });
    });
    ui.element('novelTextArea').value = spans.join('');
    await ui.element('novelStartBtn').onclick();
    assert.deepEqual(sent, spans);
});

test('closing the modal while analyzing only hides it; reopening keeps the running job', async () => {
    let release;
    const wait = new Promise(resolve => { release = resolve; });
    const ui = fixture('canvas', async (url, options) => {
        if (!options) {
            await wait;
            return reply(200, { max_message_chars: 20000 });
        }
        return reply(200, { text: JSON.stringify(storyboard(rangeOf(JSON.parse(options.body)).count)) });
    });
    const running = ui.element('novelStartBtn').onclick();
    ui.context.closeNovelImportModal();
    const wasClosed = !ui.element('novelImportModal').classList.contains('open');
    ui.context.openNovelImportModal();
    const reopened = ui.element('novelImportModal').classList.contains('open');
    release();
    await running;
    assert.ok(wasClosed && reopened);
    assert.equal(ui.shots().length, 6);
});

test('a successful HTTP reply with four unnumbered shots cannot fill the single-shot tail', async () => {
    const requests = [];
    const firstFour = storyboard(4);
    const wrongTail = storyboard(4);
    const correctTail = { shots: [{ title: '最终一镜', prompt_zh: '林舟收起手电' }] };
    const replies = [firstFour, wrongTail, correctTail];
    const ui = fixture('smart-canvas', async (url, options) => {
        if (!options) return reply(200, { max_message_chars: 20000 });
        requests.push(JSON.parse(options.body));
        return reply(200, { text: JSON.stringify(replies.shift()), diagnostics: { finish_reason: 'stop' } });
    });
    ui.element('novelTextArea').value = '林舟走进昏暗的木屋，查看角落后收起手电。';
    ui.element('novelShotCount').value = '5';
    await ui.element('novelStartBtn').onclick();
    assert.equal(requests.length, 2);
    assert.equal(ui.shots().length, 0);
    assert.match(ui.element('novelProgressText').textContent, /本批镜头 5.*本批要求 1 条，实际返回 4 条/);
    assert.match(requests[1].message, /本批只返回 1 条[^\n]*镜头编号：5。/);
    assert.doesNotMatch(requests[1].message, /本段镜头为/);
    assert.match(requests[0].message, /剧情进度：[^\n]*0%–80%/);
    assert.match(requests[1].message, /剧情进度：[^\n]*80%–100%/);

    await ui.element('novelStartBtn').onclick();
    assert.equal(requests.length, 3, 'the good first batch is not sent again');
    assert.match(requests[2].message, /镜头编号：5。/);
    assert.equal(ui.shots().length, 5);
    assert.match(ui.shots().at(-1).title, /章1-镜5.*最终一镜/);
    assert.equal(ui.saves, 1);
});

function numberedShot(number, changes = {}) {
    return { shot_number: number, title: `已确认动作 ${number}`, prompt_zh: `木屋内的第 ${number} 个动作`, ...changes };
}

test('only missing numbered shots are requested again after invalid fields, duplicates and extras', async () => {
    const requests = [];
    const replies = [
        { shots: [numberedShot(3), numberedShot(2, { prompt_zh: '' }), numberedShot(1), numberedShot(4),
            numberedShot(4, { title: 'DUPLICATE_PRIVATE' }), numberedShot(90, { title: 'EXTRA_PRIVATE' })] },
        { shots: [numberedShot(4), numberedShot('2')] },
        { shots: [numberedShot(6), numberedShot(5)] },
    ];
    const ui = fixture('canvas', async (url, options) => {
        if (!options) return reply(200, { max_message_chars: 20000 });
        requests.push(JSON.parse(options.body).message);
        return reply(200, { text: JSON.stringify(replies.shift()), diagnostics: { finish_reason: 'stop' } });
    });
    ui.element('novelTextArea').value = '林舟找到木屋，提起灯照向门上的刻痕。';
    await ui.element('novelStartBtn').onclick();
    const error = ui.element('novelProgressText').textContent;
    assert.match(error, /镜头 2 缺少提示词/);
    assert.match(error, /待补镜头：2、4/);
    assert.doesNotMatch(error, /DUPLICATE_PRIVATE|EXTRA_PRIVATE/);
    assert.equal(ui.shots().length, 0);
    assert.equal(ui.saves, 0);

    await ui.element('novelStartBtn').onclick();
    assert.equal(requests.length, 3);
    assert.match(requests[1], /镜头编号：2、4。/);
    assert.match(requests[2], /镜头编号：5、6。/);
    assert.deepEqual(ui.shots().map(shot => shot.title.match(/章1-镜(\d+): 已确认动作 (\d+)/)?.slice(1)),
        [['1', '1'], ['2', '2'], ['3', '3'], ['4', '4'], ['5', '5'], ['6', '6']]);
    assert.equal(ui.saves, 1);
});

test('a numbered whole-chapter reply can supply the unique requested tail without overwriting accepted shots', async () => {
    const requests = [];
    const ui = fixture('smart-canvas', async (url, options) => {
        if (!options) return reply(200, { max_message_chars: 20000 });
        requests.push(JSON.parse(options.body));
        const shots = requests.length === 1 ? [1, 2, 3, 4].map(number => numberedShot(number))
            : [1, 2, 3, 4, 5].map(number => numberedShot(number, number === 5 ? {} : { title: '不应覆盖的旧镜' }));
        const references = requests.length === 1 ? { scenes: [{ name: '木屋', description: '可信场景' }] }
            : { characters: [{ name: '林舟', description: 'EXTRA_REFERENCE' }], scenes: [{ name: '山谷', description: 'EXTRA_REFERENCE' }] };
        return reply(200, { text: JSON.stringify({ shots, ...references }), diagnostics: { finish_reason: 'stop' } });
    });
    ui.element('novelTextArea').value = '林舟靠近木门，先观察，再伸手打开。';
    ui.element('novelShotCount').value = '5';
    await ui.element('novelStartBtn').onclick();
    assert.equal(requests.length, 2);
    assert.equal(ui.shots().length, 5);
    assert.ok(ui.shots().every(shot => !shot.title.includes('不应覆盖')));
    assert.match(ui.shots().at(-1).title, /-镜5: 已确认动作 5/);
    assert.match(ui.context.lastImportedMarkdown, /可信场景/);
    assert.doesNotMatch(ui.context.lastImportedMarkdown, /EXTRA_REFERENCE/);
    assert.match(ui.element('novelProgressText').textContent, /过滤.*本批要求 1 条，实际返回 5 条/);
});

test('a smaller repair batch cannot guess the positions of new unnumbered shots', async () => {
    const requests = [];
    const replies = [
        { shots: [numberedShot(1), numberedShot(3)] },
        { shots: [{ title: '没有编号，位置不明 A', prompt_zh: '木桥' }, { title: '没有编号，位置不明 B', prompt_zh: '渡口' }] },
        { shots: [numberedShot(4), numberedShot(2)] },
    ];
    const ui = fixture('smart-canvas', async (url, options) => {
        if (!options) return reply(200, { max_message_chars: 20000 });
        requests.push(JSON.parse(options.body));
        return reply(200, { text: JSON.stringify(replies.shift()), diagnostics: { finish_reason: 'stop' } });
    });
    ui.element('novelTextArea').value = '林舟渡过河，走上木桥。';
    ui.element('novelShotCount').value = '4';
    await ui.element('novelStartBtn').onclick();
    await ui.element('novelStartBtn').onclick();
    assert.equal(ui.shots().length, 0);
    assert.match(ui.element('novelProgressText').textContent, /补镜回包缺少镜头编号/);
    await ui.element('novelStartBtn').onclick();
    assert.equal(requests.length, 3);
    assert.ok(requests.slice(1).every(payload => payload.message.includes('镜头编号：2、4。')));
    assert.equal(ui.shots().length, 4);
    assert.ok(ui.shots().every(shot => !shot.title.includes('位置不明')));
});

test('invalid JSON and valid JSON with no shots array are reported distinctly without exposing raw replies', async () => {
    const cases = [
        ['{bad PRIVATE_OUTPUT', /无法解析为 JSON/],
        ['{"storyboard":"PRIVATE_OUTPUT"}', /缺少 shots 数组/],
    ];
    for (const [text, error] of cases) {
        const ui = fixture('smart-canvas', async (url, options) => options
            ? reply(200, { text, diagnostics: { finish_reason: 'stop' } }) : reply(200, { max_message_chars: 20000 }));
        await ui.element('novelStartBtn').onclick();
        assert.match(ui.element('novelProgressText').textContent, error);
        assert.doesNotMatch(ui.element('novelProgressText').textContent, /PRIVATE_OUTPUT/);
        assert.equal(ui.shots().length, 0);
    }
});

test('an unnumbered short reply reports both the count and missing fields without guessing an index', async () => {
    const ui = fixture('canvas', async (url, options) => options ? reply(200, {
        text: '{"shots":[{"prompt_zh":"灯光"}]}', diagnostics: { finish_reason: 'stop' },
    }) : reply(200, { max_message_chars: 20000 }));
    await ui.element('novelStartBtn').onclick();
    const error = ui.element('novelProgressText').textContent;
    assert.match(error, /本批要求 3 条，实际返回 1 条/);
    assert.match(error, /1 条未定位的返回项缺少标题/);
    assert.equal(ui.shots().length, 0);
});

test('imports a full 20-chapter novel with 126 shots and resumes an incomplete batch in the last chapter', async () => {
    const novelChapters = Array.from({ length: 20 }, (_, i) => `第${i + 1}章 BOOK_${i + 1}\n${i < 19
        ? '夜路连着渡口，每次驶过灯火又亮起来。'.repeat(65)
        : '远处有人敲门。'.repeat(620)}`);
    const text = novelChapters.join('\n\n');
    assert.ok(Array.from(text).length > 20000);
    const schedule = [];
    for (let chapter = 1; chapter <= 20; chapter++) {
        schedule.push({ chapter, part: 1, ask: [1, 2, 3, 4], return: [4, 3, 2, 1] },
            { chapter, part: 1, ask: [5, 6], return: [6, 5] });
    }
    schedule.push({ chapter: 20, part: 2, ask: [7, 8, 9, 10], return: [10, 9, 8, 7] },
        { chapter: 20, part: 2, ask: [11, 12], return: [12] },
        { chapter: 20, part: 2, ask: [11], return: [11] });
    const confirmed = [];
    const calls = [];
    const ui = fixture('smart-canvas', async (url, options) => {
        if (!options) return reply(200, { max_message_chars: 20000 });
        const spec = schedule[calls.length];
        calls.push(JSON.parse(options.body).message);
        if (!spec) return reply(400, { detail: { code: 'unexpected' } });
        const shots = spec.return.map(n => numberedShot(n, { title: `样本 ${spec.chapter}-${n}` }));
        return reply(200, { text: JSON.stringify({ shots }), diagnostics: { finish_reason: 'stop' } });
    }, { confirm: message => { confirmed.push(message); return true; } });
    ui.element('novelTextArea').value = text;
    ui.element('novelShotCount').value = '126';

    await ui.element('novelStartBtn').onclick();
    assert.equal(confirmed.length, 1);
    assert.match(confirmed[0], /20 章.*126 镜.*42 次/);
    assert.equal(calls.length, 42);
    assert.equal(ui.saves, 19);
    assert.equal(ui.shots().length, 114);
    const earlierIds = ui.shots().map(shot => shot.id);
    assert.match(ui.element('novelProgressText').textContent, /第 20 章.*待补镜头：11/);

    await ui.element('novelStartBtn').onclick();
    assert.equal(confirmed.length, 1, 'the approval belongs to this import, not each resume');
    assert.equal(calls.length, 43);
    assert.equal(ui.saves, 20);
    assert.equal(ui.shots().length, 126);
    assert.deepEqual(ui.shots().slice(0, 114).map(shot => shot.id), earlierIds);
    assert.deepEqual(ui.shots().slice(-12).map(shot => shot.title.match(/章20-镜(\d+): 样本 20-(\d+)/)?.slice(1).map(Number)),
        Array.from({ length: 12 }, (_, i) => [i + 1, i + 1]));
    assert.deepEqual(ui.shots().map(shot => Number(shot.title.match(/^【(\d+)】/)[1])), Array.from({ length: 126 }, (_, i) => i + 1));

    const sourceSpans = new Map();
    calls.forEach((message, i) => {
        const { chapter, part, ask } = schedule[i];
        assert.match(message, new RegExp(`章节：第${chapter}章 BOOK_${chapter}\\n文本段：${part}\\n`));
        assert.match(message, new RegExp(`镜头编号：${ask.join('、')}。`));
        assert.ok(Array.from(message).length <= 3400);
        const body = message.split('\n正文：\n')[1];
        const key = `${chapter}:${part}`;
        assert.equal(body, sourceSpans.get(key) ?? body);
        sourceSpans.set(key, body);
    });
    assert.equal(sourceSpans.size, 21);
    assert.equal([...sourceSpans.values()].join(''), text);
});

test('declining a large import sends no model requests and leaves the setup editable', async () => {
    let requests = 0;
    const confirmed = [];
    const ui = fixture('canvas', async (url, options) => {
        if (!options) return reply(200, { max_message_chars: 20000 });
        requests++;
        return reply(400, {});
    }, { confirm: message => { confirmed.push(message); return false; } });
    ui.element('novelTextArea').value = '林舟打开院门，沿石阶走下去。';
    ui.element('novelShotCount').value = '128';
    await ui.element('novelStartBtn').onclick();
    assert.equal(confirmed.length, 1);
    assert.match(confirmed[0], /128 镜.*32 次/);
    assert.equal(requests, 0);
    assert.equal(ui.element('novelShotCount').disabled, false);
    assert.match(ui.element('novelProgressText').textContent, /未发出模型请求/);
});

test('repeated automatic subdivisions stop at the per-run request budget and preserve progress', async () => {
    let requests = 0;
    const completed = [];
    const ui = fixture('smart-canvas', async (url, options) => {
        if (!options) return reply(200, { max_message_chars: 20000 });
        requests++;
        const payload = JSON.parse(options.body);
        const { from, count } = rangeOf(payload);
        if (count > 1 || !payload.system_prompt.includes('使用简短词组')) {
            return reply(200, { text: '{truncated', diagnostics: { finish_reason: 'length' } });
        }
        completed.push(from);
        return reply(200, { text: JSON.stringify({ shots: [numberedShot(from)] }), diagnostics: { finish_reason: 'stop' } });
    });
    ui.element('novelTextArea').value = '林舟一边走一边观察河岸。';
    ui.element('novelShotCount').value = '32';
    await ui.element('novelStartBtn').onclick();
    assert.equal(requests, 32);
    assert.match(ui.element('novelProgressText').textContent, /达到本轮 32 次模型请求上限/);
    assert.ok(completed.length > 0 && completed.length < 32);
    assert.equal(ui.shots().length, 0);
    await ui.element('novelStartBtn').onclick();
    assert.equal(requests, 64);
    await ui.element('novelStartBtn').onclick();
    assert.equal(ui.shots().length, 32);
    assert.deepEqual(completed, Array.from({ length: 32 }, (_, i) => i + 1));
});

test('the sidebar keeps its wordmark and project link without the four social shortcuts', () => {
    const html = readFileSync(path.join(root, 'static/index.html'), 'utf8');
    const authorStart = html.indexOf('<div class="author-content-wrap">');
    const authorEnd = html.indexOf('</aside>', authorStart);
    const author = authorStart >= 0 && authorEnd > authorStart ? html.slice(authorStart, authorEnd) : '';
    assert.ok(author, 'the sidebar author area remains');
    assert.match(author, /class="author-name-lite"[^>]*>无限画布<\/div>/);
    assert.doesNotMatch(author, /social-row-lite|social-icon-lite|space\.bilibili\.com|xiaohongshu\.com|youtube\.com|href="https:\/\/x\.com/);
    assert.match(html, /id="github-entry-btn"/);
    assert.match(html, /\.author-name-lite\s*\{[^}]*font-size\s*:\s*16px/s);
});

for (const page of ['canvas', 'smart-canvas']) {
    test(`${page}: the Done button closes the completed import without another analysis or duplicate cards`, async () => {
        let requests = 0;
        const ui = fixture(page, async (url, options) => {
            if (!options) return reply(200, { max_message_chars: 20000 });
            requests++;
            return reply(200, { text: JSON.stringify(storyboard(rangeOf(JSON.parse(options.body)).count)) });
        });
        ui.element('novelTextArea').value = '林舟打开木门，转身回望。';
        ui.element('novelShotCount').value = '3';
        await ui.element('novelStartBtn').click();
        assert.equal(ui.element('novelProgressText').textContent.startsWith('分镜完成'), true);
        const saved = ui.saves;
        const cards = ui.nodes.map(node => node.id);
        const done = ui.element('novelStartBtn');
        assert.equal(done.textContent, '已完成');
        assert.equal(done.disabled, false, 'Done must be clickable');
        assert.equal(ui.element('novelImportModal').classList.contains('open'), true);
        await done.click();
        assert.equal(ui.element('novelImportModal').classList.contains('open'), false);
        assert.equal(requests, 1, 'Done must not call the model again');
        assert.equal(ui.saves, saved);
        assert.deepEqual(ui.nodes.map(node => node.id), cards, 'Done must not create or remove cards');
    });
}

/* ===== 显式分镜表（Markdown shot table）导入 ===== */

function shotTable(count, { escapedPipeRow = 0 } = {}) {
    const lines = [
        '# 分镜表', '',
        '| 镜号 | 时间码 | 景别运镜 | 画面与动作 | 台词与音效 | 特效 |',
        '|---|---|---|---|---|---|',
    ];
    for (let i = 1; i <= count; i++) {
        const id = `E02-${String(i).padStart(2, '0')}`;
        const dialogue = escapedPipeRow === i ? '台词A \\| 台词B' : `音效 ${i}`;
        lines.push(`| ${id} | 00:00 | 特写 / 固定 | 画面动作 ${i} | ${dialogue} | 无 |`);
    }
    return lines.join('\n') + '\n';
}

function renderedShotTable(count) {
    return shotTable(count).split(/\r?\n/).filter(line => line.startsWith('|') && !/^\|[\s:-]+\|?$/.test(line.trim()))
        .map(line => line.trim().slice(1, -1).split('|').map(cell => cell.trim()).join('\t')).join('\n') + '\n';
}

function tableFixture(page, extra = {}) {
    const requests = [];
    const ui = fixture(page, async (url, options) => {
        if (!options) return reply(200, { max_message_chars: 20000 });
        const payload = JSON.parse(options.body);
        requests.push(payload);
        const numbers = payload.message.match(/镜头编号：([0-9、]+)。/)[1].split('、').map(Number);
        const result = storyboard(numbers.length);
        result.shots.forEach((shot, i) => { shot.shot_number = numbers[i]; });
        return reply(200, { text: JSON.stringify(result), diagnostics: { finish_reason: 'stop' } });
    }, extra);
    return { ui, requests };
}

test('a nine-row storyboard table imports every row in auto mode as batches of four', async () => {
    const { ui, requests } = tableFixture('smart-canvas');
    ui.element('novelTextArea').value = shotTable(9, { escapedPipeRow: 3 });
    ui.element('novelShotCountMode').value = 'auto';
    await ui.element('novelStartBtn').onclick();
    assert.equal(ui.shots().length, 9);
    assert.deepEqual(requests.map(payload => payload.message.match(/镜头编号：([^。]+)/)[1]),
        ['1、2、3、4', '5、6、7、8', '9']);
    assert.match(requests[0].message, /\| E02-01 \|/);
    assert.ok(requests[0].message.includes('台词A \\| 台词B'), 'escaped pipes reach the model verbatim');
    assert.doesNotMatch(requests[0].message, /E02-05/);
    assert.match(requests[1].message, /E02-05/);
    assert.doesNotMatch(requests[1].message, /E02-01|E02-09/);
    assert.match(requests[2].message, /E02-09/);
    assert.doesNotMatch(requests[2].message, /E02-01|E02-05/);
    assert.match(ui.element('novelProgressText').textContent, /分镜完成：1 章，9 个镜头/);
});

test('a nine-row table copied as TSV without Markdown pipes still imports all nine rows', async () => {
    const { ui, requests } = tableFixture('smart-canvas');
    ui.element('novelTextArea').value = renderedShotTable(9);
    ui.element('novelShotCountMode').value = 'auto';
    await ui.element('novelStartBtn').onclick();
    assert.equal(ui.shots().length, 9);
    assert.deepEqual(requests.map(payload => payload.message.match(/镜头编号：([^。]+)/)[1]),
        ['1、2、3、4', '5、6、7、8', '9']);
    assert.match(ui.element('novelProgressText').textContent, /分镜完成：1 章，9 个镜头/);
});

test('pasted Markdown shot rows import without a separator row or Markdown heading', async () => {
    const { ui, requests } = tableFixture('smart-canvas');
    ui.element('novelTextArea').value = shotTable(9).split(/\r?\n/)
        .filter(line => !/^\|[\s:-]+\|?$/.test(line.trim()))
        .join('\n').replace('# 分镜表', 'E02 分镜表');
    ui.element('novelShotCountMode').value = 'auto';
    await ui.element('novelStartBtn').onclick();
    assert.equal(ui.shots().length, 9);
    assert.deepEqual(requests.map(payload => payload.message.match(/镜头编号：([^。]+)/)[1]),
        ['1、2、3、4', '5、6、7、8', '9']);
    assert.match(ui.element('novelProgressText').textContent, /分镜完成：1 章，9 个镜头/);
});

test('Markdown tables without outer pipes still import every explicit shot row', async () => {
    const { ui, requests } = tableFixture('canvas');
    ui.element('novelTextArea').value = shotTable(9).split(/\r?\n/).map(line => {
        const value = line.trim();
        return value.startsWith('|') ? value.replace(/^\|\s?/, '').replace(/\s?\|$/, '') : line;
    }).join('\n');
    ui.element('novelShotCount').value = '9';
    await ui.element('novelStartBtn').onclick();
    assert.equal(ui.shots().length, 9);
    assert.equal(requests.length, 3);
    assert.ok(requests.every(payload => payload.message.includes('\n分镜表：\n')), 'must use table planning, not a coincidental prose count');
});

test('a trailing table note is preserved as source but is not counted as a shot', async () => {
    const { ui, requests } = tableFixture('canvas');
    ui.element('novelTextArea').value = shotTable(9) + '| 备注 | 仅制作说明，不是分镜 |\n';
    ui.element('novelShotCount').value = '9';
    await ui.element('novelStartBtn').onclick();
    assert.equal(ui.shots().length, 9);
    assert.equal(requests.length, 3);
    assert.ok(requests.every(payload => payload.message.includes('\n分镜表：\n')));
    assert.match(ui.context.lastImportedMarkdown, /仅制作说明/);
});

test('a TSV storyboard table accepts a plain episode title', async () => {
    const { ui } = tableFixture('smart-canvas');
    ui.element('novelTextArea').value = 'E02 分镜表\n' + renderedShotTable(9);
    ui.element('novelShotCountMode').value = 'auto';
    await ui.element('novelStartBtn').onclick();
    assert.equal(ui.shots().length, 9);
    assert.match(ui.element('novelProgressText').textContent, /分镜完成：1 章，9 个镜头/);
});

test('the i18n module loader refreshes the cache for storyboard table diagnostics', () => {
    const loader = readFileSync(path.join(root, 'static/js/i18n.js'), 'utf8');
    const version = loader.match(/const VERSION = '([^']+)'/)?.[1] || '';
    const tuple = value => value.split('.').map(Number);
    assert.ok(tuple(version) >= tuple('2026.12.18.1'), `stale i18n loader version: ${version}`);
});

test('a manual count equal to the detected table rows imports normally', async () => {
    const { ui, requests } = tableFixture('canvas');
    ui.element('novelTextArea').value = shotTable(9);
    ui.element('novelShotCount').value = '9';
    await ui.element('novelStartBtn').onclick();
    assert.equal(ui.shots().length, 9);
    assert.equal(requests.length, 3);
    assert.match(ui.element('novelProgressText').textContent, /分镜完成/);
});

test('a manual count that disagrees with a detected table is rejected before any model call', async () => {
    const { ui, requests } = tableFixture('canvas');
    ui.element('novelTextArea').value = shotTable(9);
    ui.element('novelShotCount').value = '5';
    await ui.element('novelStartBtn').onclick();
    assert.equal(requests.length, 0);
    assert.equal(ui.shots().length, 0);
    assert.match(ui.element('novelProgressText').textContent, /分镜表共 9 行/);
    assert.match(ui.element('novelProgressText').textContent, /不一致/);
});

test('a twenty-row table splits into five batches and completes in one run', async () => {
    const { ui, requests } = tableFixture('canvas');
    ui.element('novelTextArea').value = shotTable(20);
    ui.element('novelShotCountMode').value = 'auto';
    await ui.element('novelStartBtn').onclick();
    assert.equal(ui.shots().length, 20);
    assert.equal(requests.length, 5);
    assert.deepEqual(requests.map(payload => payload.message.match(/镜头编号：([^。]+)/)[1]),
        ['1、2、3、4', '5、6、7、8', '9、10、11、12', '13、14、15、16', '17、18、19、20']);
});

test('a failed middle table batch pauses and resumes with only its missing numbers', async () => {
    const requests = [];
    const ui = fixture('smart-canvas', async (url, options) => {
        if (!options) return reply(200, { max_message_chars: 20000 });
        const payload = JSON.parse(options.body);
        requests.push(payload);
        const numbers = payload.message.match(/镜头编号：([0-9、]+)。/)[1].split('、').map(Number);
        if (numbers[0] === 5 && requests.length === 2) {
            const partial = storyboard(1);
            partial.shots[0].shot_number = 5;
            return reply(200, { text: JSON.stringify(partial), diagnostics: { finish_reason: 'stop' } });
        }
        const result = storyboard(numbers.length);
        result.shots.forEach((shot, i) => { shot.shot_number = numbers[i]; });
        return reply(200, { text: JSON.stringify(result), diagnostics: { finish_reason: 'stop' } });
    });
    ui.element('novelTextArea').value = shotTable(9);
    ui.element('novelShotCountMode').value = 'auto';
    await ui.element('novelStartBtn').onclick();
    assert.equal(ui.shots().length, 0, 'the chapter is not persisted until every batch passes');
    assert.match(ui.element('novelProgressText').textContent, /待补镜头：6、7、8/);
    assert.equal(requests.length, 2);

    await ui.element('novelStartBtn').onclick();
    assert.equal(requests.length, 4);
    assert.equal(requests[2].message.match(/镜头编号：([^。]+)/)[1], '6、7、8', 'shot 5 was accepted and is not re-requested');
    assert.equal(requests[3].message.match(/镜头编号：([^。]+)/)[1], '9');
    assert.equal(ui.shots().length, 9);
});

test('prose followed by a small table still uses the prose planner', async () => {
    const { ui, requests } = tableFixture('canvas');
    const prose = '林舟沿河而行，观察两岸灯火。'.repeat(60);
    ui.element('novelTextArea').value = `第一章 夜河\n${prose}\n\n${shotTable(3)}`;
    ui.element('novelShotCountMode').value = 'auto';
    await ui.element('novelStartBtn').onclick();
    assert.ok(requests.length >= 1);
    assert.ok(requests.every(payload => payload.message.includes('\n正文：\n')), 'the prose planner labels the body 正文');
    assert.match(requests[0].message, /夜河/);
    assert.match(ui.element('novelProgressText').textContent, /分镜完成/);
});

test('pipe-containing prose after a shot table is not silently discarded as a table note', async () => {
    const { ui, requests } = tableFixture('canvas');
    ui.element('novelTextArea').value = shotTable(3) + '\n后记 | 这是正文，必须继续按正文规划\n';
    ui.element('novelShotCountMode').value = 'auto';
    await ui.element('novelStartBtn').onclick();
    assert.ok(requests.length >= 1);
    assert.ok(requests.every(payload => payload.message.includes('\n正文：\n')));
    assert.ok(requests.every(payload => !payload.message.includes('\n分镜表：\n')));
    assert.match(requests[0].message, /这是正文，必须继续按正文规划/);
});

test('an oversized table row fails fast with an actionable local error', async () => {
    let modelRequests = 0;
    const ui = fixture('canvas', async (url, options) => {
        if (!options) return reply(200, { max_message_chars: 400 });
        modelRequests++;
        const payload = JSON.parse(options.body);
        const numbers = payload.message.match(/镜头编号：([0-9、]+)。/)[1].split('、').map(Number);
        const result = storyboard(numbers.length);
        result.shots.forEach((shot, i) => { shot.shot_number = numbers[i]; });
        return reply(200, { text: JSON.stringify(result), diagnostics: { finish_reason: 'stop' } });
    });
    const longRow = `| E02-01 | 00:00 | 特写 | ${'炉火'.repeat(80)} | 音效 | 无 |`;
    ui.element('novelTextArea').value = [
        '# 分镜表', '',
        '| 镜号 | 时间码 | 景别运镜 | 画面与动作 | 台词与音效 | 特效 |',
        '|---|---|---|---|---|---|',
        longRow,
    ].join('\n') + '\n';
    ui.element('novelShotCountMode').value = 'auto';
    await ui.element('novelStartBtn').onclick();
    assert.equal(modelRequests, 0, 'the oversized row is rejected locally before any request');
    assert.equal(ui.shots().length, 0);
    assert.match(ui.element('novelProgressText').textContent, /第 1 行/);
    assert.match(ui.element('novelProgressText').textContent, /请缩短该行/);
});
