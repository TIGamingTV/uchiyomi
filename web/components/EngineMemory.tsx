'use client';
// Admin -> Sources, the extension engine's strip: its memory settings, under the engine and Cloudflare helper tiles.
//
// Only for a low-memory engine image (SUWAYOMI_IMAGE, docs/extensions.md#memory), whose supervisor starts the engine
// without Chromium until a site needs a WebView and can stop it while nothing uses it. The standard image has none of
// this, and the status route then sends no `memory`: nothing is shown. GET/POST /api/admin/extensions/memory; the
// change is saved by the engine's supervisor and replaces the container's own settings until reset.
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { t as tr } from '@/lib/i18n';
import { bytes } from '@/lib/format';
import { msgOf } from '@/components/ConfirmDialog';
import { Switch } from '@/components/Switch';
import { StatusMark } from '@/components/StatusMark';
import type { EngineMemory as Memory, MemorySettings } from '@/lib/engineSetup';

/** The sleep delays offered; a value set elsewhere (SUWAYOMI_IDLE_MINUTES) is offered too. */
export const IDLE_CHOICES = [5, 10, 15, 30, 60, 120];

export function idleChoices(current: number): number[] {
  return IDLE_CHOICES.includes(current) ? IDLE_CHOICES : [...IDLE_CHOICES, current].sort((a, b) => a - b);
}

/** The state as the strip says it, and how much memory the engine holds now. */
export function memoryState(m: Pick<Memory, 'state' | 'serverBytes'>): { tone: 'ok' | 'off' | 'warn' | 'problem'; label: string } {
  switch (m.state) {
    case 'asleep': return { tone: 'off', label: tr('Asleep') };
    case 'running': return { tone: 'ok', label: m.serverBytes > 0 ? tr('Uses {size} now', { size: bytes(m.serverBytes) }) : tr('Running') };
    case 'failed': return { tone: 'problem', label: tr('The extension engine isn’t answering') };
    default: return { tone: 'warn', label: tr('Starting…') };
  }
}

export function EngineMemory({ memory }: { memory: Memory }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const s = memory.settings;
  const state = memoryState(memory);

  const save = async (change: Partial<MemorySettings> | { reset: true }) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api('/api/admin/extensions/memory', { json: change });
      await qc.invalidateQueries({ queryKey: ['ext-status'] });
    } catch (e) {
      setError(tr('Could not change the engine’s setting: {reason}', { reason: msgOf(e, tr('no reply')) }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="border-t border-ink-800/70 px-4 py-3" data-engine-memory={memory.state}>
      <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-[13px] font-medium text-fog-100">{tr('Memory')}</span>
        <StatusMark tone={state.tone} label={state.label} size="md" />
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-3">
        <label className="flex items-center gap-2.5 text-[13px] text-fog-200">
          <Switch on={s.sleep} onChange={(sleep) => void save({ sleep })} disabled={busy} label={tr('Sleep when unused')} />
          <span>{tr('Sleep when unused')}</span>
        </label>
        {s.sleep && (
          <label className="flex items-center gap-2 text-[13px] text-fog-300">
            <span>{tr('Sleeps after')}</span>
            <select value={s.idleMinutes} disabled={busy} onChange={(e) => void save({ idleMinutes: Number(e.target.value) })}
              className="field w-auto py-1" data-engine-idle>
              {idleChoices(s.idleMinutes).map((n) => <option key={n} value={n}>{tr('{n} min', { n })}</option>)}
            </select>
          </label>
        )}
        <label className="flex items-center gap-2 text-[13px] text-fog-300">
          <span>{tr('WebView')}</span>
          <select value={s.webview} disabled={busy} onChange={(e) => void save({ webview: e.target.value as MemorySettings['webview'] })}
            className="field w-auto py-1" data-engine-webview>
            <option value="on-demand">{tr('Only when a site needs it')}</option>
            <option value="always">{tr('Always on')}</option>
            <option value="off">{tr('Off')}</option>
          </select>
        </label>
        {memory.overridden && (
          <button type="button" onClick={() => void save({ reset: true })} disabled={busy} className="text-[12px] text-accent hover:underline" data-engine-memory-reset>
            {tr('Use the container’s settings')}
          </button>
        )}
      </div>
      <p className="mt-2 max-w-prose text-[12px] leading-relaxed text-fog-500">
        {tr('Asleep, the extension engine uses no memory. The next search or download starts it again and waits a few seconds for it.')}
      </p>
      {error && <p role="alert" className="mt-1 text-[12px] text-red-300">{error}</p>}
    </div>
  );
}
