import React, { useState, useEffect } from 'react';
import { User, Lock, ShieldCheck, Sun, Moon, Languages } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useLanguage } from '../../context/LanguageContext';
import '../layout/shell.css';

export default function SignIn() {
  const { signIn } = useAuth();
  const { language, setLanguage, t, isRtl } = useLanguage();
  const [authLoading, setAuthLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [focusedField, setFocusedField] = useState<'username' | 'password' | null>(null);
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');

  useEffect(() => {
    const storedTheme = (localStorage.getItem('@theme') as 'dark' | 'light') || 'dark';
    setTheme(storedTheme);
    if (storedTheme === 'light') {
      document.documentElement.setAttribute('data-theme', 'light');
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
  }, []);

  const toggleTheme = () => {
    const newTheme = theme === 'dark' ? 'light' : 'dark';
    setTheme(newTheme);
    localStorage.setItem('@theme', newTheme);
    if (newTheme === 'light') {
      document.documentElement.setAttribute('data-theme', 'light');
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
  };

  const toggleLanguage = () => {
    setLanguage(language === 'ar' ? 'en' : 'ar');
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!username.trim() || !password) {
      setError(t('auth.fillAllFields'));
      return;
    }
    setAuthLoading(true);
    setError(null);
    try {
      await signIn(username.trim(), password);
    } catch (err: any) {
      setError(err.message || t('auth.invalidCredentials'));
    } finally {
      setAuthLoading(false);
    }
  };

  return (
    <div
      dir={isRtl ? 'rtl' : 'ltr'}
      className="flex flex-col justify-center items-center min-h-dvh bg-[var(--background)] p-4 sm:p-6 relative overflow-hidden select-none"
    >
      {/* Top Toggles Bar (Language & Theme) */}
      <div className="absolute top-4 right-4 sm:top-6 sm:right-6 flex items-center gap-2 z-20">
        <button
          type="button"
          onClick={toggleLanguage}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-[var(--glass-border)] bg-[var(--card-bg)] text-[var(--foreground)] text-xs font-bold cursor-pointer hover:bg-[var(--secondary)] transition-all shadow-sm"
          title="Switch Language"
        >
          <Languages size={14} className="text-[var(--primary)]" />
          <span>{language === 'ar' ? 'English' : 'العربية'}</span>
        </button>

        <button
          type="button"
          onClick={toggleTheme}
          className="flex items-center justify-center w-9 h-9 rounded-xl border border-[var(--glass-border)] bg-[var(--card-bg)] text-[var(--foreground)] cursor-pointer hover:bg-[var(--secondary)] transition-all shadow-sm"
          title={theme === 'dark' ? t('sidebar.lightMode') : t('sidebar.darkMode')}
        >
          {theme === 'dark' ? <Sun size={16} className="text-amber-400" /> : <Moon size={16} className="text-indigo-600" />}
        </button>
      </div>

      {/* Card Container */}
      <div
        className="relative flex flex-col items-center p-7 sm:p-9 rounded-3xl border border-[var(--glass-border)] bg-[var(--card-bg)] backdrop-blur-2xl max-w-[420px] w-full text-center z-10 box-border shadow-[0_20px_50px_rgba(0,0,0,0.25)]"
      >
        <div className="mb-4 flex items-center justify-center">
          <img
            src="/neelain-logo.png"
            alt="Al Neelain University"
            className="neelain-logo-light h-14 w-auto object-contain"
          />
          <img
            src="/neelain-logo-dark.png"
            alt="Al Neelain University"
            className="neelain-logo-dark h-14 w-auto object-contain"
          />
        </div>

        <h1 className="text-2xl sm:text-[26px] font-[900] text-[var(--foreground)] m-0 mb-1.5 tracking-tight">
          MIKMAN Al Neelain
        </h1>
        <p className="text-[13.5px] text-[var(--text-muted)] m-0 mb-6 leading-relaxed max-w-[310px]">
          {language === 'ar' ? 'بوابة إدارة الشبكات — النسخة التجريبية' : 'University Graduation Project Demo'}
        </p>

        {error && (
          <div className="w-full bg-red-500/10 border border-red-500/25 rounded-xl p-3.5 mb-5 text-[12.5px] text-red-500 text-start leading-relaxed box-border font-medium flex items-start gap-2.5">
            <span className="w-1.5 h-1.5 rounded-full bg-red-500 mt-1.5 flex-shrink-0" />
            <span>{error}</span>
          </div>
        )}

        <form onSubmit={handleLogin} className="w-full flex flex-col gap-3.5 box-border">
          {/* Username Input */}
          <div className="relative w-full text-start box-border">
            <span className={`absolute ${isRtl ? 'right-3.5' : 'left-3.5'} top-1/2 -translate-y-1/2 flex transition-colors duration-200 ${focusedField === 'username' ? 'text-[var(--primary)]' : 'text-[var(--text-muted)]'}`}>
              <User size={18} />
            </span>
            <input
              type="text"
              placeholder={language === 'ar' ? 'اسم المستخدم' : 'Username'}
              value={username}
              onChange={e => setUsername(e.target.value)}
              onFocus={() => setFocusedField('username')}
              onBlur={() => setFocusedField(null)}
              disabled={authLoading}
              className={`w-full h-12 ${isRtl ? 'pr-11 pl-4' : 'pl-11 pr-4'} rounded-xl border border-glass bg-[var(--input-bg)] text-[var(--foreground)] text-[14.5px] font-semibold outline-none transition-all duration-200 box-border disabled:opacity-50`}
            />
          </div>

          {/* Password Input */}
          <div className="relative w-full text-start box-border">
            <span className={`absolute ${isRtl ? 'right-3.5' : 'left-3.5'} top-1/2 -translate-y-1/2 flex transition-colors duration-200 ${focusedField === 'password' ? 'text-[var(--primary)]' : 'text-[var(--text-muted)]'}`}>
              <Lock size={18} />
            </span>
            <input
              type="password"
              placeholder={t('auth.passwordPlaceholder')}
              value={password}
              onChange={e => setPassword(e.target.value)}
              onFocus={() => setFocusedField('password')}
              onBlur={() => setFocusedField(null)}
              disabled={authLoading}
              autoFocus
              className={`w-full h-12 ${isRtl ? 'pr-11 pl-4' : 'pl-11 pr-4'} rounded-xl border border-glass bg-[var(--input-bg)] text-[var(--foreground)] text-[14.5px] font-semibold outline-none transition-all duration-200 box-border disabled:opacity-50`}
            />
          </div>

          <button
            type="submit"
            disabled={authLoading}
            className="btn-solid-blue w-full h-12 rounded-xl text-[14.5px] font-bold cursor-pointer flex items-center justify-center gap-2 mt-1 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {authLoading ? (
              <div className="w-4 h-4 rounded-full border-2 border-white border-t-transparent animate-spin" />
            ) : (
              <span>{t('auth.signInBtn')}</span>
            )}
          </button>
        </form>

        <div className="flex items-center justify-center gap-1.5 text-[10.5px] text-[var(--text-muted)] mt-6 opacity-75">
          <ShieldCheck size={13} className="text-[var(--primary)]" />
          <span>{language === 'ar' ? 'نظام إدارة الهوتسبوت — جامعة النيلين' : 'Al Neelain University — Local Demo'}</span>
        </div>
      </div>
    </div>
  );
}
