// components/music/music-together.tsx — 一起听面板：房号同步播放网易云歌曲
"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useMusicPlayer } from "@/lib/music-context";
import { getNeteasePlayInfo, searchNetease, type NeteaseSearchResult } from "@/lib/music-service";
import type { MusicTrack } from "@/lib/music-storage";
import {
    TogetherRoom,
    loadTogetherConfig,
    loadTogetherName,
    makeTogetherCode,
    type TogetherPeer,
    type TogetherSong,
    type TogetherState,
} from "./music-together-client";

type Props = { onClose: () => void };

const DRIFT_TOLERANCE = 1.8;
const HEARTBEAT_MS = 4000;

function toTrack(song: TogetherSong): MusicTrack {
    return {
        id: `netease_${song.id}`,
        title: song.name,
        artist: song.artist,
        duration: song.duration,
        coverUrl: song.cover,
        liked: false,
        addedAt: new Date().toISOString(),
    };
}

function songFromTrack(track: MusicTrack | null): TogetherSong | null {
    if (!track) return null;
    const match = /^netease_(\d+)$/.exec(track.id);
    if (!match) return null;
    return {
        id: Number(match[1]),
        name: track.title,
        artist: track.artist,
        cover: track.coverUrl,
        duration: track.duration,
    };
}

function formatTime(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
    const total = Math.floor(seconds);
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export default function MusicTogetherPanel({ onClose }: Props) {
    const player = useMusicPlayer();
    // 播放器每秒都在变（currentTime），放进 ref 里读，避免定时器被反复重置
    const playerRef = useRef(player);
    playerRef.current = player;

    const [ready, setReady] = useState<boolean | null>(null);
    const [name, setName] = useState<string>(() => loadTogetherName());
    const [joinCode, setJoinCode] = useState("");
    const [connecting, setConnecting] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [toast, setToast] = useState<string | null>(null);

    const roomRef = useRef<TogetherRoom | null>(null);
    const [room, setRoom] = useState<TogetherRoom | null>(null);
    const [peers, setPeers] = useState<TogetherPeer[]>([]);
    const [remote, setRemote] = useState<TogetherState | null>(null);

    const [query, setQuery] = useState("");
    const [results, setResults] = useState<NeteaseSearchResult[]>([]);
    const [searching, setSearching] = useState(false);

    const toastTimer = useRef<number | null>(null);
    const remoteAt = useRef(0);
    const lastSongKey = useRef("");
    const loadingSong = useRef(false);

    const showToast = useCallback((text: string) => {
        setToast(text);
        if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
        toastTimer.current = window.setTimeout(() => setToast(null), 2600);
    }, []);

    useEffect(() => {
        let alive = true;
        void loadTogetherConfig().then(cfg => { if (alive) setReady(Boolean(cfg)); });
        return () => { alive = false; };
    }, []);

    useEffect(() => () => {
        if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
        roomRef.current?.leave();
    }, []);

    const isHost = room?.isHost ?? false;

    // ── 房主：把本地播放状态广播出去 ──
    const publishNow = useCallback(() => {
        const current = roomRef.current;
        if (!current || !current.isHost) return;
        const p = playerRef.current;
        const song = songFromTrack(p.currentTrack);
        void current.publish({
            v: 1,
            song,
            playing: p.isPlaying && Boolean(song),
            pos: p.currentTime || 0,
            at: Date.now(),
            seq: Date.now(),
        }).catch(() => undefined);
    }, []);

    const hostSignature = `${player.currentTrack?.id ?? ""}|${player.isPlaying ? 1 : 0}`;

    useEffect(() => {
        if (!room || !isHost) return;
        publishNow();
    }, [room, isHost, hostSignature, publishNow]);

    useEffect(() => {
        if (!room || !isHost) return;
        const timer = window.setInterval(() => {
            if (playerRef.current.isPlaying) publishNow();
        }, HEARTBEAT_MS);
        return () => window.clearInterval(timer);
    }, [room, isHost, publishNow]);

    // ── 听众：对齐到房主状态 ──
    const applyRemote = useCallback(async (state: TogetherState) => {
        const p = playerRef.current;
        const song = state.song;
        if (!song) {
            p.pause();
            return;
        }
        const songKey = `netease_${song.id}`;
        if (lastSongKey.current !== songKey) {
            if (loadingSong.current) return;
            loadingSong.current = true;
            lastSongKey.current = songKey;
            try {
                const info = await getNeteasePlayInfo(song.id);
                if (!info.url) {
                    showToast(info.reason || "这首歌在你的设备上取不到播放地址");
                    return;
                }
                const live = playerRef.current;
                const track = toTrack(song);
                live.setQueue([track, ...live.queue.filter(item => item.id !== track.id)]);
                live.playUrl(info.url, track);
                if (state.playing && state.pos > 1) window.setTimeout(() => {
                    playerRef.current.seek(state.pos + (Date.now() - remoteAt.current) / 1000);
                }, 1200);
            } catch {
                showToast("加载歌曲失败，请检查音乐 API 配置");
            } finally {
                loadingSong.current = false;
            }
            return;
        }
        if (!state.playing) {
            if (p.isPlaying) p.pause();
            if (Math.abs((p.currentTime || 0) - state.pos) > DRIFT_TOLERANCE) p.seek(state.pos);
            return;
        }
        const expected = state.pos + Math.max(0, (Date.now() - remoteAt.current) / 1000);
        if (!p.isPlaying) p.resume();
        if (Math.abs((p.currentTime || 0) - expected) > DRIFT_TOLERANCE) p.seek(expected);
    }, [showToast]);

    useEffect(() => {
        if (!room || isHost) return;
        const tick = () => {
            const state = room.state();
            if (!state || !state.song || loadingSong.current) return;
            const p = playerRef.current;
            if (!state.playing) {
                if (p.isPlaying) p.pause();
                return;
            }
            if (lastSongKey.current !== `netease_${state.song.id}`) {
                void applyRemote(state);
                return;
            }
            const expected = state.pos + Math.max(0, (Date.now() - remoteAt.current) / 1000);
            if (!p.isPlaying) {
                p.resume();
                return;
            }
            if (Math.abs((p.currentTime || 0) - expected) > DRIFT_TOLERANCE) p.seek(expected);
        };
        const timer = window.setInterval(tick, 1000);
        return () => window.clearInterval(timer);
    }, [room, isHost, applyRemote]);

    // ── 房主：执行播放（自己点的或别人点的） ──
    const playAsHost = useCallback(async (song: TogetherSong) => {
        try {
            const info = await getNeteasePlayInfo(song.id);
            if (!info.url) {
                showToast(info.reason || "取不到播放地址");
                return;
            }
            const live = playerRef.current;
            const track = toTrack(song);
            live.setQueue([track, ...live.queue.filter(item => item.id !== track.id)]);
            live.playUrl(info.url, track);
            showToast(`正在播放：${song.name}`);
            window.setTimeout(() => publishNow(), 600);
        } catch {
            showToast("播放失败，请检查音乐 API 配置");
        }
    }, [publishNow, showToast]);

    const connect = useCallback(async (code: string, asHost: boolean) => {
        setConnecting(true);
        setError(null);
        try {
            const next = await TogetherRoom.connect({ code, isHost: asHost, name }, {
                onPeers: list => setPeers(list),
                onState: state => {
                    remoteAt.current = Date.now();
                    setRemote(state);
                    if (!asHost) void applyRemote(state);
                },
                onMessage: message => {
                    if (!asHost) return;
                    const payload = message.payload as { type?: string; song?: TogetherSong };
                    if (payload?.type === "play" && payload.song && typeof payload.song.id === "number") {
                        void playAsHost(payload.song);
                        return;
                    }
                    if (payload?.type === "sync") publishNow();
                },
                onClosed: reason => {
                    showToast(reason === "host_left" ? "房主已离开，一起听结束" : "房间已关闭");
                    roomRef.current = null;
                    lastSongKey.current = "";
                    setRoom(null);
                    setPeers([]);
                    setRemote(null);
                },
            });
            roomRef.current = next;
            setRoom(next);
            setPeers(next.peers());
            if (asHost) {
                window.setTimeout(() => publishNow(), 400);
            } else {
                void next.send({ type: "sync" }).catch(() => undefined);
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setConnecting(false);
        }
    }, [applyRemote, name, playAsHost, publishNow, showToast]);

    const createRoom = useCallback(() => {
        void connect(makeTogetherCode(), true);
    }, [connect]);

    const joinRoom = useCallback(() => {
        const code = joinCode.trim().toUpperCase();
        if (!/^[A-Z0-9]{4}$/.test(code)) {
            setError("房号是 4 位字母或数字。");
            return;
        }
        void connect(code, false);
    }, [connect, joinCode]);

    const leaveRoom = useCallback(() => {
        roomRef.current?.leave();
        roomRef.current = null;
        lastSongKey.current = "";
        setRoom(null);
        setPeers([]);
        setRemote(null);
    }, []);

    const doSearch = useCallback(async () => {
        const keyword = query.trim();
        if (!keyword) return;
        setSearching(true);
        try {
            const list = await searchNetease(keyword, 12);
            setResults(list);
            if (list.length === 0) showToast("没搜到，检查音乐 API 是否可用");
        } catch {
            showToast("搜索失败，检查音乐 API 配置");
        } finally {
            setSearching(false);
        }
    }, [query, showToast]);

    const pickSong = useCallback((result: NeteaseSearchResult) => {
        const song: TogetherSong = {
            id: result.id,
            name: result.name,
            artist: result.artists,
            cover: result.coverUrl,
            duration: Math.round((result.duration || 0) / 1000),
        };
        if (!roomRef.current) {
            showToast("先开房或加入房间");
            return;
        }
        if (isHost) {
            void playAsHost(song);
            return;
        }
        void roomRef.current.send({ type: "play", song }).then(() => {
            showToast("已点歌，房主那边会自动播放");
        }).catch(() => showToast("点歌失败，稍后再试"));
    }, [isHost, playAsHost, showToast]);

    const copyCode = useCallback(() => {
        if (!room) return;
        void navigator.clipboard?.writeText(room.code).then(() => showToast("房号已复制"));
    }, [room, showToast]);

    const nowPlaying = isHost
        ? { song: songFromTrack(player.currentTrack), position: player.currentTime || 0 }
        : {
            song: remote?.song ?? null,
            position: remote
                ? remote.pos + (remote.playing ? (Date.now() - remoteAt.current) / 1000 : 0)
                : 0,
        };

    const duration = isHost ? player.duration : (remote?.song?.duration ?? 0);
    const progress = duration > 0 ? Math.min(100, Math.max(0, (nowPlaying.position / duration) * 100)) : 0;
    const memberCount = peers.length || (room ? 1 : 0);
    const roleLabel = useMemo(() => (isHost ? "房主 · 控制播放" : "听众 · 自动跟随"), [isHost]);

    return (
        <div style={{
            position: "fixed", inset: 0, zIndex: 90,
            background: "rgba(18,17,22,0.94)", backdropFilter: "blur(18px)",
            color: "#f4f1ea", display: "flex", flexDirection: "column",
            padding: "max(14px, env(safe-area-inset-top)) 16px max(18px, env(safe-area-inset-bottom))",
            fontFamily: "system-ui, -apple-system, sans-serif", overflowY: "auto",
        }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 14, flexShrink: 0 }}>
                <button onClick={() => { leaveRoom(); onClose(); }} style={{
                    width: 34, height: 34, borderRadius: 17, border: "1px solid rgba(255,255,255,0.16)",
                    background: "rgba(255,255,255,0.06)", color: "#f4f1ea", cursor: "pointer", fontSize: 16,
                }}>×</button>
                <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 17, fontWeight: 600, letterSpacing: "0.02em" }}>一起听</div>
                    <div style={{ fontSize: 11, color: "rgba(244,241,234,0.55)", marginTop: 2 }}>
                        {room ? roleLabel : "开个房给朋友房号，或输入房号加入"}
                    </div>
                </div>
                {room && (
                    <div style={{
                        fontSize: 11, padding: "4px 9px", borderRadius: 999,
                        background: "rgba(255,255,255,0.08)", color: "rgba(244,241,234,0.7)",
                    }}>{memberCount} 人在听</div>
                )}
            </div>

            {!room && (
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                    {ready === false && (
                        <div style={{
                            padding: "10px 12px", borderRadius: 10, fontSize: 12, lineHeight: 1.6,
                            background: "rgba(255,138,128,0.12)", border: "1px solid rgba(255,138,128,0.35)",
                            color: "#ffb4ab",
                        }}>
                            联机通道还没配置好：站点缺少 SUPABASE_ANON_KEY，补上并重新部署后就能用。
                        </div>
                    )}

                    <div style={{
                        padding: 14, borderRadius: 14, background: "rgba(255,255,255,0.05)",
                        border: "1px solid rgba(255,255,255,0.1)",
                    }}>
                        <div style={{ fontSize: 12, color: "rgba(244,241,234,0.6)", marginBottom: 8 }}>你的昵称</div>
                        <input
                            value={name}
                            onChange={e => setName(e.target.value)}
                            placeholder="听众"
                            maxLength={16}
                            style={{
                                width: "100%", boxSizing: "border-box", padding: "10px 12px", borderRadius: 10,
                                border: "1px solid rgba(255,255,255,0.14)", background: "rgba(0,0,0,0.25)",
                                color: "#f4f1ea", fontSize: 14, outline: "none",
                            }}
                        />
                    </div>

                    <button onClick={createRoom} disabled={connecting || ready === false} style={{
                        padding: "14px 16px", borderRadius: 14, border: 0, cursor: connecting ? "wait" : "pointer",
                        background: "linear-gradient(135deg,#ff7a59,#ff4f81)", color: "#fff", fontSize: 15, fontWeight: 600,
                        opacity: connecting || ready === false ? 0.5 : 1,
                    }}>{connecting ? "连接中…" : "开一个房间"}</button>

                    <div style={{
                        padding: 14, borderRadius: 14, background: "rgba(255,255,255,0.05)",
                        border: "1px solid rgba(255,255,255,0.1)", display: "flex", flexDirection: "column", gap: 10,
                    }}>
                        <div style={{ fontSize: 12, color: "rgba(244,241,234,0.6)" }}>加入朋友的房间</div>
                        <input
                            value={joinCode}
                            onChange={e => setJoinCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4))}
                            placeholder="4 位房号"
                            style={{
                                width: "100%", boxSizing: "border-box", padding: "12px 14px", borderRadius: 10,
                                border: "1px solid rgba(255,255,255,0.14)", background: "rgba(0,0,0,0.25)",
                                color: "#f4f1ea", fontSize: 18, letterSpacing: "0.35em", textAlign: "center", outline: "none",
                            }}
                        />
                        <button onClick={joinRoom} disabled={connecting || joinCode.length !== 4 || ready === false} style={{
                            padding: "12px 16px", borderRadius: 10, border: "1px solid rgba(255,255,255,0.18)",
                            background: "rgba(255,255,255,0.08)", color: "#f4f1ea", fontSize: 14, cursor: "pointer",
                            opacity: connecting || joinCode.length !== 4 || ready === false ? 0.45 : 1,
                        }}>进入房间</button>
                    </div>

                    {error && <div style={{ fontSize: 12, color: "#ffb4ab", lineHeight: 1.6 }}>{error}</div>}
                </div>
            )}

            {room && (
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                    <div style={{
                        display: "flex", alignItems: "center", gap: 12, padding: 14, borderRadius: 14,
                        background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.1)",
                    }}>
                        <div style={{ flex: 1 }}>
                            <div style={{ fontSize: 11, color: "rgba(244,241,234,0.55)" }}>房号</div>
                            <div style={{ fontSize: 26, fontWeight: 700, letterSpacing: "0.3em", marginTop: 2 }}>{room.code}</div>
                        </div>
                        <button onClick={copyCode} style={{
                            padding: "8px 12px", borderRadius: 10, cursor: "pointer", fontSize: 12,
                            border: "1px solid rgba(255,255,255,0.18)", background: "rgba(255,255,255,0.08)", color: "#f4f1ea",
                        }}>复制房号</button>
                    </div>

                    <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                        {peers.map(peer => (
                            <div key={peer.id} style={{
                                fontSize: 12, padding: "6px 10px", borderRadius: 999,
                                background: peer.isHost ? "rgba(255,122,89,0.18)" : "rgba(255,255,255,0.07)",
                                border: peer.isHost ? "1px solid rgba(255,122,89,0.5)" : "1px solid rgba(255,255,255,0.12)",
                                color: peer.isHost ? "#ffd0c2" : "rgba(244,241,234,0.8)",
                            }}>
                                {peer.name}{peer.isHost ? " · 房主" : ""}{peer.id === room.selfId ? "（你）" : ""}
                            </div>
                        ))}
                    </div>

                    <div style={{
                        padding: 14, borderRadius: 14, background: "rgba(255,255,255,0.05)",
                        border: "1px solid rgba(255,255,255,0.1)",
                    }}>
                        <div style={{ fontSize: 11, color: "rgba(244,241,234,0.55)", marginBottom: 10 }}>正在播放</div>
                        <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
                            <div style={{
                                width: 54, height: 54, borderRadius: 10, flexShrink: 0, overflow: "hidden",
                                background: "rgba(255,255,255,0.08)",
                                display: "flex", alignItems: "center", justifyContent: "center", fontSize: 20,
                            }}>
                                {nowPlaying.song?.cover
                                    ? <img src={nowPlaying.song.cover} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                                    : "♪"}
                            </div>
                            <div style={{ minWidth: 0, flex: 1 }}>
                                <div style={{
                                    fontSize: 15, fontWeight: 600, whiteSpace: "nowrap",
                                    overflow: "hidden", textOverflow: "ellipsis",
                                }}>{nowPlaying.song?.name || "还没有歌曲"}</div>
                                <div style={{
                                    fontSize: 12, color: "rgba(244,241,234,0.6)", marginTop: 3,
                                    whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
                                }}>{nowPlaying.song?.artist || (isHost ? "从下面点一首开始" : "等房主点歌")}</div>
                                <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 6 }}>
                                    <span style={{ fontSize: 10, color: "rgba(244,241,234,0.45)" }}>{formatTime(nowPlaying.position)}</span>
                                    <div style={{ flex: 1, height: 3, borderRadius: 2, background: "rgba(255,255,255,0.12)", overflow: "hidden" }}>
                                        <div style={{ width: `${progress}%`, height: "100%", background: "#ff7a59" }} />
                                    </div>
                                    <span style={{ fontSize: 10, color: "rgba(244,241,234,0.45)" }}>{formatTime(duration)}</span>
                                </div>
                            </div>
                        </div>
                    </div>

                    <div style={{
                        padding: 14, borderRadius: 14, background: "rgba(255,255,255,0.05)",
                        border: "1px solid rgba(255,255,255,0.1)",
                    }}>
                        <div style={{ display: "flex", gap: 8 }}>
                            <input
                                value={query}
                                onChange={e => setQuery(e.target.value)}
                                onKeyDown={e => { if (e.key === "Enter") void doSearch(); }}
                                placeholder="搜歌名点歌"
                                style={{
                                    flex: 1, minWidth: 0, boxSizing: "border-box", padding: "10px 12px", borderRadius: 10,
                                    border: "1px solid rgba(255,255,255,0.14)", background: "rgba(0,0,0,0.25)",
                                    color: "#f4f1ea", fontSize: 14, outline: "none",
                                }}
                            />
                            <button onClick={() => void doSearch()} disabled={searching} style={{
                                padding: "0 14px", borderRadius: 10, cursor: "pointer", fontSize: 13,
                                border: "1px solid rgba(255,255,255,0.18)", background: "rgba(255,255,255,0.08)",
                                color: "#f4f1ea", opacity: searching ? 0.5 : 1,
                            }}>{searching ? "…" : "搜"}</button>
                        </div>

                        {results.length > 0 && (
                            <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 2, maxHeight: 240, overflowY: "auto" }}>
                                {results.map(result => (
                                    <button key={result.id} onClick={() => pickSong(result)} style={{
                                        display: "flex", alignItems: "center", gap: 10, padding: "8px 6px",
                                        border: 0, background: "transparent", color: "#f4f1ea", cursor: "pointer", textAlign: "left",
                                    }}>
                                        <div style={{ minWidth: 0, flex: 1 }}>
                                            <div style={{ fontSize: 13, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{result.name}</div>
                                            <div style={{ fontSize: 11, color: "rgba(244,241,234,0.5)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{result.artists}</div>
                                        </div>
                                        <span style={{ fontSize: 11, color: "#ffb199", flexShrink: 0 }}>{isHost ? "播放" : "点这首"}</span>
                                    </button>
                                ))}
                            </div>
                        )}
                    </div>

                    <button onClick={leaveRoom} style={{
                        padding: "12px 16px", borderRadius: 12, cursor: "pointer", fontSize: 14,
                        border: "1px solid rgba(255,138,128,0.4)", background: "rgba(255,138,128,0.12)", color: "#ffb4ab",
                    }}>{isHost ? "结束一起听（关闭房间）" : "退出房间"}</button>

                    <div style={{ fontSize: 11, color: "rgba(244,241,234,0.42)", lineHeight: 1.7 }}>
                        {isHost
                            ? "房主控制播放与切歌，其他人会自动跟上；别人点的歌会在房主这边自动播放。"
                            : "进度跟随房主，偏差超过 2 秒自动校准；想听什么可以在下面点歌。"}
                    </div>
                </div>
            )}

            {toast && (
                <div style={{
                    position: "fixed", left: "50%", bottom: "calc(24px + env(safe-area-inset-bottom))",
                    transform: "translateX(-50%)", padding: "9px 16px", borderRadius: 999,
                    background: "rgba(0,0,0,0.78)", color: "#fff", fontSize: 12, maxWidth: "78vw", textAlign: "center",
                }}>{toast}</div>
            )}
        </div>
    );
}
