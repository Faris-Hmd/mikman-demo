import { findRouter } from '../routers/router.store';
import { Router } from '../../shared/types';

/**
 * Validate that a string is a safe IP address (IPv4 or IPv6).
 * Prevents URL/host injection when building fetch URLs.
 */
function isValidIp(host: string): boolean {
    return /^[0-9a-fA-F.:]+$/.test(host) && host.length <= 45;
}

export const internalRouterFetch = async (
    req: any,
    path: string,
    method: string = 'GET',
    body: any = null,
    routerConfigOverride: Router | null = null,
    timeoutMs: number = 10000,
    retries: number = 1
): Promise<any[]> => {
    const routerConfig: Router | undefined = routerConfigOverride || findRouter(req.params.id);
    if (!routerConfig) throw new Error('Router configuration not found');

    const host = routerConfig.host;
    if (!isValidIp(host)) {
        throw new Error(`Invalid router host IP address: ${host.substring(0, 20)}`);
    }

    const auth = 'Basic ' + Buffer.from(`${routerConfig.user}:${routerConfig.password || ''}`).toString('base64');
    const baseUrl = `http://${host}/rest`;

    const options: RequestInit = {
        method,
        headers: { 'Authorization': auth, 'Content-Type': 'application/json' }
    };
    if (body) options.body = JSON.stringify(body);

    let lastError: any = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const fetchRes = await fetch(`${baseUrl}${path}`, { ...options, signal: controller.signal });
            clearTimeout(timeoutId);

            if (!fetchRes.ok) {
                const txt = await fetchRes.text();
                throw new Error(`Router returned ${fetchRes.status}: ${txt}`);
            }

            const data: any = await fetchRes.json().catch(() => ({}));
            if (data && !Array.isArray(data) && Object.keys(data).length > 0 && !data.error) {
                return [data];
            }
            return Array.isArray(data) ? data : [];
        } catch (err: any) {
            clearTimeout(timeoutId);
            lastError = err;
            if (attempt < retries) {
                await new Promise(resolve => setTimeout(resolve, 300));
            }
        }
    }

    throw lastError || new Error('Router fetch failed');
};
