// app/api/voice-token/route.ts
//
// Backend proxy for Vocal Bridge access tokens. The browser SDK calls this
// endpoint (via `auth: { tokenUrl: '/api/voice-token' }`); this route attaches
// the secret API key and forwards to Vocal Bridge, so the key never reaches the
// client. Both POST (what the SDK uses) and GET (handy for a quick curl check)
// are supported.
import { NextRequest, NextResponse } from 'next/server';

const VOCAL_BRIDGE_URL = 'https://vocalbridgeai.com';

// Always run on the server at request time — never statically cached.
export const dynamic = 'force-dynamic';

async function issueToken(participantName: string) {
  const apiKey = process.env.VOCAL_BRIDGE_API_KEY;
  if (!apiKey) {
    return NextResponse.json(
      { error: 'VOCAL_BRIDGE_API_KEY is not set on the server' },
      { status: 500 }
    );
  }

  const headers: Record<string, string> = {
    'X-API-Key': apiKey,
    'Content-Type': 'application/json',
  };

  // Account-level keys must name the target agent; agent-scoped keys don't.
  if (process.env.VOCAL_BRIDGE_AGENT_ID) {
    headers['X-Agent-Id'] = process.env.VOCAL_BRIDGE_AGENT_ID;
  }

  const upstream = await fetch(`${VOCAL_BRIDGE_URL}/api/v1/token`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ participant_name: participantName }),
    cache: 'no-store',
  });

  const data = await upstream.json().catch(() => ({}));

  if (!upstream.ok) {
    // Surface the upstream status so the SDK can map it (401/403/404 etc.).
    // Vocal Bridge returns the reason under `detail`; older shapes use `error`.
    const message = data?.detail ?? data?.error ?? 'Failed to get voice token';
    console.error('[voice-token] upstream error', upstream.status, message);
    return NextResponse.json({ error: message }, { status: upstream.status });
  }

  return NextResponse.json(data);
}

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => ({}));
  return issueToken(body?.participant_name || 'Web User');
}

export async function GET(request: NextRequest) {
  const name = request.nextUrl.searchParams.get('participant_name') || 'Web User';
  return issueToken(name);
}
