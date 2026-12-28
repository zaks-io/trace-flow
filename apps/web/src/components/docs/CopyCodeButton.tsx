'use client';

import { useEffect, useRef, useState } from 'react';
import { AlertCircle, Check, Copy } from 'lucide-react';

type CopyCodeButtonProps = {
  code: string;
};

type CopyStatus = 'idle' | 'copied' | 'manual';

export function CopyCodeButton({ code }: CopyCodeButtonProps) {
  const [status, setStatus] = useState<CopyStatus>('idle');
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const attemptRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      attemptRef.current += 1;
      if (resetTimerRef.current !== null) {
        clearTimeout(resetTimerRef.current);
        resetTimerRef.current = null;
      }
      setStatus('idle');
    };
  }, []);

  const scheduleReset = (delayMs: number) => {
    if (resetTimerRef.current !== null) {
      clearTimeout(resetTimerRef.current);
    }
    resetTimerRef.current = setTimeout(() => {
      if (mountedRef.current) {
        setStatus('idle');
      }
      resetTimerRef.current = null;
    }, delayMs);
  };

  const handleCopy = async () => {
    const attemptId = ++attemptRef.current;
    const writeText =
      typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function'
        ? navigator.clipboard.writeText.bind(navigator.clipboard)
        : null;

    if (!writeText) {
      setStatus('manual');
      scheduleReset(6000);
      return;
    }

    try {
      await writeText(code);
      if (!mountedRef.current || attemptRef.current !== attemptId) return;
      setStatus('copied');
      scheduleReset(2000);
    } catch {
      if (!mountedRef.current || attemptRef.current !== attemptId) return;
      setStatus('manual');
      scheduleReset(6000);
    }
  };

  return (
    <div className="inline-flex flex-wrap items-center justify-end gap-2">
      <button
        type="button"
        onClick={() => void handleCopy()}
        className="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-white/5 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {status === 'copied' ? (
          <>
            <Check className="h-3.5 w-3.5 text-[oklch(0.7_0.18_145)]" aria-hidden="true" />
            <span>Copied</span>
          </>
        ) : status === 'manual' ? (
          <>
            <AlertCircle className="h-3.5 w-3.5 text-amber-400" aria-hidden="true" />
            <span>Copy unavailable</span>
          </>
        ) : (
          <>
            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Copy</span>
          </>
        )}
      </button>
      <span role="status" aria-live="polite" className="text-xs text-muted-foreground">
        {status === 'manual' ? 'Select text and press Ctrl/Cmd+C.' : ''}
      </span>
    </div>
  );
}
