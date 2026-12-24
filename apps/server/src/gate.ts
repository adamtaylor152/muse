// A gate on work that starts a process per request (ffmpeg, ffprobe): at most `max` run at once, at most `waiting`
// queue behind them, and anything past that is refused at once, so a script asking for every subtitle of every film
// cannot start hundreds of processes.
export class GateFull extends Error {
  constructor() { super('Too much of this is running right now. Try again shortly.'); }
}

export function gate(max: number, waiting: number) {
  let running = 0;
  const queue: (() => void)[] = [];
  return async function run<T>(work: () => Promise<T>): Promise<T> {
    if (running >= max) {
      if (queue.length >= waiting) throw new GateFull();
      await new Promise<void>((go) => queue.push(go));
    } else running++;
    // A slot handed on by the one before stays counted: `running` only falls when nobody is waiting.
    try { return await work(); } finally {
      const next = queue.shift();
      if (next) next(); else running--;
    }
  };
}
