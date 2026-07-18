'use client';

import { useEffect, useRef, useState } from 'react';
import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import {
  VocalBridgeProvider,
  useVocalBridge,
  useTranscript,
  useAgentActions,
} from '@vocalbridgeai/react';
import { ConnectionState } from '@vocalbridgeai/sdk';

// ---------------------------------------------------------------------------
// Trip state shown in the left HUD panel. Starts empty ("--" everywhere) and
// fills in from `trip_update` agent actions when the agent sends them, or from
// Demo Mode for layout/demo-video purposes.
// ---------------------------------------------------------------------------

type ComponentStatus = 'pending' | 'booked' | 'declined';

interface FlightLeg {
  from: string;
  to: string;
  from_lat?: number;
  from_lng?: number;
  to_lat?: number;
  to_lng?: number;
}

interface ComponentInfo {
  status: ComponentStatus;
  price?: number;
  label?: string;
  legs?: FlightLeg[];
}

interface TripState {
  cap: number | null;
  spent: number | null;
  flight: ComponentInfo;
  transport: ComponentInfo;
  lodging: ComponentInfo;
  dining: ComponentInfo;
  tradeoffs: number; // 0–3 tolerance trade-offs negotiated
}

const PENDING: ComponentInfo = { status: 'pending' };

const EMPTY_TRIP: TripState = {
  cap: null,
  spent: null,
  flight: PENDING,
  transport: PENDING,
  lodging: PENDING,
  dining: PENDING,
  tradeoffs: 0,
};

const DEMO_TRIP: TripState = {
  cap: 600,
  spent: 333,
  flight: {
    status: 'booked',
    price: 254.2,
    label: 'United SJC → EWR',
    legs: [
      { from: 'SJC', to: 'IAH', from_lat: 37.36, from_lng: -121.93, to_lat: 29.98, to_lng: -95.34 },
      { from: 'IAH', to: 'EWR', from_lat: 29.98, from_lng: -95.34, to_lat: 40.69, to_lng: -74.17 },
    ],
  },
  transport: { status: 'booked', price: 34, label: '7-Day MetroCard' },
  lodging: { status: 'declined' },
  dining: { status: 'booked', price: 45, label: "Katz's Delicatessen" },
  tradeoffs: 3,
};

// The agent may send a component as a bare status string (early prompt
// versions) or as a detail object — normalize either into ComponentInfo.
function normalizeComponent(
  prev: ComponentInfo,
  incoming: unknown
): ComponentInfo {
  if (typeof incoming === 'string') {
    return { ...prev, status: incoming as ComponentStatus };
  }
  if (incoming && typeof incoming === 'object') {
    return { ...prev, ...(incoming as Partial<ComponentInfo>) };
  }
  return prev;
}

// Fire-and-forget event logger → /api/log → logs/conversation-<date>.ndjson.
// Never blocks or breaks the call if logging fails.
function logEvent(session: string, type: string, data: Record<string, unknown>) {
  fetch('/api/log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, type, ...data }),
    keepalive: true,
  }).catch(() => {});
}

// The Provider owns the SDK lifecycle and points auth at our backend proxy,
// so the API key stays server-side. It disconnects automatically on unmount.
export function VoiceChat() {
  return (
    <VocalBridgeProvider
      options={{
        auth: { tokenUrl: '/api/voice-token' },
        participantName: 'Web User',
      }}
    >
      <VoiceAgentScreen />
    </VocalBridgeProvider>
  );
}

function VoiceAgentScreen() {
  const {
    state,
    connect,
    disconnect,
    isMicrophoneEnabled,
    toggleMicrophone,
    sendAction,
    error,
    client,
  } = useVocalBridge();
  const { transcript } = useTranscript();
  const { onAction } = useAgentActions();

  const [trip, setTrip] = useState<TripState>(EMPTY_TRIP);
  const [demoMode, setDemoMode] = useState(false);
  // Background work indicator, driven by the agent's `tool_status` action.
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const busyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Passenger form, opened by the agent's `request_details` action.
  const [formOpen, setFormOpen] = useState(false);
  // PayPal payment panel, opened by the agent's `request_payment` action.
  const [payment, setPayment] = useState<{ amount: number; summary: string } | null>(
    null
  );
  const [paying, setPaying] = useState(false);
  // Saved traveler profile (localStorage) + profile panel visibility.
  const [profile, setProfile] = useState<Record<string, string> | null>(null);
  const [profileOpen, setProfileOpen] = useState(false);
  // Brief red pulse when the agent ingests something from the user
  // (submitted details, payment, a booking landing on the dashboard).
  const [flash, setFlash] = useState(0);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Real trip state stashed while Demo Mode is on, restored on toggle-off.
  const preDemo = useRef<{ trip: TripState; busyLabel: string | null } | null>(
    null
  );

  useEffect(() => {
    try {
      const raw = localStorage.getItem('vb_profile');
      if (raw) setProfile(JSON.parse(raw));
    } catch {
      /* corrupted storage — ignore */
    }
  }, []);

  const triggerFlash = () => {
    if (flashTimer.current) clearTimeout(flashTimer.current);
    setFlash((n) => n + 1);
    flashTimer.current = setTimeout(() => setFlash(0), 900);
  };

  // One id per page load, groups all NDJSON lines for a session.
  const sessionRef = useRef(
    `web-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
  );
  const loggedCount = useRef(0);

  // Log connection state transitions and errors.
  useEffect(() => {
    logEvent(sessionRef.current, 'connection_state', { state });
  }, [state]);

  useEffect(() => {
    if (error) {
      logEvent(sessionRef.current, 'error', {
        code: error.code,
        message: error.message,
      });
    }
  }, [error]);

  // Log each new transcript entry exactly once, with the SDK's own timestamp.
  useEffect(() => {
    for (; loggedCount.current < transcript.length; loggedCount.current++) {
      const entry = transcript[loggedCount.current];
      logEvent(sessionRef.current, 'transcript', {
        role: entry.role,
        text: entry.text,
        spoken_at: entry.timestamp
          ? new Date(entry.timestamp).toISOString()
          : null,
      });
    }
  }, [transcript]);

  // Log every agent action (trip_update, tool_status, and anything new).
  useEffect(() => {
    if (!client) return;
    const handler = ({ action, payload }: { action: string; payload: unknown }) =>
      logEvent(sessionRef.current, 'agent_action', { action, payload });
    client.on('agentAction', handler);
    return () => client.off('agentAction', handler);
  }, [client]);

  const isConnected = state === ConnectionState.Connected;
  const isBusy =
    state === ConnectionState.Connecting ||
    state === ConnectionState.WaitingForAgent;
  const listening = isConnected && isMicrophoneEnabled;

  // Live trip updates from the agent (optional client action; safe no-op until
  // the agent is configured to send it).
  useEffect(() => {
    return onAction('trip_update', (payload: Record<string, unknown>) => {
      setTrip((t) => {
        const next = { ...t };
        if (typeof payload.cap === 'number') next.cap = payload.cap;
        if (typeof payload.spent === 'number') next.spent = payload.spent;
        if (typeof payload.tradeoffs === 'number')
          next.tradeoffs = payload.tradeoffs;
        let componentChanged = false;
        for (const key of ['flight', 'transport', 'lodging', 'dining'] as const) {
          if (key in payload) {
            next[key] = normalizeComponent(t[key], payload[key]);
            componentChanged = true;
          }
        }
        if (componentChanged) triggerFlash();
        return next;
      });
    });
  }, [onAction]);

  // Agent signals background work (Sabre searches, bookings) via `tool_status`.
  // A safety timeout clears the state in case the agent forgets `busy: false`.
  useEffect(() => {
    return onAction(
      'tool_status',
      (payload: { busy?: boolean; label?: string }) => {
        if (busyTimer.current) clearTimeout(busyTimer.current);
        if (payload?.busy) {
          setBusyLabel(payload.label || 'Working on it');
          busyTimer.current = setTimeout(() => setBusyLabel(null), 90_000);
        } else {
          setBusyLabel(null);
        }
      }
    );
  }, [onAction]);

  // Agent asks the app to collect passenger details on screen.
  useEffect(() => {
    return onAction('request_details', () => setFormOpen(true));
  }, [onAction]);

  // Agent opens the PayPal payment panel for the final batched charge.
  useEffect(() => {
    return onAction(
      'request_payment',
      (p: { amount?: number; summary?: string }) => {
        setPayment({ amount: Number(p?.amount) || 0, summary: p?.summary || 'Your trip' });
      }
    );
  }, [onAction]);

  const toggleDemo = () => {
    setDemoMode((d) => {
      const on = !d;
      if (on) {
        // Stash the real call state so toggling demo never destroys it.
        preDemo.current = { trip, busyLabel };
        setTrip(DEMO_TRIP);
      } else {
        setTrip(preDemo.current?.trip ?? EMPTY_TRIP);
        setBusyLabel(preDemo.current?.busyLabel ?? null);
        preDemo.current = null;
      }
      setFormOpen(false);
      setPayment(null);
      return on;
    });
  };

  const handleFormSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const details = Object.fromEntries(
      new FormData(e.currentTarget)
    ) as Record<string, string>;
    setFormOpen(false);
    triggerFlash();
    // Remember the traveler so future sessions prefill instead of re-asking.
    setProfile(details);
    try {
      localStorage.setItem('vb_profile', JSON.stringify(details));
    } catch {
      /* storage full/blocked — non-fatal */
    }
    logEvent(sessionRef.current, 'form_submit', { fields: Object.keys(details) });
    if (isConnected) {
      try {
        await sendAction('passenger_details', details);
      } catch {
        // agent will nudge again if it never arrives
      }
    }
  };

  // Mock PayPal charge. We only ever report success/amount back to the agent —
  // no card, bank, or account detail is collected, transmitted, or logged.
  const handlePay = async () => {
    if (!payment) return;
    setPaying(true);
    await new Promise((r) => setTimeout(r, 1400)); // simulate provider redirect
    const amount = payment.amount;
    setPaying(false);
    setPayment(null);
    triggerFlash();
    logEvent(sessionRef.current, 'payment_result', { status: 'success', amount });
    if (isConnected) {
      try {
        await sendAction('payment_result', { status: 'success', amount });
      } catch {
        /* non-fatal */
      }
    }
  };

  const handlePayCancel = async () => {
    const amount = payment?.amount ?? 0;
    setPayment(null);
    logEvent(sessionRef.current, 'payment_result', { status: 'cancelled', amount });
    if (isConnected) {
      try {
        await sendAction('payment_result', { status: 'cancelled', amount });
      } catch {
        /* non-fatal */
      }
    }
  };

  const handleMicPress = () => {
    if (isBusy) return;
    if (state === ConnectionState.Disconnected) connect();
    else toggleMicrophone();
  };

  // Barge-in: cut the agent's current reply off immediately, then re-open the
  // floor so the next user turn is heard (stop_talking mutes until start_talking).
  const handleInterrupt = async () => {
    try {
      await sendAction('stop_talking', { mode: 'immediate' });
      await sendAction('start_talking', {});
      logEvent(sessionRef.current, 'user_interrupt', {});
    } catch {
      // non-fatal — worst case the agent finishes its sentence
    }
  };

  const awaitingUser = formOpen || payment != null;

  return (
    <div
      className={`screen ${awaitingUser ? 'waiting' : busyLabel ? 'busy' : ''} ${
        flash ? 'flash' : ''
      }`}
    >
      {/* Amber wash while the agent works; violet wash while it waits on you;
          brief red pulse when the agent accepts something from the user */}
      <div className="busy-veil" aria-hidden />
      <div className="waiting-veil" aria-hidden />
      <div className="flash-veil" aria-hidden />

      {/* Rotating particle globe; flight legs draw as arcs once booked */}
      <Globe legs={trip.flight.legs} />

      {/* Top-center identity pill */}
      <header className="brand">
        <span className="brand-icon">
          <MicIcon size={16} />
        </span>
        <span>
          <strong>Budget Travel Agent</strong>
          <small>Powered by Vocal Bridge</small>
        </span>
      </header>

      {/* Saved traveler profile */}
      <button
        className="pill profile-btn"
        onClick={() => setProfileOpen((o) => !o)}
        title="Saved traveler details"
      >
        👤 {profile?.full_name?.split(' ')[0] ?? 'Profile'}
      </button>
      {profileOpen && (
        <div className="card profile-panel">
          <h2>Saved Traveler</h2>
          {profile ? (
            <>
              <Row label="Name" value={profile.full_name || '--'} />
              <Row label="Born" value={profile.date_of_birth || '--'} />
              <Row label="Gender" value={profile.gender || '--'} />
              <Row label="Email" value={profile.email || '--'} />
              <Row label="Phone" value={profile.phone || '--'} />
              <button
                className="pill pill-btn profile-clear"
                onClick={() => {
                  setProfile(null);
                  try {
                    localStorage.removeItem('vb_profile');
                  } catch {}
                }}
              >
                Clear saved details
              </button>
            </>
          ) : (
            <p className="muted">
              Nothing saved yet — details you submit in the booking form are
              remembered here.
            </p>
          )}
        </div>
      )}

      {/* Activity chip: what the agent is doing, or what it needs from you */}
      <div className={`activity ${awaitingUser ? 'show your-turn' : busyLabel ? 'show' : ''}`}>
        {formOpen ? (
          <>✍ Your turn — fill in your details below</>
        ) : payment ? (
          <>💳 Your turn — confirm payment below</>
        ) : (
          <>
            <span className="spinner" />
            {busyLabel ?? ''}…
          </>
        )}
      </div>

      {/* Passenger details form, opened by the agent */}
      {formOpen && (
        <div className="form-overlay">
          <form className="card detail-form" onSubmit={handleFormSubmit}>
            <h2>Booking Details</h2>
            <p className="form-hint">
              Faster than spelling it out loud — the agent keeps going while you
              type.
            </p>
            <label>
              Full name
              <input
                name="full_name"
                required
                autoComplete="name"
                defaultValue={profile?.full_name ?? ''}
              />
            </label>
            <div className="form-grid">
              <label>
                Date of birth
                <input
                  name="date_of_birth"
                  type="date"
                  required
                  defaultValue={profile?.date_of_birth ?? ''}
                />
              </label>
              <label>
                Gender
                <select name="gender" defaultValue={profile?.gender ?? ''}>
                  <option value="" disabled>
                    Select…
                  </option>
                  <option>Male</option>
                  <option>Female</option>
                  <option>Other / prefer not to say</option>
                </select>
              </label>
            </div>
            <div className="form-grid">
              <label>
                Email <span className="opt">(optional)</span>
                <input
                  name="email"
                  type="email"
                  autoComplete="email"
                  defaultValue={profile?.email ?? ''}
                />
              </label>
              <label>
                Phone <span className="opt">(optional)</span>
                <input
                  name="phone"
                  type="tel"
                  autoComplete="tel"
                  defaultValue={profile?.phone ?? ''}
                />
              </label>
            </div>
            <button type="submit" className="form-submit">
              Send to agent
            </button>
          </form>
        </div>
      )}

      {/* PayPal payment panel — card details live entirely with the provider */}
      {payment && (
        <div className="form-overlay">
          <div className="card pay-panel">
            <h2>Confirm & Pay</h2>
            <p className="pay-summary">{payment.summary}</p>
            <div className="pay-amount">${payment.amount.toFixed(2)}</div>
            <button
              className="paypal-btn"
              onClick={handlePay}
              disabled={paying}
            >
              {paying ? (
                <span className="spinner light" />
              ) : (
                <>
                  <em>Pay</em>
                  <strong>Pal</strong>
                </>
              )}
            </button>
            <button
              className="pay-cancel"
              onClick={handlePayCancel}
              disabled={paying}
            >
              Cancel
            </button>
            <p className="pay-note">
              Card details are handled by PayPal — never seen by this app or the
              agent.
            </p>
          </div>
        </div>
      )}

      {/* Left HUD: trip budget + booking status */}
      <aside className="panel panel-left">
        <TripPanel trip={trip} />
      </aside>

      {/* Right HUD: agent conversation */}
      <aside className="panel panel-right">
        <ConversationPanel
          transcript={transcript}
          listening={listening}
          connected={isConnected}
        />
      </aside>

      {/* Bottom-center voice controls */}
      <footer className="dock">
        {error && <p className="error">{error.message}</p>}
        <div className="dock-row">
          <span className={`pill status-pill ${isConnected ? 'live' : ''}`}>
            <span className="pip" />
            {isConnected ? 'Live' : isBusy ? 'Connecting…' : 'Offline'}
          </span>

          {isConnected && (
            <button className="pill pill-btn end" onClick={() => disconnect()}>
              End
            </button>
          )}

          <button
            className={`mic-btn ${isConnected ? 'on' : ''} ${
              listening ? 'listening' : ''
            }`}
            onClick={handleMicPress}
            disabled={isBusy}
            aria-label={
              !isConnected
                ? 'Start voice session'
                : isMicrophoneEnabled
                  ? 'Mute microphone'
                  : 'Unmute microphone'
            }
          >
            <MicIcon size={30} muted={isConnected && !isMicrophoneEnabled} />
          </button>

          {isConnected && (
            <button
              className="pill pill-btn interrupt"
              onClick={handleInterrupt}
              title="Cut the agent off and take the floor"
            >
              ◼ Interrupt
            </button>
          )}

          <button
            className={`pill pill-btn ${demoMode ? 'active' : ''}`}
            onClick={toggleDemo}
          >
            Demo Mode
          </button>
        </div>
        <p className="hint">
          {isConnected
            ? isMicrophoneEnabled
              ? 'Just talk — tap the mic to mute'
              : 'Mic muted — tap to unmute'
            : 'Tap the mic and plan your whole trip in one conversation'}
        </p>
      </footer>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Left panel — budget + bookings, styled like a heads-up display
// ---------------------------------------------------------------------------

function TripPanel({ trip }: { trip: TripState }) {
  const remaining =
    trip.cap != null && trip.spent != null ? trip.cap - trip.spent : null;

  return (
    <>
      <section className="card">
        <h2>
          <span className="card-icon budget">$</span> Trip Budget
        </h2>
        <Row label="Total Cap" value={money(trip.cap)} />
        <Row label="Spent" value={money(trip.spent)} />
        <Row
          label="Remaining"
          value={money(remaining)}
          accent={remaining != null}
        />
      </section>

      <section className="card">
        <h2>
          <span className="card-icon booking">✈</span> Bookings
        </h2>
        <BookingRow name="Flight" info={trip.flight} />
        <BookingRow name="Transport" info={trip.transport} />
        <BookingRow name="Lodging" info={trip.lodging} />
        <BookingRow name="Dining" info={trip.dining} />
      </section>

      <section className="card streak">
        <h2>🧭 Trade-offs Negotiated</h2>
        <div className="dots">
          {[0, 1, 2].map((i) => (
            <span key={i} className={`streak-dot ${i < trip.tradeoffs ? 'lit' : ''}`} />
          ))}
        </div>
      </section>
    </>
  );
}

function Row({
  label,
  value,
  accent,
}: {
  label: string;
  value: React.ReactNode;
  accent?: boolean;
}) {
  return (
    <div className="row">
      <span className="row-label">{label}</span>
      <span className={`row-value ${accent ? 'accent' : ''}`}>{value}</span>
    </div>
  );
}

function BookingRow({ name, info }: { name: string; info: ComponentInfo }) {
  // Route line for flights ("SJC → IAH → EWR"), otherwise the label as-is.
  const detail =
    info.legs && info.legs.length > 0
      ? [info.legs[0].from, ...info.legs.map((l) => l.to)].join(' → ')
      : info.label;

  return (
    <div className="booking-row">
      <div className="row">
        <span className="row-label">{name}</span>
        <span className="booking-right">
          {info.price != null && (
            <span className="row-value price">${formatMoney(info.price)}</span>
          )}
          <Status s={info.status} />
        </span>
      </div>
      {info.status !== 'pending' && detail && (
        <div className="booking-detail">{detail}</div>
      )}
    </div>
  );
}

function Status({ s }: { s: ComponentStatus }) {
  if (s === 'booked') return <span className="chip booked">Booked</span>;
  if (s === 'declined') return <span className="chip declined">Declined</span>;
  return <span className="chip">--</span>;
}

function formatMoney(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

function money(n: number | null): string {
  return n == null ? '--' : `$${n}`;
}

// ---------------------------------------------------------------------------
// Right panel — live conversation with the agent
// ---------------------------------------------------------------------------

function ConversationPanel({
  transcript,
  listening,
  connected,
}: {
  transcript: { role: string; text: string }[];
  listening: boolean;
  connected: boolean;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [transcript.length]);

  return (
    <>
      <div className="convo-head">
        <span className="brand-icon small">
          <MicIcon size={13} />
        </span>
        <strong>Trip Check-in</strong>
      </div>

      <div className="bubbles" ref={scrollRef}>
        {transcript.length === 0 ? (
          <div className="bubble agent">
            <small>Agent</small>
            Ready when you are — one call, whole trip booked: flight, stay,
            getting around, and food.
          </div>
        ) : (
          transcript.map((entry, i) => (
            <div key={i} className={`bubble ${entry.role}`}>
              <small>{entry.role === 'user' ? 'You' : 'Agent'}</small>
              {entry.text}
            </div>
          ))
        )}
      </div>

      {connected && (
        <span className={`pill listen-pill ${listening ? 'live' : ''}`}>
          <span className="pip" />
          {listening ? 'Listening…' : 'Mic muted'}
        </span>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Center-stage globe: MapLibre GL globe projection with real geography,
// restyled to the app's dark palette. Booked flight legs render as glowing
// great-circle routes with airport markers; idle globes slowly rotate.
// ---------------------------------------------------------------------------

function legsToRouteData(legs: FlightLeg[]) {
  const routes: GeoJSON.Feature[] = [];
  const airports: GeoJSON.Feature[] = [];
  for (const leg of legs) {
    if (leg.from_lat == null || leg.to_lat == null) continue;
    const from: [number, number] = [leg.from_lng ?? 0, leg.from_lat];
    const to: [number, number] = [leg.to_lng ?? 0, leg.to_lat];
    routes.push({
      type: 'Feature',
      properties: {},
      geometry: { type: 'LineString', coordinates: greatCircle(from, to) },
    });
    airports.push(
      {
        type: 'Feature',
        properties: { destination: false },
        geometry: { type: 'Point', coordinates: from },
      },
      {
        type: 'Feature',
        properties: { destination: true },
        geometry: { type: 'Point', coordinates: to },
      }
    );
  }
  return {
    routes: { type: 'FeatureCollection' as const, features: routes },
    airports: { type: 'FeatureCollection' as const, features: airports },
  };
}

// Spherical interpolation between two lng/lat points, longitudes unwrapped so
// date-line-crossing routes stay continuous (per the MapLibre reference impl).
function greatCircle(
  a: [number, number],
  b: [number, number],
  steps = 128
): [number, number][] {
  const toVec = ([lng, lat]: [number, number]) => {
    const la = (lat * Math.PI) / 180;
    const lo = (lng * Math.PI) / 180;
    return [
      Math.cos(la) * Math.cos(lo),
      Math.cos(la) * Math.sin(lo),
      Math.sin(la),
    ];
  };
  const A = toVec(a);
  const B = toVec(b);
  const dot = Math.max(-1, Math.min(1, A[0] * B[0] + A[1] * B[1] + A[2] * B[2]));
  const om = Math.acos(dot);
  const so = Math.sin(om);
  const out: [number, number][] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    let x, y, z;
    if (so < 1e-7) {
      x = A[0] + (B[0] - A[0]) * t;
      y = A[1] + (B[1] - A[1]) * t;
      z = A[2] + (B[2] - A[2]) * t;
    } else {
      const s1 = Math.sin((1 - t) * om) / so;
      const s2 = Math.sin(t * om) / so;
      x = s1 * A[0] + s2 * B[0];
      y = s1 * A[1] + s2 * B[1];
      z = s1 * A[2] + s2 * B[2];
    }
    const m = Math.hypot(x, y, z) || 1;
    let lng = (Math.atan2(y / m, x / m) * 180) / Math.PI;
    const lat = (Math.asin(Math.max(-1, Math.min(1, z / m))) * 180) / Math.PI;
    if (out.length) {
      const prev = out[out.length - 1][0];
      while (lng - prev > 180) lng -= 360;
      while (lng - prev < -180) lng += 360;
    }
    out.push([lng, lat]);
  }
  return out;
}

function Globe({ legs }: { legs?: FlightLeg[] }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const readyRef = useRef(false);
  const spinRef = useRef(true);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const map = new maplibregl.Map({
      container,
      style: 'https://demotiles.maplibre.org/style.json',
      center: [-40, 25],
      zoom: 1.15,
      interactive: false,
      attributionControl: false,
      antialias: true,
    });
    mapRef.current = map;

    map.on('style.load', () => {
      map.setProjection({ type: 'globe' });

      // Restyle the demo tiles to the app's dark palette
      for (const layer of map.getStyle().layers ?? []) {
        if (layer.type === 'symbol') {
          map.setLayoutProperty(layer.id, 'visibility', 'none');
        } else if (layer.type === 'background') {
          map.setPaintProperty(layer.id, 'background-color', '#0a1424');
          map.setPaintProperty(layer.id, 'background-opacity', 0.0);
        } else if (layer.type === 'fill') {
          map.setPaintProperty(layer.id, 'fill-color', '#16233c');
          map.setPaintProperty(layer.id, 'fill-opacity', 0.95);
        } else if (layer.type === 'line') {
          map.setPaintProperty(layer.id, 'line-color', '#2b3f63');
          map.setPaintProperty(layer.id, 'line-opacity', 0.55);
        }
      }

      map.addSource('routes', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      map.addSource('airports', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });

      map.addLayer({
        id: 'routes-glow',
        type: 'line',
        source: 'routes',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#34d399',
          'line-width': 6,
          'line-opacity': 0.25,
          'line-blur': 4,
        },
      });
      map.addLayer({
        id: 'routes',
        type: 'line',
        source: 'routes',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#34d399',
          'line-width': 2.2,
          'line-opacity': 0.95,
        },
      });
      map.addLayer({
        id: 'airports-halo',
        type: 'circle',
        source: 'airports',
        paint: {
          'circle-radius': 7,
          'circle-color': '#34d399',
          'circle-opacity': 0.25,
        },
      });
      map.addLayer({
        id: 'airports',
        type: 'circle',
        source: 'airports',
        paint: {
          'circle-radius': 3.5,
          'circle-color': [
            'case',
            ['get', 'destination'],
            '#34d399',
            '#60a5fa',
          ],
          'circle-stroke-width': 1,
          'circle-stroke-color': '#0a1424',
        },
      });

      readyRef.current = true;
    });

    // Idle rotation — pauses once a route is being framed
    let raf = 0;
    const spin = () => {
      if (spinRef.current && readyRef.current && !map.isMoving()) {
        const c = map.getCenter();
        map.jumpTo({ center: [c.lng + 0.04, c.lat] });
      }
      raf = requestAnimationFrame(spin);
    };
    raf = requestAnimationFrame(spin);

    return () => {
      cancelAnimationFrame(raf);
      map.remove();
      mapRef.current = null;
      readyRef.current = false;
    };
  }, []);

  // Push legs into the map whenever they change
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const apply = () => {
      const { routes, airports } = legsToRouteData(legs ?? []);
      (map.getSource('routes') as maplibregl.GeoJSONSource)?.setData(routes);
      (map.getSource('airports') as maplibregl.GeoJSONSource)?.setData(
        airports
      );

      if (routes.features.length > 0) {
        spinRef.current = false;
        const coords = routes.features.flatMap(
          (f) => (f.geometry as GeoJSON.LineString).coordinates
        ) as [number, number][];
        const bounds = coords.reduce(
          (acc, c) => acc.extend(c),
          new maplibregl.LngLatBounds(coords[0], coords[0])
        );
        map.fitBounds(bounds, {
          padding: 90,
          maxZoom: 3.4,
          duration: 1600,
          essential: true,
        });
      } else {
        map.easeTo({ zoom: 1.15, duration: 1200 });
        spinRef.current = true;
      }
    };

    if (readyRef.current) apply();
    else map.once('style.load', () => setTimeout(apply, 0));
  }, [legs]);

  return (
    <div className="globe-wrap" aria-hidden>
      <div ref={containerRef} className="globe-canvas" />
    </div>
  );
}

// ---------------------------------------------------------------------------

function MicIcon({ size, muted }: { size: number; muted?: boolean }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="9" y="2" width="6" height="12" rx="3" />
      <path d="M5 10v1a7 7 0 0 0 14 0v-1" />
      <line x1="12" y1="18" x2="12" y2="22" />
      {muted && <line x1="3" y1="3" x2="21" y2="21" stroke="#f87171" />}
    </svg>
  );
}
