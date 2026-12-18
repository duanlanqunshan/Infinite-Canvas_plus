(function (root) {
    'use strict';

    const MAX_MESSAGE = 3400; // Conservative for intermediaries with short request deadlines; not a model token limit.
    const SHOTS_PER_BATCH = 4;
    const MAX_MANUAL_SHOTS = 3000;
    const BASE_REQUEST_BUDGET = 32;
    const LLM_SELECTION_KEY = 'studio_novel_import_llm_selection';
    const IMPORT_CHAPTER_STEP = 500;
    const IMPORT_NOTE = { x: -680, w: 600, h: 380 };
    const IMPORT_SUMMARY = { ...IMPORT_NOTE, y: -450, h: 400 };
    const IMPORT_LAYOUTS = {
        classic: { stride: 1350, rightEdge: 1280, rowHeight: 620 },
        smart: { stride: 780, rightEdge: 740, rowHeight: 400, imageLeft: 380 },
    };
    const HEADING = /^[ \t\uFEFF]*(?:#{1,6}[ \t]+)?(第[ \t]*[0-9０-９零〇一二三四五六七八九十百千万两]+[ \t]*(?:章|回|幕|集)[^。！？!?\r\n]{0,80}|(?:楔子|序章|终章|尾声|后记)(?:[ \t:：—-]+[^\r\n]{1,80})?|Chapter[ \t]+[0-9]+[^\r\n]{0,80})[ \t]*$/gim;
    const SHOT_SCHEMA = '只返回一个 JSON 对象，不要 Markdown。顶层包含 characters、scenes 和 shots 三个数组；角色和场景各项含 name 和 description，无新增可填空数组。shots 即使只有一条也用数组，每项包含 shot_number（使用本批指定的整数编号）、title、prompt_zh 和 prompt_en（至少一项非空）；shot_size 和 camera 可选。';

    function trf(key, values = {}) {
        return (root.StudioI18n?.t(key) || key).replace(/\{(\w+)\}/g, (match, name) => values[name] ?? match);
    }

    function readLlmSelection(){
        try {
            const saved = JSON.parse(root.localStorage.getItem(LLM_SELECTION_KEY));
            return typeof saved?.provider === 'string' && typeof saved?.model === 'string' ? saved : null;
        } catch { return null; }
    }

    function selectableOption(select, value){
        return typeof value === 'string' && value.length > 0
            && Array.from(select.options ?? []).some(option => !option.disabled && option.value === value);
    }

    function rememberLlmSelection(provider, model){
        if(!selectableOption(provider, provider.value) || !selectableOption(model, model.value)) return;
        try {
            root.localStorage.setItem(LLM_SELECTION_KEY, JSON.stringify({provider:provider.value, model:model.value}));
        } catch { /* Storage may be disabled; model selection still works. */ }
    }

    class ImportError extends Error {
        constructor(code, { status, meta, usage, wait, message } = {}) {
            const key = `novel.error.${code}`;
            const label = trf(key);
            super(message || (label === key ? trf('novel.error.generic') : label));
            this.code = code;
            this.status = status;
            this.meta = meta;
            this.usage = usage;
            this.wait = wait;
        }
    }

    const size = text => Array.from(text).length;
    const clip = (text, max) => Array.from(String(text || '')).slice(0, max).join('');

    function splitText(text, limit) {
        const chars = Array.from(text);
        const parts = [];
        for (let i = 0; i < chars.length;) {
            let end = Math.min(i + limit, chars.length);
            if (end < chars.length) {
                let firstContent = i;
                while (firstContent < end && /\s/.test(chars[firstContent])) firstContent++;
                const latter = i + Math.floor(limit * 0.65);
                for (const [floor, boundary] of [
                    [firstContent, j => chars[j - 1] === '\n' && (chars[j - 2] === '\n' || (chars[j - 2] === '\r' && chars[j - 3] === '\n'))],
                    [latter, j => chars[j - 1] === '\n'],
                    [latter, j => '。！？!?；;'.includes(chars[j - 1])],
                ]) {
                    let cut = end;
                    while (cut > floor && !boundary(cut)) cut--;
                    if (cut > floor) { end = cut; break; }
                }
            }
            parts.push(chars.slice(i, end).join(''));
            i = end;
        }
        return parts;
    }

    // A pasted Markdown storyboard table (镜号 column + separator row) is an explicit shot
    // list: every row must become exactly one shot, never be re-counted by the prose density
    // formula. Detection is conservative — anything besides the table, blank lines and
    // headings falls back to the prose planner so mixed documents are never silently rebuilt.
    function shotTableTitle(line) {
        const title = line.trim().replace(/^#{1,6}\s+/, '').trim();
        return /^(?:[A-Za-z]+\d*[-_ ]+)?(?:分镜表|分镜脚本|镜头表|storyboard(?:\s+table)?)(?:\.md)?$/i.test(title) ? title : '';
    }

    function markdownCells(line) {
        const value = line.trim();
        if (!value.includes('|')) return null;
        const cells = [];
        let cell = '';
        let escaped = false;
        for (const char of value) {
            if (escaped) { cell += char; escaped = false; continue; }
            if (char === '\\') { escaped = true; cell += char; continue; }
            if (char === '|') { cells.push(cell.trim()); cell = ''; continue; }
            cell += char;
        }
        cells.push(cell.trim());
        if (!cells[0]) cells.shift();
        if (cells.length && !cells.at(-1)) cells.pop();
        return cells.length > 1 ? cells : null;
    }

    // Accept outer-pipe-free Markdown, missing separators and table notes. Only rows whose
    // first cell is an explicit shot ID consume a shot number; notes stay in chapter.text.
    function parseMarkdownShotTable(lines, shotId) {
        const isShotRow = line => {
            const cells = markdownCells(line);
            return Boolean(cells && shotId.test(cells[0]));
        };
        const isNoteRow = line => {
            const cells = markdownCells(line);
            return Boolean(cells && /^(?:备注|说明|注释|制作说明|note|notes)$/i.test(cells[0]));
        };
        for (let first = 0; first < lines.length; first++) {
            if (!isShotRow(lines[first])) continue;
            const width = markdownCells(lines[first]).length;
            let start = first;
            while (start > 0) {
                const previous = lines[start - 1];
                if (!previous.trim()) { start--; continue; }
                const cells = markdownCells(previous);
                if (cells && cells.length === width) { start--; continue; }
                break;
            }
            let end = first + 1;
            while (end < lines.length) {
                const line = lines[end];
                if (!line.trim() || isShotRow(line) || isNoteRow(line)) { end++; continue; }
                break;
            }
            const stray = lines.some((line, index) => (index < start || index >= end)
                && line.trim() && !/^\s*#{1,6}\s/.test(line) && !shotTableTitle(line));
            if (stray) continue;
            const firstShot = lines.findIndex((line, index) => index >= start && index < end && isShotRow(line));
            const title = lines.slice(0, start).map(shotTableTitle).find(Boolean)
                || lines.slice(0, start).find(line => /^\s*#{1,6}\s+\S/.test(line))?.replace(/^\s*#{1,6}\s+/, '').trim();
            return {
                title: clip(title || '', 48) || '分镜表',
                headerText: lines.slice(start, firstShot).filter(line => line.trim()).map(line => line.trim()).join('\n'),
                rows: lines.slice(start, end).filter(isShotRow).map(line => line.trim()),
            };
        }
        return null;
    }

    function parseShotTable(text) {
        const lines = text.split(/\r?\n/);
        const shotId = /^(?:[A-Za-z]{1,8}\d+(?:[-_.]\d+)*|镜头?\s*[0-9０-９一二三四五六七八九十]+|【\d+】|\d+)$/;
        // Copying a rendered Markdown table from a viewer often puts TSV (tabs) on the
        // clipboard, with both the pipe separators and Markdown separator row removed.
        // Recognize that form by its 镜号 header and consistently numbered first column.
        for (let i = 0; i < lines.length; i++) {
            const headerCells = lines[i].split('\t').map(cell => cell.trim());
            if (headerCells.length < 2 || !headerCells[0].includes('镜号')) continue;
            let end = i + 1;
            while (end < lines.length && !lines[end].trim()) end++;
            if (end < lines.length) {
                const separatorCells = lines[end].split('\t').map(cell => cell.trim());
                if (separatorCells.length === headerCells.length && separatorCells.every(cell => /^:?-{2,}:?$/.test(cell))) end++;
            }
            const rows = [];
            for (; end < lines.length; end++) {
                const value = lines[end].trim();
                if (!value) break;
                const cells = value.split('\t').map(cell => cell.trim());
                if (cells.length !== headerCells.length || !shotId.test(cells[0]) || cells.slice(1).every(cell => !cell)) break;
                rows.push(`| ${cells.join(' | ')} |`);
            }
            if (rows.length) {
                const stray = lines.some((line, index) => index !== i && (index < i || index >= end)
                    && line.trim() && !/^\s*#{1,6}\s/.test(line) && !shotTableTitle(line));
                if (!stray) {
                    const title = lines.slice(0, i).map(shotTableTitle).find(Boolean)
                        || lines.slice(0, i).find(line => /^\s*#{1,6}\s+\S/.test(line))?.replace(/^\s*#{1,6}\s+/, '').trim();
                    return {
                        title: clip(title || '', 48) || '分镜表',
                        headerText: `| ${headerCells.join(' | ')} |`,
                        rows,
                    };
                }
            }
        }
        return parseMarkdownShotTable(lines, shotId);
    }

    function planTableChapter(table, text, limit) {
        const sourceLimit = limit - 280;
        const total = table.rows.length;
        const headerSize = size(table.headerText) + 1;
        const batches = [];
        let next = 1;
        let rows = [];
        let rowsSize = 0;
        const flush = () => {
            if (!rows.length) return;
            batches.push({
                part: table.headerText ? `${table.headerText}\n${rows.join('\n')}` : rows.join('\n'),
                partIndex: 1,
                table: true,
                numbers: Array.from({ length: rows.length }, (_, i) => next + i),
                partStart: 1,
                partShots: total,
            });
            next += rows.length;
            rows = [];
            rowsSize = 0;
        };
        table.rows.forEach((row, i) => {
            const rowSize = size(row) + 1;
            if (headerSize + rowSize > sourceLimit) {
                throw new ImportError('shot_row_too_long', {
                    message: trf('novel.shotRowTooLong', { row: i + 1, chars: size(row) }),
                });
            }
            if (rows.length >= SHOTS_PER_BATCH || headerSize + rowsSize + rowSize > sourceLimit) flush();
            rows.push(row);
            rowsSize += rowSize;
        });
        flush();
        return { title: table.title, text, batches, totalShots: total, shots: new Map(), characters: new Map(), scenes: new Map() };
    }

    function planChapters(text, limit, requested) {
        const table = parseShotTable(text);
        if (table) {
            if (requested !== null && requested !== table.rows.length) {
                throw new ImportError('shot_count', {
                    message: trf('novel.shotTableMismatch', { detected: table.rows.length, requested }),
                });
            }
            return [planTableChapter(table, text, limit)];
        }
        // Keep every source span, including any prologue before the first recognized heading.
        const headings = [...text.matchAll(HEADING)];
        const sourceLimit = limit - 280;
        const chapters = headings.length ? headings.map((heading, i) => ({
            title: heading[1].trim(), text: text.slice(i === 0 ? 0 : heading.index, headings[i + 1]?.index),
        })) : splitText(text, sourceLimit).map((part, i, parts) => ({
            title: parts.length === 1 ? '故事分镜' : `段落组 ${i + 1}`, text: part,
        }));
        const parts = chapters.map(chapter => splitText(chapter.text, sourceLimit));
        const partCount = parts.reduce((sum, list) => sum + list.length, 0);
        if (requested !== null && requested < partCount) {
            throw new ImportError('shot_count', { message: trf('novel.shotMinimum', { count: partCount }) });
        }
        let partIndex = 0;
        return chapters.map((chapter, i) => {
            let next = 1;
            const batches = parts[i].flatMap((part, j) => {
                const count = requested === null ? Math.min(6, 3 + Math.floor(size(part) / 1000))
                    : Math.floor(requested / partCount) + Number(partIndex < requested % partCount);
                partIndex++;
                const plan = [];
                const partEnd = next + count - 1;
                for (let from = next; from <= partEnd; from += SHOTS_PER_BATCH) {
                    const numbers = Array.from({ length: Math.min(SHOTS_PER_BATCH, partEnd - from + 1) }, (_, i) => from + i);
                    plan.push({ part, partIndex: j + 1, numbers, partStart: next, partShots: count });
                }
                next = partEnd + 1;
                return plan;
            });
            return { ...chapter, batches, totalShots: next - 1, shots: new Map(), characters: new Map(), scenes: new Map() };
        });
    }

    function remainingImportFootprints(chapters, layout) {
        const bottom = (chapters.length - 1) * IMPORT_CHAPTER_STEP + layout.rowHeight;
        const footprints = new Array(chapters.length);
        let widest = 1;
        for (let i = chapters.length - 1; i >= 0; i--) {
            widest = Math.max(widest, chapters[i].totalShots);
            const top = i === 0 ? IMPORT_SUMMARY.y : i * IMPORT_CHAPTER_STEP;
            footprints[i] = { x: IMPORT_NOTE.x, y: top, w: (widest - 1) * layout.stride + layout.rightEdge - IMPORT_NOTE.x, h: bottom - top };
        }
        return footprints;
    }

    function firstClearCoordinate(start, blocked) {
        let point = start;
        for (const [left, right] of blocked.sort((a, b) => a[0] - b[0])) {
            if (point <= left) break;
            if (point < right) point = right;
        }
        return point;
    }

    function measureImportRects(nodes, elements, fallback) {
        const dimensions = new Map();
        for (const el of elements) {
            const w = el.offsetWidth;
            const h = el.offsetHeight;
            if (w > 0 && h > 0) dimensions.set(el.dataset.id, { w, h });
        }
        return nodes.filter(Boolean).map(node => {
            const size = dimensions.get(String(node.id));
            return size ? { x: node.x || 0, y: node.y || 0, ...size } : fallback(node);
        });
    }

    function findNovelImportOrigin(desired, footprint, occupied, gap = 64) {
        const left = desired.x + footprint.x;
        const top = desired.y + footprint.y;
        const blockedX = [];
        const blockedY = [];
        let collision = false;
        for (const rect of occupied) {
            const x = Number(rect.x);
            const y = Number(rect.y);
            const w = Number(rect.w ?? rect.width);
            const h = Number(rect.h ?? rect.height);
            if (w <= 0 || h <= 0) continue;
            const [l, t, r, b] = [x - gap, y - gap, x + w + gap, y + h + gap];
            if (![l - footprint.w, t - footprint.h, r, b].every(Number.isFinite)) continue;
            const overlapsX = left < r && left + footprint.w > l;
            const overlapsY = top < b && top + footprint.h > t;
            if (overlapsX) blockedY.push([t - footprint.h, b]);
            if (overlapsY) blockedX.push([l - footprint.w, r]);
            if (overlapsX && overlapsY) collision = true;
        }
        if (!collision) return desired;
        const nextLeft = firstClearCoordinate(left, blockedX);
        const nextTop = firstClearCoordinate(top, blockedY);
        const down = nextTop - top;
        const sideways = nextLeft - left;
        return down <= sideways ? { x: desired.x, y: nextTop - footprint.y } : { x: nextLeft - footprint.x, y: desired.y };
    }

    function storyboardMessage(job, chapter, batch) {
        const from = Math.floor(100 * (batch.numbers[0] - batch.partStart) / batch.partShots);
        const to = Math.ceil(100 * (batch.numbers.at(-1) - batch.partStart + 1) / batch.partShots);
        const prefix = `章节：${clip(chapter.title, 48)}\n文本段：${batch.partIndex}\n本批只返回 ${batch.numbers.length} 条分镜，镜头编号：${batch.numbers.join('、')}。shots 数组须使用这些编号，不要返回整章或已完成的镜头。\n剧情进度：本批约覆盖本段 ${from}%–${to}%；按原文情节先后推进。\n`;
        const body = `\n${batch.table ? '分镜表' : '正文'}：\n${batch.part}`;
        let room = Math.min(240, job.limit - size(prefix) - size(body));
        if (room < 0) throw new ImportError('local_length_limit');
        let notes = '';
        const characters = [...job.characters.values(), ...chapter.characters.values()];
        const referenced = new Set();
        for (const { name, description } of characters) {
            if (!name || referenced.has(name) || !batch.part.includes(name)) continue;
            const line = `沿用人设：${clip(name, 22)}／${clip(description, 52)}\n`;
            if (size(line) > room) continue;
            notes += line;
            room -= size(line);
            referenced.add(name);
        }
        const previous = [];
        for (let number = batch.numbers[0] - 1; number >= Math.max(1, batch.numbers[0] - SHOTS_PER_BATCH) && previous.length < 2; number--) {
            const shot = chapter.shots.get(number);
            if (shot) previous.unshift(`${number}：${clip(shot.title, 20)}`);
        }
        const seen = previous.length ? `已写的镜头：${previous.join('；')}\n` : '';
        if (size(seen) <= room) notes += seen;
        return prefix + notes + body;
    }

    async function readLocalLimit() {
        try {
            const response = await fetch('/api/novel-import/limits');
            const data = await response.json();
            if (!response.ok || !Number.isSafeInteger(data.max_message_chars) || data.max_message_chars < 360) throw new Error();
            return Math.min(MAX_MESSAGE, data.max_message_chars);
        } catch {
            throw new ImportError('limits');
        }
    }

    async function completion(message, system, selection) {
        let response;
        try {
            response = await fetch('/api/canvas-llm', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...selection, message, system_prompt: system, diagnostics: true, messages: [] }),
            });
        } catch {
            throw new ImportError('local_connection');
        }
        const data = await response.json().catch(() => null);
        if (!response.ok) {
            const detail = data?.detail;
            const code = detail?.code || ({ 520: 'upstream_gateway_error', 524: 'upstream_gateway_timeout', 504: 'upstream_gateway_timeout' })[response.status];
            throw new ImportError(code, { status: response.status, meta: detail?.diagnostics, wait: detail?.retry_after });
        }
        if (!data) throw new ImportError('upstream_response_format', { status: response.status });
        return data;
    }

    // Keep the old importer's tolerance for surrounding prose, trailing commas, bare newlines and quotes.
    // Never invent missing brackets or shots, and never surface the model's raw text in an error.
    function readJsonObject(text) {
        const clean = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
        try { return JSON.parse(clean); } catch { /* Try a bounded repair of a complete object. */ }
        const start = clean.indexOf('{');
        const end = clean.lastIndexOf('}');
        if (start < 0 || end <= start) return undefined;
        const source = clean.slice(start, end + 1);
        let result = '';
        let inside = false;
        let escaped = false;
        for (let i = 0; i < source.length; i++) {
            const char = source[i];
            if (escaped) { escaped = false; result += char; continue; }
            if (inside && char === '\\') { escaped = true; result += char; continue; }
            if (char === '"' || (!inside && char === ',')) {
                let next = i + 1;
                while (next < source.length && /\s/.test(source[next])) next++;
                if (!inside && char === ',' && /[}\]]/.test(source[next] || '')) continue;
                if (inside && char === '"' && !/[:,}\]]/.test(source[next] || '')) { result += '\\"'; continue; }
                if (char === '"') inside = !inside;
            }
            result += inside && char.charCodeAt(0) < 32 ? JSON.stringify(char).slice(1, -1) : char;
        }
        try { return JSON.parse(result); } catch { return undefined; }
    }

    const replyMeta = data => ({ status: 200, meta: data.diagnostics, usage: data.raw_usage });

    function parseStoryboard(data) {
        const meta = replyMeta(data);
        if (data.diagnostics?.finish_reason === 'content_filter') throw new ImportError('content_filter', meta);
        if (data.diagnostics?.finish_reason === 'length') throw new ImportError('output_limit', meta);
        const value = typeof data.text === 'string' ? data.text.trim() : '';
        if (!value) throw new ImportError('upstream_empty', meta);
        const result = readJsonObject(value);
        if (result === undefined) throw new ImportError('invalid_storyboard_json', meta);
        if (!Array.isArray(result?.shots)) throw new ImportError('invalid_storyboard_shape', meta);
        return result;
    }

    function inspectShots(shots, numbers, requireNumbers) {
        const accepted = new Map();
        const badTitles = new Set();
        const badPrompts = new Set();
        const expected = new Set(numbers);
        const seen = new Set();
        const hasNumbers = shots.some(shot => shot?.shot_number !== undefined);
        const usePositions = !hasNumbers && !requireNumbers && shots.length === numbers.length;
        let badNumbers = false;
        let unmappedTitles = 0;
        let unmappedPrompts = 0;

        shots.forEach((shot, i) => {
            const field = key => typeof shot?.[key] === 'string' ? shot[key].trim() : '';
            const title = field('title');
            const prompt_zh = field('prompt_zh');
            const prompt_en = field('prompt_en');
            const hasPrompt = Boolean(prompt_zh || prompt_en);
            const raw = shot?.shot_number;
            const number = usePositions ? numbers[i] : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw) : raw;
            if (!expected.has(number)) {
                if (hasNumbers) badNumbers = true;
                if (!title) unmappedTitles++;
                if (!hasPrompt) unmappedPrompts++;
                return;
            }
            if (seen.has(number)) {
                badNumbers = true;
                accepted.delete(number);
                return;
            }
            seen.add(number);
            if (!title) badTitles.add(number);
            if (!hasPrompt) badPrompts.add(number);
            if (title && hasPrompt) {
                accepted.set(number, { title, prompt_zh, prompt_en, shot_size: field('shot_size') || 'WS', camera: field('camera') || 'Static' });
            }
        });
        // Positional legacy replies are all-or-nothing. Never infer positions in a partial repair.
        if (usePositions && accepted.size !== numbers.length) accepted.clear();
        return { accepted, badTitles, badPrompts, badNumbers, unmappedTitles, unmappedPrompts, missingNumbers: requireNumbers && !hasNumbers };
    }

    function incompleteBatchMessage(received, numbers, missing, assessment) {
        const issues = [];
        if (received !== numbers.length) issues.push(trf('novel.outputCountMismatch', { requested: numbers.length, received }));
        if (assessment.badTitles.size) issues.push(trf('novel.outputMissingTitles', { numbers: numbers.filter(n => assessment.badTitles.has(n)).join('、') }));
        if (assessment.badPrompts.size) issues.push(trf('novel.outputMissingPrompts', { numbers: numbers.filter(n => assessment.badPrompts.has(n)).join('、') }));
        if (assessment.unmappedTitles) issues.push(trf('novel.outputUnmappedTitles', { count: assessment.unmappedTitles }));
        if (assessment.unmappedPrompts) issues.push(trf('novel.outputUnmappedPrompts', { count: assessment.unmappedPrompts }));
        if (assessment.missingNumbers) issues.push(trf('novel.outputRequireNumbers'));
        if (assessment.badNumbers) issues.push(trf('novel.outputBadNumbers'));
        issues.push(trf('novel.outputMissingShots', { numbers: missing.join('、') }));
        return issues.join(' ');
    }

    const orderedShots = chapter => Array.from({ length: chapter.totalShots }, (_, i) => chapter.shots.get(i + 1));

    function collect(target, list) {
        for (const entry of Array.isArray(list) ? list : []) {
            if (typeof entry?.name !== 'string' || typeof entry.description !== 'string') continue;
            const name = entry.name.trim();
            if (name && !target.has(name)) target.set(name, { name, description: entry.description.trim() });
        }
    }

    function narrowNextBatch(chapter, batch) {
        if (batch.numbers.length <= 1) return false;
        const middle = Math.ceil(batch.numbers.length / 2);
        chapter.batches.splice(0, 1, { ...batch, numbers: batch.numbers.slice(0, middle) }, { ...batch, numbers: batch.numbers.slice(middle) });
        return true;
    }

    async function buildChapter(job, chapter, request, progress, isCurrent) {
        while (chapter.batches.length) {
            if (!isCurrent()) throw new ImportError('canvas_changed');
            const batch = chapter.batches[0];
            const numbers = batch.numbers;
            progress(trf('novel.analyze', { chapter: job.current + 1, total: job.chapters.length, numbers: numbers.join('、'), accepted: chapter.shots.size, shots: chapter.totalShots }));
            const system = `${SHOT_SCHEMA}${batch.repair ? '\n上次回复未通过校验。核对 shots 条数和编号，不要返回本批之外的镜头。' : ''}\n只提本段涉及的角色与场景。${batch.compact
                ? '使用简短词组；每镜中文最多 55 字、英文最多 20 词。只在必要时新增 1 个人设或场景。'
                : '角色/场景描述各不超过 45 字；每镜中文最多 120 字、英文最多 40 词。'}`;
            const message = storyboardMessage(job, chapter, batch);
            try {
                const data = await request(message, system);
                if (!isCurrent()) throw new ImportError('canvas_changed');
                const result = parseStoryboard(data);
                const assessment = inspectShots(result.shots, numbers, Boolean(batch.requireNumbers));
                for (const [number, shot] of assessment.accepted) chapter.shots.set(number, shot);
                const missing = numbers.filter(number => !chapter.shots.has(number));
                if (missing.length) {
                    if (assessment.accepted.size) batch.requireNumbers = true;
                    batch.numbers = missing;
                    throw new ImportError('incomplete_storyboard', {
                        ...replyMeta(data), message: incompleteBatchMessage(result.shots.length, numbers, missing, assessment),
                    });
                }
                // References describe the entire reply. A filtered reply is only trusted for its validated shots.
                if (result.shots.length === numbers.length) {
                    collect(chapter.characters, result.characters);
                    collect(chapter.scenes, result.scenes);
                } else {
                    job.adjustedBatches++;
                    job.lastAdjustment = { chapter: job.current + 1, numbers: numbers.join('、'), requested: numbers.length, received: result.shots.length };
                }
                chapter.batches.shift();
            } catch (err) {
                if (err.code === 'output_limit') {
                    if (narrowNextBatch(chapter, batch)) continue;
                    if (!batch.compact) { batch.compact = true; continue; }
                }
                if (err.code === 'upstream_rate_limit' && !batch.rateRetried && Number.isSafeInteger(err.wait) && err.wait >= 0 && err.wait <= 8) {
                    batch.rateRetried = true;
                    progress(trf('novel.rateRetry', { chapter: job.current + 1, seconds: err.wait }));
                    await new Promise(resolve => setTimeout(resolve, err.wait * 1000));
                    continue;
                }
                // A timed-out request may already have been billed. Only narrow the next manual attempt.
                if (['upstream_read_timeout', 'upstream_gateway_timeout'].includes(err.code)) {
                    batch.compact = true;
                    narrowNextBatch(chapter, batch);
                }
                if (['incomplete_storyboard', 'invalid_storyboard_json', 'invalid_storyboard_shape', 'upstream_empty'].includes(err.code)) batch.repair = true;
                if (err instanceof ImportError) err.batchNumbers = numbers;
                throw err;
            }
        }
    }

    const refsText = (values, bullet) => [...values].map(({ name, description }) => `${bullet}${name}：${description}`).join('\n') || '（无）';
    const tableCell = value => value.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');

    function chapterCard(chapter, number) {
        // The existing toolbar exporter extracts chapter titles from this header.
        return `【第 ${number} 章: ${chapter.title}】\n\n${chapter.text}\n\n【本章人设】\n${refsText(chapter.characters.values(), '• ')}\n\n【本章场景】\n${refsText(chapter.scenes.values(), '• ')}`;
    }

    function exportMarkdown(job) {
        const chapters = job.chapters.slice(0, job.current);
        const md = [`# 📖 《${job.title}》分镜脚本`];
        if (job.current < job.chapters.length) md.push(`> 未完成：已生成 ${job.current}/${job.chapters.length} 章。`);
        let number = 0;
        chapters.forEach((chapter, i) => md.push(
            `## 🎬 第 ${i + 1} 章：${chapter.title}`,
            `> **本章原文**\n${chapter.text.split(/\r?\n/).map(line => `> ${line}`).join('\n')}`,
            '| 序号 | 分镜标题 / 画面动作 | 景别 | 运镜 | 画面提示词 (Prompt) |\n| :--- | :--- | :--- | :--- | :--- |\n' +
                orderedShots(chapter).map(shot => `| 【${++number}】 | ${tableCell(shot.title)} | ${tableCell(shot.shot_size)} | ${tableCell(shot.camera)} | ${tableCell(shot.prompt_zh || shot.prompt_en)} |`).join('\n'),
            '---',
        ));
        md.push(`## 👥 全局角色人设表\n\n${refsText(job.characters.values(), '* ')}`, `## 🗺️ 全局环境场景表\n\n${refsText(job.scenes.values(), '* ')}`);
        return md.join('\n\n') + '\n';
    }

    function presentError(err, job, selection) {
        const errInfo = err instanceof ImportError ? err : new ImportError('unexpected');
        const meta = errInfo.meta || {};
        const details = [meta.provider || selection.provider, meta.model || selection.model].filter(Boolean).map(value => clip(value, 70));
        if (errInfo.status) details.push(`HTTP ${errInfo.status}`);
        if (Number.isFinite(meta.elapsed_ms)) details.push(trf('novel.duration', { value: (meta.elapsed_ms / 1000).toFixed(1) }));
        if (Number.isFinite(meta.message_chars)) details.push(trf('novel.inputChars', { value: meta.message_chars }));
        if (Number.isFinite(meta.output_chars)) details.push(trf('novel.outputChars', { value: meta.output_chars }));
        if (Number.isFinite(errInfo.usage?.completion_tokens)) details.push(trf('novel.outputTokens', { value: errInfo.usage.completion_tokens }));
        if (meta.finish_reason) details.push(trf('novel.finishReason', { value: clip(meta.finish_reason, 24) }));
        const delay = Number.isSafeInteger(errInfo.wait) && errInfo.wait > 0 ? ` ${trf('novel.waitHint', { seconds: errInfo.wait })}` : '';
        const chapter = job && Math.min(job.current + 1, job.chapters.length);
        const phase = !job ? trf('novel.prepareFailed') : job.pendingSave ? trf('novel.savePaused', { chapter: job.pendingSave })
            : errInfo.batchNumbers ? trf('novel.batchPaused', { chapter, numbers: errInfo.batchNumbers.join('、') })
            : trf('novel.chapterPaused', { chapter });
        return `${trf('novel.diagnostic', { phase, message: errInfo.message })}${details.length ? ` (${details.join(' · ')})` : ''}${delay}`;
    }

    function createModal(adapter) {
        const el = id => document.getElementById(`novel${id}`);
        let job;
        let running = false;
        const retryByProvider = new Map();

        const progress = text => { el('OverlayProgressText').textContent = text; };
        const publish = () => {
            root.lastImportedTitle = job.title;
            root.lastImportedMarkdown = exportMarkdown(job);
            el('ExportMdBtn').style.display = 'flex';
        };
        const isComplete = () => Boolean(job && !job.pendingSave && job.current === job.chapters.length);
        const close = () => el('ImportModal').classList.remove('open');
        function setControls() {
            const complete = isComplete();
            for (const id of ['TextArea', 'FileInput', 'ShotCountMode', 'ShotCount', 'ImageEngine']) el(id).disabled = running || Boolean(job);
            for (const id of ['LlmProviderSelect', 'LlmModelSelect']) el(id).disabled = running || complete;
            el('StartBtn').disabled = running;
            el('StartBtn').onclick = complete ? close : running ? null : run;
            el('StartBtn').textContent = running ? trf('novel.running') : complete ? trf('novel.done') : job?.pendingSave ? trf('novel.retrySave')
                : job ? trf('novel.retryChapter', { chapter: job.current + 1 }) : trf('novel.start');
            el('ResetBtn').style.display = job && !running ? 'inline-flex' : 'none';
        }

        async function persistChapter(isCurrent) {
            if (!isCurrent()) throw new ImportError('canvas_changed');
            progress(trf('novel.saving', { chapter: job.pendingSave }));
            try {
                adapter.render();
                if (!await adapter.save()) throw new Error();
            } catch {
                throw new ImportError('canvas_save');
            }
            if (!isCurrent()) throw new ImportError('canvas_changed');
            job.pendingSave = 0;
        }

        async function run() {
            if (running || isComplete()) return;
            const canvasKey = adapter.canvasKey();
            const selection = { provider: el('LlmProviderSelect').value, model: el('LlmModelSelect').value };
            const text = el('TextArea').value;
            if (!canvasKey || !text.trim() || ((!job || job.current < job.chapters.length) && (!selection.provider || !selection.model))) {
                root.alert(trf('novel.needsInput'));
                return;
            }
            const remaining = Math.ceil(((retryByProvider.get(selection.provider) || 0) - Date.now()) / 1000);
            if (!job?.pendingSave && remaining > 0) {
                el('ProgressText').textContent = trf('novel.waitProvider', { seconds: remaining });
                el('Progress').style.display = 'block';
                return;
            }
            if (remaining <= 0) retryByProvider.delete(selection.provider);
            const isCurrent = () => adapter.canvasKey() === canvasKey;
            running = true;
            setControls();
            el('Progress').style.display = 'none';
            el('LoadingOverlay').style.display = 'flex';
            progress(trf('novel.planning'));
            try {
                if (!job) {
                    const requested = el('ShotCountMode').value === 'custom' ? Number(el('ShotCount').value) : null;
                    if (requested !== null && (!Number.isSafeInteger(requested) || requested < 3 || requested > MAX_MANUAL_SHOTS)) {
                        throw new ImportError('shot_count', { message: trf('novel.shotRange', { max: MAX_MANUAL_SHOTS }) });
                    }
                    const limit = await readLocalLimit();
                    if (!isCurrent()) throw new ImportError('canvas_changed');
                    const chapters = planChapters(text, limit, requested);
                    const requests = chapters.reduce((total, chapter) => total + chapter.batches.length, 0);
                    if (requests >= BASE_REQUEST_BUDGET && !root.confirm(trf('novel.largeImportConfirm', {
                        chapters: chapters.length, shots: chapters.reduce((total, chapter) => total + chapter.totalShots, 0), requests,
                    }))) {
                        el('ProgressText').textContent = trf('novel.largeImportDeclined');
                        return;
                    }
                    job = {
                        canvasKey, chapters, current: 0, placedShots: 0, pendingSave: 0, limit,
                        requestBudget: Math.max(requests, BASE_REQUEST_BUDGET), adjustedBatches: 0, lastAdjustment: null,
                        title: el('FileInput').files[0]?.name?.replace(/\.(?:txt|md)$/i, '') || '故事分镜脚本',
                        footprints: remainingImportFootprints(chapters, adapter.layout),
                        basePoint: null,
                        summaryBase: null,
                        imageEngine: el('ImageEngine').value,
                        characters: new Map(), scenes: new Map(),
                    };
                }
                if (job.canvasKey !== canvasKey) throw new ImportError('canvas_changed');
                let sent = 0;
                const request = (message, system) => {
                    if (sent >= job.requestBudget) throw new ImportError('request_budget', {
                        message: trf('novel.requestBudget', { count: job.requestBudget }),
                    });
                    sent++;
                    return completion(message, system, selection);
                };
                if (job.pendingSave) await persistChapter(isCurrent);
                while (job.current < job.chapters.length) {
                    const chapter = job.chapters[job.current];
                    await buildChapter(job, chapter, request, progress, isCurrent);
                    if (!isCurrent()) throw new ImportError('canvas_changed');
                    const shots = orderedShots(chapter);
                    if (shots.some(shot => !shot)) throw new ImportError('invalid_storyboard_order');
                    const preferred = job.basePoint ?? adapter.origin();
                    job.basePoint = findNovelImportOrigin(preferred, job.footprints[job.current], adapter.occupiedRects());
                    job.summaryBase ??= job.basePoint;
                    adapter.appendChapter({
                        number: job.current + 1, title: chapter.title, reference: chapterCard(chapter, job.current + 1),
                        shots, start: job.placedShots + 1, basePoint: job.basePoint, imageEngine: job.imageEngine,
                    });
                    collect(job.characters, [...chapter.characters.values()]);
                    collect(job.scenes, [...chapter.scenes.values()]);
                    job.current++;
                    job.placedShots += shots.length;
                    job.pendingSave = job.current;
                    if (job.current === job.chapters.length) {
                        const basePoint = findNovelImportOrigin(job.summaryBase, IMPORT_SUMMARY, adapter.occupiedRects(), 48);
                        adapter.appendSummary({ basePoint, reference: `# 📖 《${job.title}》故事全局汇总表\n\n## 👥 全局角色人设表\n${refsText(job.characters.values(), '• ')}\n\n## 🗺️ 全局环境场景表\n${refsText(job.scenes.values(), '• ')}` });
                    }
                    if (job.current === 1 && (job.basePoint.x !== preferred.x || job.basePoint.y !== preferred.y)) {
                        adapter.focusImport?.({ x: job.basePoint.x + 200, y: job.basePoint.y + 190 });
                    }
                    await persistChapter(isCurrent);
                }
                const done = trf('novel.complete', { chapters: job.current, shots: job.placedShots });
                const last = job.lastAdjustment;
                el('ProgressText').textContent = last
                    ? `${done} ${trf('novel.adjustedBatches', { count: job.adjustedBatches, chapter: last.chapter, numbers: last.numbers })} ${trf('novel.outputCountMismatch', last)}`
                    : done;
            } catch (err) {
                if (['upstream_rate_limit', 'upstream_gateway_error', 'upstream_gateway_timeout'].includes(err.code) && Number.isSafeInteger(err.wait) && err.wait > 0) {
                    retryByProvider.set(selection.provider, Date.now() + err.wait * 1000);
                }
                el('ProgressText').textContent = presentError(err, job, selection);
            } finally {
                if (job?.current && isCurrent()) publish();
                running = false;
                el('LoadingOverlay').style.display = 'none';
                el('Progress').style.display = 'block';
                setControls();
            }
        }

        function open() {
            if (running || (job && !isComplete() && job.canvasKey === adapter.canvasKey())) {
                el('ImportModal').classList.add('open');
                return;
            }
            job = null;
            el('TextArea').value = '';
            el('FileInput').value = '';
            el('Progress').classList.remove('hidden');
            el('Progress').style.display = 'none';
            el('ExportMdBtn').style.display = 'none';
            el('ShotCountMode').value = 'auto';
            const setCountMode = () => { el('ShotCount').style.display = el('ShotCountMode').value === 'custom' ? 'block' : 'none'; };
            el('ShotCountMode').onchange = setCountMode;
            setCountMode();
            const provider = el('LlmProviderSelect');
            const model = el('LlmModelSelect');
            const active = adapter.resolveChatProviderId();
            const saved = readLlmSelection();
            provider.innerHTML = adapter.chatProviderOptions(active)
                || `<option value="" disabled selected>${trf('canvas.noApiProviders')}</option>`;
            if(selectableOption(provider, saved?.provider)) provider.value = saved.provider;
            const refreshModels = id => {
                model.innerHTML = selectableOption(provider, id)
                    ? adapter.chatModelOptions(adapter.resolveChatModel('', id), id)
                    : `<option value="" disabled selected>${trf('canvas.noModelsHint')}</option>`;
            };
            refreshModels(provider.value);
            if(saved?.provider === provider.value && selectableOption(model, saved?.model)) model.value = saved.model;
            provider.onchange = () => {
                refreshModels(provider.value);
                rememberLlmSelection(provider, model);
            };
            model.onchange = () => rememberLlmSelection(provider, model);
            el('FileInput').onchange = async event => {
                const file = event.target.files[0];
                if (!file) return;
                try {
                    const text = await file.text();
                    if (!running && !job && el('FileInput').files[0] === file) el('TextArea').value = text;
                } catch { root.alert(trf('novel.badFile')); }
            };
            el('StartBtn').onclick = run;
            el('ResetBtn').onclick = () => {
                if (!job || running) return;
                if (!isComplete() && !root.confirm(trf('novel.discard'))) return;
                job = null;
                open();
            };
            setControls();
            el('ImportModal').classList.add('open');
            adapter.refreshIcons();
        }

        return { open, close };
    }

    root.NovelStoryboard = { createModal, measureImportRects, layouts: IMPORT_LAYOUTS, chapterStep: IMPORT_CHAPTER_STEP, note: IMPORT_NOTE, summary: IMPORT_SUMMARY };
})(window);
