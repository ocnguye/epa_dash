import { NextResponse } from 'next/server';
import { requireUser, AuthError, type AuthedUser } from '@/lib/requireUser';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const fail = (message: string, status: number) =>
    NextResponse.json({ success: false, message }, { status });

const authResponse = (err: unknown) =>
    err instanceof AuthError ? fail(err.message, err.status) : null;

const userJson = (u: {
    user_id: number; username: string; first_name: string | null; last_name: string | null;
    preferred_name: string | null; role: string | null; pgy: number | null;
}) => ({
    user_id: Number(u.user_id),
    username: u.username,
    first_name: u.first_name ?? null,
    last_name: u.last_name ?? null,
    preferred_name: u.preferred_name ?? null,
    role: u.role ?? null,
    pgy: u.pgy == null ? null : Number(u.pgy),
});

const fromAuthed = (me: AuthedUser) => userJson({
    user_id: me.userId, username: me.username, first_name: me.firstName, last_name: me.lastName,
    preferred_name: me.preferredName, role: me.role, pgy: me.pgy,
});

export async function GET() {
    try {
        // requireUser already loaded the profile row; no second query needed.
        const me = await requireUser();
        return NextResponse.json({ success: true, user: fromAuthed(me) });
    } catch (err) {
        const r = authResponse(err);
        if (r) return r;
        console.error('User fetch error:', (err as Error).message);
        return fail('Server error', 500);
    }
}
