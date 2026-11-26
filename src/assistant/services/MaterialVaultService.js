/**
 * MaterialVaultService: File storage, path safety, re-send, and cleanup for course materials
 */

const fs = require('node:fs');
const path = require('node:path');

class MaterialVaultService {
    /**
     * @param {Object} materialRepo - MaterialRepository instance
     * @param {string} [storageDir] - Base directory for storing material files
     */
    constructor(materialRepo, storageDir = null) {
        if (!materialRepo) {
            throw new Error('materialRepo is required for MaterialVaultService');
        }
        this.materialRepo = materialRepo;
        this.storageDir = storageDir || path.join(process.cwd(), 'storage', 'materials');
        this.rootDir = path.resolve(this.storageDir);
        this.rootPrefix = this.rootDir.endsWith(path.sep) ? this.rootDir : this.rootDir + path.sep;
    }

    /**
     * Verifies whether target path is safely within rootDir.
     * Case-insensitive on Windows (win32) to prevent false rejections from drive letter casing.
     * Rejects sibling paths, directory itself, and parent traversal.
     * @param {string} filePath
     * @returns {boolean}
     * @private
     */
    _isSafePath(filePath) {
        if (!filePath || typeof filePath !== 'string') return false;
        const resolved = path.resolve(filePath);
        let root = this.rootDir;
        let target = resolved;
        if (process.platform === 'win32') {
            root = root.toLowerCase();
            target = target.toLowerCase();
        }
        const rel = path.relative(root, target);
        return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
    }

    /**
     * Sanitizes course slug for directory name
     * @param {string} slug
     * @param {string} [fallback='general']
     * @returns {string}
     * @private
     */
    _sanitizeSlug(slug, fallback = 'general') {
        if (!slug || typeof slug !== 'string') return fallback;
        const cleaned = slug.toLowerCase().trim().replace(/[^a-z0-9_-]/g, '_').replace(/^_+|_+$/g, '');
        return cleaned || fallback;
    }

    /**
     * Sanitizes original filename for disk storage.
     * Normalizes backslashes to forward slashes before basename extraction.
     * Preserves extension and clamps filename so prefix + name never exceeds OS limits.
     * @param {string} filename
     * @returns {string}
     * @private
     */
    _sanitizeFilename(filename) {
        const normalized = String(filename || '').replace(/\\/g, '/');
        const base = path.posix.basename(normalized).trim();
        const safe = base.replace(/[^a-zA-Z0-9._ -]/g, '_').replace(/^\.+/, '');
        const ext = path.posix.extname(safe);
        const nameWithoutExt = path.posix.basename(safe, ext);
        // Ensure disk filename (prefix + safeBase) stays safely within 255 char filesystem limits
        const maxBaseLen = Math.max(1, 180 - ext.length);
        const clampedBase = nameWithoutExt.slice(0, maxBaseLen);
        return (clampedBase + ext) || 'material.bin';
    }

    /**
     * Saves material file to disk safely and creates DB record
     * @param {Object} input
     * @param {Buffer} input.buffer
     * @param {string} input.originalFilename
     * @param {string} [input.mimeType]
     * @param {number} [input.courseId]
     * @param {string} [input.courseSlug]
     * @param {string} [input.title]
     * @returns {Promise<Object>}
     */
    async saveMaterial({
        buffer,
        originalFilename,
        mimeType = 'application/octet-stream',
        courseId = null,
        courseSlug = null,
        title = null
    } = {}) {
        if (!buffer || !Buffer.isBuffer(buffer)) {
            throw new Error('File buffer is required');
        }
        if (!originalFilename || typeof originalFilename !== 'string') {
            throw new Error('originalFilename is required');
        }

        const safeSlug = this._sanitizeSlug(courseSlug, courseId ? `course_${courseId}` : 'general');
        const safeBase = this._sanitizeFilename(originalFilename);
        const collisionPrefix = `${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
        const diskFilename = `${collisionPrefix}_${safeBase}`;

        const targetDir = path.resolve(this.rootDir, safeSlug);
        const targetPath = path.resolve(targetDir, diskFilename);

        if (!this._isSafePath(targetPath)) {
            throw new Error('Path traversal detected');
        }

        await fs.promises.mkdir(targetDir, { recursive: true });
        await fs.promises.writeFile(targetPath, buffer);

        const rawOriginal = String(originalFilename).replace(/\\/g, '/');
        const cleanOriginal = (path.posix.basename(rawOriginal).trim() || 'unnamed_file').slice(0, 255);
        const rawTitleBase = path.posix.basename(cleanOriginal, path.posix.extname(cleanOriginal));
        const cleanTitle = ((title && typeof title === 'string' && title.trim())
            ? title.trim()
            : (rawTitleBase || 'Untitled Material')).slice(0, 255);

        const createFn = this.materialRepo.create
            ? this.materialRepo.create.bind(this.materialRepo)
            : this.materialRepo.createMaterial.bind(this.materialRepo);

        return await createFn({
            course_id: courseId !== undefined ? courseId : null,
            title: cleanTitle,
            original_filename: cleanOriginal,
            mime_type: mimeType || 'application/octet-stream',
            file_path: targetPath,
            size_bytes: buffer.length
        });
    }

    /**
     * Evaluates if AI can read the file directly (strict: application/pdf or image/*).
     * Strips MIME parameters before comparison.
     * @param {string} mimeType
     * @returns {boolean}
     */
    canAiRead(mimeType) {
        if (!mimeType) return false;
        const type = String(mimeType).split(';')[0].trim().toLowerCase();
        return type === 'application/pdf' || /^image\//.test(type);
    }

    /**
     * Retrieves material record and raw buffer for re-sending to user.
     * Touches last_accessed_at.
     * @param {number} materialId
     * @returns {Promise<Object|null>} { ...row, buffer }
     */
    async getMaterialForResend(materialId) {
        const material = await this.materialRepo.findById(materialId);
        if (!material) {
            return null;
        }

        if (!this._isSafePath(material.file_path)) {
            throw new Error(`Access denied: Invalid file path for material ID ${materialId}`);
        }

        const resolvedPath = path.resolve(material.file_path);
        try {
            const buffer = await fs.promises.readFile(resolvedPath);
            if (this.materialRepo.touchAccessed) {
                await this.materialRepo.touchAccessed(materialId);
            }
            return {
                ...material,
                buffer
            };
        } catch (err) {
            if (err.code === 'ENOENT') {
                throw new Error(`Physical file not found for material ID ${materialId}: ${material.file_path}`);
            }
            throw err;
        }
    }

    /**
     * Safely reads material buffer and touches last_accessed_at
     * @param {number} materialId
     * @returns {Promise<Buffer|null>}
     */
    async readMaterialBuffer(materialId) {
        const material = await this.materialRepo.findById(materialId);
        if (!material) {
            return null;
        }

        if (!this._isSafePath(material.file_path)) {
            throw new Error(`Access denied: Invalid file path for material ID ${materialId}`);
        }

        const resolvedPath = path.resolve(material.file_path);
        try {
            const buffer = await fs.promises.readFile(resolvedPath);
            if (this.materialRepo.touchAccessed) {
                await this.materialRepo.touchAccessed(materialId);
            }
            return buffer;
        } catch (err) {
            if (err.code === 'ENOENT') {
                throw new Error(`Physical file not found for material ID ${materialId}: ${material.file_path}`);
            }
            throw err;
        }
    }

    /**
     * Confirms material deletion: removes physical file (ignoring ENOENT) and DB row
     * @param {number} materialId
     * @returns {Promise<boolean>}
     */
    async applyConfirmedMaterialDelete(materialId) {
        const material = await this.materialRepo.findById(materialId);
        if (!material) {
            return false;
        }

        if (material.file_path) {
            if (!this._isSafePath(material.file_path)) {
                throw new Error(`Access denied: Invalid file path for material ID ${materialId}`);
            }
            try {
                await fs.promises.unlink(path.resolve(material.file_path));
            } catch (err) {
                if (err.code !== 'ENOENT') {
                    throw err;
                }
            }
        }

        const deleteFn = this.materialRepo.deleteById
            ? this.materialRepo.deleteById.bind(this.materialRepo)
            : this.materialRepo.deleteMaterial.bind(this.materialRepo);

        await deleteFn(materialId);
        return true;
    }

    /**
     * Searches materials
     * @param {Object} [options]
     * @returns {Promise<Array<Object>>}
     */
    async findMaterials(options = {}) {
        const searchFn = this.materialRepo.search
            ? this.materialRepo.search.bind(this.materialRepo)
            : (this.materialRepo.findMaterials
                ? this.materialRepo.findMaterials.bind(this.materialRepo)
                : this.materialRepo.searchMaterials.bind(this.materialRepo));

        return await searchFn(options);
    }

    /**
     * Lists materials not accessed in olderThanDays
     * @param {number|Date} olderThanDays
     * @returns {Promise<Array<Object>>}
     */
    async listStaleMaterials(olderThanDays = 30) {
        const staleFn = this.materialRepo.findStale
            ? this.materialRepo.findStale.bind(this.materialRepo)
            : this.materialRepo.listStaleMaterials.bind(this.materialRepo);

        return await staleFn(olderThanDays);
    }
}

module.exports = MaterialVaultService;
