import { api } from '../api.ts';
import { toast } from '../library.ts';

export const del = async (path: string, what: string, reload: () => void) => {
  if (!confirm(`Remove ${what}?`)) return;
  try { await api(path, { method: 'DELETE' }); reload(); } catch (e) { toast((e as Error).message); }
};

/** Shrinks a picked image to a 160px square (centre crop), small enough to keep with the account. */
export function squareImage(file: File): Promise<string> {
  return new Promise((done, fail) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = c.height = 160;
      const side = Math.min(img.width, img.height);
      c.getContext('2d')!.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, 160, 160);
      URL.revokeObjectURL(img.src);
      done(c.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => { URL.revokeObjectURL(img.src); fail(new Error('That file isn’t an image Muse 360 can read.')); };
    img.src = URL.createObjectURL(file);
  });
}
