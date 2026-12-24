import { api } from '../api.ts';
import { toast } from '../library.ts';

export const del = async (path: string, what: string, reload: () => void) => {
  if (!confirm(`Remove ${what}?`)) return;
  try { await api(path, { method: 'DELETE' }); reload(); } catch (e) { toast((e as Error).message); }
};
