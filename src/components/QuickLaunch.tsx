import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Maximize2, Search, X } from "lucide-react";
import { ProgramIcon } from "./ProgramIcon";

interface QuickProgram {
  id: string;
  name: string;
  icon?: string | null;
  category?: string;
  installedAt?: string | null;
}

type QuickSort = "name" | "installed" | "category";

const SORT_OPTIONS: { id: QuickSort; label: string }[] = [
  { id: "name", label: "А-Я" },
  { id: "installed", label: "Дата установки" },
  { id: "category", label: "Категория" },
];

const SORT_STORAGE_KEY = "appdeck.quickSort";
const OPACITY_STORAGE_KEY = "appdeck.quickOpacity";
const ICON_SIZE_STORAGE_KEY = "appdeck.quickIconSize";
const DEFAULT_OPACITY = 0.55;
const DEFAULT_ICON_SIZE = 56;
const MIN_ICON_SIZE = 40;
const MAX_ICON_SIZE = 96;

function clampIconSize(value: number): number {
  return Math.min(MAX_ICON_SIZE, Math.max(MIN_ICON_SIZE, value));
}

function timestamp(value: string | null | undefined): number {
  const time = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(time) ? time : 0;
}

/**
 * Compact launcher rendered in its own frameless acrylic window (#quick):
 * search field, sort selector, icon grid; a click launches.
 */
export function QuickLaunch() {
  const [programs, setPrograms] = useState<QuickProgram[]>([]);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<QuickSort>(() => {
    const saved = localStorage.getItem(SORT_STORAGE_KEY);
    return saved === "installed" || saved === "category" ? saved : "name";
  });
  const [loaded, setLoaded] = useState(false);
  // Background tint strength: 0 = almost clear glass, 1 = solid. Persisted.
  const [opacity, setOpacity] = useState(() => {
    const saved = Number(localStorage.getItem(OPACITY_STORAGE_KEY));
    return Number.isFinite(saved) && saved > 0 ? Math.min(0.95, Math.max(0.15, saved)) : DEFAULT_OPACITY;
  });
  // Icon edge length in px, adjustable from the footer slider.
  const [iconSize, setIconSize] = useState(() => {
    const saved = Number(localStorage.getItem(ICON_SIZE_STORAGE_KEY));
    return Number.isFinite(saved) && saved > 0 ? clampIconSize(saved) : DEFAULT_ICON_SIZE;
  });
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    window.appDeck?.currentRegistry?.().then((list) => {
      if (cancelled) return;
      setPrograms(list as QuickProgram[]);
      setLoaded(true);
    }).catch(() => setLoaded(true));
    // A background rescan started by registry:current pushes the fresh list here.
    const offRegistry = window.appDeck?.onRegistryUpdated?.((list) => {
      if (cancelled) return;
      setPrograms(list as QuickProgram[]);
      setLoaded(true);
    });
    const off = window.appDeck?.onQuickFocusSearch?.(() => {
      setQuery("");
      inputRef.current?.focus();
    });
    inputRef.current?.focus();
    return () => {
      cancelled = true;
      off?.();
      offRegistry?.();
    };
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q ? programs.filter((program) => program.name.toLowerCase().includes(q)) : programs;
    const sorted = [...list];
    if (sort === "name") {
      sorted.sort((a, b) => a.name.localeCompare(b.name, "ru"));
    } else if (sort === "installed") {
      sorted.sort((a, b) => timestamp(b.installedAt) - timestamp(a.installedAt) || a.name.localeCompare(b.name, "ru"));
    } else {
      sorted.sort((a, b) => (a.category ?? "").localeCompare(b.category ?? "") || a.name.localeCompare(b.name, "ru"));
    }
    return sorted;
  }, [programs, query, sort]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") window.appDeck?.quickClose?.();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const changeSort = (value: QuickSort) => {
    setSort(value);
    localStorage.setItem(SORT_STORAGE_KEY, value);
  };

  const changeOpacity = (value: number) => {
    setOpacity(value);
    localStorage.setItem(OPACITY_STORAGE_KEY, String(value));
  };

  const changeIconSize = (value: number) => {
    const next = clampIconSize(value);
    setIconSize(next);
    localStorage.setItem(ICON_SIZE_STORAGE_KEY, String(next));
  };

  const launch = async (program: QuickProgram) => {
    await window.appDeck?.launch?.(program.id);
    window.appDeck?.quickClose?.();
  };

  return (
    <div className="flex h-screen flex-col text-slate-200" style={{ backgroundColor: `rgba(9, 13, 22, ${opacity})` }}>
      <div className="drag-region flex h-9 shrink-0 items-center gap-2 px-3">
        <span className="text-[10px] font-semibold uppercase tracking-[0.18em] text-slate-500">AppDeck · быстрый запуск</span>
        <button
          type="button"
          onClick={() => void window.appDeck?.quickOpenMain?.()}
          className="icon-button ml-auto flex h-6 w-6 items-center justify-center rounded"
          title="Открыть полный AppDeck"
        >
          <Maximize2 className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={() => void window.appDeck?.quickClose?.()}
          className="icon-button flex h-6 w-6 items-center justify-center rounded"
          title="Закрыть"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="flex shrink-0 items-center gap-2 px-3 pt-1">
        <label className="header-control flex h-10 min-w-0 flex-1 items-center gap-2 rounded-[12px] px-3 text-slate-300">
          <Search className="h-[16px] w-[16px] shrink-0 text-slate-500" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Найти приложение…"
            className="min-w-0 flex-1 bg-transparent text-[13px] text-slate-200 outline-none"
            autoComplete="off"
            spellCheck={false}
            autoFocus
          />
          {query && (
            <button type="button" onClick={() => setQuery("")} className="text-[10px] font-medium text-slate-500 hover:text-slate-200">
              Сброс
            </button>
          )}
        </label>
        <label className="header-control flex h-10 shrink-0 items-center gap-1.5 rounded-[12px] pl-3 pr-2 text-[11.5px] text-slate-300">
          <select
            value={sort}
            onChange={(event) => changeSort(event.target.value as QuickSort)}
            className="cursor-pointer appearance-none bg-transparent pr-1 text-[11.5px] font-medium text-slate-300 outline-none [&>option]:bg-[#141a2b] [&>option]:text-slate-200"
            aria-label="Сортировка приложений"
          >
            {SORT_OPTIONS.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
          <ChevronDown className="pointer-events-none h-3.5 w-3.5 shrink-0 text-slate-500" />
        </label>
      </div>

      <div className="quick-field min-h-0 flex-1 overflow-y-auto px-2 pb-1 pt-3">
        {filtered.length > 0 ? (
          <div
            className="grid gap-1"
            style={{ gridTemplateColumns: `repeat(auto-fill, minmax(${iconSize + 48}px, 1fr))` }}
          >
            {filtered.map((program) => (
              <button
                key={program.id}
                type="button"
                onClick={() => void launch(program)}
                className="group flex flex-col items-center gap-1.5 rounded-xl px-1 py-2.5 text-center"
                title={program.name}
              >
                <div
                  className="flex shrink-0 items-center justify-center transition-transform duration-150 group-hover:scale-110"
                  style={{ width: iconSize, height: iconSize }}
                >
                  <ProgramIcon plain name={program.name} icon={program.icon} className="h-full w-full" />
                </div>
                <span className="line-clamp-2 text-[11px] leading-[13.5px] text-slate-400 group-hover:text-slate-200">{program.name}</span>
              </button>
            ))}
          </div>
        ) : (
          <div className="flex h-full items-center justify-center text-[11.5px] text-slate-500">
            {loaded ? "Ничего не найдено" : "Загружаю индекс…"}
          </div>
        )}
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-3 px-3 py-1.5 text-[10px] text-slate-600">
        <span>{filtered.length} приложений · клик запускает · Esc закрывает</span>
        <label className="ml-auto flex items-center gap-2 text-slate-500" title="Размер иконок">
          <span>Размер</span>
          <input
            type="range"
            min={MIN_ICON_SIZE}
            max={MAX_ICON_SIZE}
            step={4}
            value={iconSize}
            onChange={(event) => changeIconSize(Number(event.target.value))}
            className="h-1 w-24 cursor-pointer accent-slate-400"
            aria-label="Размер иконок"
          />
        </label>
        <label className="flex items-center gap-2 text-slate-500" title="Прозрачность фона">
          <span>Фон</span>
          <input
            type="range"
            min={0.15}
            max={0.95}
            step={0.05}
            value={opacity}
            onChange={(event) => changeOpacity(Number(event.target.value))}
            className="h-1 w-24 cursor-pointer accent-slate-400"
            aria-label="Прозрачность фона панели"
          />
        </label>
      </div>
    </div>
  );
}
