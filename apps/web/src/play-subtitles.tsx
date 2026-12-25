// Finding subtitles from inside the player, with the search and the download the title's own page uses. A download is
// saved beside the video for everyone, so, as there, only admins are offered it.
import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api.ts';
import { toast } from './library.ts';
import { LANG_OPTIONS, PROVIDER_LABELS, type SubCandidate } from './subtitles-panel.tsx';

type Unit = { season: number; episode: number } | null;

export function FindSubtitles({ workId, fileId, unit, language, onSaved }: { workId: string; fileId: string; unit: Unit; language?: string; onSaved: (language: string) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [lang, setLang] = useState(() => (LANG_OPTIONS.some(([code]) => code === language) ? language! : 'en'));
  const [found, setFound] = useState<SubCandidate[]>();
  const [busy, setBusy] = useState('');
  const [said, setSaid] = useState('');
  /** There is a file for this language already: asked about before it is replaced. */
  const [replace, setReplace] = useState<SubCandidate>();
  const select = useRef<HTMLSelectElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const asked = useRef(0); // an answer to an earlier question, or to a menu that has closed, changes nothing
  // The keyboard stays here when what it was on goes away.
  useEffect(() => { if (open) select.current?.focus(); else if (wasOpen.current) opener.current?.focus(); wasOpen.current = open; }, [open]);
  useEffect(() => () => { asked.current = -1; }, []);

  const search = async (code: string) => {
    const n = ++asked.current;
    setLang(code); setFound(undefined); setReplace(undefined); setSaid(''); setBusy('Searching…');
    try {
      const q = new URLSearchParams({ language: code, ...(unit ? { season: String(unit.season), episode: String(unit.episode) } : {}) });
      const { results } = await api<{ results: SubCandidate[] }>(`/works/${workId}/subtitles/search?${q}`);
      if (asked.current !== n) return;
      setFound(results);
      setSaid(results.length ? `${results.length} found` : 'None found in this language.');
    } catch (e) { if (asked.current === n) setSaid((e as Error).message); }
    if (asked.current === n) setBusy('');
  };
  const save = async (c: SubCandidate, force = false) => {
    const n = ++asked.current;
    if (force) select.current?.focus();
    setReplace(undefined); setSaid(''); setBusy('Downloading…');
    try {
      const code = c.language || lang;
      await api(`/works/${workId}/subtitles/download`, { json: { candidateId: c.id, targetFileId: fileId, language: code, format: c.format, ...(force ? { force: true } : {}) } });
      await onSaved(code); // saved is saved, whatever has been closed since
      if (asked.current !== n) return;
      setFound(undefined); setOpen(false);
    } catch (e) {
      if (asked.current !== n) { toast(`The subtitles were not saved. ${(e as Error).message}`); return; } // the menu has closed
      if (e instanceof ApiError && e.status === 409) setReplace(c);
      else setSaid((e as Error).message);
    }
    if (asked.current === n) setBusy('');
  };

  if (!open) return <button type="button" ref={opener} onClick={() => { setOpen(true); void search(lang); }}><i /><span>Find subtitles online</span></button>;
  return (
    <div className="pl-find" role="group" aria-label="Find subtitles online">
      <p>
        <label htmlFor="pl-find-lang">Find in</label>
        <select id="pl-find-lang" ref={select} value={lang} disabled={busy === 'Downloading…'} onChange={(e) => void search(e.target.value)}>
          {LANG_OPTIONS.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
        </select>
        <button type="button" onClick={() => { asked.current++; setBusy(''); setSaid(''); setReplace(undefined); setOpen(false); }}>Close</button>
      </p>
      {replace && (
        <div className="pl-find-replace" role="alert">
          <span>This video already has a subtitle file in that language. The old one is kept as a backup.</span>
          <button type="button" onClick={() => void save(replace, true)}>Replace it</button>
          <button type="button" onClick={() => { setReplace(undefined); select.current?.focus(); }}>Keep it</button>
        </div>
      )}
      <p className="pl-find-said" role="status">{busy || said}</p>
      {found && found.length > 0 && (
        <ul>
          {found.map((c) => (
            <li key={c.id}>
              <button type="button" disabled={busy !== ''} onClick={() => void save(c)}>
                <span>{c.release || 'Unnamed'}</span>
                <small>{[PROVIDER_LABELS[c.provider] ?? c.provider, c.forced && 'Forced', c.hearingImpaired && 'SDH', c.downloadCount > 0 && `${c.downloadCount.toLocaleString()} downloads`].filter(Boolean).join(' · ')}</small>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
