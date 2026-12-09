import React, { useEffect, useMemo, useState } from 'react';
import { useLanguage } from '../../context/LanguageContext';
import { getRouterImage, cleanDisplayName } from '../../lib/helpers';

interface RouterHardwareCardProps {
  routerStatus: any;
  infoForm: {
    name: string;
    model: string;
    timezone?: string;
  };
  liveSsid?: string;
}

export const RouterHardwareCard: React.FC<RouterHardwareCardProps> = ({
  routerStatus,
  infoForm,
  liveSsid,
}) => {
  const { t } = useLanguage();

  const isConnected = !!(
    routerStatus?.online ||
    routerStatus?.status === 'online' ||
    routerStatus?.isOnline
  );

  const routerName = cleanDisplayName(
    infoForm.name || routerStatus?.identity || routerStatus?.wifiName,
    'MikroTik Router'
  );
  const routerImg = useMemo(
    () => getRouterImage(infoForm.model),
    [infoForm.model]
  );
  const upDisp = routerStatus?.uptime || routerStatus?.uptime_display || null;
  const displaySsid = liveSsid || routerStatus?.wifiName || null;
  const tz = routerStatus?.timezone || infoForm.timezone || null;

  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const routerTime = useMemo(() => {
    if (!tz) return null;
    try {
      return new Intl.DateTimeFormat(undefined, {
        timeZone: tz,
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      }).format(now);
    } catch {
      return null;
    }
  }, [now, tz]);

  const routerDate = useMemo(() => {
    if (!tz) return null;
    try {
      return new Intl.DateTimeFormat(undefined, {
        timeZone: tz,
        weekday: 'short',
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      }).format(now);
    } catch {
      return null;
    }
  }, [now, tz]);

  return (
    <div className="responsive-card settings-hero-card">
      <div className="settings-hero-visual">
        {routerImg ? (
          <img src={routerImg} alt={routerName} className="settings-hero-img" />
        ) : (
          <div className="settings-hero-img-fallback" aria-hidden="true" />
        )}
      </div>

      <div className="settings-hero-content">
        <div className="settings-hero-top">
          <div className="settings-hero-identity">
            <div className="settings-hero-status-line">
              <span
                className={`settings-hero-status-dot ${isConnected ? 'online' : 'offline'}`}
                aria-hidden="true"
              />
              <span className="settings-hero-status-text">
                {isConnected ? (t('common.online') || 'Online') : (t('common.offline') || 'Offline')}
              </span>
              {infoForm.model && (
                <>
                  <span className="settings-hero-sep" aria-hidden="true">·</span>
                  <span className="settings-hero-model">{infoForm.model.toUpperCase()}</span>
                </>
              )}
              {routerStatus?.version && (
                <>
                  <span className="settings-hero-sep" aria-hidden="true">·</span>
                  <span className="settings-hero-model">{routerStatus.version}</span>
                </>
              )}
            </div>
            <h2 className="settings-hero-title">{routerName}</h2>
          </div>

          {isConnected && routerTime && (
            <div className="settings-hero-clock">
              <div className="settings-hero-time">{routerTime}</div>
              <div className="settings-hero-date">{routerDate}</div>
            </div>
          )}
        </div>

        <div className="settings-hero-meta-row">
          {isConnected && upDisp && (
            <div className="settings-hero-meta-item">
              <span className="settings-hero-meta-label">{t('header.uptime') || 'Uptime'}</span>
              <strong className="settings-hero-meta-val" dir="ltr">{upDisp}</strong>
            </div>
          )}
          {isConnected && displaySsid && (
            <div className="settings-hero-meta-item">
              <span className="settings-hero-meta-label">{t('header.ssid') || 'SSID'}</span>
              <strong className="settings-hero-meta-val" dir="ltr">{displaySsid}</strong>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
