import { api, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { Form, LoadError, Panel } from '../settings-primitives.tsx';

type Watching = { watchedPercent: number; resumeAfterSeconds: number; continueDays: number };

/** Settings → Watched and resume: where Muse draws the lines for what it plays itself. */
export function Watching() {
  const { data, error, reload } = useApi<Watching>('/settings/watching');
  if (!data) return error ? <Panel title="Watched and resume" bare><LoadError what="these settings" error={error} retry={reload} /></Panel> : null;
  const whole = (v: string | undefined, fallback: number) => (Number.isFinite(Number(v)) && v?.trim() ? Math.round(Number(v)) : fallback);
  return (
    <Panel title="Watched and resume" bare>
      <Form
        initial={{ watchedPercent: String(data.watchedPercent), resumeAfterSeconds: String(data.resumeAfterSeconds), continueDays: String(data.continueDays) }}
        fields={[
          { name: 'watchedPercent', label: 'Counts as watched at', type: 'number', unit: '% played', hint: 'A film or episode played this far is marked watched and no longer offers to resume. From 50 to 100; 90 skips most end credits.' },
          { name: 'resumeAfterSeconds', label: 'Offer to resume after', type: 'number', unit: 'seconds', hint: 'Stopping earlier than this starts from the beginning next time. From 0 to 600.' },
          { name: 'continueDays', label: 'Keep in Continue watching for', type: 'number', unit: 'days', hint: 'A title nobody has gone back to for this long leaves the Continue watching row. From 1 to 365.' },
        ]}
        onSubmit={async (v) => {
          await api('/settings/watching', { method: 'PUT', json: {
            watchedPercent: whole(v.watchedPercent, data.watchedPercent), resumeAfterSeconds: whole(v.resumeAfterSeconds, data.resumeAfterSeconds), continueDays: whole(v.continueDays, data.continueDays),
          } });
          toast('Saved.');
          reload();
        }}
      />
    </Panel>
  );
}
