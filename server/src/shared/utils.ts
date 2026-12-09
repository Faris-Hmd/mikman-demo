/**
 * Shared utility functions used across the server.
 */

/**
 * Format a RouterOS uptime string into a human-readable display format.
 * e.g. "1w2d03:45:12" → "9d 3h 45m"
 */
export function formatUptime(uptime: string | null | undefined): string {
    if (!uptime || uptime === '0s' || uptime === '00:00:00' || uptime === 'Offline' || uptime === 'N/A') {
        return uptime === 'Offline' || uptime === 'N/A' ? 'Offline' : '0m';
    }

    let totalMins = 0;

    const weekMatch = uptime.match(/(\d+)w/);
    if (weekMatch) totalMins += parseInt(weekMatch[1], 10) * 7 * 24 * 60;

    const dayMatch = uptime.match(/(\d+)d/);
    if (dayMatch) totalMins += parseInt(dayMatch[1], 10) * 24 * 60;

    const timePart = uptime.match(/(\d{1,2}:){1,2}\d{1,2}/);
    if (timePart) {
        const parts = timePart[0].split(':').map(p => parseInt(p, 10));
        if (parts.length === 3) {
            totalMins += parts[0] * 60 + parts[1];
        } else if (parts.length === 2) {
            totalMins += parts[0];
        }
    } else {
        const minMatch = uptime.match(/(\d+)m/);
        if (minMatch) totalMins += parseInt(minMatch[1], 10);
        const hourMatch = uptime.match(/(\d+)h/);
        if (hourMatch) totalMins += parseInt(hourMatch[1], 10) * 60;
    }

    if (totalMins === 0) return '0m';

    const d = Math.floor(totalMins / (24 * 60));
    const h = Math.floor((totalMins % (24 * 60)) / 60);
    const m = totalMins % 60;

    let res = '';
    if (d > 0) res += `${d}d `;
    if (h > 0) res += `${h}h `;
    if (m > 0 || res === '') res += `${m}m`;

    return res.trim();
}

/**
 * Extract temperature value from a RouterOS /system/health response.
 * Returns a numeric value in Celsius, or null if not found.
 */
export function extractTemperature(health: any): number | null {
    if (!health) return null;
    if (Array.isArray(health)) {
        const item = health.find(i => 
            i.name === 'temperature' || 
            i.name === 'cpu-temperature' ||
            i.name === 'board-temperature1' ||
            i.name === 'board-temperature'
        );
        return item && item.value !== undefined ? Number(item.value) : null;
    } else if (typeof health === 'object') {
        const val = health.temperature ?? health['cpu-temperature'] ?? health['board-temperature1'] ?? health['board-temperature'] ?? null;
        return val !== null ? Number(val) : null;
    }
    return null;
}
