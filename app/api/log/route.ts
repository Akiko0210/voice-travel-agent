// app/api/log/route.ts
//
// Conversation logger. The client fires one POST per event (transcript line,
// agent action, connection state change, error); each is appended as an NDJSON
// line to logs/conversation-YYYY-MM-DD.ndjson so stalls and dropped turns can
// be diagnosed after the fact.
import { NextRequest, NextResponse } from 'next/server';
import { appendFile, mkdir } from 'fs/promises';
import path from 'path';

export const dynamic = 'force-dynamic';

const LOG_DIR = path.join(process.cwd(), 'logs');

export async function POST(request: NextRequest) {
  try {
    const event = await request.json();
    const line =
      JSON.stringify({
        logged_at: new Date().toISOString(),
        ...event,
      }) + '\n';

    await mkdir(LOG_DIR, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    await appendFile(path.join(LOG_DIR, `conversation-${day}.ndjson`), line);

    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error('[log] failed to append', err);
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
