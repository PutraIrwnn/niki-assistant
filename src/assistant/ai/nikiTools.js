/**
 * nikiTools: Gemini functionDeclarations (using parametersJsonSchema)
 * covering reads, direct creates/progress/snooze, vault operations,
 * and confirmation-gated request_* edit/delete/override actions.
 */

const TOOL_DECLARATIONS = [
    // --- READ TOOLS ---
    {
        name: 'get_schedule',
        description: 'Ambil jadwal kuliah efektif untuk tanggal tertentu (format YYYY-MM-DD, default hari ini WIB), termasuk override libur/pindah jam/kelas tambahan.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                date: { type: 'string', description: 'Tanggal YYYY-MM-DD (WIB). Kosongkan untuk hari ini.' }
            }
        }
    },
    {
        name: 'list_courses',
        description: 'Lihat semua daftar mata kuliah aktif beserta jadwal mingguan reguler dan dosennya.',
        parametersJsonSchema: {
            type: 'object',
            properties: {}
        }
    },
    {
        name: 'get_tasks',
        description: 'Ambil daftar tugas/deadline. Gunakan include_all_open=true untuk melihat semua tugas aktif tanpa batas hari.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                days_ahead: { type: 'integer', description: 'Jumlah hari ke depan (default 7).' },
                include_all_open: { type: 'boolean', description: 'True untuk ambil semua tugas yang belum selesai.' },
                include_completed: { type: 'boolean', description: 'True untuk sertakan tugas yang sudah selesai.' }
            }
        }
    },
    {
        name: 'search_notes',
        description: 'Cari catatan singkat ("titip ingat") berdasarkan kata kunci, atau tampilkan catatan terbaru jika query kosong.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Kata kunci pencarian catatan.' },
                limit: { type: 'integer', description: 'Jumlah maksimal catatan terbaru jika query kosong (default 10).' }
            }
        }
    },
    {
        name: 'get_attendance_logs',
        description: 'Ambil riwayat log presensi kuliah pada rentang tanggal tertentu.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                start_date: { type: 'string', description: 'Tanggal mulai YYYY-MM-DD.' },
                end_date: { type: 'string', description: 'Tanggal akhir YYYY-MM-DD.' },
                course_id: { type: 'integer', description: 'Opsional ID mata kuliah.' }
            },
            required: ['start_date', 'end_date']
        }
    },
    {
        name: 'find_materials',
        description: 'Cari file materi kuliah tersimpan di vault berdasarkan nama/judul atau ID mata kuliah.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                course_id: { type: 'integer', description: 'Opsional ID mata kuliah.' },
                query: { type: 'string', description: 'Kata kunci judul atau nama file.' }
            }
        }
    },
    {
        name: 'list_stale_materials',
        description: 'Daftar file materi yang sudah lama tidak diakses untuk saran bersih-bersih vault.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                older_than_days: { type: 'integer', description: 'Batas hari tidak diakses (default 30).' }
            }
        }
    },

    // --- DIRECT CREATE / PROGRESS / VAULT TOOLS ---
    {
        name: 'add_course',
        description: 'Tambah mata kuliah baru beserta 1 atau lebih slot jadwal mingguan sekaligus.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'Nama lengkap mata kuliah.' },
                alias: { type: 'string', description: 'Singkatan/panggilan matkul.' },
                sks: { type: 'integer', description: 'Jumlah SKS (default 3).' },
                lecturer: { type: 'string', description: 'Nama dosen.' },
                schedules: {
                    type: 'array',
                    description: 'Daftar slot jadwal mingguan (1=Senin .. 7=Minggu).',
                    items: {
                        type: 'object',
                        properties: {
                            day_of_week: { type: 'integer', description: '1=Senin sampai 7=Minggu.' },
                            start_time: { type: 'string', description: 'Jam mulai HH:mm.' },
                            end_time: { type: 'string', description: 'Jam selesai HH:mm.' },
                            room: { type: 'string', description: 'Nama ruang kelas.' }
                        },
                        required: ['day_of_week', 'start_time', 'end_time']
                    }
                }
            },
            required: ['name']
        }
    },
    {
        name: 'add_schedule_slot',
        description: 'Tambah slot jadwal tambahan (misal praktikum) ke mata kuliah yang sudah ada.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                course_query: { type: 'string', description: 'Nama, alias, atau ID mata kuliah.' },
                day_of_week: { type: 'integer', description: '1=Senin .. 7=Minggu.' },
                start_time: { type: 'string', description: 'HH:mm.' },
                end_time: { type: 'string', description: 'HH:mm.' },
                room: { type: 'string', description: 'Ruang kelas.' }
            },
            required: ['course_query', 'day_of_week', 'start_time', 'end_time']
        }
    },
    {
        name: 'create_task',
        description: 'Buat tugas/deadline baru (otomatis cek bentrok deadline +/- 2 hari & pasang reminder default).',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                title: { type: 'string', description: 'Judul tugas.' },
                course_id: { type: 'integer', description: 'Opsional ID mata kuliah terkait.' },
                type: {
                    type: 'string',
                    enum: ['individu', 'kelompok', 'kuis', 'uts', 'uas', 'pribadi'],
                    description: 'Jenis tugas.'
                },
                deadline_at: { type: 'string', description: 'Deadline dalam WIB format YYYY-MM-DD HH:mm.' },
                notes: { type: 'string', description: 'Catatan tambahan.' },
                steps: {
                    type: 'array',
                    description: 'Opsional sub-langkah (Anti-SKS atau pembagian tugas kelompok).',
                    items: {
                        type: 'object',
                        properties: {
                            title: { type: 'string' },
                            assignee: { type: 'string' },
                            target_date: { type: 'string', description: 'YYYY-MM-DD' }
                        },
                        required: ['title']
                    }
                }
            },
            required: ['title', 'deadline_at']
        }
    },
    {
        name: 'add_task_steps',
        description: 'Tambah sub-langkah/pembagian tugas kelompok pada tugas yang sudah ada.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                task_id: { type: 'integer' },
                steps: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            title: { type: 'string' },
                            assignee: { type: 'string' },
                            target_date: { type: 'string' }
                        },
                        required: ['title']
                    }
                }
            },
            required: ['task_id', 'steps']
        }
    },
    {
        name: 'update_task_progress',
        description: 'Update progress tugas secara langsung (persentase, status selesai/dikerjain/belum, atau centang sub-langkah). Boleh pakai task_id atau task_query (judul/matkul). Jangan pakai request_edit_task hanya untuk menandai tugas selesai.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                task_id: { type: 'integer', description: 'ID tugas jika sudah diketahui.' },
                task_query: { type: 'string', description: 'Kata kunci judul tugas atau nama matkul jika task_id tidak diketahui.' },
                status: { type: 'string', enum: ['belum', 'dikerjain', 'selesai'] },
                progress_pct: { type: 'integer' },
                step_id: { type: 'integer' },
                step_done: { type: 'boolean' }
            }
        }
    },
    {
        name: 'complete_task_or_reminder',
        description: 'Tandai tugas dan/atau reminder selesai secara langsung (status=selesai, progress 100%, batalkan pengingatnya). Bisa pakai task_id atau task_query (judul tugas/nama matkul).',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                task_id: { type: 'integer', description: 'ID tugas jika ada.' },
                task_query: { type: 'string', description: 'Kata kunci judul tugas atau nama matkul jika task_id belum diketahui.' },
                reminder_id: { type: 'integer', description: 'ID reminder jika ada.' }
            }
        }
    },
    {
        name: 'snooze_reminder',
        description: 'Tunda (snooze) reminder beberapa menit ke depan atau ke waktu tertentu.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                reminder_id: { type: 'integer' },
                task_id: { type: 'integer' },
                minutes: { type: 'integer', description: 'Durasi tunda dalam menit (default 30).' },
                scheduled_at: { type: 'string', description: 'Waktu spesifik YYYY-MM-DD HH:mm WIB jika bukan relatif menit.' },
                message_preview: { type: 'string' }
            }
        }
    },
    {
        name: 'add_note',
        description: 'Simpan catatan singkat ("titip ingat") untuk info dosen, link, atau hal penting.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                content: { type: 'string', description: 'Isi catatan.' },
                course_id: { type: 'integer', description: 'Opsional ID mata kuliah.' },
                tags: { type: 'string', description: 'Tag dipisahkan koma.' }
            },
            required: ['content']
        }
    },
    {
        name: 'create_reminder',
        description: 'Buat pengingat agenda pribadi/keluar/urusan/acara (misal mau pergi ke coffee shop, rapat, janji). Default pengingat dikirim 60 menit (1 jam) sebelum event_at (misal acara 15:00 diingatkan 14:00 WIB), kecuali user minta waktu pengingat spesifik.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                title: { type: 'string', description: 'Nama acara/kegiatan yang mau diingatkan.' },
                event_at: { type: 'string', description: 'Waktu acara berlangsung dalam WIB format YYYY-MM-DD HH:mm (misal 2026-11-16 15:00).' },
                remind_at: { type: 'string', description: 'Opsional waktu kirim pengingat (YYYY-MM-DD HH:mm WIB). Kosongkan agar otomatis diingatkan 1 jam sebelum event_at.' },
                lead_minutes: { type: 'integer', description: 'Opsional berapa menit sebelum event_at pengingat dikirim (default 60).' },
                notes: { type: 'string', description: 'Catatan tambahan acara.' }
            },
            required: ['title']
        }
    },
    {
        name: 'list_reminders',
        description: 'Lihat daftar pengingat/agenda aktif yang sedang terjadwal agar selalu ingat semua jadwal keluar, acara, atau pengingat tugas.',
        parametersJsonSchema: {
            type: 'object',
            properties: {}
        }
    },
    {
        name: 'log_attendance',
        description: 'Catat log kehadiran kuliah (hadir/izin/sakit/alfa).',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                course_id: { type: 'integer' },
                date: { type: 'string', description: 'YYYY-MM-DD (default hari ini WIB).' },
                status: { type: 'string', enum: ['hadir', 'izin', 'sakit', 'alfa'] },
                note: { type: 'string' }
            },
            required: ['status']
        }
    },
    {
        name: 'resend_material',
        description: 'Kirim ulang file materi yang tersimpan di vault ke chat WhatsApp user.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                material_id: { type: 'integer', description: 'ID materi di vault.' }
            },
            required: ['material_id']
        }
    },
    {
        name: 'summarize_material',
        description: 'Baca dan ringkas/jawab pertanyaan dari file materi tersimpan (hanya mendukung PDF dan gambar).',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                material_id: { type: 'integer', description: 'ID materi di vault.' },
                question: { type: 'string', description: 'Fokus ringkasan atau pertanyaan spesifik.' }
            },
            required: ['material_id']
        }
    },
    {
        name: 'save_incoming_material',
        description: 'Simpan file lampiran yang sedang dikirim user pada turn ini ke vault materi kuliah.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                course_id: { type: 'integer', description: 'ID mata kuliah terkait.' },
                course_slug: { type: 'string', description: 'Slug/nama singkat matkul untuk folder.' },
                title: { type: 'string', description: 'Judul materi.' }
            }
        }
    },

    // --- CONFIRMATION-GATED TOOLS (2-PHASE) ---
    {
        name: 'request_schedule_override',
        description: 'Ajukan perubahan jadwal tanggal tertentu (libur/pindah jam/kelas tambahan). Membutuhkan konfirmasi user sebelum disimpan.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                course_query: { type: 'string', description: 'Nama, alias, atau ID matkul.' },
                override_date: { type: 'string', description: 'Tanggal YYYY-MM-DD.' },
                type: { type: 'string', enum: ['cancelled', 'rescheduled', 'extra_class'] },
                new_start_time: { type: 'string', description: 'HH:mm.' },
                new_end_time: { type: 'string', description: 'HH:mm.' },
                new_room: { type: 'string' },
                note: { type: 'string' },
                schedule_id: { type: 'integer' }
            },
            required: ['course_query', 'override_date', 'type']
        }
    },
    {
        name: 'request_edit_course',
        description: 'Ajukan edit detail mata kuliah (membutuhkan konfirmasi user).',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                course_id: { type: 'integer' },
                name: { type: 'string' },
                alias: { type: 'string' },
                sks: { type: 'integer' },
                lecturer: { type: 'string' },
                active: { type: 'integer' },
                reason: { type: 'string' }
            },
            required: ['course_id']
        }
    },
    {
        name: 'request_delete_course',
        description: 'Ajukan penghapusan mata kuliah beserta jadwalnya (membutuhkan konfirmasi user).',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                course_id: { type: 'integer' },
                reason: { type: 'string' }
            },
            required: ['course_id']
        }
    },
    {
        name: 'request_edit_task',
        description: 'Ajukan edit judul/deadline/catatan/jenis tugas (membutuhkan konfirmasi user).',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                task_id: { type: 'integer' },
                title: { type: 'string' },
                type: { type: 'string', enum: ['individu', 'kelompok', 'kuis', 'uts', 'uas', 'pribadi'] },
                deadline_at: { type: 'string', description: 'YYYY-MM-DD HH:mm' },
                status: { type: 'string', enum: ['belum', 'dikerjain', 'selesai'] },
                progress_pct: { type: 'integer' },
                notes: { type: 'string' },
                course_id: { type: 'integer' },
                reason: { type: 'string' }
            },
            required: ['task_id']
        }
    },
    {
        name: 'request_delete_task',
        description: 'Ajukan penghapusan tugas (membutuhkan konfirmasi user).',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                task_id: { type: 'integer' },
                reason: { type: 'string' }
            },
            required: ['task_id']
        }
    },
    {
        name: 'request_edit_note',
        description: 'Ajukan edit catatan singkat (membutuhkan konfirmasi user).',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                note_id: { type: 'integer' },
                content: { type: 'string' },
                course_id: { type: 'integer' },
                tags: { type: 'string' },
                reason: { type: 'string' }
            },
            required: ['note_id']
        }
    },
    {
        name: 'request_delete_note',
        description: 'Ajukan penghapusan catatan singkat (membutuhkan konfirmasi user).',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                note_id: { type: 'integer' },
                reason: { type: 'string' }
            },
            required: ['note_id']
        }
    },
    {
        name: 'request_delete_material',
        description: 'Ajukan penghapusan file materi dari vault & database (membutuhkan konfirmasi user).',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                material_id: { type: 'integer' },
                reason: { type: 'string' }
            },
            required: ['material_id']
        }
    },
    {
        name: 'request_cancel_reminder',
        description: 'Ajukan pembatalan pengingat aktif tertentu berdasarkan ID-nya (membutuhkan konfirmasi user).',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                reminder_id: { type: 'integer' },
                reason: { type: 'string' }
            },
            required: ['reminder_id']
        }
    },
    {
        name: 'fetch_webpage_info',
        description: 'Baca judul, deskripsi, dan ringkasan isi dari link web publik (http/https) saat user mengirim URL atau minta penjelasan tentang isi link tersebut.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                url: { type: 'string', description: 'URL lengkap diawali http:// atau https://' }
            },
            required: ['url']
        }
    },
    {
        name: 'web_search',
        description: 'Cari informasi terbaru di internet secara live (berita, jadwal event/beasiswa, fakta terkini, harga, lokasi, info umum).',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Kata kunci pencarian internet.' }
            },
            required: ['query']
        }
    },
    {
        name: 'remember_fact',
        description: 'Simpan fakta atau preferensi jangka panjang tentang user (misal jam tidur, kopi favorit, panggilan akrab, dosen/teman tetap, kebiasaan, target) agar selalu diingat di semua percakapan berikutnya.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                key: { type: 'string', description: 'Kunci singkat unik dalam snake_case, misal kopi_favorit atau jam_tidur.' },
                category: { type: 'string', description: 'Kategori fakta: preferensi, kebiasaan, kontak, akademik, atau umum.' },
                value: { type: 'string', description: 'Isi fakta atau preferensi yang ingin diingat.' }
            },
            required: ['key', 'value']
        }
    },
    {
        name: 'list_memories',
        description: 'Lihat atau cari fakta jangka panjang user yang tersimpan.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Opsional kata kunci pencarian.' }
            }
        }
    },
    {
        name: 'request_forget_fact',
        description: 'Ajukan penghapusan fakta memori jangka panjang tertentu (membutuhkan konfirmasi user).',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                id: { type: 'integer', description: 'ID memori (opsional jika key diisi).' },
                key: { type: 'string', description: 'Key memori (opsional jika id diisi).' },
                reason: { type: 'string' }
            }
        }
    },
    {
        name: 'log_expense',
        description: 'Catat pengeluaran uang/jajan/belanja/transport user dari chat atau foto struk.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                amount: { type: 'integer', description: 'Nominal rupiah (angka bulat, misal 28000).' },
                category: {
                    type: 'string',
                    enum: ['makan_minum', 'transport', 'kuliah', 'belanja', 'hiburan', 'tagihan', 'lainnya'],
                    description: 'Kategori pengeluaran.'
                },
                description: { type: 'string', description: 'Keterangan transaksi/item.' },
                spent_at: { type: 'string', description: 'Opsional waktu transaksi YYYY-MM-DD HH:mm WIB (default sekarang).' }
            },
            required: ['amount', 'description']
        }
    },
    {
        name: 'get_expense_summary',
        description: 'Lihat rekap total dan daftar pengeluaran user berdasarkan periode (today, week, month, atau custom).',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                period: { type: 'string', enum: ['today', 'week', 'month', 'custom'] },
                start_date: { type: 'string', description: 'YYYY-MM-DD untuk period=custom.' },
                end_date: { type: 'string', description: 'YYYY-MM-DD untuk period=custom.' },
                category: { type: 'string', description: 'Opsional filter kategori.' }
            }
        }
    },
    {
        name: 'request_delete_expense',
        description: 'Ajukan penghapusan catatan pengeluaran tertentu (membutuhkan konfirmasi user).',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                expense_id: { type: 'integer' },
                reason: { type: 'string' }
            },
            required: ['expense_id']
        }
    },
    {
        name: 'get_weather',
        description: 'Ambil prakiraan cuaca real-time hari ini (suhu, kondisi langit, UV index, dan prediksi peluang/jam hujan) untuk kota mana pun di parameter city (misal Semarang, Bandung, Jakarta) atau Karawang bila city dikosongkan.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                city: { type: 'string', description: 'Nama kota (opsional, misal "Semarang", "Bandung"). Kosongkan untuk kota default Karawang.' }
            }
        }
    },
    {
        name: 'run_utility_command',
        description: 'Jalankan command utilitas bot secara langsung dari permintaan bahasa natural user (buat stiker gambar/video/ber-audio `!s`, stiker video tanpa suara `!smute`, download TikTok `!tt <url>`, YouTube `!ytmp3 <url>` / `!ytmp4 <url>`, generate gambar `!imagine <deskripsi>`, cek harga emas `!hargaemas`, kurs `!kurs <jumlah> <dari> <ke>`, jadwal bola `!jadwalbola [query]`, berita `!berita [topik]`, Wikipedia `!wiki <topik>`, atau `!menu`). Media pada pesan atau pesan yang di-reply otomatis ikut diproses.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                command: {
                    type: 'string',
                    description: 'Perintah lengkap diawali `!`, contoh: "!s", "!s Pack | Author", "!smute", "!tt https://...", "!ytmp3 https://...", "!ytmp4 https://...", "!imagine kucing cyberpunk", "!hargaemas", "!kurs 100 USD IDR", "!jadwalbola", "!berita", "!wiki soekarno".'
                }
            },
            required: ['command']
        }
    },

    // --- HERMES-STYLE SELF-LEARNING SKILLS & SELF-UPGRADE ---
    {
        name: 'list_skills',
        description: 'Lihat daftar skill dinamis yang sudah pernah dipelajari Niki beserta ringkasan dan nama tool-nya.',
        parametersJsonSchema: {
            type: 'object',
            properties: {}
        }
    },
    {
        name: 'read_skill',
        description: 'Baca isi lengkap SKILL.md dan kode handler.js dari suatu skill dinamis sebelum dipakai atau diperbaiki.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                slug: { type: 'string', description: 'Slug skill, misal "cek_gempa_bmkg".' }
            },
            required: ['slug']
        }
    },
    {
        name: 'upsert_skill',
        description: 'Simpan atau perbarui skill dinamis baru ke storage/skills/ (otomatis ter-hot-load jadi tool `skill_<slug>` tanpa restart). Untuk handler_code, wajib ekspor `module.exports = { async execute(args, ctx) { ... } }` di mana ctx menyediakan fetch, webSearch, webReader, timeUtil, projectRoot, dan requireFromApp.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                slug: { type: 'string', description: 'Identifier unik huruf kecil & underscore, misal "cek_gempa_bmkg".' },
                name: { type: 'string', description: 'Nama skill yang mudah dibaca.' },
                description: { type: 'string', description: 'Deskripsi singkat kapan dan untuk apa skill ini dipakai.' },
                instructions_md: { type: 'string', description: 'Panduan lengkap markdown (SKILL.md) cara kerja dan aturan skill.' },
                parameters_schema: { type: 'object', description: 'JSON Schema parameter untuk tool `skill_<slug>`.' },
                handler_code: { type: 'string', description: 'Kode Node.js CommonJS opsional mengekspor `{ async execute(args, ctx) }` agar skill bisa langsung dieksekusi.' },
                smoke_test_args: { type: 'object', description: 'Argumen opsional untuk smoke-test otomatis handler sebelum disimpan.' }
            },
            required: ['slug', 'name', 'description', 'instructions_md']
        }
    },
    {
        name: 'request_delete_skill',
        description: 'Ajukan penghapusan skill dinamis tertentu (membutuhkan konfirmasi user).',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                slug: { type: 'string' },
                reason: { type: 'string' }
            },
            required: ['slug']
        }
    },
    {
        name: 'inspect_codebase',
        description: 'Baca struktur file, cari simbol/teks, atau baca baris kode sumber Niki di src/ dan tests/ (read-only) sebelum memperbaiki bug atau meng-upgrade kode inti.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: ['list_files', 'search', 'read_file'] },
                file_path: { type: 'string', description: 'Path relatif dari root project untuk action=read_file.' },
                query: { type: 'string', description: 'Kata kunci pencarian untuk action=search.' },
                start_line: { type: 'integer', description: 'Baris awal (default 1).' },
                end_line: { type: 'integer', description: 'Baris akhir (maks +200 baris).' }
            },
            required: ['action']
        }
    },
    {
        name: 'request_core_patch',
        description: 'Uji patch kode inti (hanya file di src/ atau tests/) lewat syntax check + staged `node --test`, lalu ajukan konfirmasi user sebelum dipasang & restart PM2.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                summary: { type: 'string', description: 'Ringkasan jelas apa yang diperbaiki/ditambahkan.' },
                restart_after: { type: 'boolean', description: 'Restart proses bot setelah dipasang (default true).' },
                changes: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            file_path: { type: 'string', description: 'Path relatif file di src/ atau tests/.' },
                            mode: { type: 'string', enum: ['replace', 'write'] },
                            target: { type: 'string', description: 'Teks persis yang akan diganti (untuk mode=replace).' },
                            replacement: { type: 'string', description: 'Teks pengganti (untuk mode=replace).' },
                            content: { type: 'string', description: 'Isi lengkap file (untuk mode=write).' }
                        },
                        required: ['file_path', 'mode']
                    }
                }
            },
            required: ['summary', 'changes']
        }
    },
    {
        name: 'request_npm_install',
        description: 'Ajukan instalasi package npm baru (--omit=dev) di server VPS (membutuhkan konfirmasi user).',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                packages: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Daftar nama package npm (1-5 package).'
                },
                reason: { type: 'string' }
            },
            required: ['packages']
        }
    },
    {
        name: 'list_patch_backups',
        description: 'Lihat daftar backup patch kode inti yang tersedia untuk rollback.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                limit: { type: 'integer' }
            }
        }
    },
    {
        name: 'request_rollback_patch',
        description: 'Ajukan rollback/pemulihan kode inti ke snapshot backup sebelumnya (membutuhkan konfirmasi user).',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                backup_id: { type: 'string', description: 'Opsional ID backup; kosongkan untuk rollback ke backup terbaru.' },
                reason: { type: 'string' }
            }
        }
    },

    // --- OWNER ACCESS MANAGEMENT (GUEST/PARTNER WHITELIST) ---
    {
        name: 'grant_user_access',
        description: 'Berikan izin akses Mode Guest/Partner kepada nomor WhatsApp tertentu (misal pacar atau teman dekat) agar bisa ngobrol dengan Niki (khusus Owner). Data pribadi owner tetap aman.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                phone: { type: 'string', description: 'Nomor WhatsApp tamu/partner (contoh: 08123456789 atau 628123456789).' },
                name: { type: 'string', description: 'Nama panggilan tamu/partner (default: Tamu).' },
                can_view_schedule: { type: 'boolean', description: 'True jika boleh melihat jadwal kuliah owner (read-only), default false.' }
            },
            required: ['phone']
        }
    },
    {
        name: 'revoke_user_access',
        description: 'Cabut izin akses Mode Guest/Partner dari daftar akses Niki (khusus Owner).',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                phone: { type: 'string', description: 'Nomor WhatsApp yang akan dicabut aksesnya.' },
                name: { type: 'string', description: 'Atau nama panggilan tamu jika nomor tidak disebut.' }
            }
        }
    },
    {
        name: 'list_authorized_users',
        description: 'Lihat daftar nomor tamu/partner yang saat ini diberi akses chat ke Niki (khusus Owner).',
        parametersJsonSchema: {
            type: 'object',
            properties: {}
        }
    },

    // --- PRIMARY WHATSAPP PASSIVE INBOX MONITOR (OWNER ONLY) ---
    {
        name: 'list_inbox_captures',
        description: 'Lihat daftar pesan penting/tugas/agenda yang tertangkap oleh pemantau pasif WA utama milik owner.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                status: { type: 'string', enum: ['all', 'pending', 'saved', 'dismissed'], description: 'Filter status tangkapan (default all).' },
                limit: { type: 'integer', description: 'Jumlah maksimal item terbaru (default 10).' }
            }
        }
    },
    {
        name: 'save_inbox_capture',
        description: 'Simpan pesan penting yang tertangkap dari WA utama menjadi tugas, pengingat, atau catatan di Niki.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                capture_id: { type: 'string', description: 'ID item tangkapan (kosongkan untuk item pending terbaru).' },
                save_as: { type: 'string', enum: ['task', 'reminder', 'note'], description: 'Jenis penyimpanan (opsional, default sesuai deteksi).' },
                title: { type: 'string', description: 'Judul kustom (opsional).' },
                deadline_at: { type: 'string', description: 'Deadline/waktu acara YYYY-MM-DD HH:mm WIB (opsional).' },
                remind_at: { type: 'string', description: 'Waktu pengingat YYYY-MM-DD HH:mm WIB jika disimpan sebagai reminder (opsional).' }
            }
        }
    },
    {
        name: 'configure_primary_watcher',
        description: 'Atur atau cek status pemantau pasif WA utama (pause/resume, kecualikan grup/kontak tertentu, atau pantau chat tertentu saja).',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                action: {
                    type: 'string',
                    enum: ['status', 'pause', 'resume', 'ignore_chat', 'unignore_chat', 'watch_only_chat', 'watch_all']
                },
                chat_name: { type: 'string', description: 'Nama grup/kontak atau JID untuk ignore/watch_only.' }
            },
            required: ['action']
        }
    },
    {
        name: 'batch_add_courses',
        description: 'Import banyak mata kuliah sekaligus dari hasil baca foto/PDF KRS atau teks jadwal kuliah ke database.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                courses: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            name: { type: 'string' },
                            alias: { type: 'string' },
                            sks: { type: 'number' },
                            lecturer: { type: 'string' },
                            schedules: {
                                type: 'array',
                                items: {
                                    type: 'object',
                                    properties: {
                                        day_of_week: { type: 'number', description: '1=Senin .. 7=Minggu' },
                                        start_time: { type: 'string', description: 'HH:MM' },
                                        end_time: { type: 'string', description: 'HH:MM' },
                                        room: { type: 'string' }
                                    },
                                    required: ['day_of_week', 'start_time', 'end_time']
                                }
                            }
                        },
                        required: ['name']
                    }
                }
            },
            required: ['courses']
        }
    },
    {
        name: 'focus_timer',
        description: 'Mulai, cek status, break, atau hentikan timer fokus / Pomodoro. Niki akan ping balik otomatis saat timer selesai.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                action: {
                    type: 'string',
                    enum: ['start', 'break', 'stop', 'status']
                },
                minutes: { type: 'number', description: 'Durasi menit (default 25 untuk fokus, 5 untuk break).' },
                label: { type: 'string', description: 'Label/topik sesi fokus.' },
                break_minutes: { type: 'number', description: 'Durasi break setelah fokus (opsional).' }
            },
            required: ['action']
        }
    },
    {
        name: 'get_weekly_visual_recap',
        description: 'Buat dan kirim kartu rekap mingguan visual (PNG) berisi ringkasan tugas, absensi, dan pengeluaran 7 hari terakhir.',
        parametersJsonSchema: {
            type: 'object',
            properties: {}
        }
    },
    {
        name: 'sync_google_calendar',
        description: 'Sinkronkan tugas & pengingat aktif ke Google Calendar (atau ekspor file .ics siap 1-tap import jika OAuth belum diatur).',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                days_ahead: { type: 'number', description: 'Batas hari ke depan (default 14).' },
                custom_events: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            title: { type: 'string' },
                            start: { type: 'string', description: 'ISO datetime / tanggal' },
                            end: { type: 'string' },
                            description: { type: 'string' },
                            location: { type: 'string' }
                        },
                        required: ['title', 'start']
                    }
                },
                export_ics: { type: 'boolean', description: 'Jika true, paksa ekspor lampiran file .ics.' }
            }
        }
    },
    {
        name: 'reply_with_voice',
        description: 'Kirim balasan akhir turn ini sebagai voice note (VN / audio PTT) menggunakan Gemini TTS.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                enabled: { type: 'boolean', description: 'True untuk membalas dengan voice note.' },
                style: { type: 'string', description: 'Gaya bicara singkat (opsional, misal: santai, semangat).' }
            },
            required: ['enabled']
        }
    }
];

function getToolDeclarations(extraDeclarations = []) {
    return Array.isArray(extraDeclarations) && extraDeclarations.length > 0
        ? [...TOOL_DECLARATIONS, ...extraDeclarations]
        : TOOL_DECLARATIONS;
}

function getGeminiTools(extraDeclarations = []) {
    return [{ functionDeclarations: getToolDeclarations(extraDeclarations) }];
}

module.exports = {
    TOOL_DECLARATIONS,
    getToolDeclarations,
    getGeminiTools
};
