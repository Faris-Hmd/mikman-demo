import React, { useState, useEffect, useCallback } from 'react';
import { useParams } from 'react-router-dom';
import {
  GraduationCap,
  ClipboardCheck,
  Megaphone,
  Globe,
  Download,
  Trash2,
  Plus,
  RefreshCw,
  Send,
  CheckCircle2,
  Users,
} from 'lucide-react';
import { apiCall } from '../../api/client';
import { useLanguage } from '../../context/LanguageContext';
import { useModal } from '../../context/ModalContext';

interface AttendanceRecord {
  studentCode: string;
  deviceName: string;
  macAddress: string;
  ipAddress: string;
  uptime: string;
}

interface AttendanceSession {
  id: string;
  routerId: string;
  hallName: string;
  courseName: string;
  capturedAt: string;
  studentCount: number;
  records: AttendanceRecord[];
}

interface WalledGardenEntry {
  id: string;
  host: string;
  action: string;
  comment: string;
  disabled: boolean;
}

const ACADEMIC_PRESETS = [
  { host: '*neelain.edu.sd', label: 'Al Neelain University (neelain.edu.sd)' },
  { host: '*elearning.neelain.edu.sd', label: 'Al Neelain E-Learning' },
  { host: '*scholar.google.com', label: 'Google Scholar' },
  { host: '*wikipedia.org', label: 'Wikipedia' },
];

export default function AcademicPage() {
  const { routerId } = useParams<{ routerId: string }>();
  const { language, isRtl } = useLanguage();
  const { showAlert } = useModal();
  const ar = language === 'ar';

  const [activeTab, setActiveTab] = useState<'attendance' | 'announcement' | 'walled-garden'>('attendance');

  // Attendance state
  const [courseName, setCourseName] = useState('');
  const [capturing, setCapturing] = useState(false);
  const [sessions, setSessions] = useState<AttendanceSession[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [loadingAtt, setLoadingAtt] = useState(false);

  // Announcement state
  const [announcement, setAnnouncement] = useState('');
  const [savingAnn, setSavingAnn] = useState(false);
  const [annSavedMsg, setAnnSavedMsg] = useState('');

  // Walled Garden state
  const [wgEntries, setWgEntries] = useState<WalledGardenEntry[]>([]);
  const [loadingWg, setLoadingWg] = useState(false);
  const [newDomain, setNewDomain] = useState('');
  const [addingDomain, setAddingDomain] = useState(false);

  const loadAttendance = useCallback(async () => {
    if (!routerId) return;
    setLoadingAtt(true);
    try {
      const res = await apiCall<{ success: boolean; sessions: AttendanceSession[] }>(`/routers/${routerId}/academic/attendance`);
      const list = res.sessions || [];
      setSessions(list);
      if (list.length > 0 && !selectedSessionId) {
        setSelectedSessionId(list[0].id);
      }
    } catch (err: any) {
      console.error(err);
    } finally {
      setLoadingAtt(false);
    }
  }, [routerId, selectedSessionId]);

  const loadAnnouncement = useCallback(async () => {
    if (!routerId) return;
    try {
      const res = await apiCall<{ success: boolean; message: string }>(`/routers/${routerId}/academic/announcement`);
      setAnnouncement(res.message || '');
    } catch (err) {
      console.error(err);
    }
  }, [routerId]);

  const loadWalledGarden = useCallback(async () => {
    if (!routerId) return;
    setLoadingWg(true);
    try {
      const res = await apiCall<{ success: boolean; entries: WalledGardenEntry[] }>(`/routers/${routerId}/academic/walled-garden`);
      setWgEntries(res.entries || []);
    } catch (err) {
      console.error(err);
    } finally {
      setLoadingWg(false);
    }
  }, [routerId]);

  useEffect(() => {
    loadAttendance();
    loadAnnouncement();
    loadWalledGarden();
  }, [loadAttendance, loadAnnouncement, loadWalledGarden]);

  const handleCaptureAttendance = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!routerId) return;
    setCapturing(true);
    try {
      const res = await apiCall<{ success: boolean; session: AttendanceSession }>(
        `/routers/${routerId}/academic/attendance/capture`,
        { method: 'POST', body: { courseName: courseName.trim() || (ar ? 'محاضرة عامة' : 'General Lecture') } }
      );
      if (res.session) {
        setSessions(prev => [res.session, ...prev]);
        setSelectedSessionId(res.session.id);
        setCourseName('');
        showAlert(
          ar ? 'تم تسجيل الحضور' : 'Attendance Captured',
          ar
            ? `تم رصد ${res.session.studentCount} طالب متصل حالياً وحفظ الكشف.`
            : `Captured ${res.session.studentCount} active student(s) in this hall.`,
          'success'
        );
      }
    } catch (err: any) {
      showAlert(ar ? 'خطأ' : 'Error', err.message || 'Failed to capture attendance', 'error');
    } finally {
      setCapturing(false);
    }
  };

  const handleDeleteSession = async (sessionId: string) => {
    if (!routerId) return;
    try {
      await apiCall(`/routers/${routerId}/academic/attendance/${sessionId}`, { method: 'DELETE' });
      setSessions(prev => {
        const next = prev.filter(s => s.id !== sessionId);
        if (selectedSessionId === sessionId) {
          setSelectedSessionId(next[0]?.id || null);
        }
        return next;
      });
    } catch (err: any) {
      showAlert(ar ? 'خطأ' : 'Error', err.message, 'error');
    }
  };

  const handleExportCsv = (session: AttendanceSession) => {
    const header = ['Student Code / PIN', 'Device Name', 'MAC Address', 'IP Address', 'Uptime', 'Hall', 'Course', 'Captured At'];
    const rows = session.records.map(r => [
      r.studentCode,
      r.deviceName,
      r.macAddress,
      r.ipAddress,
      r.uptime,
      session.hallName,
      session.courseName,
      new Date(session.capturedAt).toLocaleString(),
    ]);
    const csv = [header, ...rows].map(row => row.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `attendance-${session.courseName.replace(/\s+/g, '_')}-${session.id}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleSaveAnnouncement = async (msgToSave: string) => {
    if (!routerId) return;
    setSavingAnn(true);
    setAnnSavedMsg('');
    try {
      const res = await apiCall<{ success: boolean; syncedToRouter: boolean }>(
        `/routers/${routerId}/academic/announcement`,
        { method: 'POST', body: { message: msgToSave } }
      );
      setAnnouncement(msgToSave);
      setAnnSavedMsg(
        res.syncedToRouter
          ? (ar ? 'تم التحديث والنشر الفوري على بوابة الدخول!' : 'Published live to the Hotspot portal!')
          : (ar ? 'تم الحفظ (ارفع ملفات البوابة للمزامنة)' : 'Saved (upload hotspot files to sync)')
      );
    } catch (err: any) {
      showAlert(ar ? 'خطأ' : 'Error', err.message, 'error');
    } finally {
      setSavingAnn(false);
    }
  };

  const handleAddDomain = async (domain: string, comment = 'Al-Neelain Academic') => {
    if (!routerId || !domain.trim()) return;
    setAddingDomain(true);
    try {
      await apiCall(`/routers/${routerId}/academic/walled-garden`, {
        method: 'POST',
        body: { host: domain.trim(), comment },
      });
      setNewDomain('');
      await loadWalledGarden();
    } catch (err: any) {
      showAlert(ar ? 'خطأ' : 'Error', err.message, 'error');
    } finally {
      setAddingDomain(false);
    }
  };

  const handleDeleteDomain = async (entryId: string) => {
    if (!routerId) return;
    try {
      await apiCall(`/routers/${routerId}/academic/walled-garden/${encodeURIComponent(entryId)}`, { method: 'DELETE' });
      await loadWalledGarden();
    } catch (err: any) {
      showAlert(ar ? 'خطأ' : 'Error', err.message, 'error');
    }
  };

  const selectedSession = sessions.find(s => s.id === selectedSessionId) || sessions[0] || null;

  return (
    <div dir={isRtl ? 'rtl' : 'ltr'} className="p-4 sm:p-6 max-w-5xl mx-auto flex flex-col gap-5">
      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-[var(--primary-bg-subtle)] border border-[var(--primary-border-subtle)] flex items-center justify-center text-[var(--primary)]">
            <GraduationCap size={22} />
          </div>
          <div>
            <h2 className="text-lg font-extrabold text-[var(--foreground)] m-0">
              {ar ? 'الخدمات الأكاديمية — جامعة النيلين' : 'Al Neelain Academic Tools'}
            </h2>
            <p className="text-xs text-[var(--text-muted)] m-0">
              {ar
                ? 'تسجيل الحضور عبر الشبكة، إعلانات البوابة، والمواقع الجامعية المجانية'
                : 'Wi-Fi lecture attendance, live portal announcements, and zero-rated academic links'}
            </p>
          </div>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => setActiveTab('attendance')}
          className={`px-4 py-2 rounded-xl text-xs font-bold flex items-center gap-2 border cursor-pointer transition-all ${
            activeTab === 'attendance'
              ? 'btn-solid-blue border-transparent'
              : 'bg-[var(--card-bg)] text-[var(--foreground)] border-[var(--glass-border)]'
          }`}
        >
          <ClipboardCheck size={15} />
          <span>{ar ? 'تسجيل الحضور' : 'Wi-Fi Attendance'}</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('announcement')}
          className={`px-4 py-2 rounded-xl text-xs font-bold flex items-center gap-2 border cursor-pointer transition-all ${
            activeTab === 'announcement'
              ? 'btn-solid-blue border-transparent'
              : 'bg-[var(--card-bg)] text-[var(--foreground)] border-[var(--glass-border)]'
          }`}
        >
          <Megaphone size={15} />
          <span>{ar ? 'إعلان البوابة' : 'Portal Banner'}</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('walled-garden')}
          className={`px-4 py-2 rounded-xl text-xs font-bold flex items-center gap-2 border cursor-pointer transition-all ${
            activeTab === 'walled-garden'
              ? 'btn-solid-blue border-transparent'
              : 'bg-[var(--card-bg)] text-[var(--foreground)] border-[var(--glass-border)]'
          }`}
        >
          <Globe size={15} />
          <span>{ar ? 'المواقع المجانية' : 'Academic Walled Garden'}</span>
        </button>
      </div>

      {/* TAB 1: ATTENDANCE */}
      {activeTab === 'attendance' && (
        <div className="flex flex-col gap-4">
          <form
            onSubmit={handleCaptureAttendance}
            className="p-4 sm:p-5 rounded-2xl border border-[var(--glass-border)] bg-[var(--card-bg)] flex flex-col sm:flex-row gap-3 items-stretch sm:items-end"
          >
            <div className="flex-1 flex flex-col gap-1.5">
              <label className="text-xs font-bold text-[var(--text-muted)]">
                {ar ? 'اسم المقرر / المحاضرة' : 'Course / Lecture Name'}
              </label>
              <input
                type="text"
                value={courseName}
                onChange={e => setCourseName(e.target.value)}
                placeholder={ar ? 'مثال: شبكات الحاسوب — محاضرة 5' : 'e.g. CS401 - Computer Networks'}
                className="h-11 px-3.5 rounded-xl border border-[var(--glass-border)] bg-[var(--input-bg)] text-[var(--foreground)] text-sm font-semibold outline-none"
              />
            </div>
            <button
              type="submit"
              disabled={capturing}
              className="btn-solid-blue h-11 px-5 rounded-xl text-xs font-bold flex items-center justify-center gap-2 cursor-pointer"
            >
              <ClipboardCheck size={16} />
              <span>{capturing ? (ar ? 'جاري الرصد...' : 'Capturing...') : (ar ? 'رصد الحضور الآن' : 'Capture Attendance Now')}</span>
            </button>
          </form>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            {/* Sessions List */}
            <div className="p-4 rounded-2xl border border-[var(--glass-border)] bg-[var(--card-bg)] flex flex-col gap-2">
              <div className="flex items-center justify-between mb-1">
                <span className="text-xs font-extrabold text-[var(--foreground)]">
                  {ar ? 'كشوفات الحضور المحفوظة' : 'Saved Attendance Sheets'}
                </span>
                <button
                  type="button"
                  onClick={loadAttendance}
                  className="p-1.5 rounded-lg bg-transparent border border-[var(--glass-border)] text-[var(--text-muted)] cursor-pointer"
                >
                  <RefreshCw size={13} className={loadingAtt ? 'animate-spin' : ''} />
                </button>
              </div>

              {sessions.length === 0 ? (
                <p className="text-xs text-[var(--text-muted)] py-6 text-center m-0">
                  {ar ? 'لا توجد كشوفات حضور بعد. اضغط "رصد الحضور الآن".' : 'No attendance sheets yet. Click Capture Attendance Now.'}
                </p>
              ) : (
                sessions.map(s => {
                  const isSel = selectedSession?.id === s.id;
                  return (
                    <div
                      key={s.id}
                      onClick={() => setSelectedSessionId(s.id)}
                      className={`p-3 rounded-xl border cursor-pointer transition-all flex items-center justify-between gap-2 ${
                        isSel
                          ? 'bg-[var(--primary-bg-subtle)] border-[var(--primary-border-subtle)]'
                          : 'bg-[var(--input-bg)] border-[var(--glass-border)]'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-bold text-[var(--foreground)] truncate">{s.courseName}</div>
                        <div className="text-[11px] text-[var(--text-muted)]">
                          {new Date(s.capturedAt).toLocaleString()} • {s.studentCount} {ar ? 'طالب' : 'present'}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); handleDeleteSession(s.id); }}
                        className="p-1.5 rounded-lg text-red-500 bg-transparent border-none cursor-pointer"
                        title="Delete"
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            {/* Selected Session Records */}
            <div className="lg:col-span-2 p-4 rounded-2xl border border-[var(--glass-border)] bg-[var(--card-bg)] flex flex-col gap-3">
              {selectedSession ? (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[var(--glass-border)]">
                    <div>
                      <h3 className="text-sm font-extrabold text-[var(--foreground)] m-0">{selectedSession.courseName}</h3>
                      <span className="text-[11px] text-[var(--text-muted)]">
                        {selectedSession.hallName} • {new Date(selectedSession.capturedAt).toLocaleString()} • {selectedSession.records.length} {ar ? 'حاضر' : 'students'}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleExportCsv(selectedSession)}
                      className="btn-solid-blue px-3.5 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                    >
                      <Download size={14} />
                      <span>{ar ? 'تصدير CSV' : 'Export CSV'}</span>
                    </button>
                  </div>

                  {selectedSession.records.length === 0 ? (
                    <div className="py-8 text-center text-xs text-[var(--text-muted)] flex flex-col items-center gap-2">
                      <Users size={24} className="opacity-50" />
                      <span>{ar ? 'لم يكن هناك طلاب متصلون وقت الرصد.' : 'No active students were connected at capture time.'}</span>
                    </div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs border-collapse">
                        <thead>
                          <tr className="border-b border-[var(--glass-border)] text-[var(--text-muted)]">
                            <th className="py-2 px-2 text-start">{ar ? 'رقم الكرت / الطالب' : 'Student PIN / ID'}</th>
                            <th className="py-2 px-2 text-start">{ar ? 'الجهاز' : 'Device'}</th>
                            <th className="py-2 px-2 text-start">MAC</th>
                            <th className="py-2 px-2 text-start">IP</th>
                            <th className="py-2 px-2 text-start">{ar ? 'المدة' : 'Uptime'}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {selectedSession.records.map((r, i) => (
                            <tr key={`${r.macAddress}-${i}`} className="border-b border-[var(--glass-border)]/50">
                              <td className="py-2.5 px-2 font-bold text-[var(--primary-text)]">{r.studentCode}</td>
                              <td className="py-2.5 px-2 text-[var(--foreground)]">{r.deviceName}</td>
                              <td className="py-2.5 px-2 font-mono text-[11px] text-[var(--text-muted)]">{r.macAddress}</td>
                              <td className="py-2.5 px-2 font-mono text-[11px] text-[var(--text-muted)]">{r.ipAddress}</td>
                              <td className="py-2.5 px-2 text-[var(--text-muted)]">{r.uptime}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </>
              ) : (
                <div className="py-10 text-center text-xs text-[var(--text-muted)]">
                  {ar ? 'اختر كشف حضور لعرض تفاصيل الطلاب' : 'Select an attendance sheet to view student records'}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: CAMPUS ANNOUNCEMENT BANNER */}
      {activeTab === 'announcement' && (
        <div className="p-5 rounded-2xl border border-[var(--glass-border)] bg-[var(--card-bg)] flex flex-col gap-4">
          <div>
            <h3 className="text-sm font-extrabold text-[var(--foreground)] m-0 mb-1">
              {ar ? 'إعلان بوابة الدخول للطلاب' : 'Live Captive Portal Announcement'}
            </h3>
            <p className="text-xs text-[var(--text-muted)] m-0">
              {ar
                ? 'يظهر هذا الإعلان فوراً أعلى صفحة تسجيل الدخول للواي فاي لكل طالب يتصل بهذه القاعة.'
                : 'Displays immediately on the Wi-Fi login page for every student connecting to this hall.'}
            </p>
          </div>

          <textarea
            rows={3}
            value={announcement}
            onChange={e => setAnnouncement(e.target.value)}
            placeholder={ar ? 'مثال: تنبيه هام — تبدأ الامتحانات النهائية يوم الأحد الساعة 9 صباحاً' : 'e.g. Notice: Final exams start Sunday at 9:00 AM'}
            className="w-full p-3.5 rounded-xl border border-[var(--glass-border)] bg-[var(--input-bg)] text-[var(--foreground)] text-sm font-medium outline-none resize-y box-border"
          />

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              disabled={savingAnn}
              onClick={() => handleSaveAnnouncement(announcement)}
              className="btn-solid-blue px-5 py-2.5 rounded-xl text-xs font-bold flex items-center gap-2 cursor-pointer"
            >
              <Send size={14} />
              <span>{savingAnn ? (ar ? 'جاري النشر...' : 'Publishing...') : (ar ? 'نشر على البوابة' : 'Publish to Portal')}</span>
            </button>

            <button
              type="button"
              disabled={savingAnn}
              onClick={() => handleSaveAnnouncement('')}
              className="px-4 py-2.5 rounded-xl text-xs font-bold border border-[var(--glass-border)] bg-transparent text-[var(--text-muted)] cursor-pointer"
            >
              {ar ? 'إخفاء / مسح الإعلان' : 'Clear Banner'}
            </button>

            {annSavedMsg && (
              <span className="text-xs font-bold text-emerald-500 flex items-center gap-1.5">
                <CheckCircle2 size={14} /> {annSavedMsg}
              </span>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: FREE ACADEMIC WALLED GARDEN */}
      {activeTab === 'walled-garden' && (
        <div className="p-5 rounded-2xl border border-[var(--glass-border)] bg-[var(--card-bg)] flex flex-col gap-4">
          <div>
            <h3 className="text-sm font-extrabold text-[var(--foreground)] m-0 mb-1">
              {ar ? 'المواقع الأكاديمية المجانية (Walled Garden)' : 'Zero-Rated Academic Sites (Walled Garden)'}
            </h3>
            <p className="text-xs text-[var(--text-muted)] m-0">
              {ar
                ? 'يمكن للطلاب فتح هذه المواقع مجاناً بدون إدخال كرت أو بعد انتهاء الرصيد.'
                : 'Students can access these domains for free without logging in or consuming quota.'}
            </p>
          </div>

          {/* One-click presets */}
          <div className="flex flex-wrap gap-2">
            {ACADEMIC_PRESETS.map(p => (
              <button
                key={p.host}
                type="button"
                disabled={addingDomain}
                onClick={() => handleAddDomain(p.host, p.label)}
                className="px-3 py-1.5 rounded-full text-xs font-bold bg-[var(--primary-bg-subtle)] text-[var(--primary-text)] border border-[var(--primary-border-subtle)] cursor-pointer flex items-center gap-1.5"
              >
                <Plus size={12} />
                <span>{p.label}</span>
              </button>
            ))}
          </div>

          {/* Custom domain input */}
          <form
            onSubmit={(e) => { e.preventDefault(); handleAddDomain(newDomain); }}
            className="flex flex-col sm:flex-row gap-2.5"
          >
            <input
              type="text"
              value={newDomain}
              onChange={e => setNewDomain(e.target.value)}
              placeholder={ar ? 'أضف نطاقاً (مثال: *neelain.edu.sd)' : 'Add domain (e.g. *neelain.edu.sd)'}
              className="flex-1 h-11 px-3.5 rounded-xl border border-[var(--glass-border)] bg-[var(--input-bg)] text-[var(--foreground)] text-sm font-semibold outline-none"
            />
            <button
              type="submit"
              disabled={addingDomain || !newDomain.trim()}
              className="btn-solid-blue h-11 px-5 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Plus size={15} />
              <span>{ar ? 'إضافة موقع' : 'Add Domain'}</span>
            </button>
          </form>

          {/* Active Walled Garden entries */}
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-[var(--text-muted)]">
                {ar ? 'النطاقات المسموحة حالياً على الراوتر' : 'Active Free Domains on Router'} ({wgEntries.length})
              </span>
              <button
                type="button"
                onClick={loadWalledGarden}
                className="p-1.5 rounded-lg bg-transparent border border-[var(--glass-border)] text-[var(--text-muted)] cursor-pointer"
              >
                <RefreshCw size={13} className={loadingWg ? 'animate-spin' : ''} />
              </button>
            </div>

            {wgEntries.length === 0 ? (
              <p className="text-xs text-[var(--text-muted)] py-4 text-center m-0">
                {ar ? 'لا توجد نطاقات مجانية مضافة بعد. اضغط على أي زر أعلاه للإضافة.' : 'No free domains added yet. Click a preset above to enable.'}
              </p>
            ) : (
              wgEntries.map(entry => (
                <div
                  key={entry.id}
                  className="px-3.5 py-2.5 rounded-xl border border-[var(--glass-border)] bg-[var(--input-bg)] flex items-center justify-between gap-2"
                >
                  <div>
                    <div className="text-xs font-bold font-mono text-[var(--foreground)]">{entry.host}</div>
                    {entry.comment && <div className="text-[11px] text-[var(--text-muted)]">{entry.comment}</div>}
                  </div>
                  <button
                    type="button"
                    onClick={() => handleDeleteDomain(entry.id)}
                    className="p-1.5 rounded-lg text-red-500 bg-transparent border-none cursor-pointer"
                    title="Remove"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
