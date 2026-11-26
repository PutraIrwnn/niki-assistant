/**
 * NoteService: Quick Notes ("Titip Ingat") service for Niki Personal Assistant
 */

class NoteService {
    /**
     * @param {Object} noteRepo - NoteRepository instance
     */
    constructor(noteRepo) {
        if (!noteRepo) {
            throw new Error('noteRepo is required for NoteService');
        }
        this.noteRepo = noteRepo;
    }

    /**
     * Adds a quick note
     * @param {Object} input
     * @param {string} input.content
     * @param {number} [input.courseId]
     * @param {number} [input.course_id]
     * @param {string} [input.tags]
     * @returns {Promise<Object>}
     */
    async addNote(input = {}) {
        const content = input.content;
        if (!content || typeof content !== 'string' || !content.trim()) {
            throw new Error('Content is required for note');
        }

        let normalizedTags = null;
        if (input.tags) {
            if (Array.isArray(input.tags)) {
                normalizedTags = input.tags.map(t => String(t).trim()).filter(Boolean).join(',');
            } else if (typeof input.tags === 'string') {
                normalizedTags = input.tags.trim();
            } else {
                normalizedTags = String(input.tags);
            }
        }

        const noteData = {
            course_id: input.course_id !== undefined ? input.course_id : (input.courseId !== undefined ? input.courseId : null),
            content: content.trim(),
            tags: normalizedTags
        };

        return await this.noteRepo.createNote(noteData);
    }

    /**
     * Searches quick notes by keyword
     * @param {string} query
     * @returns {Promise<Array<Object>>}
     */
    async searchNotes(query) {
        if (!query || typeof query !== 'string' || !query.trim()) {
            return [];
        }
        return await this.noteRepo.searchNotes(query.trim());
    }

    /**
     * Lists recent notes
     * @param {number} [limit=20]
     * @returns {Promise<Array<Object>>}
     */
    async listRecentNotes(limit = 20) {
        return await this.noteRepo.listRecent(limit);
    }

    /**
     * Applies a confirmed note edit payload
     * @param {Object} payload
     * @returns {Promise<Object>}
     */
    async applyConfirmedNoteEdit(payload = {}) {
        const id = payload.noteId || payload.id;
        if (!id) {
            throw new Error('Note ID is required for applyConfirmedNoteEdit');
        }

        const updates = payload.updates ? { ...payload.updates } : { ...payload };
        delete updates.noteId;
        delete updates.id;

        if (updates.courseId !== undefined && updates.course_id === undefined) {
            updates.course_id = updates.courseId;
            delete updates.courseId;
        }

        if (updates.content !== undefined) {
            if (typeof updates.content !== 'string' || !updates.content.trim()) {
                throw new Error('Content cannot be empty');
            }
            updates.content = updates.content.trim();
        }

        if (updates.tags !== undefined) {
            if (Array.isArray(updates.tags)) {
                updates.tags = updates.tags.map(t => String(t).trim()).filter(Boolean).join(',');
            } else if (typeof updates.tags === 'string') {
                updates.tags = updates.tags.trim();
            } else if (updates.tags !== null) {
                updates.tags = String(updates.tags);
            }
        }

        return await this.noteRepo.updateNote(id, updates);
    }

    /**
     * Applies a confirmed note delete
     * @param {number|Object} noteId
     * @returns {Promise<boolean>}
     */
    async applyConfirmedNoteDelete(noteId) {
        const id = typeof noteId === 'object' && noteId !== null ? (noteId.noteId || noteId.id) : noteId;
        if (!id) {
            throw new Error('Note ID is required for applyConfirmedNoteDelete');
        }

        return await this.noteRepo.deleteNote(id);
    }
}

module.exports = NoteService;
