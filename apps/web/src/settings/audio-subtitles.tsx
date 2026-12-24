// Settings → Playback → Audio and subtitles: each person's own playback choices, kept on the server so every
// device and app follows them (GET/PATCH /api/me/playback-preferences). Muse's player reads them with each playback
// decision; the skipping of intros and credits waits for Muse to know where they are.
import { api, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { LoadError, Panel, SettingRow, SettingSwitch } from '../settings-primitives.tsx';

type Preferences = {
  audioLanguage: string | null; subtitleLanguage: string | null; subtitleMode: string; subtitleBurnIn: string;
  subtitleSize: string; subtitleColor: string; subtitleBackground: string;
  homeQualityKbps: number | null; remoteQualityKbps: number | null; autoPlayNext: boolean;
  skipBackSeconds: number; skipForwardSeconds: number; skipIntro: string; skipCredits: string; skipRecap: string; skipPreview: string;
};

const LANGUAGES: [string, string][] = [['en', 'English'], ['fr', 'French'], ['de', 'German'], ['es', 'Spanish'], ['it', 'Italian'], ['pt', 'Portuguese'], ['nl', 'Dutch'],
  ['sv', 'Swedish'], ['no', 'Norwegian'], ['da', 'Danish'], ['fi', 'Finnish'], ['pl', 'Polish'], ['cs', 'Czech'], ['hu', 'Hungarian'], ['el', 'Greek'], ['tr', 'Turkish'],
  ['ru', 'Russian'], ['uk', 'Ukrainian'], ['ar', 'Arabic'], ['he', 'Hebrew'], ['hi', 'Hindi'], ['ja', 'Japanese'], ['ko', 'Korean'], ['zh', 'Chinese'], ['th', 'Thai'], ['vi', 'Vietnamese'], ['id', 'Indonesian']];
// The same steps as the player's own quality menu (player.tsx LADDER).
const QUALITY: [number, string][] = [[12000, '12 Mbps (1080p)'], [8000, '8 Mbps (1080p)'], [4000, '4 Mbps (720p)'], [2000, '2 Mbps (480p)'], [1000, '1 Mbps (360p)']];
const SECONDS = [5, 10, 15, 30, 60, 90];
const SKIP = [['off', 'Play them'], ['ask', 'Offer a button to skip'], ['auto', 'Skip them']] as const;

export function AudioSubtitleSettings() {
  const { data, error, reload } = useApi<{ preferences: Preferences }>('/me/playback-preferences');
  if (!data) return <Panel title="Audio and subtitles" bare>{error ? <LoadError what="your playback choices" error={error} retry={reload} /> : null}</Panel>;
  const p = data.preferences;
  const save = async (change: Partial<Preferences>) => {
    try { await api('/me/playback-preferences', { method: 'PATCH', json: change }); }
    catch (e) { toast((e as Error).message); }
    void reload();
  };
  /** A select over one choice. `none` is the label for "not set" (stored as null). */
  const pick = <K extends keyof Preferences>(key: K, label: string, options: readonly (readonly [string | number, string])[], hint?: string, none?: string) => (
    <SettingRow label={label} hint={hint}
      control={(ids) => (
        <select {...ids} value={String(p[key] ?? '')}
          onChange={(e) => { const o = options.find(([v]) => String(v) === e.target.value); void save({ [key]: o ? o[0] : null } as Partial<Preferences>); }}>
          {none && <option value="">{none}</option>}
          {p[key] != null && !options.some(([v]) => v === p[key]) && <option value={String(p[key])}>{String(p[key])}</option>}
          {options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
        </select>
      )} />
  );
  const seconds = SECONDS.map((s) => [s, `${s} seconds`] as const);
  return (
    <>
      <Panel title="Audio and subtitles" bare>
        {pick('audioLanguage', 'Audio language', LANGUAGES, 'Used when a film or show has it. Otherwise you hear the original. A language you pick in the player is kept for that show.', 'The original')}
        {pick('subtitleMode', 'Subtitles', [['off', 'Off'], ['forced', 'Only for parts in another language'], ['always', 'Always on']])}
        {p.subtitleMode !== 'off' && pick('subtitleLanguage', 'Subtitle language', LANGUAGES, undefined, 'Same as the audio')}
        {p.subtitleMode !== 'off' && pick('subtitleBurnIn', 'Subtitles that are pictures', [['auto', 'Draw them into the video'], ['never', 'Leave them out']],
          'Subtitles from discs are often pictures, not text. Showing them means converting the video as it plays, which is slower to start.')}
        {p.subtitleMode !== 'off' && pick('subtitleSize', 'Subtitle size', [['small', 'Small'], ['medium', 'Medium'], ['large', 'Large']])}
        {p.subtitleMode !== 'off' && pick('subtitleColor', 'Subtitle colour', [['white', 'White'], ['yellow', 'Yellow']])}
        {p.subtitleMode !== 'off' && pick('subtitleBackground', 'Behind the subtitles', [['none', 'Nothing'], ['shadow', 'A soft shadow'], ['box', 'A dark box']])}
      </Panel>
      <Panel title="Quality">
        {pick('homeQualityKbps', 'At home', QUALITY, 'A film or show above this is converted to fit as it plays. The player’s own quality menu changes it for one play.', 'Original quality')}
        {pick('remoteQualityKbps', 'Away from home', QUALITY, 'A lower quality starts faster on a slow connection. Whoever runs this server may set a lower limit.', 'Original quality')}
      </Panel>
      <Panel title="Next episode and skipping">
        <SettingSwitch label="Play the next episode automatically" checked={p.autoPlayNext} onChange={(on) => void save({ autoPlayNext: on })} />
        {pick('skipBackSeconds', 'Skip back', seconds)}
        {pick('skipForwardSeconds', 'Skip forward', seconds)}
        {pick('skipIntro', 'Intros', SKIP, 'Where Muse knows a show’s title sequence: from a chapter in the file, or by hearing the same music in other episodes of the season.')}
        {pick('skipCredits', 'Credits', SKIP, 'Skipping credits that run to the end moves on to the next episode.')}
        {pick('skipRecap', 'Recaps', SKIP)}
        {pick('skipPreview', 'Previews of the next episode', SKIP, 'Recaps and previews are only known where the file has a chapter named for them.')}
      </Panel>
    </>
  );
}
