import { useReader } from "../state/reader";
import { pauseReadAloud, resumeReadAloud, stopReadAloud } from "../lib/tts/readAloud";
import { IconPlay, IconPause, IconStop, IconSpeaker, IconClose } from "./Icons";

// Floating transport controls shown while the book is being read aloud. Kept
// separate from the TopBar so the reading state has its own piece of UI.
export function PlaybackBar() {
  const ttsPlaying = useReader((s) => s.ttsPlaying);
  const ttsPaused = useReader((s) => s.ttsPaused);
  const ttsError = useReader((s) => s.ttsError);
  const setTtsError = useReader((s) => s.setTtsError);
  if (!ttsPlaying && !ttsError) return null;

  return (
    <div className="flex flex-col items-start gap-2">
      {ttsError && (
        <div
          role="alert"
          className="pointer-events-auto flex max-w-[min(28rem,calc(100vw-2rem))] items-start gap-2 rounded-2xl border border-red-200 bg-red-50/95 px-3 py-2 text-xs text-red-700 shadow-xl dark:border-red-500/40 dark:bg-red-950/90 dark:text-red-300"
        >
          <span className="min-w-0 break-words">{ttsError}</span>
          <button onClick={() => setTtsError(null)} aria-label="Dismiss" className="shrink-0 rounded-full p-0.5 hover:bg-red-100 dark:hover:bg-red-900">
            <IconClose className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      {ttsPlaying && <Transport ttsPaused={ttsPaused} />}
    </div>
  );
}

function Transport({ ttsPaused }: { ttsPaused: boolean }) {
  return (
    <div className="pointer-events-auto flex items-center gap-1 rounded-full border border-slate-200 bg-white/95 px-2 py-1.5 shadow-xl backdrop-blur dark:border-slate-700 dark:bg-slate-800/95">
      <span className="flex items-center gap-1.5 px-2 text-xs text-slate-500 dark:text-slate-400">
        <IconSpeaker className="h-4 w-4" /> {ttsPaused ? "Paused" : "Reading aloud…"}
      </span>
      <button
        onClick={() => (ttsPaused ? resumeReadAloud() : pauseReadAloud())}
        aria-label={ttsPaused ? "Resume" : "Pause"}
        className="rounded-full p-1.5 text-slate-600 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-700"
      >
        {ttsPaused ? <IconPlay className="h-5 w-5" /> : <IconPause className="h-5 w-5" />}
      </button>
      <button
        onClick={stopReadAloud}
        aria-label="Stop"
        className="rounded-full p-1.5 text-slate-600 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-700"
      >
        <IconStop className="h-5 w-5" />
      </button>
    </div>
  );
}
