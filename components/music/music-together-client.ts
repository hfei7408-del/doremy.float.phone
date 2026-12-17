// 一起听：浏览器直连 Supabase Realtime 的轻量同步房间。
// 不依赖账号系统（单机模式也能用）：房号即频道名，房间元数据不落库，
// 只靠 broadcast 广播权威播放状态 + presence 展示成员。

import { RealtimeClient, RealtimeChannel } from "@supabase/realtime-js";

export type TogetherSong = {
    id: number;
    name: string;
    artist: string;
    cover?: string;
    duration: number;
};

export type TogetherState = {
    v: 1;
    song: TogetherSong | null;
    playing: boolean;
    pos: number;
    at: number;
    seq: number;
};

export type TogetherPeer = {
    id: string;
    name: string;
    isHost: boolean;
    joinedAt: number;
};

export type TogetherEvents = {
    onState?: (state: TogetherState) => void;
    onPeers?: (peers: TogetherPeer[]) => void;
    onMessage?: (message: { from: { id: string; name: string }; payload: Record<string, unknown>; sentAt: number }) => void;
    onClosed?: (reason: "host_closed" | "host_left" | "connection_lost") => void;
    onStatus?: (status: string) => void;
};

type TogetherConfig = { supabaseUrl: string; anonKey: string };

const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const HOST_LEAVE_GRACE_MS = 12_000;
const STATE_REBROADCAST_DEBOUNCE_MS = 500;
const SEND_WINDOW_MS = 1000;
const SEND_WINDOW_MAX = 20;
const MAX_PAYLOAD_CHARS = 12_000;
const SELF_ID_KEY = "ai_phone_music_together_id_v1";
const SELF_NAME_KEY = "ai_phone_music_together_name_v1";

let configPromise: Promise<TogetherConfig | null> | null = null;

export async function loadTogetherConfig(): Promise<TogetherConfig | null> {
    if (!configPromise) {
        configPromise = (async () => {
            try {
                const response = await fetch("/api/online/config", { cache: "no-store" });
                const data = await response.json().catch(() => ({})) as {
                    configured?: boolean; supabaseUrl?: string; anonKey?: string;
                };
                if (data.configured && data.supabaseUrl && data.anonKey) {
                    return { supabaseUrl: data.supabaseUrl, anonKey: data.anonKey };
                }
                return null;
            } catch {
                configPromise = null;
                return null;
            }
        })();
    }
    return configPromise;
}

export function makeTogetherCode(): string {
    const bytes = new Uint8Array(4);
    if (typeof crypto !== "undefined" && crypto.getRandomValues) crypto.getRandomValues(bytes);
    else for (let i = 0; i < 4; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    let code = "";
    for (let i = 0; i < 4; i += 1) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    return code;
}

export function loadTogetherName(): string {
    try { return localStorage.getItem(SELF_NAME_KEY) || ""; } catch { return ""; }
}

export function saveTogetherName(name: string): void {
    try { localStorage.setItem(SELF_NAME_KEY, name.slice(0, 16)); } catch { /* ignore */ }
}

function selfId(): string {
    try {
        const existing = localStorage.getItem(SELF_ID_KEY);
        if (existing) return existing;
        const created = `u_${Math.random().toString(36).slice(2, 10)}`;
        localStorage.setItem(SELF_ID_KEY, created);
        return created;
    } catch {
        return `u_${Math.random().toString(36).slice(2, 10)}`;
    }
}

function isValidCode(code: string): boolean {
    return /^[A-Z0-9]{4}$/.test(code);
}

export class TogetherRoom {
    readonly code: string;
    readonly isHost: boolean;
    readonly selfName: string;
    readonly selfId: string;

    private client: RealtimeClient;
    private channel: RealtimeChannel;
    private events: TogetherEvents;
    private peersMap = new Map<string, TogetherPeer>();
    private currentState: TogetherState | null = null;
    private hostLeaveTimer: number | null = null;
    private stateTimer: number | null = null;
    private sendTimestamps: number[] = [];
    private closed = false;
    private presencePayload: Record<string, unknown> | null = null;
    private visibilityHandler: (() => void) | null = null;

    private constructor(input: {
        code: string;
        isHost: boolean;
        selfName: string;
        selfId: string;
        client: RealtimeClient;
        channel: RealtimeChannel;
        events: TogetherEvents;
    }) {
        this.code = input.code;
        this.isHost = input.isHost;
        this.selfName = input.selfName;
        this.selfId = input.selfId;
        this.client = input.client;
        this.channel = input.channel;
        this.events = input.events;
    }

    static async connect(input: { code: string; isHost: boolean; name: string }, events: TogetherEvents = {}): Promise<TogetherRoom> {
        const code = input.code.trim().toUpperCase();
        if (!isValidCode(code)) throw new Error("房号需要 4 位字母或数字。");
        const config = await loadTogetherConfig();
        if (!config) throw new Error("站点缺少联机所需的 SUPABASE_ANON_KEY，暂不可用。");

        const name = (input.name || "").trim().slice(0, 16) || (input.isHost ? "房主" : "听众");
        saveTogetherName(name);

        const realtimeUrl = `${config.supabaseUrl.replace(/^http/, "ws")}/realtime/v1`;
        const client = new RealtimeClient(realtimeUrl, {
            params: { apikey: config.anonKey },
            heartbeatIntervalMs: 25_000,
        });
        const channel = client.channel(`mtg_${code}`, {
            config: {
                broadcast: { self: false, ack: false },
                presence: { key: selfId() },
            },
        });

        const room = new TogetherRoom({
            code,
            isHost: input.isHost,
            selfName: name,
            selfId: selfId(),
            client,
            channel,
            events,
        });
        room.wire();

        await new Promise<void>((resolve, reject) => {
            const timer = window.setTimeout(() => reject(new Error("连接联机服务超时，请检查网络。")), 15_000);
            channel.subscribe(async (status, err) => {
                if (status === "SUBSCRIBED") {
                    window.clearTimeout(timer);
                    try {
                        room.presencePayload = {
                            id: room.selfId,
                            name: room.selfName,
                            isHost: room.isHost,
                            joinedAt: Date.now(),
                        };
                        await channel.track(room.presencePayload);
                        resolve();
                    } catch (trackErr) {
                        reject(trackErr instanceof Error ? trackErr : new Error(String(trackErr)));
                    }
                    return;
                }
                if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
                    window.clearTimeout(timer);
                    reject(new Error(err?.message || "联机通道连接失败。"));
                }
            });
        }).catch(error => {
            room.teardown();
            throw error;
        });

        // 加入方等一次 presence 同步：没有房主在，就是房号不存在/房间已散
        if (!room.isHost) {
            await new Promise<void>(resolve => window.setTimeout(resolve, 2500));
            const hasHost = room.peers().some(peer => peer.isHost);
            if (!hasHost) {
                room.teardown();
                throw new Error("没有找到这个房间，确认房号或让房主重新开房。");
            }
        }

        return room;
    }

    private wire(): void {
        this.channel.on("presence", { event: "sync" }, () => {
            const raw = this.channel.presenceState<{ id: string; name: string; isHost: boolean; joinedAt: number }>();
            const next = new Map<string, TogetherPeer>();
            for (const presences of Object.values(raw)) {
                for (const presence of presences) {
                    if (!presence?.id) continue;
                    next.set(presence.id, {
                        id: presence.id,
                        name: presence.name || "听众",
                        isHost: Boolean(presence.isHost),
                        joinedAt: Number(presence.joinedAt) || Date.now(),
                    });
                }
            }
            const prevSize = this.peersMap.size;
            this.peersMap = next;
            this.watchHostPresence();
            if (next.size !== prevSize || true) this.events.onPeers?.(this.peers());
            if (this.isHost && this.currentState && next.size !== prevSize) this.scheduleStateBroadcast();
        });

        this.channel.on("broadcast", { event: "tstate" }, ({ payload }) => {
            const record = payload as { state?: TogetherState; from?: string };
            if (this.isHost) return;
            if (record?.from === this.selfId) return;
            if (!record?.state || typeof record.state !== "object") return;
            this.currentState = record.state;
            this.events.onState?.(this.currentState);
        });

        this.channel.on("broadcast", { event: "tmsg" }, ({ payload }) => {
            const record = payload as { from?: { id?: string; name?: string }; payload?: Record<string, unknown>; sentAt?: number };
            if (!record?.from?.id || record.from.id === this.selfId) return;
            this.events.onMessage?.({
                from: { id: String(record.from.id), name: String(record.from.name ?? "听众") },
                payload: record.payload ?? {},
                sentAt: Number(record.sentAt) || Date.now(),
            });
        });

        this.channel.on("broadcast", { event: "tclose" }, ({ payload }) => {
            const record = payload as { from?: string };
            if (this.isHost || record?.from === this.selfId) return;
            this.finish("host_closed");
        });

        if (typeof document !== "undefined") {
            this.visibilityHandler = () => {
                if (document.visibilityState !== "visible" || this.closed) return;
                try {
                    this.client.connect();
                    if (this.presencePayload) void this.channel.track(this.presencePayload).catch(() => {});
                } catch { /* 尽力而为 */ }
            };
            document.addEventListener("visibilitychange", this.visibilityHandler);
        }
    }

    private watchHostPresence(): void {
        if (this.isHost) return;
        const hostPresent = this.peers().some(peer => peer.isHost);
        if (hostPresent) {
            if (this.hostLeaveTimer !== null) {
                window.clearTimeout(this.hostLeaveTimer);
                this.hostLeaveTimer = null;
            }
            return;
        }
        if (this.hostLeaveTimer !== null || this.closed) return;
        this.hostLeaveTimer = window.setTimeout(() => {
            this.hostLeaveTimer = null;
            if (!this.peers().some(peer => peer.isHost)) this.finish("host_left");
        }, HOST_LEAVE_GRACE_MS);
    }

    private scheduleStateBroadcast(): void {
        if (this.stateTimer !== null) return;
        this.stateTimer = window.setTimeout(() => {
            this.stateTimer = null;
            if (this.closed || !this.currentState) return;
            void this.channel.send({
                type: "broadcast",
                event: "tstate",
                payload: { state: this.currentState, from: this.selfId },
            }).catch(() => undefined);
        }, STATE_REBROADCAST_DEBOUNCE_MS);
    }

    private assertSendable(payload: unknown): void {
        if (this.closed) throw new Error("房间连接已关闭。");
        const serialized = JSON.stringify(payload ?? null);
        if (serialized.length > MAX_PAYLOAD_CHARS) throw new Error("同步数据过大。");
        const now = Date.now();
        this.sendTimestamps = this.sendTimestamps.filter(ts => now - ts < SEND_WINDOW_MS);
        if (this.sendTimestamps.length >= SEND_WINDOW_MAX) throw new Error("操作太频繁，稍后再试。");
        this.sendTimestamps.push(now);
    }

    peers(): TogetherPeer[] {
        return [...this.peersMap.values()].sort((a, b) => a.joinedAt - b.joinedAt);
    }

    state(): TogetherState | null {
        return this.currentState;
    }

    /** 房主：整份替换并广播权威状态。 */
    async publish(state: TogetherState): Promise<void> {
        if (!this.isHost) throw new Error("只有房主可以同步播放状态。");
        this.assertSendable(state);
        this.currentState = state;
        this.events.onState?.(state);
        await this.channel.send({
            type: "broadcast",
            event: "tstate",
            payload: { state, from: this.selfId },
        });
    }

    async send(payload: Record<string, unknown>): Promise<void> {
        this.assertSendable(payload);
        await this.channel.send({
            type: "broadcast",
            event: "tmsg",
            payload: { from: { id: this.selfId, name: this.selfName }, payload, sentAt: Date.now() },
        });
    }

    async close(): Promise<void> {
        if (this.isHost) {
            await this.channel.send({
                type: "broadcast",
                event: "tclose",
                payload: { from: this.selfId },
            }).catch(() => undefined);
        }
        this.closed = true;
        this.teardown();
    }

    leave(): void {
        if (this.isHost) {
            void this.channel.send({
                type: "broadcast",
                event: "tclose",
                payload: { from: this.selfId },
            }).catch(() => undefined);
        }
        this.teardown();
    }

    private finish(reason: "host_closed" | "host_left" | "connection_lost"): void {
        if (this.closed) return;
        this.teardown();
        this.events.onClosed?.(reason);
    }

    private teardown(): void {
        this.closed = true;
        if (this.hostLeaveTimer !== null) window.clearTimeout(this.hostLeaveTimer);
        if (this.stateTimer !== null) window.clearTimeout(this.stateTimer);
        if (this.visibilityHandler && typeof document !== "undefined") {
            document.removeEventListener("visibilitychange", this.visibilityHandler);
            this.visibilityHandler = null;
        }
        try { void this.channel.unsubscribe(); } catch { /* noop */ }
        try { this.client.disconnect(); } catch { /* noop */ }
    }

    get isClosed(): boolean {
        return this.closed;
    }
}
