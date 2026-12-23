// ============================================================
// SUPABASE REST API + AUTH (Чистое реляционное ядро v2 — стандарт Дневник.ру)
// ============================================================
const SUPABASE_URL = 'https://' + 'functions.yandexcloud.net/d4ehgb4kaibq0llp59qm';
const SUPABASE_KEY = 'sb_publishable_BKIpSEuY0iQJ5bm5qOU_Ww_5ceIs1UA';
const _SB_SESSION_KEY = 'sj_supabase_user_v1';

const SB_HEADERS = {
    'apikey': SUPABASE_KEY,
    'Authorization': 'Bearer ' + SUPABASE_KEY,
    'Content-Type': 'application/json'
};

async function sbFetch(url, options = {}, timeoutMs = 12000, retries = 3) {
    const isProxy = url.startsWith(SUPABASE_URL);
    const targetUrl = isProxy ? SUPABASE_URL : url;
    const reqInit = isProxy
        ? {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
            body: JSON.stringify({
                path: url.slice(SUPABASE_URL.length),
                method: (options.method || 'GET').toUpperCase(),
                key: SUPABASE_KEY,
                prefer: (options.headers && options.headers['Prefer']) || '',
                body: options.body
            })
        }
        : options;

    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(targetUrl, {
                ...reqInit,
                cache: 'no-store',
                signal: controller.signal
            });
            clearTimeout(timer);
            if ((res.status === 502 || res.status === 504 || res.status === 429) && attempt < retries) {
                await new Promise(r => setTimeout(r, 200 * (attempt + 1)));
                continue;
            }
            return res;
        } catch (err) {
            clearTimeout(timer);
            lastErr = err;
            if (attempt < retries) {
                await new Promise(r => setTimeout(r, 200 * (attempt + 1)));
            }
        }
    }
    throw lastErr;
}

function getStoredUser() {
    try {
        const raw = localStorage.getItem(_SB_SESSION_KEY);
        return raw ? JSON.parse(raw) : null;
    } catch (_) {
        return null;
    }
}

function setStoredUser(userObj) {
    try {
        if (userObj) localStorage.setItem(_SB_SESSION_KEY, JSON.stringify(userObj));
        else localStorage.removeItem(_SB_SESSION_KEY);
    } catch (_) {}
}

const _shortCache = new Map();

function buildV2Ids(classId, subjectId, cellKey) {
    const raw = String(cellKey || '');
    const parts = raw.split('_');
    const dateStr = parts[0] || '';
    const lessonNum = parseInt(parts[1] || '1', 10) || 1;
    const isHw = raw.includes('_hw_');
    const workIdx = isHw
        ? (100 + (parseInt(parts[parts.length - 1] || '1', 10) || 1))
        : (parseInt(parts[2] || '0', 10) || 0);
    const baseKey = dateStr + '_' + lessonNum;
    const lessonId = classId + '__' + subjectId + '__' + baseKey;
    const workId = classId + '__' + subjectId + '__' + baseKey + '_' + workIdx;
    return { dateStr, lessonNum, workIdx, baseKey, lessonId, workId, isHw };
}

const DB = {
    _ensuredLessons: new Set(),
    _ensuredWorks: new Set(),
    _knownMarks: new Set(),
    _knownAttendance: new Set(),
    _pendingMarkTasks: new Map(),
    _flushInFlight: false,

    async _fetchTableRaw(table, filterQuery = '') {
        const cacheKey = table + '::' + filterQuery;
        const hit = _shortCache.get(cacheKey);
        if (hit && Date.now() - hit.ts < 3000) return hit.data;

        const isV2 = table.startsWith('v2_');
        const selectCols = isV2 ? '*' : 'id,data,updated_at';
        const qPrefix = filterQuery ? (filterQuery + '&') : '';
        const url = `${SUPABASE_URL}/rest/v1/${encodeURIComponent(table)}?${qPrefix}select=${selectCols}`;

        const res = await sbFetch(url, { method: 'GET', headers: SB_HEADERS });
        if (!res.ok) throw new Error(`HTTP ${res.status} при чтении ${table}`);

        const rows = await res.json();
        const list = isV2
            ? (Array.isArray(rows) ? rows : [])
            : (Array.isArray(rows) ? rows : []).map(r => ({ ...(r.data || {}), id: r.id }));

        _shortCache.set(cacheKey, { ts: Date.now(), data: list });
        return list;
    },

    _clearCacheByPrefix(table) {
        for (const key of _shortCache.keys()) {
            if (key.startsWith(table + '::')) _shortCache.delete(key);
        }
    },

    async getAll(table) {
        try {
            if (table === 'journals') return await this.getAllJournalsV2();
            return await this._fetchTableRaw(table);
        } catch (e) {
            console.error('DB.getAll(' + table + '):', e);
            return [];
        }
    },

    async insert(table, row) {
        try {
            this._clearCacheByPrefix(table);
            const isV2 = table.startsWith('v2_');
            const id = String(row.id || ('row_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8)));
            const body = isV2 ? { ...row, id } : { id, data: { ...row, id } };

            const res = await sbFetch(`${SUPABASE_URL}/rest/v1/${encodeURIComponent(table)}`, {
                method: 'POST',
                headers: { ...SB_HEADERS, 'Prefer': 'resolution=merge-duplicates,return=representation' },
                body: JSON.stringify(body)
            });
            if (!res.ok) return null;
            return isV2 ? body : body.data;
        } catch (e) {
            console.error('DB.insert(' + table + '):', e);
            return null;
        }
    },

    async update(table, id, row) {
        try {
            this._clearCacheByPrefix(table);
            const isV2 = table.startsWith('v2_');
            if (isV2) {
                const patchBody = { ...row, updated_at: new Date().toISOString() };
                const res = await sbFetch(`${SUPABASE_URL}/rest/v1/${encodeURIComponent(table)}?id=eq.${encodeURIComponent(id)}`, {
                    method: 'PATCH',
                    headers: { ...SB_HEADERS, 'Prefer': 'return=representation' },
                    body: JSON.stringify(patchBody)
                });
                if (!res.ok) return null;
                return { id: String(id), ...patchBody };
            }

            const getRes = await sbFetch(`${SUPABASE_URL}/rest/v1/${encodeURIComponent(table)}?id=eq.${encodeURIComponent(id)}&select=data`, {
                method: 'GET',
                headers: SB_HEADERS
            });
            let existing = {};
            if (getRes.ok) {
                const arr = await getRes.json();
                if (arr && arr.length > 0 && arr[0].data) existing = arr[0].data;
            }
            const merged = { ...existing, ...row, id: String(id) };
            const res = await sbFetch(`${SUPABASE_URL}/rest/v1/${encodeURIComponent(table)}?id=eq.${encodeURIComponent(id)}`, {
                method: 'PATCH',
                headers: SB_HEADERS,
                body: JSON.stringify({ data: merged, updated_at: new Date().toISOString() })
            });
            if (!res.ok) return null;
            return merged;
        } catch (e) {
            console.error('DB.update(' + table + '):', e);
            return null;
        }
    },

    async remove(table, id) {
        try {
            this._clearCacheByPrefix(table);
            const res = await sbFetch(`${SUPABASE_URL}/rest/v1/${encodeURIComponent(table)}?id=eq.${encodeURIComponent(id)}`, {
                method: 'DELETE',
                headers: SB_HEADERS
            });
            return res.ok;
        } catch (e) {
            console.error('DB.remove(' + table + '):', e);
            return false;
        }
    },
    // ============================================================
    // ТОЧЕЧНЫЕ МЕТОДЫ V2 (чистые URL без ?on_conflict=, мгновенная запись)
    // ============================================================
    async ensureLessonAndWork(classId, subjectId, cellKey, opts = {}) {
        const { dateStr, lessonNum, workIdx, lessonId, workId } = buildV2Ids(classId, subjectId, cellKey);
        if (!dateStr) return null;

        if (!this._ensuredLessons.has(lessonId)) {
            const r1 = await sbFetch(`${SUPABASE_URL}/rest/v1/v2_lessons`, {
                method: 'POST',
                headers: { ...SB_HEADERS, 'Prefer': 'resolution=merge-duplicates' },
                body: JSON.stringify({
                    id: lessonId,
                    class_id: classId,
                    subject_id: subjectId,
                    lesson_date: dateStr,
                    lesson_num: lessonNum,
                    is_conducted: Boolean(opts.conducted)
                })
            });
            if (r1.ok) this._ensuredLessons.add(lessonId);
        }

        if (!this._ensuredWorks.has(workId)) {
            const r2 = await sbFetch(`${SUPABASE_URL}/rest/v1/v2_lesson_works`, {
                method: 'POST',
                headers: { ...SB_HEADERS, 'Prefer': 'resolution=merge-duplicates' },
                body: JSON.stringify({
                    id: workId,
                    lesson_id: lessonId,
                    class_id: classId,
                    subject_id: subjectId,
                    work_index: workIdx,
                    work_type: opts.workType || 'ОТВ',
                    description: opts.description || ''
                })
            });
            if (r2.ok) this._ensuredWorks.add(workId);
        }

        return { lessonId, workId, dateStr, lessonNum, workIdx };
    },

    setMarkV2(classId, subjectId, studentId, cellKey, rawValue, authorName = 'Учитель') {
        const taskKey = `${classId}__${subjectId}__${studentId}__${cellKey}`;
        this._pendingMarkTasks.set(taskKey, { classId, subjectId, studentId, cellKey, rawValue, authorName });
        return this.flushPendingMarksV2(false);
    },

    async flushPendingMarksV2(useKeepalive = false) {
        if (this._pendingMarkTasks.size === 0) return;
        if (this._flushInFlight && !useKeepalive) {
            this._flushQueued = true;
            return;
        }

        this._flushInFlight = true;
        try {
            while (this._pendingMarkTasks.size > 0) {
                const batch = Array.from(this._pendingMarkTasks.values());
                this._pendingMarkTasks.clear();

                ['v2_lessons', 'v2_lesson_works', 'v2_marks', 'v2_attendance'].forEach(t => this._clearCacheByPrefix(t));

                const lessonsMap = new Map();
                const worksMap = new Map();
                const markUpsertsMap = new Map();
                const markDeletesSet = new Set();
                const attUpsertsMap = new Map();
                const attDeletesSet = new Set();

                batch.forEach(item => {
                    const ids = buildV2Ids(item.classId, item.subjectId, item.cellKey);
                    if (!ids.dateStr) return;
                    const { dateStr, lessonNum, workIdx, lessonId, workId } = ids;

                    if (!this._ensuredLessons.has(lessonId)) {
                        lessonsMap.set(lessonId, {
                            id: lessonId,
                            class_id: item.classId,
                            subject_id: item.subjectId,
                            lesson_date: dateStr,
                            lesson_num: lessonNum,
                            is_conducted: true
                        });
                    }
                    if (!this._ensuredWorks.has(workId)) {
                        worksMap.set(workId, {
                            id: workId,
                            lesson_id: lessonId,
                            class_id: item.classId,
                            subject_id: item.subjectId,
                            work_index: workIdx,
                            work_type: 'ОТВ',
                            description: ''
                        });
                    }

                    const up = String(item.rawValue || '').toUpperCase().trim();
                    const attMatch = up.match(/^(СП|Н(?!З)|О|Б|П)/);
                    const attStatus = attMatch ? attMatch[0] : '';
                    const cleanGrade = up.replace(/^(СП|Н(?!З)|О|Б|П)\s*/, '').trim();

                    const attId = lessonId + '__' + item.studentId;
                    if (attStatus) {
                        this._knownAttendance.add(attId);
                        attDeletesSet.delete(attId);
                        attUpsertsMap.set(attId, {
                            id: attId,
                            lesson_id: lessonId,
                            class_id: item.classId,
                            subject_id: item.subjectId,
                            student_id: item.studentId,
                            status: attStatus,
                            updated_by: item.authorName
                        });
                    } else if (!attUpsertsMap.has(attId)) {
                        this._knownAttendance.delete(attId);
                        attDeletesSet.add(attId);
                    }

                    const markId = workId + '__' + item.studentId;
                    if (cleanGrade) {
                        this._knownMarks.add(markId);
                        markDeletesSet.delete(markId);
                        markUpsertsMap.set(markId, {
                            id: markId,
                            work_id: workId,
                            lesson_id: lessonId,
                            class_id: item.classId,
                            subject_id: item.subjectId,
                            student_id: item.studentId,
                            value: cleanGrade,
                            updated_by: item.authorName
                        });
                    } else {
                        markUpsertsMap.delete(markId);
                        this._knownMarks.delete(markId);
                        markDeletesSet.add(markId);
                    }
                });

                const sendBatch = async (url, method, bodyObj, prefer = '') => {
                    const headers = prefer ? { ...SB_HEADERS, 'Prefer': prefer } : SB_HEADERS;
                    if (useKeepalive) {
                        return fetch(SUPABASE_URL, {
                            method: 'POST',
                            keepalive: true,
                            headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
                            body: JSON.stringify({
                                path: url.slice(SUPABASE_URL.length),
                                method,
                                key: SUPABASE_KEY,
                                prefer,
                                body: bodyObj ? JSON.stringify(bodyObj) : undefined
                            })
                        }).catch(() => {});
                    }
                    return sbFetch(url, {
                        method,
                        headers,
                        body: bodyObj ? JSON.stringify(bodyObj) : undefined
                    });
                };

                const checkRes = async (res, label) => {
                    if (res && !res.ok) {
                        const txt = await res.text().catch(() => '');
                        console.error(`[DB ${label}] HTTP ${res.status}:`, txt);
                    }
                    return res;
                };

                if (lessonsMap.size > 0) {
                    const arr = Array.from(lessonsMap.values());
                    const res = await checkRes(await sendBatch(`${SUPABASE_URL}/rest/v1/v2_lessons?on_conflict=id`, 'POST', arr, 'resolution=merge-duplicates'), 'v2_lessons');
                    if (res && res.ok) arr.forEach(x => this._ensuredLessons.add(x.id));
                }
                if (worksMap.size > 0) {
                    const arr = Array.from(worksMap.values());
                    const res = await checkRes(await sendBatch(`${SUPABASE_URL}/rest/v1/v2_lesson_works?on_conflict=id`, 'POST', arr, 'resolution=merge-duplicates'), 'v2_lesson_works');
                    if (res && res.ok) arr.forEach(x => this._ensuredWorks.add(x.id));
                }

                const reliableUpsert = async (table, rows, label) => {
                    for (const row of rows) {
                        const patchUrl = `${SUPABASE_URL}/rest/v1/${table}?id=eq.${encodeURIComponent(row.id)}`;
                        const patchRes = await sendBatch(patchUrl, 'PATCH', row, 'return=representation');
                        let updated = [];
                        if (patchRes && patchRes.ok) {
                            updated = await patchRes.json().catch(() => []);
                        }
                        if (!Array.isArray(updated) || updated.length === 0) {
                            const postRes = await sendBatch(`${SUPABASE_URL}/rest/v1/${table}`, 'POST', row, 'return=representation');
                            await checkRes(postRes, label + '_insert');
                        }
                    }
                };

                const reliableDelete = async (table, idsSet, label) => {
                    for (const id of idsSet) {
                        const delUrl = `${SUPABASE_URL}/rest/v1/${table}?id=eq.${encodeURIComponent(id)}`;
                        const delRes = await sendBatch(delUrl, 'DELETE', null);
                        await checkRes(delRes, label + '_delete');
                    }
                };

                const dataPromises = [];
                if (markUpsertsMap.size > 0) {
                    dataPromises.push(reliableUpsert('v2_marks', Array.from(markUpsertsMap.values()), 'v2_marks'));
                }
                if (markDeletesSet.size > 0) {
                    dataPromises.push(reliableDelete('v2_marks', markDeletesSet, 'v2_marks'));
                }
                if (attUpsertsMap.size > 0) {
                    dataPromises.push(reliableUpsert('v2_attendance', Array.from(attUpsertsMap.values()), 'v2_attendance'));
                }
                if (attDeletesSet.size > 0) {
                    dataPromises.push(reliableDelete('v2_attendance', attDeletesSet, 'v2_attendance'));
                }

                if (dataPromises.length > 0) {
                    await Promise.all(dataPromises);
                }
            }
        } catch (e) {
            console.error('flushPendingMarksV2 error:', e);
        } finally {
            this._flushInFlight = false;
            if (this._flushQueued || this._pendingMarkTasks.size > 0) {
                this._flushQueued = false;
                await this.flushPendingMarksV2(false);
            }
        }
    },


    async setFinalMarkV2(classId, subjectId, studentId, periodKey, value, authorName = 'Учитель') {
        this._clearCacheByPrefix('v2_final_marks');
        const id = classId + '__' + subjectId + '__' + studentId + '__' + periodKey;
        const clean = String(value || '').trim().toUpperCase();
        if (!clean) {
            await sbFetch(`${SUPABASE_URL}/rest/v1/v2_final_marks?id=eq.${encodeURIComponent(id)}`, {
                method: 'DELETE',
                headers: SB_HEADERS
            });
            return true;
        }
        await sbFetch(`${SUPABASE_URL}/rest/v1/v2_final_marks?on_conflict=id`, {
            method: 'POST',
            headers: { ...SB_HEADERS, 'Prefer': 'resolution=merge-duplicates' },
            body: JSON.stringify({
                id,
                class_id: classId,
                subject_id: subjectId,
                student_id: studentId,
                period_key: periodKey,
                value: clean,
                updated_by: authorName
            })
        });
        return true;
    },

    async saveLessonMetaV2(classId, subjectId, baseKey, patch) {
        this._clearCacheByPrefix('v2_lessons');
        const { dateStr, lessonNum, lessonId } = buildV2Ids(classId, subjectId, baseKey + '_0');
        if (!dateStr) return false;
        await sbFetch(`${SUPABASE_URL}/rest/v1/v2_lessons?on_conflict=id`, {
            method: 'POST',
            headers: { ...SB_HEADERS, 'Prefer': 'resolution=merge-duplicates' },
            body: JSON.stringify({
                id: lessonId,
                class_id: classId,
                subject_id: subjectId,
                lesson_date: dateStr,
                lesson_num: lessonNum,
                ...patch,
                updated_at: new Date().toISOString()
            })
        });
        this._ensuredLessons.add(lessonId);
        return true;
    },


    async saveWorkMetaV2(classId, subjectId, cellKey, patch) {
        this._clearCacheByPrefix('v2_lesson_works');
        const info = await this.ensureLessonAndWork(classId, subjectId, cellKey);
        if (!info) return false;
        await sbFetch(`${SUPABASE_URL}/rest/v1/v2_lesson_works?id=eq.${encodeURIComponent(info.workId)}`, {
            method: 'PATCH',
            headers: SB_HEADERS,
            body: JSON.stringify({ ...patch, updated_at: new Date().toISOString() })
        });
        return true;
    },

    async logHistoryV2(classId, subjectId, studentId, cellKey, prevVal, newVal, authorName = 'Учитель') {
        const id = classId + '__' + subjectId + '__' + studentId + '__' + cellKey + '__' + Date.now() + '_' + Math.floor(Math.random() * 1000);
        await sbFetch(`${SUPABASE_URL}/rest/v1/v2_mark_history`, {
            method: 'POST',
            headers: SB_HEADERS,
            body: JSON.stringify({
                id,
                target_type: 'work',
                target_key: cellKey,
                class_id: classId,
                subject_id: subjectId,
                student_id: studentId,
                prev_value: String(prevVal || ''),
                new_value: String(newVal || ''),
                author_name: authorName
            })
        });
    },

    // ============================================================
    // СБОРКА И ЧТЕНИЕ ЖУРНАЛОВ (v2)
    // ============================================================
    _assembleJournalFromV2(classId, subjectId, lessons, works, marks, attendance, finals, history, posts) {
        const lessonsMap = {};
        const lessonTypes = {};
        const workDesc = {};
        const grades = {};
        const qtrGrades = {};
        const gradeTimestamps = {};
        const historyMap = {};

        const attByLessonStudent = {};
        (attendance || []).forEach(a => {
            if (String(a.class_id) === String(classId) && String(a.subject_id) === String(subjectId) && a.status) {
                const key = a.lesson_id + '__' + a.student_id;
                attByLessonStudent[key] = a.status;
                this._knownAttendance.add(key);
            }
        });

        const lessonBaseById = {};
        (lessons || []).forEach(l => {
            if (String(l.class_id) !== String(classId) || String(l.subject_id) !== String(subjectId)) return;
            const baseKey = l.lesson_date + '_' + l.lesson_num;
            lessonBaseById[l.id] = baseKey;
            const k0 = baseKey + '_0';
            lessonsMap[k0] = l.is_deleted
                ? { deleted: true }
                : { t: l.topic || '', h: Array.isArray(l.homework) ? l.homework : [], conducted: Boolean(l.is_conducted) };
        });

        const worksById = {};
        (works || []).forEach(w => {
            if (String(w.class_id) !== String(classId) || String(w.subject_id) !== String(subjectId)) return;
            const fullPrefix = String(classId) + '__' + String(subjectId) + '__';
            const prefix = lessonBaseById[w.lesson_id] || (
                String(w.lesson_id).startsWith(fullPrefix)
                    ? String(w.lesson_id).slice(fullPrefix.length)
                    : String(w.lesson_id).split('__').slice(2).join('__')
            );
            const cellKey = prefix + '_' + w.work_index;
            worksById[w.id] = { cellKey, lessonId: w.lesson_id };
            if (w.is_deleted) {
                lessonsMap[cellKey] = { deleted: true };
            } else {
                if (!lessonsMap[cellKey]) {
                    const baseInfo = lessonsMap[prefix + '_0'] || { t: '', h: [], conducted: false };
                    lessonsMap[cellKey] = { t: baseInfo.t || '', h: baseInfo.h || [], conducted: Boolean(baseInfo.conducted) };
                }
                if (w.work_type) lessonTypes[cellKey] = w.work_type;
                if (w.description) workDesc[cellKey] = w.description;
            }
        });

        const marksByWorkStudent = {};
        (marks || []).forEach(m => {
            if (String(m.class_id) === String(classId) && String(m.subject_id) === String(subjectId) && m.value) {
                marksByWorkStudent[m.work_id + '__' + m.student_id] = m;
                this._knownMarks.add(m.work_id + '__' + m.student_id);
                if (!worksById[m.work_id]) {
                    const fullPrefix = String(classId) + '__' + String(subjectId) + '__';
                    const cellKey = String(m.work_id).startsWith(fullPrefix) ? String(m.work_id).slice(fullPrefix.length) : String(m.work_id);
                    worksById[m.work_id] = { cellKey, lessonId: m.lesson_id };
                }
            }
        });

        const allStudentIds = new Set([
            ...(marks || []).filter(m => String(m.class_id) === String(classId) && String(m.subject_id) === String(subjectId)).map(m => m.student_id),
            ...(attendance || []).filter(a => String(a.class_id) === String(classId) && String(a.subject_id) === String(subjectId)).map(a => a.student_id)
        ]);

        allStudentIds.forEach(sid => {
            grades[sid] = {};
            gradeTimestamps[sid] = {};
            Object.keys(worksById).forEach(wId => {
                const { cellKey, lessonId } = worksById[wId];
                const m = marksByWorkStudent[wId + '__' + sid];
                const att = attByLessonStudent[lessonId + '__' + sid] || '';
                const val = m ? m.value : '';
                const combined = att ? (val ? att + val : att) : val;
                if (combined) {
                    grades[sid][cellKey] = combined;
                    if (m && m.updated_at) gradeTimestamps[sid][cellKey] = new Date(m.updated_at).getTime();
                }
            });
        });

        (finals || []).forEach(f => {
            if (String(f.class_id) === String(classId) && String(f.subject_id) === String(subjectId) && f.value) {
                if (!qtrGrades[f.student_id]) qtrGrades[f.student_id] = {};
                qtrGrades[f.student_id][f.period_key] = f.value;
                if (f.updated_at) {
                    if (!gradeTimestamps[f.student_id]) gradeTimestamps[f.student_id] = {};
                    gradeTimestamps[f.student_id]['qtr:' + f.period_key] = new Date(f.updated_at).getTime();
                }
            }
        });

        (history || []).forEach(h => {
            if (String(h.class_id) === String(classId) && String(h.subject_id) === String(subjectId)) {
                if (!historyMap[h.student_id]) historyMap[h.student_id] = {};
                if (!historyMap[h.student_id][h.target_key]) historyMap[h.student_id][h.target_key] = [];
                historyMap[h.student_id][h.target_key].push({
                    val: h.new_value || '',
                    prev: h.prev_value || '',
                    ts: h.created_at ? new Date(h.created_at).getTime() : null,
                    author: h.author_name || 'Учитель'
                });
            }
        });

        if (Object.keys(workDesc).length > 0) lessonsMap.__workDesc = workDesc;
        if (Object.keys(historyMap).length > 0) lessonsMap.__history = historyMap;
        const classPosts = (posts || []).filter(p => String(p.class_id) === String(classId)).map(p => ({
            id: p.id,
            targetId: 'all',
            targetName: p.target_name || 'Весь класс',
            allowComments: Boolean(p.allow_comments),
            attachment: p.attachment || null,
            dateStr: p.created_at ? new Date(p.created_at).toLocaleDateString('ru-RU') : '',
            author: p.author_name || 'Учитель',
            text: p.text || '',
            ts: p.created_at ? new Date(p.created_at).getTime() : Date.now()
        }));
        if (classPosts.length > 0) lessonsMap.__classRecords = classPosts;

        return {
            id: classId + '__' + subjectId,
            class_id: classId,
            subject_id: subjectId,
            grades,
            lessons: lessonsMap,
            qtr_grades: qtrGrades,
            lesson_types: lessonTypes,
            grade_timestamps: gradeTimestamps
        };
    },
    async getJournal(classId, subjectId) {
        try {
            const q = `class_id=eq.${encodeURIComponent(classId)}&subject_id=eq.${encodeURIComponent(subjectId)}`;
            const [lessons, works, marks, attendance, finals, history, posts] = await Promise.all([
                sbFetch(`${SUPABASE_URL}/rest/v1/v2_lessons?${q}&select=*`, { method: 'GET', headers: SB_HEADERS }).then(r => r.ok ? r.json() : []),
                sbFetch(`${SUPABASE_URL}/rest/v1/v2_lesson_works?${q}&select=*`, { method: 'GET', headers: SB_HEADERS }).then(r => r.ok ? r.json() : []),
                sbFetch(`${SUPABASE_URL}/rest/v1/v2_marks?${q}&select=*`, { method: 'GET', headers: SB_HEADERS }).then(r => r.ok ? r.json() : []),
                sbFetch(`${SUPABASE_URL}/rest/v1/v2_attendance?${q}&select=*`, { method: 'GET', headers: SB_HEADERS }).then(r => r.ok ? r.json() : []),
                sbFetch(`${SUPABASE_URL}/rest/v1/v2_final_marks?${q}&select=*`, { method: 'GET', headers: SB_HEADERS }).then(r => r.ok ? r.json() : []),
                sbFetch(`${SUPABASE_URL}/rest/v1/v2_mark_history?${q}&select=*`, { method: 'GET', headers: SB_HEADERS }).then(r => r.ok ? r.json() : []),
                sbFetch(`${SUPABASE_URL}/rest/v1/v2_class_posts?class_id=eq.${encodeURIComponent(classId)}&select=*`, { method: 'GET', headers: SB_HEADERS }).then(r => r.ok ? r.json() : [])
            ]);
            return this._assembleJournalFromV2(classId, subjectId, lessons, works, marks, attendance, finals, history, posts);
        } catch (e) {
            console.error('DB.getJournal v2:', e);
            return null;
        }
    },

    async getJournalsForStudent(classId, studentId) {
        try {
            const cq = `class_id=eq.${encodeURIComponent(classId)}`;
            const sq = `${cq}&student_id=eq.${encodeURIComponent(studentId)}`;
            const [lessons, works, marks, attendance, finals, history, posts] = await Promise.all([
                sbFetch(`${SUPABASE_URL}/rest/v1/v2_lessons?${cq}&order=updated_at.desc&select=*`, { method: 'GET', headers: SB_HEADERS }).then(r => r.ok ? r.json() : []),
                sbFetch(`${SUPABASE_URL}/rest/v1/v2_lesson_works?${cq}&order=updated_at.desc&select=*`, { method: 'GET', headers: SB_HEADERS }).then(r => r.ok ? r.json() : []),
                sbFetch(`${SUPABASE_URL}/rest/v1/v2_marks?${sq}&order=updated_at.desc&select=*`, { method: 'GET', headers: SB_HEADERS }).then(r => r.ok ? r.json() : []),
                sbFetch(`${SUPABASE_URL}/rest/v1/v2_attendance?${sq}&order=updated_at.desc&select=*`, { method: 'GET', headers: SB_HEADERS }).then(r => r.ok ? r.json() : []),
                sbFetch(`${SUPABASE_URL}/rest/v1/v2_final_marks?${sq}&order=updated_at.desc&select=*`, { method: 'GET', headers: SB_HEADERS }).then(r => r.ok ? r.json() : []),
                sbFetch(`${SUPABASE_URL}/rest/v1/v2_mark_history?${sq}&order=created_at.desc&select=*`, { method: 'GET', headers: SB_HEADERS }).then(r => r.ok ? r.json() : []),
                sbFetch(`${SUPABASE_URL}/rest/v1/v2_class_posts?${cq}&select=*`, { method: 'GET', headers: SB_HEADERS }).then(r => r.ok ? r.json() : [])
            ]);
            const pairs = new Map();
            [...lessons, ...works, ...marks, ...finals].forEach(x => {
                if (x.class_id && x.subject_id) {
                    pairs.set(String(x.class_id) + '::' + String(x.subject_id), [String(x.class_id), String(x.subject_id)]);
                }
            });
            const out = [];
            pairs.forEach(([cId, sId]) => {
                out.push(this._assembleJournalFromV2(cId, sId, lessons, works, marks, attendance, finals, history, posts));
            });
            return out;
        } catch (e) {
            console.error('DB.getJournalsForStudent:', e);
            return [];
        }
    },

    async getAllJournalsV2() {
        const [lessons, works, marks, attendance, finals, history, posts] = await Promise.all([
            this._fetchTableRaw('v2_lessons', 'order=updated_at.desc'),
            this._fetchTableRaw('v2_lesson_works', 'order=updated_at.desc'),
            this._fetchTableRaw('v2_marks', 'order=updated_at.desc'),
            this._fetchTableRaw('v2_attendance', 'order=updated_at.desc'),
            this._fetchTableRaw('v2_final_marks', 'order=updated_at.desc'),
            this._fetchTableRaw('v2_mark_history', 'order=created_at.desc'),
            this._fetchTableRaw('v2_class_posts')
        ]);
        const pairs = new Map();
        [...lessons, ...works, ...marks, ...finals].forEach(x => {
            if (x.class_id && x.subject_id) {
                pairs.set(String(x.class_id) + '::' + String(x.subject_id), [String(x.class_id), String(x.subject_id)]);
            }
        });
        const out = [];
        pairs.forEach(([cId, sId]) => {
            out.push(this._assembleJournalFromV2(cId, sId, lessons, works, marks, attendance, finals, history, posts));
        });
        return out;
    },

    async upsertJournal(classId, subjectId, payload) {
        try {
            ['v2_lessons', 'v2_lesson_works', 'v2_marks', 'v2_attendance', 'v2_final_marks', 'v2_mark_history', 'v2_class_posts'].forEach(t => this._clearCacheByPrefix(t));
            const lessonsObj = payload.lessons || {};
            const typesObj = payload.lesson_types || {};
            const workDescObj = lessonsObj.__workDesc || {};
            const gradesObj = payload.grades || {};
            const qtrObj = payload.qtr_grades || {};
            const histObj = lessonsObj.__history || {};
            const postsArr = lessonsObj.__classRecords || [];

            const lessonRowsMap = new Map();
            const workRowsMap = new Map();

            const registerLessonAndWork = (cellKey, meta = {}) => {
                if (!/^\d{4}-\d{2}-\d{2}_\d+_\d+$/.test(cellKey)) return null;
                const { dateStr, lessonNum, workIdx, lessonId, workId } = buildV2Ids(classId, subjectId, cellKey);
                if (!lessonRowsMap.has(lessonId)) {
                    const k0 = dateStr + '_' + lessonNum + '_0';
                    const l0 = lessonsObj[k0] || {};
                    lessonRowsMap.set(lessonId, {
                        id: lessonId,
                        class_id: classId,
                        subject_id: subjectId,
                        lesson_date: dateStr,
                        lesson_num: lessonNum,
                        topic: l0.t || '',
                        homework: Array.isArray(l0.h) ? l0.h : [],
                        is_conducted: Boolean(l0.conducted || meta.conducted),
                        is_deleted: Boolean(l0.deleted)
                    });
                }
                if (!workRowsMap.has(workId)) {
                    const wMeta = lessonsObj[cellKey] || {};
                    workRowsMap.set(workId, {
                        id: workId,
                        lesson_id: lessonId,
                        class_id: classId,
                        subject_id: subjectId,
                        work_index: workIdx,
                        work_type: typesObj[cellKey] || 'ОТВ',
                        description: workDescObj[cellKey] || '',
                        is_deleted: Boolean(wMeta.deleted)
                    });
                }
                return { lessonId, workId };
            };

            Object.keys(lessonsObj).forEach(k => registerLessonAndWork(k));
            Object.keys(typesObj).forEach(k => registerLessonAndWork(k));

            const markUpsertsMap = new Map();
            const markDeletesSet = new Set();
            const attByLessonStudent = new Map();

            Object.keys(gradesObj).forEach(stId => {
                const stMap = gradesObj[stId] || {};
                Object.keys(stMap).forEach(cellKey => {
                    const raw = String(stMap[cellKey] || '').toUpperCase().trim();
                    const ids = registerLessonAndWork(cellKey, { conducted: Boolean(raw) });
                    if (!ids) return;
                    const { lessonId, workId } = ids;
                    const attMatch = raw.match(/^(СП|Н(?!З)|О|Б|П)/);
                    const attStatus = attMatch ? attMatch[0] : '';
                    const cleanGrade = raw.replace(/^(СП|Н(?!З)|О|Б|П)\s*/, '').trim();

                    const attKey = lessonId + '__' + stId;
                    if (attStatus) {
                        attByLessonStudent.set(attKey, {
                            id: attKey,
                            lesson_id: lessonId,
                            class_id: classId,
                            subject_id: subjectId,
                            student_id: stId,
                            status: attStatus
                        });
                    } else if (!attByLessonStudent.has(attKey) && this._knownAttendance.has(attKey)) {
                        attByLessonStudent.set(attKey, null);
                    }

                    const markId = workId + '__' + stId;
                    if (cleanGrade) {
                        markUpsertsMap.set(markId, {
                            id: markId,
                            work_id: workId,
                            lesson_id: lessonId,
                            class_id: classId,
                            subject_id: subjectId,
                            student_id: stId,
                            value: cleanGrade
                        });
                    } else if (this._knownMarks.has(markId)) {
                        markDeletesSet.add(markId);
                    }
                });
            });

            if (lessonRowsMap.size > 0) {
                await sbFetch(`${SUPABASE_URL}/rest/v1/v2_lessons`, {
                    method: 'POST',
                    headers: { ...SB_HEADERS, 'Prefer': 'resolution=merge-duplicates' },
                    body: JSON.stringify(Array.from(lessonRowsMap.values()))
                });
            }
            if (workRowsMap.size > 0) {
                await sbFetch(`${SUPABASE_URL}/rest/v1/v2_lesson_works`, {
                    method: 'POST',
                    headers: { ...SB_HEADERS, 'Prefer': 'resolution=merge-duplicates' },
                    body: JSON.stringify(Array.from(workRowsMap.values()))
                });
            }
            if (markUpsertsMap.size > 0) {
                await sbFetch(`${SUPABASE_URL}/rest/v1/v2_marks`, {
                    method: 'POST',
                    headers: { ...SB_HEADERS, 'Prefer': 'resolution=merge-duplicates' },
                    body: JSON.stringify(Array.from(markUpsertsMap.values()))
                });
            }
            if (markDeletesSet.size > 0) {
                const inList = Array.from(markDeletesSet).map(id => `"${id}"`).join(',');
                await sbFetch(`${SUPABASE_URL}/rest/v1/v2_marks?id=in.(${encodeURIComponent(inList)})`, {
                    method: 'DELETE',
                    headers: SB_HEADERS
                });
            }

            const attUpserts = [];
            const attDeletes = [];
            attByLessonStudent.forEach((val, key) => {
                if (val) attUpserts.push(val);
                else attDeletes.push(key);
            });
            if (attUpserts.length > 0) {
                await sbFetch(`${SUPABASE_URL}/rest/v1/v2_attendance`, {
                    method: 'POST',
                    headers: { ...SB_HEADERS, 'Prefer': 'resolution=merge-duplicates' },
                    body: JSON.stringify(attUpserts)
                });
            }
            if (attDeletes.length > 0) {
                const inList = attDeletes.map(id => `"${id}"`).join(',');
                await sbFetch(`${SUPABASE_URL}/rest/v1/v2_attendance?id=in.(${encodeURIComponent(inList)})`, {
                    method: 'DELETE',
                    headers: SB_HEADERS
                });
            }

            const finalUpserts = [];
            Object.keys(qtrObj).forEach(stId => {
                const stQtr = qtrObj[stId] || {};
                Object.keys(stQtr).forEach(pKey => {
                    const pVal = String(stQtr[pKey] || '').trim().toUpperCase();
                    if (pVal) {
                        finalUpserts.push({
                            id: classId + '__' + subjectId + '__' + stId + '__' + pKey,
                            class_id: classId,
                            subject_id: subjectId,
                            student_id: stId,
                            period_key: pKey,
                            value: pVal
                        });
                    }
                });
            });
            if (finalUpserts.length > 0) {
                await sbFetch(`${SUPABASE_URL}/rest/v1/v2_final_marks?on_conflict=id`, {
                    method: 'POST',
                    headers: { ...SB_HEADERS, 'Prefer': 'resolution=merge-duplicates' },
                    body: JSON.stringify(finalUpserts)
                });
            }


            const histUpserts = [];
            Object.keys(histObj).forEach(stId => {
                const sMap = histObj[stId] || {};
                Object.keys(sMap).forEach(cellKey => {
                    const arr = Array.isArray(sMap[cellKey]) ? sMap[cellKey] : [];
                    arr.forEach((h, idx) => {
                        histUpserts.push({
                            id: classId + '__' + subjectId + '__' + stId + '__' + cellKey + '__' + (idx + 1),
                            target_type: 'work',
                            target_key: cellKey,
                            class_id: classId,
                            subject_id: subjectId,
                            student_id: stId,
                            prev_value: String(h.prev || ''),
                            new_value: String(h.val || ''),
                            author_name: h.author || 'Учитель',
                            created_at: h.ts ? new Date(h.ts).toISOString() : new Date().toISOString()
                        });
                    });
                });
            });
            if (histUpserts.length > 0) {
                await sbFetch(`${SUPABASE_URL}/rest/v1/v2_mark_history`, {
                    method: 'POST',
                    headers: { ...SB_HEADERS, 'Prefer': 'resolution=ignore-duplicates' },
                    body: JSON.stringify(histUpserts)
                });
            }

            if (Array.isArray(postsArr) && postsArr.length > 0) {
                const postRows = postsArr.map(p => ({
                    id: String(p.id || ('post_' + Date.now())),
                    class_id: classId,
                    author_name: p.author || 'Учитель',
                    target_name: p.targetName || 'Весь класс',
                    text: p.text || '',
                    allow_comments: Boolean(p.allowComments),
                    attachment: p.attachment || null,
                    created_at: p.ts ? new Date(p.ts).toISOString() : new Date().toISOString()
                }));
                await sbFetch(`${SUPABASE_URL}/rest/v1/v2_class_posts`, {
                    method: 'POST',
                    headers: { ...SB_HEADERS, 'Prefer': 'resolution=merge-duplicates' },
                    body: JSON.stringify(postRows)
                });
            }

            return { id: classId + '__' + subjectId, class_id: classId, subject_id: subjectId, ...payload };
        } catch (e) {
            console.error('DB.upsertJournal v2:', e);
            return null;
        }
    }
};
window.DB = DB;

// ============================================================
// СОВМЕСТИМЫЙ AUTH-ИНТЕРФЕЙС
// ============================================================
const _authListeners = new Set();

function notifyAuthListeners(user) {
    _authListeners.forEach(cb => {
        try { cb(user); } catch (_) {}
    });
}

const _sbCompat = {
    auth: {
        get currentUser() { return getStoredUser(); }
    },
    onAuthStateChanged(authObj, callback) {
        _authListeners.add(callback);
        setTimeout(() => callback(getStoredUser()), 0);
        return () => _authListeners.delete(callback);
    },
    async signInWithEmailAndPassword(authObj, email, password) {
        const cleanEmail = String(email || '').trim().toLowerCase();
        const login = cleanEmail.split('@')[0];

        let students, teachers, admins, users, people;
        try {
            [students, teachers, admins, users, people] = await Promise.all([
                DB._fetchTableRaw('students'),
                DB._fetchTableRaw('teachers'),
                DB._fetchTableRaw('admins'),
                DB._fetchTableRaw('users'),
                DB._fetchTableRaw('people')
            ]);
        } catch (netErr) {
            const err = new Error('Ошибка сети при подключении к базе');
            err.code = 'auth/network-request-failed';
            throw err;
        }

        const allAccounts = [...students, ...teachers, ...admins, ...users, ...people];
        const found = allAccounts.find(acc => {
            const accLogin = String(acc.login || '').trim().toLowerCase();
            const accEmail = String(acc.email || '').trim().toLowerCase();
            return accLogin === login || accEmail === cleanEmail;
        });

        if (!found) {
            const err = new Error('Пользователь не найден');
            err.code = 'auth/user-not-found';
            throw err;
        }

        if (found.password && String(found.password) !== String(password)) {
            const err = new Error('Неверный пароль');
            err.code = 'auth/wrong-password';
            throw err;
        }

        const userObj = {
            uid: String(found.id),
            email: cleanEmail.includes('@') ? cleanEmail : (login + '@school.local')
        };
        setStoredUser(userObj);
        notifyAuthListeners(userObj);
        return { user: userObj };
    },
    async createUserWithEmailAndPassword(authObj, email, password) {
        const cleanEmail = String(email || '').trim().toLowerCase();
        const login = cleanEmail.split('@')[0];
        const userObj = { uid: 'u_' + Date.now(), email: cleanEmail };
        await DB.insert('users', { id: userObj.uid, login, email: cleanEmail, password: String(password || '') });
        setStoredUser(userObj);
        notifyAuthListeners(userObj);
        return { user: userObj };
    },
    async signOut() {
        setStoredUser(null);
        notifyAuthListeners(null);
    }
};

window.addEventListener('pagehide', () => {
    if (document.activeElement && document.activeElement.tagName === 'INPUT') {
        try {
            document.activeElement.dispatchEvent(new Event('change', { bubbles: true }));
            document.activeElement.blur();
        } catch (_) {}
    }
    if (DB && typeof DB.flushPendingMarksV2 === 'function') {
        DB.flushPendingMarksV2(true);
    }
});

window._fb = _sbCompat;
window._fbReady = Promise.resolve(_sbCompat);
window.dispatchEvent(new Event('firebase-ready'));
