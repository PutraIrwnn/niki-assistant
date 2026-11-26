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
        description: 'Ambil daftar tugas/deadline yang belum selesai dalam N hari ke depan.',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                days_ahead: { type: 'integer', description: 'Jumlah hari ke depan (default 7).' }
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
        description: 'Update progress tugas (persentase, status, atau centang sub-langkah).',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                task_id: { type: 'integer' },
                status: { type: 'string', enum: ['belum', 'dikerjain', 'selesai'] },
                progress_pct: { type: 'integer' },
                step_id: { type: 'integer' },
                step_done: { type: 'boolean' }
            },
            required: ['task_id']
        }
    },
    {
        name: 'complete_task_or_reminder',
        description: 'Tandai tugas dan/atau reminder selesai (sering dipakai saat swipe-reply reminder).',
        parametersJsonSchema: {
            type: 'object',
            properties: {
                task_id: { type: 'integer', description: 'ID tugas jika ada.' },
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
        description: 'Ambil prakiraan cuaca real-time hari ini (suhu, kondisi langit, UV index, dan prediksi peluang/jam hujan) untuk Karawang atau lokasi default user.',
        parametersJsonSchema: {
            type: 'object',
            properties: {}
        }
    }
];

function getToolDeclarations() {
    return TOOL_DECLARATIONS;
}

function getGeminiTools() {
    return [{ functionDeclarations: TOOL_DECLARATIONS }];
}

module.exports = {
    TOOL_DECLARATIONS,
    getToolDeclarations,
    getGeminiTools
};
