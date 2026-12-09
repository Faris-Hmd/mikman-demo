/**
 * Core Domain TypeScript Interfaces for Mk-server
 */
import { Request } from 'express';

export interface Router {
    id: string;
    name: string;
    host: string;
    port: number;
    user: string;
    password: string;
    vpnIp?: string;
    model?: string;
    wgClientPrivateKey?: string;
    wgServerPublicKey?: string;
    wgEndpointHost?: string;
    wgEndpointPort?: number;
    wgClientIp?: string;
    wgServerListenPort?: number;
    owner: string;
    owners: string[];
    wifiName?: string;
    useCustomHotspotName?: boolean;
    hotspotWifiName?: string;
    useCustomPrintLabel?: boolean;
    cardPrintLabel?: string;
    timezone?: string;
    created_at?: string | null;
    free_trial_used?: boolean;
    _rawIp?: string;
    last_seen?: string | null;
    is_connected?: boolean;
    ip?: string;
    wireguard_ip?: string;
}

export interface SupabaseRouterRow {
    id: string;
    name?: string;
    ip?: string;
    vpn_ip?: string;
    router_user?: string;
    router_pass?: string;
    model?: string;
    wg_client_private_key?: string;
    wg_server_public_key?: string;
    wg_endpoint_host?: string;
    wg_endpoint_port?: number;
    wg_client_ip?: string;
    wg_server_listen_port?: number;
    owner?: string;
    owners?: string[];
    wifi_name?: string;
    use_custom_hotspot_name?: boolean;
    hotspot_wifi_name?: string;
    use_custom_print_label?: boolean;
    card_print_label?: string;
    useCustomHotspotName?: boolean;
    hotspotWifiName?: string;
    useCustomPrintLabel?: boolean;
    cardPrintLabel?: string;
    timezone?: string;
    created_at?: string;
    created_time?: string;
    last_seen?: string;
    is_connected?: boolean;
    free_trial_used?: boolean;
}

export interface User {
    id?: string;
    email: string;
    name?: string;
    uid?: string | null;
    approved: boolean;
    quota?: string;
    max_routers?: number;
    expires_at?: string | null;
    has_password?: boolean;
    created_at?: string;
    user_metadata?: any;
    isAdmin?: boolean;
}

export interface EnrichedUser extends User {
    isExpired: boolean;
    statusLabel: 'approved' | 'pending' | 'expired';
    router_count: number;
    routers: Array<{
        id: string;
        name: string;
        ip: string;
        lastSeen: string | null;
        isConnected: boolean;
    }>;
}

export interface PlanConfig {
    id: string;
    name: string;
    nameAr: string;
    priceSdg: number;
    priceUsd: number;
    maxRouters: number;
    days: number;
    description: string;
}

export interface DeploymentCommit {
    hash: string;
    author: string;
    date: string;
    message: string;
}

export interface DeploymentInfo {
    deployedAt?: string;
    commitHash?: string;
    commitShort?: string;
    commitMessage?: string;
    commitAuthor?: string;
    commitDate?: string;
    recentCommits?: DeploymentCommit[];
}

export interface AdminVpsStats {
    uptime: number;
    platform: string;
    cpuCount: number;
    cpuModel: string;
    loadAvg: number[];
    memory: {
        total: number;
        free: number;
        used: number;
        percent: number;
    };
    disk: {
        total: number;
        free: number;
        used: number;
        percent: number;
    };
    deployment?: DeploymentInfo | null;
}

export interface AdminStats {
    totalUsers: number;
    approvedUsers: number;
    pendingUsers: number;
    expiredUsers: number;
    totalRouters: number;
    activeConnectedRouters: number;
    usersWithRouters: number;
    usersWithoutRouters: number;
    vps?: AdminVpsStats;
}

export interface ApiResponse<T = any> {
    success: boolean;
    message?: string;
    error?: string;
    data?: T;
}

export interface AuthenticatedRequest extends Request {
    user?: User & { email: string };
    routerConfig?: Router;
    isAdmin?: boolean;
}
