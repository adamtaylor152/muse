import { useRef, useState } from 'react';
import { api } from './api.ts';
import { reloadLibrary, toast, type Entry } from './library.ts';

export type QualityTargetOption = { id: string; name: string };
export type RootFolderOption = { id: string; path: string; kind: string };
export type SmartCollectionOption = { id: string; name: string };

type BulkError = { workId: string; title?: string; error: string };
type BulkResponse = {
  ok: boolean;
  action: string;
  updated: number;
  movedFiles?: number;
  notifiedServers?: number;
  errors?: BulkError[];
};

const BULK_LIMIT = 500;

/** Shift+Click range selection helper shared by poster grids and list tables. */
export function useShiftSelection(
  entries: readonly Entry[],
  setPicked: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>,
) {
  const lastIndexRef = useRef<number | null>(null);
  const togglePick = (id: string, shiftKey = false) => {
    const idx = entries.findIndex((e) => e.id === id);
    setPicked((prev) => {
      const next = new Set(prev);
      if (shiftKey && lastIndexRef.current !== null && idx !== -1) {
        const start = Math.min(lastIndexRef.current, idx);
        const end = Math.max(lastIndexRef.current, idx);
        const shouldSelect = !prev.has(id);
        for (let i = start; i <= end; i++) {
          const item = entries[i];
          if (!item) continue;
          if (shouldSelect) next.add(item.id);
          else next.delete(item.id);
        }
      } else if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
    if (idx !== -1) lastIndexRef.current = idx;
  };
  const resetAnchor = () => { lastIndexRef.current = null; };
  return { togglePick, resetAnchor };
}

export function MassEditPanel({
  mediaType,
  noun = 'title',
  entries,
  total,
  filterQs,
  picked,
  setPicked,
  onDone,
  targets,
  roots,
  smartCols,
}: {
  mediaType: 'movie' | 'tv' | 'music';
  noun?: string;
  entries: readonly Entry[];
  total: number;
  filterQs: string;
  picked: ReadonlySet<string>;
  setPicked: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>;
  onDone: () => void;
  targets?: QualityTargetOption[];
  roots?: RootFolderOption[];
  smartCols?: SmartCollectionOption[];
}) {
  const [busy, setBusy] = useState(false);
  const [selectingAll, setSelectingAll] = useState(false);

  // Unified Mass Edit form fields (Sonarr/Radarr style: apply multiple properties in one shot)
  const [monitorChoice, setMonitorChoice] = useState('');
  const [targetChoice, setTargetChoice] = useState('');
  const [rootChoice, setRootChoice] = useState('');
  const [moveFiles, setMoveFiles] = useState(false);
  const [orderingChoice, setOrderingChoice] = useState('');
  const [addTagsInput, setAddTagsInput] = useState('');
  const [removeTagsInput, setRemoveTagsInput] = useState('');
  const [notifyServers, setNotifyServers] = useState(true);

  // Secondary quick actions
  const [colChoice, setColChoice] = useState('');
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [deleteFilesOnRemove, setDeleteFilesOnRemove] = useState(false);
  const [lastErrors, setLastErrors] = useState<BulkError[]>([]);

  const expectedRootKind = mediaType === 'tv' ? 'series' : mediaType;
  const matchingRoots = (roots ?? []).filter((r) => r.kind === expectedRootKind);
  const visibleRoots = matchingRoots.length > 0 ? matchingRoots : (roots ?? []);

  const plural = (n: number) => `${n} ${n === 1 ? noun : `${noun}s`}`;

  const parseTagList = (raw: string) =>
    raw.split(',').map((s) => s.trim()).filter(Boolean);

  const hasPendingEdit = Boolean(
    monitorChoice
    || targetChoice
    || rootChoice
    || orderingChoice
    || parseTagList(addTagsInput).length > 0
    || parseTagList(removeTagsInput).length > 0,
  );

  const runChunked = async (
    action: string,
    extra: Record<string, unknown> = {},
    opts: { clearSelection?: boolean; label?: string } = {},
  ) => {
    if (!picked.size) return;
    setBusy(true);
    setLastErrors([]);
    const ids = [...picked];
    let totalUpdated = 0;
    let totalMoved = 0;
    let maxNotified = 0;
    const allErrors: BulkError[] = [];
    const failedBatchIds: string[] = [];
    let batchErrorMsg = '';

    try {
      for (let i = 0; i < ids.length; i += BULK_LIMIT) {
        const batch = ids.slice(i, i + BULK_LIMIT);
        try {
          const r = await api<BulkResponse>('/works/bulk', {
            json: { workIds: batch, action, ...extra },
          });
          totalUpdated += r.updated;
          totalMoved += r.movedFiles ?? 0;
          maxNotified = Math.max(maxNotified, r.notifiedServers ?? 0);
          if (r.errors?.length) allErrors.push(...r.errors);
        } catch (err) {
          failedBatchIds.push(...batch);
          batchErrorMsg = (err as Error).message;
        }
      }

      if (allErrors.length) setLastErrors(allErrors);

      const details: string[] = [];
      if (totalMoved > 0) {
        details.push(`${totalMoved} ${totalMoved === 1 ? 'file' : 'files'} ${action === 'remove' ? 'recycled' : 'moved/renamed'}`);
      }
      if (maxNotified > 0) {
        details.push(`notified ${maxNotified} media ${maxNotified === 1 ? 'server' : 'servers'}`);
      }
      if (allErrors.length > 0) {
        details.push(`${allErrors.length} ${allErrors.length === 1 ? 'issue' : 'issues'}`);
      }
      const suffix = details.length ? ` (${details.join(', ')})` : '';

      if (failedBatchIds.length === 0) {
        if (action === 'notify-servers') {
          toast(
            maxNotified > 0
              ? `Notified ${maxNotified} media ${maxNotified === 1 ? 'server' : 'servers'} to scan ${plural(totalUpdated)}.`
              : 'No Plex, Jellyfin, Emby, or Subsonic media servers are configured.',
          );
        } else if (action === 'refresh-metadata') {
          toast(`Queued metadata refresh for ${plural(totalUpdated)}.`);
        } else if (action === 'search') {
          toast(`Queued search for ${plural(totalUpdated)}.`);
        } else if (action === 'remove') {
          toast(`Removed ${plural(totalUpdated)} from library${suffix}.`);
        } else {
          toast(`${opts.label ?? 'Updated'} ${plural(totalUpdated)}${suffix}.`);
        }
        if (opts.clearSelection) setPicked(new Set());
      } else if (totalUpdated > 0) {
        toast(`Updated ${plural(totalUpdated)}${suffix}, but ${failedBatchIds.length} failed: ${batchErrorMsg}`);
        setPicked(new Set(failedBatchIds));
      } else {
        toast(batchErrorMsg || 'Bulk update failed.');
      }

      if (totalUpdated > 0 || totalMoved > 0) void reloadLibrary();
    } finally {
      setBusy(false);
    }
  };

  const applyMassEdit = async () => {
    if (!picked.size || !hasPendingEdit) return;
    const payload: Record<string, unknown> = {};

    if (monitorChoice === 'monitor') payload.monitored = true;
    else if (monitorChoice === 'unmonitor') payload.monitored = false;
    else if (monitorChoice.startsWith('preset:')) payload.preset = monitorChoice.slice(7);

    if (targetChoice === '__default__') payload.targetId = null;
    else if (targetChoice) payload.targetId = targetChoice;

    if (rootChoice) {
      payload.rootFolderId = rootChoice;
      payload.moveFiles = moveFiles;
    }

    if (orderingChoice) payload.ordering = orderingChoice;

    const addTags = parseTagList(addTagsInput);
    const removeTags = parseTagList(removeTagsInput);
    if (addTags.length) payload.addTags = addTags;
    if (removeTags.length) payload.removeTags = removeTags;

    if (moveFiles || notifyServers) {
      payload.notifyMediaServers = notifyServers;
    }

    if (rootChoice && moveFiles) {
      const dest = visibleRoots.find((r) => r.id === rootChoice)?.path ?? 'the selected root folder';
      const ok = window.confirm(
        `Move files on disk for ${plural(picked.size)} into ${dest}?`
        + (notifyServers ? '\n\nConfigured media servers (Plex / Jellyfin / Emby) will be notified automatically.' : ''),
      );
      if (!ok) return;
    }

    await runChunked('edit', payload, { clearSelection: false, label: 'Updated' });

    // Reset form controls after applying while keeping selection active for follow-up actions
    setMonitorChoice('');
    setTargetChoice('');
    setRootChoice('');
    setMoveFiles(false);
    setOrderingChoice('');
    setAddTagsInput('');
    setRemoveTagsInput('');
  };

  const selectAllMatching = async () => {
    setSelectingAll(true);
    try {
      const res = await api<{ total: number; ids: string[]; truncated: boolean }>(`/library/ids?${filterQs}`);
      setPicked(new Set(res.ids));
      if (res.truncated) {
        toast(`Selected the first ${res.ids.length} of ${res.total} matching ${noun}s (maximum 5,000 at once).`);
      }
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setSelectingAll(false);
    }
  };

  const allLoadedPicked = entries.length > 0 && entries.every((e) => picked.has(e.id));

  return (
    <div className="panel bulk-panel mass-edit-panel" role="region" aria-label="Mass edit">
      <div className="mass-edit-head">
        <div className="mass-edit-selection">
          <strong>{picked.size} selected</strong>
          <button
            type="button"
            className="link-btn"
            disabled={busy || selectingAll}
            onClick={() => setPicked(allLoadedPicked ? new Set() : new Set(entries.map((e) => e.id)))}
          >
            {allLoadedPicked ? 'Clear loaded' : `Select loaded (${entries.length})`}
          </button>
          {total > entries.length && picked.size < total && (
            <button
              type="button"
              className="link-btn"
              disabled={busy || selectingAll}
              onClick={() => void selectAllMatching()}
            >
              {selectingAll ? 'Selecting…' : `Select all ${total} matching`}
            </button>
          )}
          {picked.size > 0 && (
            <button type="button" className="link-btn" disabled={busy} onClick={() => setPicked(new Set())}>
              Clear all
            </button>
          )}
          <span className="muted mass-edit-hint">Tip: Shift+Click to select a range</span>
        </div>
        <button type="button" className="pill pill-glass pill-sm" onClick={onDone}>Done</button>
      </div>

      {/* Unified Sonarr/Radarr-style multi-field editor */}
      <div className="toolbar mass-edit-fields">
        <select aria-label="Mass edit monitoring" value={monitorChoice} onChange={(e) => setMonitorChoice(e.target.value)}>
          <option value="">Monitor: no change</option>
          <option value="monitor">Monitor</option>
          <option value="unmonitor">Unmonitor</option>
          {mediaType === 'tv' && (
            <optgroup label="Episode presets">
              <option value="preset:all">All episodes</option>
              <option value="preset:future">Future episodes</option>
              <option value="preset:missing">Missing episodes</option>
              <option value="preset:first-season">First season</option>
              <option value="preset:latest-season">Latest season</option>
              <option value="preset:none">Unmonitor all episodes</option>
            </optgroup>
          )}
        </select>

        {targets && targets.length > 0 && (
          <select aria-label="Mass edit quality profile" value={targetChoice} onChange={(e) => setTargetChoice(e.target.value)}>
            <option value="">Quality profile: no change</option>
            <option value="__default__">Default profile</option>
            {targets.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        )}

        {visibleRoots.length > 0 && (
          <span className="inline-form">
            <select
              aria-label="Mass edit root folder"
              value={rootChoice}
              onChange={(e) => {
                setRootChoice(e.target.value);
                if (!e.target.value) setMoveFiles(false);
              }}
            >
              <option value="">Root folder: no change</option>
              {visibleRoots.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.path}{matchingRoots.length === 0 ? ` (${r.kind})` : ''}
                </option>
              ))}
            </select>
            {rootChoice && (
              <label className="mass-edit-check" title="Physically move media files, subtitles, NFOs, and artwork into the new root folder">
                <input type="checkbox" checked={moveFiles} onChange={(e) => setMoveFiles(e.target.checked)} />
                <span>Move files on disk</span>
              </label>
            )}
          </span>
        )}

        {mediaType === 'tv' && (
          <select aria-label="Mass edit episode ordering" value={orderingChoice} onChange={(e) => setOrderingChoice(e.target.value)}>
            <option value="">Ordering: no change</option>
            <option value="aired">Aired order</option>
            <option value="dvd">DVD order</option>
            <option value="absolute">Absolute order</option>
          </select>
        )}

        <input
          aria-label="Add tags"
          placeholder="+ Add tags (comma-separated)"
          value={addTagsInput}
          onChange={(e) => setAddTagsInput(e.target.value)}
        />
        <input
          aria-label="Remove tags"
          placeholder="− Remove tags"
          value={removeTagsInput}
          onChange={(e) => setRemoveTagsInput(e.target.value)}
        />

        <label className="mass-edit-check" title="Ask Plex, Jellyfin, Emby, or Subsonic to rescan affected folders after applying">
          <input type="checkbox" checked={notifyServers} onChange={(e) => setNotifyServers(e.target.checked)} />
          <span>Notify Plex / Media Servers</span>
        </label>

        <button
          type="button"
          className="pill pill-brand pill-sm"
          disabled={!picked.size || !hasPendingEdit || busy}
          onClick={() => void applyMassEdit()}
        >
          {busy ? 'Applying…' : `Apply changes (${picked.size})`}
        </button>
      </div>

      {/* Quick actions row */}
      <div className="toolbar mass-edit-actions">
        <button type="button" className="pill pill-glass pill-sm" disabled={!picked.size || busy} onClick={() => void runChunked('search')}>
          Search now
        </button>
        {mediaType !== 'music' && (
          <button
            type="button"
            className="pill pill-glass pill-sm"
            disabled={!picked.size || busy}
            onClick={() => {
              if (!window.confirm(`Rename files on disk for ${plural(picked.size)} using your naming format?`)) return;
              void runChunked('rename', { notifyMediaServers: notifyServers }, { label: 'Renamed' });
            }}
          >
            Rename files
          </button>
        )}
        <button type="button" className="pill pill-glass pill-sm" disabled={!picked.size || busy} onClick={() => void runChunked('refresh-metadata')}>
          Refresh metadata
        </button>
        <button type="button" className="pill pill-glass pill-sm" disabled={!picked.size || busy} onClick={() => void runChunked('notify-servers')}>
          Notify Plex / Media Servers
        </button>
        {mediaType !== 'music' && (
          <button type="button" className="pill pill-glass pill-sm" disabled={!picked.size || busy} onClick={() => void runChunked('keep', {}, { label: 'Protected' })}>
            Keep out of clean-up
          </button>
        )}
        {mediaType !== 'music' && smartCols && smartCols.length > 0 && (
          <span className="inline-form">
            <select aria-label="Add to smart collection" value={colChoice} onChange={(e) => setColChoice(e.target.value)}>
              <option value="">Smart collection…</option>
              {smartCols.map((sc) => <option key={sc.id} value={sc.id}>{sc.name}</option>)}
            </select>
            {colChoice && (
              <button
                type="button"
                className="pill pill-white pill-sm"
                disabled={!picked.size || busy}
                onClick={() => {
                  const id = colChoice;
                  setColChoice('');
                  void runChunked('add-collection', { collectionId: id }, { label: 'Added to collection:' });
                }}
              >
                Add
              </button>
            )}
          </span>
        )}
        <button
          type="button"
          className="pill pill-danger pill-sm"
          disabled={!picked.size || busy}
          onClick={() => { setConfirmRemove((c) => !c); setDeleteFilesOnRemove(false); }}
        >
          Remove…
        </button>
      </div>

      {confirmRemove && picked.size > 0 && (
        <div className="mass-edit-confirm" role="alert">
          <span>Remove <strong>{plural(picked.size)}</strong> from your library?</span>
          <label className="mass-edit-check">
            <input type="checkbox" checked={deleteFilesOnRemove} onChange={(e) => setDeleteFilesOnRemove(e.target.checked)} />
            <span>Also move files on disk to recycle bin and notify media servers</span>
          </label>
          <span className="inline-form">
            <button
              type="button"
              className="pill pill-danger pill-sm"
              disabled={busy}
              onClick={() => {
                setConfirmRemove(false);
                void runChunked('remove', { deleteFiles: deleteFilesOnRemove, notifyMediaServers: notifyServers }, { clearSelection: true });
              }}
            >
              {deleteFilesOnRemove ? 'Remove and recycle files' : 'Remove from library'}
            </button>
            <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => setConfirmRemove(false)}>
              Cancel
            </button>
          </span>
        </div>
      )}

      {lastErrors.length > 0 && (
        <div className="mass-edit-errors" role="status">
          <div className="mass-edit-errors-head">
            <strong>{lastErrors.length} {lastErrors.length === 1 ? 'item had an issue' : 'items had issues'}</strong>
            <button type="button" className="link-btn" onClick={() => setLastErrors([])}>Dismiss</button>
          </div>
          <ul>
            {lastErrors.slice(0, 10).map((e) => (
              <li key={`${e.workId}:${e.error}`}>
                <span>{e.title ?? e.workId}:</span> <span className="muted">{e.error}</span>
              </li>
            ))}
            {lastErrors.length > 10 && <li className="muted">…and {lastErrors.length - 10} more</li>}
          </ul>
        </div>
      )}
    </div>
  );
}
