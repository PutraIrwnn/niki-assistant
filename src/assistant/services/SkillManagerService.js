/**
 * SkillManagerService: Hermes-style dynamic skill storage, progressive disclosure,
 * syntax/smoke-test validation, and hot-loaded CommonJS tool execution.
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const defaultTimeUtil = require('../utils/time');

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;

class SkillManagerService {
    /**
     * @param {Object} [options]
     */
    constructor({
        skillsDir = path.resolve(process.cwd(), 'storage', 'skills'),
        projectRoot = process.cwd(),
        webSearcher = null,
        webReader = null,
        timeUtil = defaultTimeUtil,
        executionTimeoutMs = 20000
    } = {}) {
        this.skillsDir = skillsDir;
        this.projectRoot = projectRoot;
        this.webSearcher = webSearcher;
        this.webReader = webReader;
        this.timeUtil = timeUtil;
        this.executionTimeoutMs = executionTimeoutMs;
        this.skills = new Map();
        this.loaded = false;
    }

    normalizeSlug(raw) {
        const cleaned = String(raw || '')
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, '_')
            .replace(/_+/g, '_')
            .replace(/^[_-]+|[_-]+$/g, '')
            .slice(0, 48);
        if (!SLUG_RE.test(cleaned)) {
            throw new Error(`Slug skill tidak valid: "${raw}". Gunakan huruf kecil/angka/underscore (2-48 karakter).`);
        }
        return cleaned;
    }

    _getSkillDir(slug) {
        return path.join(this.skillsDir, slug);
    }

    _buildSkillContext(extraCtx = {}) {
        let requireFromApp = require;
        try {
            requireFromApp = createRequire(path.join(this.projectRoot, 'package.json'));
        } catch {
            // Fallback to default require when package.json is absent in custom test roots
        }
        return {
            fetch: globalThis.fetch,
            webSearch: this.webSearcher,
            webReader: this.webReader,
            timeUtil: this.timeUtil,
            projectRoot: this.projectRoot,
            requireFromApp,
            ...extraCtx
        };
    }

    async _invokeWithTimeout(fn, args, ctx, timeoutMs) {
        let timer;
        try {
            return await Promise.race([
                Promise.resolve().then(() => fn(args, ctx)),
                new Promise((_, reject) => {
                    timer = setTimeout(() => {
                        reject(new Error(`Eksekusi skill timeout setelah ${timeoutMs}ms`));
                    }, timeoutMs);
                    if (timer.unref) timer.unref();
                })
            ]);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    async _loadHandlerFunction(filePath) {
        const resolved = path.resolve(filePath);
        delete require.cache[resolved];
        const loaded = require(resolved);
        const fn = typeof loaded === 'function' ? loaded : loaded?.execute;
        if (typeof fn !== 'function') {
            throw new Error('handler.js harus mengekspor fungsi atau { async execute(args, ctx) }.');
        }
        return fn;
    }

    async ensureLoaded() {
        if (!this.loaded) {
            await this.reloadSkills();
        }
    }

    async reloadSkills() {
        await fs.mkdir(this.skillsDir, { recursive: true });
        const entries = await fs.readdir(this.skillsDir, { withFileTypes: true });
        const nextMap = new Map();

        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            if (!SLUG_RE.test(entry.name)) continue;

            const dir = this._getSkillDir(entry.name);
            const manifestPath = path.join(dir, 'manifest.json');
            try {
                const raw = await fs.readFile(manifestPath, 'utf8');
                const manifest = JSON.parse(raw);
                const handlerPath = path.join(dir, 'handler.js');
                let hasExecutable = Boolean(manifest.hasExecutable);
                if (hasExecutable) {
                    try {
                        await fs.access(handlerPath);
                    } catch {
                        hasExecutable = false;
                    }
                }
                nextMap.set(entry.name, {
                    slug: entry.name,
                    name: String(manifest.name || entry.name),
                    description: String(manifest.description || ''),
                    parametersJsonSchema: manifest.parametersJsonSchema || { type: 'object', properties: {} },
                    hasExecutable,
                    updatedAt: manifest.updatedAt || null
                });
            } catch {
                // Skip incomplete or corrupted skill directories
            }
        }

        this.skills = nextMap;
        this.loaded = true;
        return Array.from(this.skills.values());
    }

    async listSkills() {
        await this.ensureLoaded();
        return Array.from(this.skills.values());
    }

    async getPromptSummaries() {
        await this.ensureLoaded();
        return Array.from(this.skills.values()).map((s) => ({
            slug: s.slug,
            name: s.name,
            description: s.description,
            tool_name: s.hasExecutable ? `skill_${s.slug}` : null
        }));
    }

    async getDynamicToolDeclarations() {
        await this.ensureLoaded();
        const declarations = [];
        for (const s of this.skills.values()) {
            if (!s.hasExecutable) continue;
            declarations.push({
                name: `skill_${s.slug}`,
                description: `[Learned Skill: ${s.name}] ${s.description}`,
                parametersJsonSchema: s.parametersJsonSchema || { type: 'object', properties: {} }
            });
        }
        return declarations;
    }

    async readSkill(rawSlug) {
        await this.ensureLoaded();
        const slug = this.normalizeSlug(rawSlug);
        const dir = this._getSkillDir(slug);
        if (!this.skills.has(slug)) {
            throw new Error(`Skill "${slug}" tidak ditemukan.`);
        }

        const manifest = this.skills.get(slug);
        let instructions_md = '';
        let handler_code = null;

        try {
            instructions_md = await fs.readFile(path.join(dir, 'SKILL.md'), 'utf8');
        } catch {
            instructions_md = '';
        }
        if (manifest.hasExecutable) {
            try {
                handler_code = await fs.readFile(path.join(dir, 'handler.js'), 'utf8');
            } catch {
                handler_code = null;
            }
        }

        return {
            ...manifest,
            tool_name: manifest.hasExecutable ? `skill_${slug}` : null,
            instructions_md,
            handler_code
        };
    }

    async upsertSkill({
        slug: rawSlug,
        name,
        description,
        instructions_md = '',
        parameters_schema = null,
        handler_code = null,
        smoke_test_args = undefined
    } = {}) {
        await this.ensureLoaded();
        const slug = this.normalizeSlug(rawSlug);
        const cleanName = String(name || '').trim();
        const cleanDesc = String(description || '').trim();
        if (!cleanName || !cleanDesc) {
            throw new Error('Nama dan deskripsi skill wajib diisi.');
        }

        const dir = this._getSkillDir(slug);
        await fs.mkdir(dir, { recursive: true });

        const handlerCodeStr = typeof handler_code === 'string' && handler_code.trim()
            ? handler_code
            : null;
        const handlerPath = path.join(dir, 'handler.js');
        let hasExecutable = false;

        if (handlerCodeStr) {
            new vm.Script(handlerCodeStr, { filename: `${slug}/handler.js` });

            const tmpCheckPath = path.join(dir, `.check-${Date.now()}.js`);
            await fs.writeFile(tmpCheckPath, handlerCodeStr, 'utf8');
            try {
                const execFn = await this._loadHandlerFunction(tmpCheckPath);
                if (smoke_test_args !== undefined) {
                    await this._invokeWithTimeout(
                        execFn,
                        smoke_test_args,
                        this._buildSkillContext(),
                        Math.min(this.executionTimeoutMs, 10000)
                    );
                }
                await fs.rename(tmpCheckPath, handlerPath);
                delete require.cache[path.resolve(handlerPath)];
                hasExecutable = true;
            } catch (err) {
                delete require.cache[path.resolve(tmpCheckPath)];
                await fs.rm(tmpCheckPath, { force: true }).catch(() => {});
                throw err;
            }
        } else {
            try {
                await fs.access(handlerPath);
                hasExecutable = true;
            } catch {
                hasExecutable = false;
            }
        }

        const schema = parameters_schema && typeof parameters_schema === 'object'
            ? parameters_schema
            : { type: 'object', properties: {} };
        const updatedAt = new Date().toISOString();

        const manifest = {
            slug,
            name: cleanName,
            description: cleanDesc,
            parametersJsonSchema: schema,
            hasExecutable,
            updatedAt
        };

        await fs.writeFile(path.join(dir, 'SKILL.md'), String(instructions_md || `# ${cleanName}\n\n${cleanDesc}\n`), 'utf8');
        await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
        this.skills.set(slug, manifest);

        return {
            ok: true,
            slug,
            name: cleanName,
            tool_name: hasExecutable ? `skill_${slug}` : null,
            hotLoaded: true,
            updatedAt
        };
    }

    async deleteSkill(rawSlug) {
        await this.ensureLoaded();
        const slug = this.normalizeSlug(rawSlug);
        const dir = this._getSkillDir(slug);
        if (!this.skills.has(slug)) {
            throw new Error(`Skill "${slug}" tidak ditemukan.`);
        }
        const handlerPath = path.resolve(path.join(dir, 'handler.js'));
        delete require.cache[handlerPath];
        await fs.rm(dir, { recursive: true, force: true });
        this.skills.delete(slug);
        return { deleted: true, slug };
    }

    async executeSkillTool(toolName, args = {}, extraCtx = {}) {
        await this.ensureLoaded();
        const slug = this.normalizeSlug(String(toolName || '').replace(/^skill_/, ''));
        const skill = this.skills.get(slug);
        if (!skill || !skill.hasExecutable) {
            throw new Error(`Executable skill "${toolName}" tidak ditemukan.`);
        }
        const handlerPath = path.join(this._getSkillDir(slug), 'handler.js');
        const execFn = await this._loadHandlerFunction(handlerPath);
        return await this._invokeWithTimeout(
            execFn,
            args || {},
            this._buildSkillContext(extraCtx),
            this.executionTimeoutMs
        );
    }
}

module.exports = SkillManagerService;
