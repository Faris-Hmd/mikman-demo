/**
 * Controller for retrieving router revenue records and aggregated statistics.
 */
import { Response } from 'express';
import { getRevenueRecords, getRevenueStatsRaw } from '../../shared/supabase';
import { parseFlexibleDateString } from '../hotspot/hotspot.utils';
import { AuthenticatedRequest } from '../../shared/types';

const parseDateVal = (val: any): Date | null => {
    if (!val) return null;
    const d = new Date(val);
    if (!isNaN(d.getTime())) return d;
    const iso = parseFlexibleDateString(val);
    return iso ? new Date(iso) : null;
};

export const getRevenue = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;

        const recordsData = await getRevenueRecords(id, {
            from: req.query.from as string,
            profile: req.query.profile as string
        });

        const records: any[] = [];
        let total = 0;

        (recordsData || []).forEach((row: any) => {
            const revenue = typeof row.revenue === 'number' ? row.revenue : parseFloat(row.revenue || 0);
            total += revenue;
            const parsedLoginAt = parseDateVal(row.login_at);
            const parsedRecordedAt = parseDateVal(row.recorded_at);
            records.push({
                id: row.id,
                routerId: row.router_id,
                routerName: row.router_name,
                voucherName: row.voucher_name,
                profile: row.profile,
                revenue: revenue,
                loginAt: parsedLoginAt ? parsedLoginAt.toISOString() : (row.login_at || null),
                expiresAt: row.expires_at || null,
                limitBytes: row.limit_bytes || 0,
                recordedAt: parsedRecordedAt ? parsedRecordedAt.toISOString() : null,
            });
        });

        records.sort((a, b) => {
            const tA = a.loginAt ? new Date(a.loginAt).getTime() : (a.recordedAt ? new Date(a.recordedAt).getTime() : 0);
            const tB = b.loginAt ? new Date(b.loginAt).getTime() : (b.recordedAt ? new Date(b.recordedAt).getTime() : 0);
            return tB - tA;
        });

        res.json({ total: Math.round(total * 100) / 100, count: records.length, records });
    } catch (err: any) {
        console.error(`Error fetching revenue for router ${req.params.id}:`, err);
        res.status(500).json({ error: err.message });
    }
};

export const getRevenueStats = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;

        const { startDate, endDate } = req.query;
        let startLimit: Date | null = null;
        let endLimit: Date | null = null;

        if (startDate && typeof startDate === 'string') {
            const d = new Date(startDate);
            if (!isNaN(d.getTime())) {
                d.setHours(0, 0, 0, 0);
                startLimit = d;
            }
        }
        if (endDate && typeof endDate === 'string') {
            const d = new Date(endDate);
            if (!isNaN(d.getTime())) {
                d.setHours(23, 59, 59, 999);
                endLimit = d;
            }
        }

        const recordsData = await getRevenueStatsRaw(id, startLimit, endLimit);

        let totalRevenue = 0;
        let totalVouchers = 0;

        const dailyMap: Record<string, any> = {};
        const weeklyMap: Record<string, any> = {};
        const monthlyMap: Record<string, any> = {};
        const profileMap: Record<string, any> = {};

        const thirtyDaysAgo = new Date();
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

        let firstRecordDate: string | null = null;
        let lastRecordDate: string | null = null;

        (recordsData || []).forEach((row: any) => {
            let recordDateObj = parseDateVal(row.login_at) || parseDateVal(row.recorded_at);
            if (recordDateObj && !isNaN(recordDateObj.getTime())) {
                const rYyyy = recordDateObj.getFullYear();
                const rMm = String(recordDateObj.getMonth() + 1).padStart(2, '0');
                const rDd = String(recordDateObj.getDate()).padStart(2, '0');
                const rDayKey = `${rYyyy}-${rMm}-${rDd}`;
                if (!firstRecordDate || rDayKey < firstRecordDate) firstRecordDate = rDayKey;
                if (!lastRecordDate || rDayKey > lastRecordDate) lastRecordDate = rDayKey;
            }

            const revenue = typeof row.revenue === 'number' ? row.revenue : parseFloat(row.revenue || 0);
            const profile = row.profile || 'default';

            let dateObj = recordDateObj;

            if (!dateObj || isNaN(dateObj.getTime())) {
                return;
            }

            if (startLimit && dateObj < startLimit) return;
            if (endLimit && dateObj > endLimit) return;

            totalRevenue += revenue;
            totalVouchers += 1;

            const yyyy = dateObj.getFullYear();
            const mm = String(dateObj.getMonth() + 1).padStart(2, '0');
            const dd = String(dateObj.getDate()).padStart(2, '0');
            const dayKey = `${yyyy}-${mm}-${dd}`;

            if (startLimit || endLimit || dateObj >= thirtyDaysAgo) {
                if (!dailyMap[dayKey]) {
                    dailyMap[dayKey] = { date: dayKey, revenue: 0, count: 0, profiles: {} };
                }
                dailyMap[dayKey].revenue += revenue;
                dailyMap[dayKey].count += 1;
                if (!dailyMap[dayKey].profiles[profile]) {
                    dailyMap[dayKey].profiles[profile] = { count: 0, revenue: 0 };
                }
                dailyMap[dayKey].profiles[profile].count += 1;
                dailyMap[dayKey].profiles[profile].revenue += revenue;
            }

            const startOfWeek = new Date(dateObj);
            const day = startOfWeek.getDay();
            startOfWeek.setDate(startOfWeek.getDate() - day);
            const wYyyy = startOfWeek.getFullYear();
            const wMm = String(startOfWeek.getMonth() + 1).padStart(2, '0');
            const wDd = String(startOfWeek.getDate()).padStart(2, '0');
            const weekKey = `${wYyyy}-${wMm}-${wDd}`;

            if (!weeklyMap[weekKey]) {
                weeklyMap[weekKey] = { label: `${wMm}/${wDd}`, rawDate: weekKey, revenue: 0, count: 0, profiles: {} };
            }
            weeklyMap[weekKey].revenue += revenue;
            weeklyMap[weekKey].count += 1;
            if (!weeklyMap[weekKey].profiles[profile]) {
                weeklyMap[weekKey].profiles[profile] = { count: 0, revenue: 0 };
            }
            weeklyMap[weekKey].profiles[profile].count += 1;
            weeklyMap[weekKey].profiles[profile].revenue += revenue;

            const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
            const monthLabel = `${monthNames[dateObj.getMonth()]} ${yyyy}`;
            const monthKey = `${yyyy}-${mm}`;

            if (!monthlyMap[monthKey]) {
                monthlyMap[monthKey] = { label: monthLabel, rawDate: monthKey, revenue: 0, count: 0, profiles: {} };
            }
            monthlyMap[monthKey].revenue += revenue;
            monthlyMap[monthKey].count += 1;
            if (!monthlyMap[monthKey].profiles[profile]) {
                monthlyMap[monthKey].profiles[profile] = { count: 0, revenue: 0 };
            }
            monthlyMap[monthKey].profiles[profile].count += 1;
            monthlyMap[monthKey].profiles[profile].revenue += revenue;

            if (!profileMap[profile]) {
                profileMap[profile] = { profile: profile, revenue: 0, count: 0 };
            }
            profileMap[profile].revenue += revenue;
            profileMap[profile].count += 1;
        });

        const daily = Object.values(dailyMap).sort((a: any, b: any) => a.date.localeCompare(b.date));
        const weekly = Object.values(weeklyMap).sort((a: any, b: any) => a.rawDate.localeCompare(b.rawDate));
        const monthly = Object.values(monthlyMap).sort((a: any, b: any) => a.rawDate.localeCompare(b.rawDate));

        const profiles = Object.values(profileMap).map((p: any) => ({
            ...p,
            revenue: Math.round(p.revenue * 100) / 100,
            percentage: totalRevenue > 0 ? Math.round((p.revenue / totalRevenue) * 1000) / 10 : 0
        })).sort((a: any, b: any) => b.revenue - a.revenue);

        daily.forEach((item: any) => {
            item.revenue = Math.round(item.revenue * 100) / 100;
        });
        weekly.forEach((item: any) => {
            item.revenue = Math.round(item.revenue * 100) / 100;
            delete item.rawDate;
        });
        monthly.forEach((item: any) => {
            item.revenue = Math.round(item.revenue * 100) / 100;
            delete item.rawDate;
        });

        res.json({
            totalRevenue: Math.round(totalRevenue * 100) / 100,
            totalVouchers,
            daily,
            weekly,
            monthly,
            profiles
        });
    } catch (err: any) {
        console.error(`Error calculating revenue stats for router ${req.params.id}:`, err);
        res.status(500).json({ error: err.message });
    }
};
