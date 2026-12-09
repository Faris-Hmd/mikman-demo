import { useState, useMemo } from 'react';
import useSWR from 'swr';
import { Copy, Check, Terminal, ExternalLink, Server } from 'lucide-react';
import {
  fetchRouterProfilesWithUserAPI,
  fetchAllRoutersStatusAPI,
} from '../api';
import { useLanguage } from '../context/LanguageContext';
import { getRouterVpnIp, getRouterImage } from '../lib/helpers';
import { WireguardSettingsCard } from '../components/settings/WireguardSettingsCard';
import './Wireguard.css';

export default function WireguardPage() {
  const { t, isRtl } = useLanguage();
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const { data: routerData } = useSWR(
    'router-profiles',
    fetchRouterProfilesWithUserAPI,
    { revalidateOnFocus: false }
  );
  const { data: routerStatuses } = useSWR(
    'router-statuses',
    fetchAllRoutersStatusAPI,
    { refreshInterval: 30000 }
  );

  const routersWithVpn = useMemo(() => {
    const profiles = routerData?.profiles || [];
    const statusMap = new Map<string, any>();
    for (const s of routerStatuses || []) {
      if (s.id) statusMap.set(s.id, s);
    }

    return profiles
      .map((router: any) => {
        const status = router.id ? statusMap.get(router.id) : undefined;
        const vpnIp = getRouterVpnIp(router, status);
        const isOnline = status?.status === 'online';
        return {
          id: router.id,
          name: router.name || 'MikroTik Router',
          vpnIp,
          isOnline,
          img: getRouterImage(router),
        };
      })
      .filter((r) => Boolean(r.vpnIp));
  }, [routerData, routerStatuses]);

  const triggerCopy = async (key: string, value: string) => {
    await navigator.clipboard.writeText(value);
    setCopiedKey(key);
    setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? null : prev));
    }, 2000);
  };

  return (
    <div className="wg-page-container" dir={isRtl ? 'rtl' : 'ltr'}>
      <WireguardSettingsCard />

      {routersWithVpn.length > 0 && (
        <div className="wg-page-card">
          <div className="wg-routers-header">
            <div className="wg-routers-icon">
              <Server size={16} />
            </div>
            <div>
              <h3 className="wg-routers-title">
                {t('dashboard.registeredRouters') || 'Registered Routers'}
              </h3>
              <p className="wg-routers-subtitle">
                {t('vpnModal.routerVpnIp') || 'Router VPN IP'}
              </p>
            </div>
          </div>

          <div className="wg-routers-list">
            {routersWithVpn.map((router) => {
              const ipKey = `ip-${router.id}`;
              const sshKey = `ssh-${router.id}`;
              return (
                <div key={router.id} className="wg-router-row">
                  <div className="wg-router-info">
                    <div className="wg-router-thumb">
                      {router.img ? (
                        <img src={router.img} alt={router.name} className="wg-router-thumb-img" />
                      ) : (
                        <Server size={16} />
                      )}
                      <span className={`wg-router-dot ${router.isOnline ? 'online' : 'offline'}`} />
                    </div>
                    <div className="wg-router-meta">
                      <span className="wg-router-name">{router.name}</span>
                      <code className="wg-info-mono" dir="ltr">{router.vpnIp}</code>
                    </div>
                  </div>

                  <div className="wg-inline-actions">
                    <button
                      type="button"
                      onClick={() => triggerCopy(ipKey, router.vpnIp!)}
                      className={`${copiedKey === ipKey ? 'btn-solid-green' : 'btn-solid-slate'} wg-mini-btn`}
                    >
                      {copiedKey === ipKey ? <Check size={11} /> : <Copy size={11} />}
                      <span>{copiedKey === ipKey ? (t('common.copied') || 'Copied') : 'IP'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => triggerCopy(sshKey, `ssh admin@${router.vpnIp}`)}
                      className={`${copiedKey === sshKey ? 'btn-solid-green' : 'btn-solid-slate'} wg-mini-btn`}
                    >
                      {copiedKey === sshKey ? <Check size={11} /> : <Terminal size={11} />}
                      <span>{copiedKey === sshKey ? (t('common.copied') || 'Copied') : 'SSH'}</span>
                    </button>
                    <a
                      href={`http://${router.vpnIp}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="btn-solid-blue wg-mini-btn"
                    >
                      <ExternalLink size={11} />
                      <span>WebFig</span>
                    </a>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
