/**
 * SelfUpgradeService: Safe codebase inspection, syntax & staged-test verified core patches,
 * atomic file backups + rollback, gated npm install, and delayed PM2 reload/restart.
 */

const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const vm = require('node:vm');

const execFileAsync = promisify(execFile);

const BLOCKED_TOP_DIRS = new Set([
    'node_modules',
    '.git',
    'auth_info_baileys',
    'storage',
    '.agent',
    '.superpowers',
    'logs'
]);
const WRITABLE_TOP_DIRS = new Set(['src', 'tests']);
const WRITABLE_EXTS = new Set(['.js', '.json', '.md']);
const NPM_PKG_RE = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(@[a-z0-9-._~^>=<]+)?$/i;

function toPosixRel(relPath) {
    return String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

async function copyIfExists(srcPath, destPath) {
    try {
        await fs.cp(srcPath, destPath, { recursive: true });
        return true;
    } catch (err) {
        if (err && err.code === 'ENOENT') return false;
        throw err;
    }
}

class SelfUpgradeService {
    /**
     * @param {Object} [options]
     */
    constructor({
        projectRoot = process.cwd(),
        backupsDir = path.resolve(process.cwd(), 'storage', 'backups'),
        enableProcessRestart = false,
        pm2AppName = 'niki',
        testTimeoutMs = 45000,
        npmTimeoutMs = 90000,
        execFileImpl = null,
        testRunnerImpl = null
    } = {}) {
        this.projectRoot = path.resolve(projectRoot);
        this.backupsDir = path.resolve(backupsDir);
        this.enableProcessRestart = Boolean(enableProcessRestart);
        this.pm2AppName = pm2AppName;
        this.testTimeoutMs = testTimeoutMs;
        this.npmTimeoutMs = npmTimeoutMs;
        this.execFileImpl = execFileImpl || execFileAsync;
        this.testRunnerImpl = testRunnerImpl;
    }

    resolveSafePath(relPath, { allowWrite = false } = {}) {
        if (typeof relPath !== 'string' || !relPath.trim() || relPath.includes('\0')) {
            throw new Error('Path file tidak valid.');
        }

        const normalizedInput = toPosixRel(relPath.trim());
        const resolved = path.resolve(this.projectRoot, normalizedInput);
        const rel = path.relative(this.projectRoot, resolved);

        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
            throw new Error(`Akses path di luar project ditolak: ${relPath}`);
        }

        const posixRel = toPosixRel(rel);
        const segments = posixRel.split('/');
        const topDir = segments[0];
        const baseName = segments[segments.length - 1];

        if (BLOCKED_TOP_DIRS.has(topDir)) {
            throw new Error(`Direktori terproteksi tidak boleh diakses: ${topDir}`);
        }
        if (baseName.startsWith('.env') && (allowWrite || baseName !== '.env.example')) {
            throw new Error('File environment (.env) terproteksi dan tidak boleh diakses.');
        }

        if (allowWrite) {
            if (!WRITABLE_TOP_DIRS.has(topDir)) {
                throw new Error(`Penulisan core patch hanya diizinkan di folder src/ atau tests/: ${posixRel}`);
            }
            const ext = path.extname(baseName).toLowerCase();
            if (!WRITABLE_EXTS.has(ext)) {
                throw new Error(`Ekstensi file tidak diizinkan untuk core patch: ${ext || '(tanpa ekstensi)'}`);
            }
        }

        return { resolved, relPath: posixRel };
    }

    async _collectFiles(baseRelDirs = ['src', 'tests']) {
        const results = [];

        const walk = async (absDir, relPrefix) => {
            let entries;
            try {
                entries = await fs.readdir(absDir, { withFileTypes: true });
            } catch {
                return;
            }
            for (const entry of entries) {
                const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
                if (entry.isDirectory()) {
                    if (!BLOCKED_TOP_DIRS.has(entry.name)) {
                        await walk(path.join(absDir, entry.name), nextRel);
                    }
                } else if (entry.isFile()) {
                    results.push(nextRel);
                }
            }
        };

        for (const dir of baseRelDirs) {
            await walk(path.join(this.projectRoot, dir), dir);
        }

        for (const rootFile of ['index.js', 'package.json']) {
            try {
                await fs.access(path.join(this.projectRoot, rootFile));
                results.push(rootFile);
            } catch {
                // Optional root file missing in test root
            }
        }

        return results.sort();
    }

    async inspectCodebase({ action, file_path, query, start_line = 1, end_line = 160 } = {}) {
        switch (action) {
            case 'list_files': {
                const files = await this._collectFiles();
                return { ok: true, files };
            }
            case 'search': {
                const q = String(query || '').trim();
                if (!q) {
                    throw new Error('Parameter query wajib diisi untuk action="search".');
                }
                const files = await this._collectFiles();
                const jsFiles = files.filter(f => f.endsWith('.js') || f.endsWith('.json'));
                const lowerQ = q.toLowerCase();
                const matches = [];

                for (const rel of jsFiles) {
                    const { resolved } = this.resolveSafePath(rel, { allowWrite: false });
                    const content = await fs.readFile(resolved, 'utf8');
                    const lines = content.split(/\r?\n/);
                    for (let i = 0; i < lines.length; i++) {
                        if (lines[i].toLowerCase().includes(lowerQ)) {
                            matches.push({
                                file: rel,
                                line: i + 1,
                                snippet: lines[i].trim().slice(0, 180)
                            });
                            if (matches.length >= 40) {
                                return { ok: true, matches, truncated: true };
                            }
                        }
                    }
                }
                return { ok: true, matches, truncated: false };
            }
            case 'read_file': {
                const { resolved, relPath } = this.resolveSafePath(file_path, { allowWrite: false });
                const raw = await fs.readFile(resolved, 'utf8');
                const lines = raw.split(/\r?\n/);
                const start = Math.max(1, Number(start_line) || 1);
                const requestedEnd = Number(end_line) || (start + 159);
                const clampedEnd = Math.min(lines.length, Math.max(start, Math.min(requestedEnd, start + 199)));
                const numbered = [];
                for (let i = start; i <= clampedEnd; i++) {
                    numbered.push(`${i}: ${lines[i - 1]}`);
                }
                return {
                    ok: true,
                    file_path: relPath,
                    totalLines: lines.length,
                    startLine: start,
                    endLine: clampedEnd,
                    content: numbered.join('\n')
                };
            }
            default:
                throw new Error(`Action inspect_codebase tidak dikenal: "${action}". Gunakan list_files, search, atau read_file.`);
        }
    }

    applyChangeToContent(originalContent, change) {
        if (!change || typeof change !== 'object') {
            throw new Error('Objek change tidak valid.');
        }

        if (change.mode === 'write') {
            if (typeof change.content !== 'string') {
                throw new Error('Mode "write" wajib menyertakan string content.');
            }
            return change.content;
        }

        if (change.mode === 'replace') {
            const target = change.target;
            const replacement = change.replacement ?? '';
            if (typeof target !== 'string' || target.length === 0) {
                throw new Error('Mode "replace" wajib menyertakan string target yang tidak kosong.');
            }
            if (typeof replacement !== 'string') {
                throw new Error('Mode "replace" wajib menyertakan string replacement.');
            }

            if (originalContent.includes(target)) {
                return originalContent.replace(target, () => replacement);
            }

            if (originalContent.includes('\r\n')) {
                const crlfTarget = target.replace(/\r?\n/g, '\r\n');
                if (originalContent.includes(crlfTarget)) {
                    const crlfReplacement = replacement.replace(/\r?\n/g, '\r\n');
                    return originalContent.replace(crlfTarget, () => crlfReplacement);
                }
            }

            throw new Error(`Target teks tidak ditemukan di ${change.file_path}. Baca ulang file dengan inspect_codebase terlebih dahulu.`);
        }

        throw new Error(`Mode change tidak valid: "${change.mode}". Gunakan "replace" atau "write".`);
    }

    async _collectStageTests(stageDir) {
        const testFiles = [];
        for (const sub of ['unit', 'integration']) {
            const dir = path.join(stageDir, 'tests', sub);
            let entries;
            try {
                entries = await fs.readdir(dir, { withFileTypes: true });
            } catch {
                continue;
            }
            for (const entry of entries) {
                if (entry.isFile() && entry.name.endsWith('.test.js')) {
                    testFiles.push(path.join('tests', sub, entry.name));
                }
            }
        }
        return testFiles.sort();
    }

    async _runStagedTests(computedFiles) {
        if (typeof this.testRunnerImpl === 'function') {
            return await this.testRunnerImpl(computedFiles);
        }

        const stageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'niki-patch-stage-'));
        try {
            await copyIfExists(path.join(this.projectRoot, 'src'), path.join(stageDir, 'src'));
            await copyIfExists(path.join(this.projectRoot, 'tests'), path.join(stageDir, 'tests'));
            await copyIfExists(path.join(this.projectRoot, 'index.js'), path.join(stageDir, 'index.js'));
            await copyIfExists(path.join(this.projectRoot, 'package.json'), path.join(stageDir, 'package.json'));

            const srcNodeModules = path.join(this.projectRoot, 'node_modules');
            try {
                await fs.access(srcNodeModules);
                const linkType = process.platform === 'win32' ? 'junction' : 'dir';
                await fs.symlink(srcNodeModules, path.join(stageDir, 'node_modules'), linkType);
            } catch {
                // Allow minimal test roots without node_modules
            }

            for (const f of computedFiles) {
                const targetPath = path.join(stageDir, f.relPath);
                await fs.mkdir(path.dirname(targetPath), { recursive: true });
                await fs.writeFile(targetPath, f.newContent, 'utf8');
            }

            const testFiles = await this._collectStageTests(stageDir);
            if (testFiles.length === 0) {
                return { passed: true, output: 'No test files found in stage.' };
            }

            try {
                const childEnv = { ...process.env };
                delete childEnv.NODE_TEST_CONTEXT;
                const { stdout, stderr } = await this.execFileImpl(
                    process.execPath,
                    ['--test', ...testFiles],
                    { cwd: stageDir, env: childEnv, timeout: this.testTimeoutMs }
                );
                return {
                    passed: true,
                    output: `${stdout || ''}\n${stderr || ''}`.trim()
                };
            } catch (err) {
                const combined = `${err?.stdout || ''}\n${err?.stderr || ''}\n${err?.message || ''}`.trim();
                return {
                    passed: false,
                    output: combined
                };
            }
        } finally {
            await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
        }
    }

    async prepareAndVerifyCorePatch({ summary, changes, restart_after = true, run_tests = true } = {}) {
        const cleanSummary = String(summary || '').trim();
        if (!cleanSummary) {
            throw new Error('Ringkasan patch (summary) wajib diisi.');
        }
        if (!Array.isArray(changes) || changes.length === 0) {
            throw new Error('Daftar changes wajib berisi minimal 1 perubahan.');
        }
        if (changes.length > 10) {
            throw new Error('Maksimal 10 perubahan dalam satu core patch.');
        }

        const fileStates = new Map();
        for (const change of changes) {
            const { resolved, relPath } = this.resolveSafePath(change.file_path, { allowWrite: true });
            let state = fileStates.get(relPath);
            if (!state) {
                let existed = true;
                let originalContent = '';
                try {
                    originalContent = await fs.readFile(resolved, 'utf8');
                } catch (err) {
                    if (err && err.code === 'ENOENT') {
                        existed = false;
                        originalContent = '';
                    } else {
                        throw err;
                    }
                }
                state = { relPath, resolved, existed, currentContent: originalContent };
                fileStates.set(relPath, state);
            }
            state.currentContent = this.applyChangeToContent(state.currentContent, change);
        }

        const computedFiles = [];
        for (const state of fileStates.values()) {
            if (state.relPath.endsWith('.js')) {
                new vm.Script(state.currentContent, { filename: state.relPath });
            } else if (state.relPath.endsWith('.json')) {
                JSON.parse(state.currentContent);
            }
            computedFiles.push({
                relPath: state.relPath,
                existed: state.existed,
                newContent: state.currentContent
            });
        }

        let testPassed = true;
        let testOutput = '';
        if (run_tests !== false) {
            const testRes = await this._runStagedTests(computedFiles);
            testPassed = Boolean(testRes.passed);
            testOutput = String(testRes.output || '').slice(-2500);
            if (!testPassed) {
                return {
                    ok: false,
                    stage: 'test_failed',
                    error: 'Automated test suite gagal pada patch kandidat. Perbaiki kode sebelum mengajukan lagi.',
                    testOutput
                };
            }
        }

        return {
            ok: true,
            payload: {
                summary: cleanSummary,
                restart_after: Boolean(restart_after),
                files: computedFiles
            },
            touchedFiles: computedFiles.map(f => f.relPath),
            testPassed,
            testOutput
        };
    }

    async _restoreBackupManifest(backupDir, manifest) {
        for (const entry of (manifest.entries || [])) {
            const { resolved } = this.resolveSafePath(entry.relPath, { allowWrite: true });
            if (entry.existed && entry.backupFile) {
                const orig = await fs.readFile(path.join(backupDir, entry.backupFile), 'utf8');
                await fs.mkdir(path.dirname(resolved), { recursive: true });
                await fs.writeFile(resolved, orig, 'utf8');
            } else {
                await fs.rm(resolved, { force: true }).catch(() => {});
            }
        }
    }

    async applyConfirmedCorePatch(payload) {
        const files = Array.isArray(payload?.files) ? payload.files : [];
        if (files.length === 0) {
            throw new Error('Payload patch kosong.');
        }

        const shortHash = crypto.randomBytes(3).toString('hex');
        const backupId = `${Date.now()}-${shortHash}`;
        const backupDir = path.join(this.backupsDir, backupId);
        const backupFilesDir = path.join(backupDir, 'files');
        await fs.mkdir(backupFilesDir, { recursive: true });

        const entries = [];
        for (let i = 0; i < files.length; i++) {
            const f = files[i];
            const { resolved, relPath } = this.resolveSafePath(f.relPath, { allowWrite: true });
            let existed = true;
            let backupFile = null;
            try {
                const orig = await fs.readFile(resolved, 'utf8');
                backupFile = `files/${i}.bak`;
                await fs.writeFile(path.join(backupDir, backupFile), orig, 'utf8');
            } catch (err) {
                if (err && err.code === 'ENOENT') {
                    existed = false;
                } else {
                    throw err;
                }
            }
            entries.push({ relPath, existed, backupFile });
        }

        const manifest = {
            backupId,
            createdAt: new Date().toISOString(),
            summary: payload.summary || '',
            entries
        };
        await fs.writeFile(path.join(backupDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

        try {
            for (const f of files) {
                const { resolved } = this.resolveSafePath(f.relPath, { allowWrite: true });
                await fs.mkdir(path.dirname(resolved), { recursive: true });
                await fs.writeFile(resolved, f.newContent, 'utf8');
            }
        } catch (writeErr) {
            await this._restoreBackupManifest(backupDir, manifest).catch(() => {});
            throw writeErr;
        }

        const restarting = payload.restart_after !== false && this.scheduleRestart(1500);
        return {
            backupId,
            touchedFiles: entries.map(e => e.relPath),
            restarting
        };
    }

    validateNpmPackages(packages) {
        if (!Array.isArray(packages) || packages.length === 0) {
            throw new Error('Daftar packages wajib diisi minimal 1 package.');
        }
        if (packages.length > 5) {
            throw new Error('Maksimal 5 package dalam satu kali install.');
        }
        const cleaned = [];
        for (const raw of packages) {
            const pkg = String(raw || '').trim();
            if (!pkg || pkg.startsWith('-') || !NPM_PKG_RE.test(pkg)) {
                throw new Error(`Nama package npm tidak valid atau tidak aman: "${raw}".`);
            }
            cleaned.push(pkg);
        }
        return cleaned;
    }

    async applyConfirmedNpmInstall({ packages } = {}) {
        const cleaned = this.validateNpmPackages(packages);
        const args = ['install', '--omit=dev', '--no-audit', '--no-fund', ...cleaned];

        let res;
        if (process.platform === 'win32') {
            res = await this.execFileImpl(
                'cmd.exe',
                ['/d', '/s', '/c', 'npm.cmd', ...args],
                { cwd: this.projectRoot, timeout: this.npmTimeoutMs }
            );
        } else {
            res = await this.execFileImpl(
                'npm',
                args,
                { cwd: this.projectRoot, timeout: this.npmTimeoutMs }
            );
        }

        return {
            installed: cleaned,
            output: `${res?.stdout || ''}\n${res?.stderr || ''}`.trim().slice(-1000)
        };
    }

    async listBackups(limit = 10) {
        let entries;
        try {
            entries = await fs.readdir(this.backupsDir, { withFileTypes: true });
        } catch (err) {
            if (err && err.code === 'ENOENT') return [];
            throw err;
        }

        const manifests = [];
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            try {
                const raw = await fs.readFile(path.join(this.backupsDir, entry.name, 'manifest.json'), 'utf8');
                const m = JSON.parse(raw);
                manifests.push({
                    backupId: m.backupId || entry.name,
                    createdAt: m.createdAt || null,
                    summary: m.summary || '',
                    files: (m.entries || []).map(e => e.relPath)
                });
            } catch {
                // Skip invalid backup entries
            }
        }

        manifests.sort((a, b) => String(b.backupId).localeCompare(String(a.backupId)));
        return manifests.slice(0, Math.max(1, Number(limit) || 10));
    }

    async applyConfirmedRollback({ backup_id } = {}) {
        const backups = await this.listBackups(50);
        if (backups.length === 0) {
            throw new Error('Belum ada backup patch yang tersedia untuk rollback.');
        }

        const target = backup_id
            ? backups.find(b => b.backupId === backup_id)
            : backups[0];
        if (!target) {
            throw new Error(`Backup ID "${backup_id}" tidak ditemukan.`);
        }

        const backupDir = path.join(this.backupsDir, target.backupId);
        const manifest = JSON.parse(await fs.readFile(path.join(backupDir, 'manifest.json'), 'utf8'));
        await this._restoreBackupManifest(backupDir, manifest);

        const restarting = this.scheduleRestart(1500);
        return {
            backupId: target.backupId,
            restoredFiles: (manifest.entries || []).map(e => e.relPath),
            restarting
        };
    }

    scheduleRestart(delayMs = 1500) {
        if (!this.enableProcessRestart) {
            return false;
        }

        const timer = setTimeout(async () => {
            try {
                await this.execFileImpl('pm2', ['reload', this.pm2AppName], {
                    cwd: this.projectRoot,
                    timeout: 10000
                });
            } catch {
                try {
                    await this.execFileImpl('pm2', ['restart', this.pm2AppName], {
                        cwd: this.projectRoot,
                        timeout: 10000
                    });
                } catch {
                    process.exit(0);
                }
            }
        }, delayMs);

        if (timer.unref) timer.unref();
        return true;
    }
}

module.exports = SelfUpgradeService;
