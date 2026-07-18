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

import {
  type ComponentInfo,
  type ComponentStatus,
  type FlightLeg,
  type Itinerary,
  type Phase,
  type TripState,
  EMPTY_TRIP,
  formatMoney,
  isPhase,
  legsToRouteData,
  normalizeComponent,
  normalizeItinerary,
} from './lib/trip';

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
  // Which planning phase the agent is in — drives the center-stage visual.
  const [phase, setPhase] = useState<Phase>('flight');
  // Final concrete plan, sent by the agent after payment succeeds.
  const [itinerary, setItinerary] = useState<Itinerary | null>(null);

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
    return () => {
      client.off('agentAction', handler);
    };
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

  // Agent announces which planning phase it's entering.
  useEffect(() => {
    return onAction('phase', (p: { phase?: unknown }) => {
      if (isPhase(p?.phase)) setPhase(p.phase);
    });
  }, [onAction]);

  // Final concrete activity list, after payment.
  useEffect(() => {
    return onAction('itinerary', (p: unknown) => {
      const parsed = normalizeItinerary(p);
      if (parsed) setItinerary(parsed);
    });
  }, [onAction]);

  // Demo helper: keys 1–4 switch the center-stage phase, key 5 shows a
  // sample itinerary. Active only while Demo Mode is on.
  useEffect(() => {
    if (!demoMode) return;
    const onKey = (e: KeyboardEvent) => {
      const map: Record<string, Phase> = {
        '1': 'flight',
        '2': 'transport',
        '3': 'lodging',
        '4': 'dining',
      };
      if (map[e.key]) setPhase(map[e.key]);
      if (e.key === '5') {
        setItinerary({
          items: [
            { title: 'United SJC → EWR', detail: 'Jul 21, 7:00 AM · carry-on included', price: 254.2 },
            { title: '7-Day MetroCard', detail: 'Airport → Battery Park ferry', price: 34 },
            { title: 'Statue of Liberty', detail: 'Ferry from Battery Park — book at the dock' },
            { title: "Katz's Delicatessen", detail: 'The one “worth it” meal', price: 45 },
          ],
          total: 333.2,
        });
      }
      if (e.key === '0') setItinerary(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [demoMode]);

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

      {/* Center stage: interactive earth during flight phase, themed icons
          for the other phases. The map stays mounted so its state survives. */}
      <div className={`stage ${phase === 'flight' ? '' : 'stage-hidden'}`}>
        <Globe legs={trip.flight.legs} />
      </div>
      {phase !== 'flight' && <PhaseStage phase={phase} />}

      {/* Final concrete plan, shown once the agent sends it after payment */}
      {itinerary && (
        <div className="form-overlay">
          <div className="card itinerary-card">
            <button
              className="itinerary-close"
              onClick={() => setItinerary(null)}
              aria-label="Close itinerary"
            >
              ✕
            </button>
            <h2>Your Trip, Locked In</h2>
            <ol className="itinerary-list">
              {itinerary.items.map((item, i) => (
                <li key={i}>
                  <div className="itinerary-line">
                    <strong>{item.title}</strong>
                    {item.price != null && (
                      <span className="row-value price">
                        ${formatMoney(item.price)}
                      </span>
                    )}
                  </div>
                  {item.detail && <small>{item.detail}</small>}
                </li>
              ))}
            </ol>
            {itinerary.total != null && (
              <div className="itinerary-total">
                <span>Total paid</span>
                <span className="row-value accent">
                  ${formatMoney(itinerary.total)}
                </span>
              </div>
            )}
          </div>
        </div>
      )}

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
  transcript: readonly { role: string; text: string }[];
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
      interactive: true,
      attributionControl: false,
    });
    mapRef.current = map;

    // User interaction pauses the idle spin; it resumes after 8s of quiet.
    let lastTouch = 0;
    const markInteract = () => {
      lastTouch = Date.now();
    };
    container.addEventListener('pointerdown', markInteract);
    container.addEventListener('wheel', markInteract, { passive: true });
    const interactedRecently = () => Date.now() - lastTouch < 8000;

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

    // Idle rotation — pauses while a route is framed or the user is driving
    let raf = 0;
    const spin = () => {
      if (
        spinRef.current &&
        readyRef.current &&
        !map.isMoving() &&
        !interactedRecently()
      ) {
        const c = map.getCenter();
        map.jumpTo({ center: [c.lng + 0.04, c.lat] });
      }
      raf = requestAnimationFrame(spin);
    };
    raf = requestAnimationFrame(spin);

    return () => {
      cancelAnimationFrame(raf);
      container.removeEventListener('pointerdown', markInteract);
      container.removeEventListener('wheel', markInteract);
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
// Non-flight phase visuals: large line-art icons in the app palette with a
// soft glow, one per booking phase (car / building / restaurant).
// ---------------------------------------------------------------------------

const PHASE_META: Record<
  Exclude<Phase, 'flight'>,
  { caption: string; art: React.ReactNode }
> = {
  transport: {
    caption: 'Getting you around',
    art: (
      <svg viewBox="0 0 120 120" className="stage-art">
        <path d="M18 72 L24 52 Q26 46 33 46 L83 46 Q89 46 92 52 L100 68" />
        <path d="M12 72 Q10 84 20 86 L100 86 Q110 84 108 72 L100 68 L20 68 Z" />
        <circle cx="34" cy="88" r="9" />
        <circle cx="86" cy="88" r="9" />
        <path d="M58 46 L58 68" className="accent" />
        <path d="M24 78 L36 78" className="accent" />
        <path d="M84 78 L96 78" className="accent" />
      </svg>
    ),
  },
  lodging: {
    caption: 'Finding your stay',
    art: (
      <svg viewBox="0 0 120 120" className="stage-art">
        <path d="M28 100 L28 30 Q28 24 34 24 L74 24 Q80 24 80 30 L80 100" />
        <path d="M80 54 L96 54 Q102 54 102 60 L102 100" />
        <path d="M16 100 L112 100" />
        <path d="M40 38 L50 38 M58 38 L68 38 M40 52 L50 52 M58 52 L68 52 M40 66 L50 66 M58 66 L68 66" className="accent" />
        <path d="M88 66 L94 66 M88 80 L94 80" className="accent" />
        <path d="M48 100 L48 84 Q48 82 50 82 L58 82 Q60 82 60 84 L60 100" />
      </svg>
    ),
  },
  dining: {
    caption: 'Booking the food',
    art: (
      <svg viewBox="0 0 120 120" className="stage-art">
        <path d="M38 22 L38 50 Q38 58 30 58 Q22 58 22 50 L22 22" />
        <path d="M30 22 L30 98" />
        <path d="M84 22 Q72 26 72 46 Q72 62 84 62 L84 98" />
        <path d="M84 22 L84 62" className="accent" />
        <circle cx="57" cy="74" r="5" className="accent" />
      </svg>
    ),
  },
};

function PhaseStage({ phase }: { phase: Exclude<Phase, 'flight'> }) {
  const meta = PHASE_META[phase];
  return (
    <div className="stage phase-stage" aria-hidden>
      <div className="stage-inner">
        {meta.art}
        <p className="stage-caption">{meta.caption}</p>
      </div>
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
