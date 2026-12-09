/**
 * System Subscription Plans Catalog & Definitions
 *
 * Persisted to data/plans.json so edits made from MikMan Admin survive server restarts.
 */

import fs from 'node:fs';
import path from 'node:path';
import { PlanConfig } from '../../shared/types';

const PLANS_DATA_PATH = path.resolve(process.cwd(), 'data', 'plans.json');

const DEFAULT_PLANS: Record<string, PlanConfig> = {
    free: {
        id: 'free',
        name: 'Free Trial',
        nameAr: 'تجربة مجانية',
        priceSdg: 0,
        priceUsd: 0,
        days: 7,
        maxRouters: 1,
        description: '7-day free trial with 1 router capacity'
    },
    basic: {
        id: 'basic',
        name: 'Basic Tier',
        nameAr: 'الباقة الأساسية',
        priceSdg: 30000,
        priceUsd: 5,
        days: 30,
        maxRouters: 1,
        description: '30-day subscription for 1 router'
    },
    pro: {
        id: 'pro',
        name: 'Pro Tier',
        nameAr: 'الباقة الاحترافية',
        priceSdg: 50000,
        priceUsd: 8,
        days: 30,
        maxRouters: 5,
        description: '30-day subscription for up to 5 routers'
    },
    max: {
        id: 'max',
        name: 'Max Enterprise',
        nameAr: 'الباقة القصوى',
        priceSdg: 80000,
        priceUsd: 13,
        days: 30,
        maxRouters: 20,
        description: '30-day subscription for up to 20 routers'
    }
};

function loadPersistedPlans(): Record<string, PlanConfig> {
    const merged: Record<string, PlanConfig> = {};
    for (const [key, plan] of Object.entries(DEFAULT_PLANS)) {
        merged[key] = { ...plan };
    }

    try {
        if (fs.existsSync(PLANS_DATA_PATH)) {
            const raw = fs.readFileSync(PLANS_DATA_PATH, 'utf-8');
            const parsed = JSON.parse(raw) as Record<string, Partial<PlanConfig>>;
            if (parsed && typeof parsed === 'object') {
                for (const [key, saved] of Object.entries(parsed)) {
                    if (merged[key] && saved && typeof saved === 'object') {
                        merged[key] = {
                            ...merged[key],
                            ...saved,
                            id: key
                        };
                    }
                }
            }
        }
    } catch (err) {
        console.error('[PlansService] Failed to load persisted plans.json, using defaults:', err);
    }

    return merged;
}

function savePersistedPlans(plans: Record<string, PlanConfig>): void {
    try {
        const dir = path.dirname(PLANS_DATA_PATH);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        const tmpPath = `${PLANS_DATA_PATH}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify(plans, null, 2), 'utf-8');
        fs.renameSync(tmpPath, PLANS_DATA_PATH);
    } catch (err) {
        console.error('[PlansService] Failed to persist plans.json:', err);
    }
}

export const PLANS: Record<string, PlanConfig> = loadPersistedPlans();

/**
 * Get plan configuration by plan key ('free', 'basic', 'pro', 'max').
 */
export function getPlanConfig(planKey: string | null | undefined): PlanConfig | null {
    if (!planKey) return null;
    const key = planKey.toString().toLowerCase().trim();
    return PLANS[key] || null;
}

/**
 * Update plan configuration dynamically and persist to disk.
 */
export function updatePlanConfig(planKey: string | null | undefined, updates: Partial<PlanConfig> = {}): PlanConfig | null {
    if (!planKey) return null;
    const key = planKey.toString().toLowerCase().trim();
    if (!PLANS[key]) return null;

    PLANS[key] = {
        ...PLANS[key],
        ...(updates.name !== undefined && { name: updates.name }),
        ...(updates.nameAr !== undefined && { nameAr: updates.nameAr }),
        ...(updates.priceSdg !== undefined && { priceSdg: Number(updates.priceSdg) }),
        ...(updates.priceUsd !== undefined && { priceUsd: Number(updates.priceUsd) }),
        ...(updates.days !== undefined && { days: Number(updates.days) }),
        ...(updates.maxRouters !== undefined && { maxRouters: Number(updates.maxRouters) }),
        ...(updates.description !== undefined && { description: updates.description })
    };

    savePersistedPlans(PLANS);
    return PLANS[key];
}

/**
 * Get all available plans list for purchasing/display (excludes auto-granted free plan).
 */
export function getAllPlans(): PlanConfig[] {
    return Object.values(PLANS).filter(p => p.id !== 'free');
}
