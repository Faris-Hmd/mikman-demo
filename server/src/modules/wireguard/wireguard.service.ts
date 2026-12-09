/**
 * Local Demo Mode: WireGuard & iptables are disabled so the server talks
 * directly to local VirtualBox CHR VMs over Host-Only networking (192.168.56.0/24).
 */
import { Router } from '../../shared/types';

export interface UserPeerRecord {
    publicKey: string;
    clientIp: string;
    email?: string;
    name?: string;
    deviceType?: 'pc' | 'phone' | 'device';
    updatedAt: string;
}

export function loadPersistedUserPeers(): Map<string, UserPeerRecord> {
    return new Map();
}

export function savePersistedUserPeers(_peers: Map<string, UserPeerRecord>): void {}
export function syncTenantFirewallRules(_activeRouters: Router[]): void {}
export function ensureKeys(): void {}
export function getServerKeys(): { privateKey: string; publicKey: string } {
    return { privateKey: '', publicKey: '' };
}
export function getServerPublicKey(): string {
    return '';
}
export function getTunnelName(): string {
    return 'local-lan';
}
export function ensureServerInterface(_forceCheck = false): void {}
export function restorePersistedUserPeers(): void {}
export function addPeer(_router: Router, _cachedPeersDump?: string): boolean {
    return true;
}
export function removePeer(_publicKey: string): void {}
export function teardownTunnel(_router: Router): void {}
export function ensureRemoteTunnels(_routers: Router[]): void {}
export function pruneStaleTunnels(_activeRouters: Router[]): void {}
export function calculateNextSubnetIndex(_routers: Router[]): number {
    return 101;
}
export function indexToIp(index: number): string {
    return `192.168.56.${index}`;
}
export function allocateUserPeerIp(_email: string, _deviceSlot = 'pc', _preferredIp?: string): string {
    return '192.168.56.1';
}
export function addUserPeer(): boolean {
    return false;
}
export function removeUserPeer(): boolean {
    return false;
}
export function formatHandshake(_seconds: number): string {
    return 'Local LAN';
}
export function getUserPeersTelemetry(): any[] {
    return [];
}
