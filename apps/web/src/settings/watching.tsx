import { api, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { Form, LoadError, Panel } from '../settings-primitives.tsx';

type Watching = { resumeAfterSeconds: number; continueDays: number };

/** Settings → Continue watching: what joins the row on Home, and for how long. */
export function Watching() {
  const { data, error, reload } = useApi<Watching>('/settings/watching');
  if (!data) return error ? <Panel title="Continue watching" bare><LoadError what="these settings" error={error} retry={reload} /></Panel> : null;
  // A box left empty, or a number outside its range, is said out loud and nothing is saved.
  const whole = (v: string | undefined, what: string, min: number, max: number) => {
    const n = v?.trim() ? Number(v) : NaN;
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`“${what}” needs a whole number from ${min} to ${max}.`);
    return n;
  };
  return (
    <Panel title="Continue watching" bare>
      <Form
        initial={{ resumeAfterSeconds: String(data.resumeAfterSeconds), continueDays: String(data.continueDays) }}
        fields={[
          { name: 'resumeAfterSeconds', label: 'Add to Continue watching after', type: 'number', unit: 'seconds', hint: 'Something stopped sooner than this is left out of the Continue watching row. From 0 to 600.' },
          { name: 'continueDays', label: 'Keep in Continue watching for', type: 'number', unit: 'days', hint: 'A title nobody has gone back to for this long leaves the Continue watching row. From 1 to 365.' },
        ]}
        onSubmit={async (v) => {
          await api('/settings/watching', { method: 'PUT', json: {
            resumeAfterSeconds: whole(v.resumeAfterSeconds, 'Add to Continue watching after', 0, 600),
            continueDays: whole(v.continueDays, 'Keep in Continue watching for', 1, 365),
          } });
          toast('Saved.');
          reload();
        }}
      />
    </Panel>
  );
}
