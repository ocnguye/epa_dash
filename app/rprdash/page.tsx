"use client";

import React, { useEffect, useState, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import RprTable from '../../components/RprTable';
import Rpr4Compare, { type RprCohortResult } from '../../components/Rpr4Compare';
import RprCohortChart from '../../components/RprCohortChart';
import RprBreakdown from '../../components/RprBreakdown';
import DashboardToggle from '../../components/DashboardToggle';
import SignOutButton from '@/components/SignOutButton';

type Row = Record<string, any>;

export default function RprDashPage() {
    const [rows, setRows] = useState<Row[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [user, setUser] = useState<any | null>(null);
    const router = useRouter();
    
    // Keep cohort-specific score separate so changing cohort filter does NOT
    // trigger page-wide refreshes. cohortScore applies only to the Cohort
    // chart and the Compare control; Breakdown and the Table remain
    // independently controlled.
    const [cohortScore, setCohortScore] = useState<number | null>(4);

    // One /api/rpr/cohort request per score, shared by the Cohort chart and the
    // Compare card (they used to fetch /api/rpr/cohort and /api/rpr/aggregate separately).
    const [cohortResult, setCohortResult] = useState<RprCohortResult>({ loading: true, error: null, data: null });
    useEffect(() => {
        let mounted = true;
        setCohortResult(prev => ({ ...prev, loading: true, error: null }));
        const url = `/api/rpr/cohort${(typeof cohortScore === 'number' && cohortScore > 0) ? `?score=${cohortScore}` : ''}`;
        fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
            .then(r => r.json())
            .then((payload) => {
                if (!mounted) return;
                if (payload && payload.success && payload.data) setCohortResult({ loading: false, error: null, data: payload.data });
                else setCohortResult({ loading: false, error: payload?.message || 'Unexpected API response', data: null });
            })
            .catch((e) => { if (mounted) setCohortResult({ loading: false, error: String(e?.message || e), data: null }); });
        return () => { mounted = false; };
    }, [cohortScore]);

    const filteredRows = useMemo(() => {
        // Timeline filter removed — return all rows for the RPR dashboard
        if (!rows || rows.length === 0) return [] as Row[];
        return rows;
    }, [rows]);

    useEffect(() => {
        let mounted = true;
    setLoading(true);
    // The table should show ALL reports for the logged-in user (no RPR score filter).
    // Only Cohort and Compare components receive the rprScore filter.
    const apiUrl = `/api/rpr`;
    console.debug('[RPR Dashboard] fetching table data (no score)', apiUrl);

    fetch(apiUrl, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
            .then(res => res.json())
            .then((payload) => {
                if (!mounted) return;
                if (payload && payload.success) {
                    setRows(payload.data || []);
                } else if (payload && !payload.success) {
                    setError(payload.message || 'API returned an error');
                } else {
                    setError('Unexpected API response');
                }
            })
            .catch((e) => {
                if (!mounted) return;
                setError(String(e?.message || e));
            })
            .finally(() => {
                if (mounted) setLoading(false);
            });
        return () => { mounted = false; };
    }, []);

    useEffect(() => {
        // fetch basic user info for header display
        let mounted = true;
        fetch('/api/user')
            .then(r => r.json())
            .then(p => {
                if (!mounted) return;
                if (p && p.success && p.user) setUser(p.user);
            })
            .catch(() => {})
        return () => { mounted = false; };
    }, []);

    return (
        <div
            style={{
                minHeight: '100vh',
                width: '100%',
                background: 'linear-gradient(135deg, #c8ceee 40%, #a7abde 100%)',
                fontFamily: 'Ubuntu, sans-serif',
                padding: 20,
                boxSizing: 'border-box',
            }}
        >
            <div style={{ maxWidth: 'calc(100vw - 40px)', margin: '0 auto' }}>
                <div style={{
                    background: '#fff',
                    borderRadius: 16,
                    padding: 24,
                    marginBottom: 20,
                    boxShadow: '0 2px 8px rgba(0,0,0,0.1)',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'flex-start',
                }}>
                    <div>
                        <h1 style={{ fontSize: 28, fontWeight: 700, margin: '0 0 8px 0', color: '#111' }}>RPR Dashboard</h1>
                        <div style={{ color: '#444', fontSize: 16 }}>
                            {user ? (
                                <>
                                    <strong>Trainee:</strong>
                                    <span>{` ${((user as any)?.preferred_name && String((user as any).preferred_name).trim()) ? String((user as any).preferred_name).trim() : user.first_name} ${user.last_name}`}</span>
                                    <span>{' | '}</span>
                                    <strong>PGY:</strong>
                                    <span>{` ${(user as any)?.pgy != null ? (user as any).pgy : ''}`}</span>
                                    <span>{' | '}</span>
                                    <strong>Specialty:</strong>
                                    <span>{` ${user.specialty ?? 'Interventional Radiology'}`}</span>
                                </>
                            ) : (
                                'Loading user info...'
                            )}
                        </div>
                    </div>
                    <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                        <div style={{ display: 'flex', alignItems: 'center' }}>
                            <DashboardToggle />
                        </div>

                        <SignOutButton
                            style={{
                                background: 'linear-gradient(135deg, #ff6b6b, #ee5a52)',
                                color: '#fff',
                                border: '1px solid rgba(55,65,81,0.08)',
                                borderRadius: 8,
                                padding: '10px 18px',
                                fontSize: 14,
                                fontWeight: 600,
                                cursor: 'pointer',
                                transition: 'all 0.12s ease',
                                boxShadow: '0 1px 2px rgba(0,0,0,0.04)',
                                display: 'flex',
                                alignItems: 'center',
                                gap: 8,
                                flexShrink: 0,
                            }}
                            title="Sign out of your account"
                            onMouseEnter={(e) => {
                                (e.currentTarget as HTMLButtonElement).style.transform = 'translateY(-1px)';
                                (e.currentTarget as HTMLButtonElement).style.boxShadow = '0 4px 8px rgba(238, 90, 82, 0.4)';
                            }}
                            onMouseLeave={(e) => {
                                (e.currentTarget as HTMLButtonElement).style.transform = 'translateY(0)';
                                (e.currentTarget as HTMLButtonElement).style.boxShadow = '0 1px 2px rgba(0,0,0,0.04)';
                            }}
                        >
                            <svg 
                                width="16" 
                                height="16" 
                                viewBox="0 0 24 24" 
                                fill="none" 
                                stroke="currentColor" 
                                strokeWidth="2" 
                                strokeLinecap="round" 
                                strokeLinejoin="round"
                            >
                                <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>
                                <polyline points="16,17 21,12 16,7"/>
                                <line x1="21" y1="12" x2="9" y2="12"/>
                            </svg>
                            Logout
                        </SignOutButton>
                    </div>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr', gap: 20 }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                        {loading ? (
                            <div style={{ padding: 20, background: '#fff', borderRadius: 8 }}>Loading…</div>
                        ) : error ? (
                            <div style={{ padding: 20, background: '#fff', borderRadius: 8, color: 'red' }}>{error}</div>
                        ) : (
                            <>
                                <div style={{ display: 'grid', gridTemplateColumns: '1fr 320px', gap: 12, alignItems: 'stretch', marginTop: 8 }}>
                                    <div style={{ minWidth: 0, minHeight: 520, height: '100%' }}>
                                        <RprCohortChart score={cohortScore} result={cohortResult} />
                                    </div>
                                    <div style={{ minHeight: 560, height: '100%' }}>
                                        <Rpr4Compare score={cohortScore} setScore={setCohortScore} result={cohortResult} />
                                    </div>
                                </div>

                                <div style={{ marginTop: 12, display: 'grid', gridTemplateColumns: '720px 1fr', gap: 12, alignItems: 'stretch' }}>
                                    <div style={{ minHeight: 560, height: '100%' }}>
                                        <RprBreakdown />
                                    </div>
                                    <div style={{ minHeight: 560, height: '100%' }}>
                                        <RprTable rows={filteredRows} user={user} />
                                    </div>
                                </div>
                            </>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}
