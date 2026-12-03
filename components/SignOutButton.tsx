'use client';

import type { ButtonHTMLAttributes } from 'react';
import { useRouter } from 'next/navigation';

// Ends the session and returns to the login page. Pages pass their own
// className/style/title/hover handlers/children so the button matches their
// header; only the click behaviour is fixed here.
export default function SignOutButton({
  style,
  children,
  ...rest
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick'> = {}) {
  const router = useRouter();

  return (
    <button
      type="button"
      {...rest}
      onClick={async () => {
        try { await fetch('/api/logout', { method: 'POST' }); }
        finally { router.push('/'); }
      }}
      style={style ?? {
        background: 'transparent',
        border: 'none',
        color: '#4b5563',
        fontSize: 14,
        fontWeight: 600,
        cursor: 'pointer',
        fontFamily: 'inherit',
        textDecoration: 'underline',
      }}
    >
      {children ?? 'Sign out'}
    </button>
  );
}
