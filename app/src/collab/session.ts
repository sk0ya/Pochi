import { joinRoom, selfId } from 'trystero/nostr';
import type { Doc, Pt } from '../model/types';
import { SyncEngine } from './sync';
import type { AppliedOps, CollabSnapshot, SyncOps } from './sync';

/** All Pochi rooms share one trystero app namespace; the room id scopes the mesh. */
const APP_ID = 'pochi-collab';
/** Local edits are batched and broadcast at most this often (drag gestures emit a doc per frame). */
const FLUSH_MS = 80;
/** Minimum interval between cursor broadcasts. */
const CURSOR_MS = 60;
/**
 * How long a URL-joiner holds outgoing edits while waiting for the room's snapshot.
 * Holding prevents a joiner's own autosave doc from leaking into the room before the
 * snapshot replaces it. A snapshot arriving *after* this window is still applied
 * (WebRTC handshakes can easily outlast it) — the deadline only releases the hold so
 * someone rejoining an empty room isn't muted forever.
 */
const SNAPSHOT_HOLD_MS = 5000;

/** Longest document name accepted from a peer. The name arrives from another browser and
 * is written into the receiver's library, so it gets a bound like any other foreign input. */
const MAX_NAME_LEN = 100;

/** What actually travels on the `snapshot` action: the engine's state plus the sender's
 * document name. Kept out of CollabSnapshot because the SyncEngine has no notion of a name —
 * it's the receiver's *initial* name for the document it files the room under, nothing the
 * merge logic ever looks at. */
type SnapshotMessage = CollabSnapshot & { name?: string };

/** trystero's action generics want an index-signature'd payload; our interfaces are
 * plain, so actions are typed through this narrow view instead of casts at call sites. */
interface Action<T> {
  send: (data: T, options?: { target?: string }) => Promise<void>;
  onMessage: ((data: T, ctx: { peerId: string }) => void) | null;
}

export interface CollabHandlers {
  /** Remote edits that won arbitration; dispatch to the reducer to merge into the current doc. */
  applyOps(ops: AppliedOps): void;
  /** The room's snapshot on join; replaces the local doc (undo can recover the old one).
   * `name` is what the peer that answered calls the document, when it has one — used only
   * as the initial name on this side; a later rename here is never sent back. */
  applySnapshot(doc: Doc, name?: string): void;
  /** The open document's name, to send with the snapshot a joiner receives. Pulled at send
   * time rather than mirrored into the session, so it can't go stale. */
  docName(): string | null;
  onPeersChange(peerIds: string[]): void;
  /** A peer's cursor moved (world coords); null = the peer left. */
  onCursor(peerId: string, p: Pt | null): void;
  /** A peer was reached but couldn't be connected to — most often a password mismatch,
   * which is otherwise indistinguishable from "nobody else is here". Reported once per
   * session, since every peer in the room fails the same way. */
  onJoinError(error: string): void;
}

/**
 * One live collaboration room: trystero (WebRTC mesh, Nostr-relay signaling — no
 * server of our own) plus a SyncEngine for item-level LWW merging. The owner feeds
 * every doc change into `docChanged` and applies whatever the handlers deliver.
 */
export class CollabSession {
  readonly selfId = selfId;
  private readonly engine: SyncEngine;
  private readonly room: ReturnType<typeof joinRoom>;
  private readonly ops: Action<SyncOps>;
  private readonly snap: Action<SnapshotMessage>;
  private readonly cursor: Action<Pt>;
  private latestDoc: Doc;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private cursorTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingCursor: Pt | null = null;
  private lastCursorAt = 0;
  private holding: boolean;
  private snapshotApplied = false;
  private left = false;
  private joinErrorReported = false;

  constructor(
    readonly roomId: string,
    /** The room's password, or null for an open room. Chosen when the room is started;
     * joiners must supply the same string or they never reach the mesh. */
    readonly password: string | null,
    initialDoc: Doc,
    joinedViaUrl: boolean,
    private readonly handlers: CollabHandlers,
    // STUN+TURN servers for the WebRTC mesh (see collab/ice.ts). Undefined = trystero's
    // built-in STUN defaults, which can't traverse a commercial VPN's symmetric NAT; a
    // config carrying a TURN relay is what makes VPN-to-non-VPN collaboration connect.
    rtcConfig?: RTCConfiguration,
  ) {
    this.engine = new SyncEngine(selfId, initialDoc);
    this.latestDoc = initialDoc;
    this.holding = joinedViaUrl;
    // Trystero's room password encrypts the signaling exchanged over the public relays,
    // so it doubles as the room's access control: a peer whose key doesn't match can't
    // decrypt an offer and never joins the mesh. Without a user password the room id is
    // the only secret (the "know the URL, get in" model); with one, the URL alone is
    // useless — the password is never part of the link.
    const roomKey = password === null ? `pochi-${roomId}` : `pochi-${roomId}:${password}`;
    this.room = joinRoom({ appId: APP_ID, password: roomKey, rtcConfig }, roomId, {
      onJoinError: ({ error }) => {
        if (this.left || this.joinErrorReported) return;
        this.joinErrorReported = true;
        this.handlers.onJoinError(error);
      },
    });
    this.ops = this.room.makeAction('ops') as unknown as Action<SyncOps>;
    this.snap = this.room.makeAction('snapshot') as unknown as Action<SnapshotMessage>;
    this.cursor = this.room.makeAction('cursor') as unknown as Action<Pt>;

    this.ops.onMessage = (data) => {
      if (this.left) return;
      const applied = this.engine.filterRemote(data);
      if (applied) this.handlers.applyOps(applied);
    };
    this.snap.onMessage = (data) => {
      // Only the first snapshot counts, and only for a URL-joiner: a settled peer
      // receiving a stray snapshot must not have its doc yanked out from under it.
      if (this.left || !joinedViaUrl || this.snapshotApplied) return;
      this.snapshotApplied = true;
      const doc = this.engine.loadSnapshot(data);
      this.latestDoc = doc;
      this.holding = false;
      const name = typeof data.name === 'string' ? data.name.trim().slice(0, MAX_NAME_LEN) : '';
      this.handlers.applySnapshot(doc, name || undefined);
    };
    this.cursor.onMessage = (data, { peerId }) => {
      if (!this.left) this.handlers.onCursor(peerId, data);
    };
    this.room.onPeerJoin = (peerId) => {
      if (this.left) return;
      // A joiner still waiting for its own snapshot doesn't hand out state — its doc
      // isn't the room's yet. (Two peers joining an empty room simultaneously thus
      // exchange nothing and just merge via ops, instead of swapping docs.)
      if (!this.holding) {
        this.flush();
        const message: SnapshotMessage = this.engine.snapshot();
        // Left off rather than sent as undefined: the payload is encoded on the wire, and
        // an absent field is the one shape every version of it agrees on.
        const name = this.handlers.docName();
        if (name) message.name = name.slice(0, MAX_NAME_LEN);
        void this.snap.send(message, { target: peerId });
      }
      this.emitPeers();
    };
    this.room.onPeerLeave = (peerId) => {
      if (this.left) return;
      this.handlers.onCursor(peerId, null);
      this.emitPeers();
    };
    setTimeout(() => {
      if (this.left || !this.holding) return;
      this.holding = false;
      this.flush();
    }, SNAPSHOT_HOLD_MS);
  }

  /** Call on every doc change; diffs are batched and broadcast every FLUSH_MS. */
  docChanged(doc: Doc): void {
    this.latestDoc = doc;
    if (this.left || this.holding || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, FLUSH_MS);
  }

  private flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.left || this.holding) return;
    const ops = this.engine.diffLocal(this.latestDoc);
    if (ops) void this.ops.send(ops);
  }

  /** Call on every local cursor move; throttled to one broadcast per CURSOR_MS. */
  cursorMoved(p: Pt): void {
    if (this.left) return;
    this.pendingCursor = p;
    if (this.cursorTimer) return;
    const wait = Math.max(0, CURSOR_MS - (Date.now() - this.lastCursorAt));
    this.cursorTimer = setTimeout(() => {
      this.cursorTimer = null;
      this.lastCursorAt = Date.now();
      if (!this.left && this.pendingCursor) void this.cursor.send(this.pendingCursor);
    }, wait);
  }

  private emitPeers(): void {
    this.handlers.onPeersChange(Object.keys(this.room.getPeers()));
  }

  leave(): void {
    if (this.left) return;
    this.flush();
    this.left = true;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    if (this.cursorTimer) clearTimeout(this.cursorTimer);
    this.flushTimer = null;
    this.cursorTimer = null;
    void this.room.leave();
  }
}
