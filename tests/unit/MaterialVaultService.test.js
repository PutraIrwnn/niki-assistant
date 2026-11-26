// tests/unit/MaterialVaultService.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const MaterialVaultService = require('../../src/assistant/services/MaterialVaultService');
const MaterialRepository = require('../../src/assistant/repositories/MaterialRepository');

function createMockMatRepo() {
    const rows = [];
    let id = 1;
    return {
        rows,
        async create(d) {
            const r = {
                id: id++,
                created_at: new Date(),
                last_accessed_at: new Date(),
                ...d
            };
            rows.push(r);
            return r;
        },
        async findById(mid) {
            return rows.find(r => r.id === mid) || null;
        },
        async search({ courseId, query, limit } = {}) {
            return rows.filter(r => {
                const matchesCourse = courseId ? r.course_id === courseId : true;
                const matchesQuery = query ? (
                    (r.title && r.title.toLowerCase().includes(query.toLowerCase())) ||
                    (r.original_filename && r.original_filename.toLowerCase().includes(query.toLowerCase()))
                ) : true;
                return matchesCourse && matchesQuery;
            }).slice(0, limit || 50);
        },
        async touchAccessed(mid) {
            const r = rows.find(x => x.id === mid);
            if (r) r.last_accessed_at = new Date();
        },
        async deleteById(mid) {
            const idx = rows.findIndex(x => x.id === mid);
            if (idx >= 0) {
                rows.splice(idx, 1);
                return true;
            }
            return false;
        },
        async findStale(days) {
            return rows;
        }
    };
}

test('MaterialVaultService sanitizes traversal filenames, stores pptx for resend, and limits AI reading to PDF/images', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'niki-vault-'));
    const repo = createMockMatRepo();
    const svc = new MaterialVaultService(repo, tmpDir);

    const saved = await svc.saveMaterial({
        buffer: Buffer.from('dummy-pptx-bytes'),
        originalFilename: '../../etc/Slide Pertemuan 3.pptx',
        mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        courseId: 1,
        courseSlug: '../algo',
        title: 'Slide Pertemuan 3'
    });

    assert.equal(saved.file_path.startsWith(path.resolve(tmpDir)), true);
    assert.equal(fs.existsSync(saved.file_path), true);
    assert.equal(svc.canAiRead(saved.mime_type), false);
    assert.equal(svc.canAiRead('application/pdf'), true);
    assert.equal(svc.canAiRead('image/jpeg'), true);

    const resend = await svc.getMaterialForResend(saved.id);
    assert.equal(resend.buffer.toString(), 'dummy-pptx-bytes');

    await svc.applyConfirmedMaterialDelete(saved.id);
    assert.equal(fs.existsSync(saved.file_path), false);
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('MaterialVaultService: constructor validates repository', () => {
    assert.throws(() => new MaterialVaultService(null), /materialRepo is required/);
});

test('MaterialVaultService: canAiRead strictly allows only application/pdf and image/*', () => {
    const svc = new MaterialVaultService(createMockMatRepo(), os.tmpdir());
    assert.equal(svc.canAiRead('application/pdf'), true);
    assert.equal(svc.canAiRead('APPLICATION/PDF'), true);
    assert.equal(svc.canAiRead('application/pdf; charset=utf-8'), true);
    assert.equal(svc.canAiRead('image/jpeg'), true);
    assert.equal(svc.canAiRead('IMAGE/PNG'), true);
    assert.equal(svc.canAiRead('image/webp; quality=0.8'), true);

    assert.equal(svc.canAiRead('application/vnd.openxmlformats-officedocument.presentationml.presentation'), false);
    assert.equal(svc.canAiRead('application/msword'), false);
    assert.equal(svc.canAiRead('application/zip'), false);
    assert.equal(svc.canAiRead('text/plain'), false);
    assert.equal(svc.canAiRead('audio/mpeg'), false);
    assert.equal(svc.canAiRead(''), false);
    assert.equal(svc.canAiRead(null), false);
    assert.equal(svc.canAiRead(undefined), false);
});

test('MaterialVaultService: prevents overwriting when saving files with identical original names', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'niki-vault-collision-'));
    const repo = createMockMatRepo();
    const svc = new MaterialVaultService(repo, tmpDir);

    const m1 = await svc.saveMaterial({
        buffer: Buffer.from('version-1'),
        originalFilename: 'notes.pdf',
        mimeType: 'application/pdf',
        courseId: 1
    });

    const m2 = await svc.saveMaterial({
        buffer: Buffer.from('version-2'),
        originalFilename: 'notes.pdf',
        mimeType: 'application/pdf',
        courseId: 1
    });

    assert.notEqual(m1.file_path, m2.file_path);
    assert.equal(fs.existsSync(m1.file_path), true);
    assert.equal(fs.existsSync(m2.file_path), true);
    assert.equal(fs.readFileSync(m1.file_path, 'utf8'), 'version-1');
    assert.equal(fs.readFileSync(m2.file_path, 'utf8'), 'version-2');

    fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('MaterialVaultService: _isSafePath handles Windows case-insensitivity while rejecting sibling and traversal paths', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'niki-vault-safe-'));
    const repo = createMockMatRepo();
    const svc = new MaterialVaultService(repo, tmpDir);

    const normalInside = path.join(tmpDir, 'algo', 'slide.pdf');
    assert.equal(svc._isSafePath(normalInside), true);

    // Test drive letter case swapping on Windows
    if (process.platform === 'win32') {
        const drive = tmpDir[0];
        const swappedDrive = drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase();
        const swappedPath = swappedDrive + tmpDir.slice(1) + path.sep + 'algo' + path.sep + 'slide.pdf';
        assert.equal(svc._isSafePath(swappedPath), true, 'Same root with different drive letter casing must be accepted on win32');
    }

    // Sibling directory with same prefix must be rejected
    const siblingDir = tmpDir + '-evil' + path.sep + 'hacked.txt';
    assert.equal(svc._isSafePath(siblingDir), false, 'Sibling directory matching prefix must be rejected');

    // Directory itself must be rejected (files only)
    assert.equal(svc._isSafePath(tmpDir), false, 'Root dir itself is not a file path');

    // Upward traversal escaping root must be rejected
    const escaped = path.join(tmpDir, '..', 'evil.txt');
    assert.equal(svc._isSafePath(escaped), false, 'Parent traversal must be rejected');

    fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('MaterialVaultService: normalizes Windows backslash traversal in originalFilename and clamps long fields to 255 chars', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'niki-vault-norm-'));
    const repo = createMockMatRepo();
    const svc = new MaterialVaultService(repo, tmpDir);

    const longFilename = 'a'.repeat(300) + '.pdf';
    const longTitle = 'T'.repeat(300);

    const saved = await svc.saveMaterial({
        buffer: Buffer.from('data'),
        originalFilename: '..\\..\\secret\\sub\\' + longFilename,
        mimeType: 'application/pdf; charset=utf-8',
        title: longTitle
    });

    assert.equal(saved.original_filename.includes('\\'), false);
    assert.equal(saved.original_filename.includes('/'), false);
    assert.equal(saved.original_filename.length <= 255, true);
    assert.equal(saved.title.length <= 255, true);
    assert.equal(svc.canAiRead(saved.mime_type), true);

    fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('MaterialVaultService: path traversal protection on read and delete', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'niki-vault-security-'));
    const outsideFile = path.join(os.tmpdir(), 'outside-secret.txt');
    fs.writeFileSync(outsideFile, 'secret-data');

    const repo = createMockMatRepo();
    // Simulate malicious DB entry pointing outside rootDir
    repo.rows.push({
        id: 999,
        course_id: 1,
        title: 'Malicious',
        original_filename: 'outside-secret.txt',
        mime_type: 'text/plain',
        file_path: outsideFile,
        size_bytes: 11
    });

    const svc = new MaterialVaultService(repo, tmpDir);

    await assert.rejects(
        () => svc.getMaterialForResend(999),
        /Access denied|Invalid file path/
    );

    await assert.rejects(
        () => svc.readMaterialBuffer(999),
        /Access denied|Invalid file path/
    );

    await assert.rejects(
        () => svc.applyConfirmedMaterialDelete(999),
        /Access denied|Invalid file path/
    );

    // Outside file must still exist
    assert.equal(fs.existsSync(outsideFile), true);
    fs.unlinkSync(outsideFile);
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('MaterialVaultService: ENOENT resilience on delete and missing file handling', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'niki-vault-enoent-'));
    const repo = createMockMatRepo();
    const svc = new MaterialVaultService(repo, tmpDir);

    const ghostPath = path.join(tmpDir, 'general', 'ghost.pdf');
    repo.rows.push({
        id: 42,
        course_id: null,
        title: 'Ghost',
        original_filename: 'ghost.pdf',
        mime_type: 'application/pdf',
        file_path: ghostPath,
        size_bytes: 100
    });

    // Reading missing physical file throws informative error
    await assert.rejects(
        () => svc.getMaterialForResend(42),
        /Physical file not found/
    );

    await assert.rejects(
        () => svc.readMaterialBuffer(42),
        /Physical file not found/
    );

    // Deleting missing physical file does not throw and removes DB row
    const deleteResult = await svc.applyConfirmedMaterialDelete(42);
    assert.equal(deleteResult, true);
    assert.equal(repo.rows.length, 0);

    // Non-existent row returns null or false gracefully
    const missingResend = await svc.getMaterialForResend(9999);
    assert.equal(missingResend, null);

    const missingBuffer = await svc.readMaterialBuffer(9999);
    assert.equal(missingBuffer, null);

    const missingDelete = await svc.applyConfirmedMaterialDelete(9999);
    assert.equal(missingDelete, false);

    fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('MaterialVaultService: findMaterials and listStaleMaterials delegate to repo', async () => {
    const repo = createMockMatRepo();
    const svc = new MaterialVaultService(repo, os.tmpdir());

    repo.rows.push(
        { id: 1, course_id: 10, title: 'Modul Kalkulus', original_filename: 'kalkulus.pdf', mime_type: 'application/pdf', file_path: '/tmp/kalkulus.pdf' },
        { id: 2, course_id: 20, title: 'Slide Basdat', original_filename: 'basdat.pptx', mime_type: 'application/pptx', file_path: '/tmp/basdat.pptx' }
    );

    const found = await svc.findMaterials({ courseId: 10 });
    assert.equal(found.length, 1);
    assert.equal(found[0].title, 'Modul Kalkulus');

    const foundQuery = await svc.findMaterials({ query: 'basdat' });
    assert.equal(foundQuery.length, 1);
    assert.equal(foundQuery[0].title, 'Slide Basdat');

    const stale = await svc.listStaleMaterials(30);
    assert.equal(stale.length, 2);
});

test('MaterialRepository: executes safe queries, rejects LIMIT placeholders, and supports touch and stale', async () => {
    const executed = [];
    const mockDb = {
        async execute(sql, params) {
            if (/LIMIT\s+\?/i.test(sql)) {
                throw new Error('MySQL prepared statement error 1210: LIMIT ? placeholder rejected');
            }
            executed.push({ sql: sql.trim().replace(/\s+/g, ' '), params });

            if (sql.includes('INSERT INTO course_materials')) {
                return [{ insertId: 101 }];
            }
            if (sql.includes('SELECT * FROM course_materials WHERE id = ?')) {
                return [[{
                    id: params[0],
                    course_id: 1,
                    title: 'Slide 1',
                    original_filename: 'slide1.pptx',
                    mime_type: 'application/vnd.ms-powerpoint',
                    file_path: 'C:\\storage\\slide1.pptx',
                    size_bytes: 1024,
                    last_accessed_at: null,
                    created_at: new Date('2026-11-01')
                }]];
            }
            if (sql.includes('SELECT * FROM course_materials') && sql.includes('ORDER BY created_at DESC LIMIT')) {
                return [[{ id: 101, title: 'Slide 1' }]];
            }
            if (sql.includes('UPDATE course_materials SET last_accessed_at = NOW() WHERE id = ?')) {
                return [{ affectedRows: 1 }];
            }
            if (sql.includes('DELETE FROM course_materials WHERE id = ?')) {
                return [{ affectedRows: 1 }];
            }
            if (sql.includes('COALESCE(last_accessed_at, created_at) <')) {
                return [[{ id: 101, title: 'Stale Slide' }]];
            }
            return [[]];
        }
    };

    const repo = new MaterialRepository(mockDb);

    // 1. Create with long fields to verify clamping
    const created = await repo.create({
        courseId: 1,
        title: 'S'.repeat(300),
        originalFilename: 'f'.repeat(300),
        mimeType: 'application/vnd.ms-powerpoint',
        filePath: 'C:\\storage\\slide1.pptx',
        sizeBytes: 1024
    });
    assert.equal(created.id, 101);
    assert.equal(created.title.length, 255);
    assert.equal(created.original_filename.length, 255);
    assert.equal(created.size_bytes, 1024);

    // 2. FindById
    const found = await repo.findById(101);
    assert.equal(found.id, 101);

    // 3. Search with limit (must inline LIMIT and not throw 1210)
    const results = await repo.search({ courseId: 1, query: 'Slide', limit: 25 });
    assert.equal(results.length, 1);
    const searchCall = executed.find(e => e.sql.includes('SELECT * FROM course_materials') && e.sql.includes('LIMIT 25'));
    assert.ok(searchCall, 'Search must inline parsed limit');
    assert.ok(!/LIMIT\s+\?/i.test(searchCall.sql), 'Search must never contain LIMIT ? placeholder');

    // 4. Touch accessed
    await repo.touchAccessed(101);
    const touchCall = executed.find(e => e.sql.includes('UPDATE course_materials SET last_accessed_at = NOW()'));
    assert.ok(touchCall);
    assert.deepEqual(touchCall.params, [101]);

    // 5. Delete by ID
    const deleted = await repo.deleteById(101);
    assert.equal(deleted, true);

    // 6. Find stale
    const stale = await repo.findStale(14);
    assert.equal(stale.length, 1);
    const staleCall = executed.find(e => e.sql.includes('COALESCE(last_accessed_at, created_at) <'));
    assert.ok(staleCall);
});
