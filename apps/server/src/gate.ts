// A gate on work that starts a process per request (ffmpeg, ffprobe): at most `max` run at once, at most `waiting`
// queue behind them (each for at most `waitMs`, when given), and anything past that is refused at once, so a script
// asking for every subtitle of every film cannot start hundreds of processes or hold the queue for an hour.
export class GateFull extends Error {
  constructor() { super('Too much of this is running right now. Try again shortly.'); }
}

export function gate(max: number, waiting: number, waitMs = 0) {
  let running = 0;
  const queue: (() => void)[] = [];
  return async function run<T>(work: () => Promise<T>): Promise<T> {
    if (running >= max) {
      if (queue.length >= waiting) throw new GateFull();
      await new Promise<void>((go, giveUp) => {
        const turn = () => { clearTimeout(timer); go(); };
        const timer = waitMs ? setTimeout(() => {
          const i = queue.indexOf(turn);
          if (i >= 0) { queue.splice(i, 1); giveUp(new GateFull()); }
        }, waitMs) : undefined;
        queue.push(turn);
      });
    } else running++;
    // A slot handed on by the one before stays counted: `running` only falls when nobody is waiting.
    try { return await work(); } finally {
      const next = queue.shift();
      if (next) next(); else running--;
    }
  };
}
