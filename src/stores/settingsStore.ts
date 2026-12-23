import { create } from "zustand";

export type Density = "comfortable" | "compact";
export type RepeatSetting = "off" | "all" | "one";
export type UiStyle = "classic" | "minimal" | "contrast" | "glass" | "threeD" | "bento" | "md3";
/** Как подсвечивается текст в караоке: по буквам, по слогам или словами целиком. */
export type KaraokeMode = "letters" | "syllables" | "words";

export interface CustomFontInfo {
  /** Уникальный id файла */
  id: string;
  /** Название файла, напр. Turret Road Bold */
  name: string;
  /** CSS-семейство, напр. SWFontTurretRoad */
  family: string;
  /** Название семейства для интерфейса, напр. Turret Road */
  display: string;
  /** Начертание 200–900 */
  weight: number;
  file: string;
  mime: string;
  dataUrl: string;
}

export interface SettingsValues {
  // Внешний вид
  animations: boolean;
  density: Density;
  style: UiStyle;
  sidebarCollapsed: boolean;

  // Текст и караоке
  lyricsFont: string;
  lyricsFontSize: number;
  karaokeFontSize: number;
  karaokeEnabled: boolean;
  /** letters — буквы загораются по ходу слова (приблизительно); syllables — слово
   *  делится на слоги и загорается слог за слогом; words — слово целиком. */
  karaokeMode: KaraokeMode;
  /** Сдвиг таймингов караоке в миллисекундах: минус — раньше, плюс — позже. */
  karaokeOffsetMs: number;
  exactSync: boolean;
  /** Искать текст и караоке заранее: за текущий трек и за следующие в очереди. */
  lyricsPrefetch: boolean;

  // Плеер
  volume: number;
  shuffleOnStart: boolean;
  repeatOnStart: RepeatSetting;
  /**
   * Продолжать с последнего трека после запуска приложения. Позиция берётся
   * с того места, где музыка играла в прошлый раз, и сразу включается.
   */
  resumeOnStart: boolean;
  /** DRM-треки не попадают в волну и очередь — только ручное включение. */
  excludeDrmTracks: boolean;
  /** Автоматически скачивать лайкнутые треки в папку загрузок. */
  autoDownloadLikes: boolean;
  /** Приглушать музыку, когда играет другое приложение. */
  duckVolumeEnabled: boolean;
  /** Доля громкости во время приглушения (0.1–1). */
  duckVolumeLevel: number;
  /** Плавно менять громкость в начале и конце трека. */
  fadeEnabled: boolean;
  /** Длительность плавного появления трека, мс. */
  fadeInMs: number;
  /** Длительность плавного затихания трека, мс. */
  fadeOutMs: number;
  /** Выравнивать громкость между треками по метаданным SoundCloud. */
  normalizeVolume: boolean;

  // Аудио-визуализатор в плеере
  visualizerEnabled: boolean;
  visualizerStyle: "bars" | "mirror" | "wave";
  visualizerHeight: number;

  // Discord
  discordEnabled: boolean;
  discordClientId: string;
  discordLargeImage: string;

  // Локальный API для агентов
  agentApiEnabled: boolean;
  agentApiPort: number;

  // Журнал действий пользователя — для разбора багов
  actionLog: boolean;

  // Закрывать окно — свернуть в трей, а не выходить из приложения
  closeToTray: boolean;
}

export const DEFAULTS: SettingsValues = {
  animations: true,
  density: "comfortable",
  style: "classic",
  sidebarCollapsed: false,

  lyricsFont: "sans",
  lyricsFontSize: 14,
  karaokeFontSize: 56,
  karaokeEnabled: false,
  karaokeMode: "letters",
  karaokeOffsetMs: 0,
  exactSync: true,
  lyricsPrefetch: true,

  volume: 0.8,
  shuffleOnStart: false,
  repeatOnStart: "off",
  resumeOnStart: true,
  excludeDrmTracks: true,
  autoDownloadLikes: false,
  duckVolumeEnabled: false,
  duckVolumeLevel: 0.2,
  fadeEnabled: true,
  fadeInMs: 700,
  fadeOutMs: 1200,
  normalizeVolume: false,

  visualizerEnabled: false,
  visualizerStyle: "bars",
  visualizerHeight: 72,

  discordEnabled: true,
  discordClientId: "",
  discordLargeImage: "",

  agentApiEnabled: true,
  agentApiPort: 4783,

  actionLog: false,

  closeToTray: true,
};

const STORAGE_KEY = "sw-settings";

// Старые настройки текста лежали в отдельных ключах — переносим их.
const LEGACY_FONT_KEY = "sw-lyrics-font";
const LEGACY_SIZE_KEY = "sw-lyrics-font-size";
const LEGACY_KARAOKE_KEY = "sw-lyrics-karaoke";

function loadSettings(): SettingsValues {
  const raw = localStorage.getItem(STORAGE_KEY);

  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<SettingsValues>;
      return { ...DEFAULTS, ...parsed };
    } catch {
      // Повреждённый JSON — начинаем с настроек по умолчанию.
    }
  }

  const legacy: Partial<SettingsValues> = {};

  const font = localStorage.getItem(LEGACY_FONT_KEY);
  if (font) legacy.lyricsFont = font;

  const size = Number(localStorage.getItem(LEGACY_SIZE_KEY));
  if (Number.isFinite(size) && size >= 12 && size <= 22) legacy.lyricsFontSize = size;

  const karaoke = localStorage.getItem(LEGACY_KARAOKE_KEY);
  if (karaoke !== null) legacy.karaokeEnabled = karaoke === "1";

  return { ...DEFAULTS, ...legacy };
}

interface SettingsState extends SettingsValues {
  /** Список своих шрифтов — подгружается из main-процесса, не сохраняется здесь. */
  customFonts: CustomFontInfo[];
  set: <K extends keyof SettingsValues>(key: K, value: SettingsValues[K]) => void;
  setCustomFonts: (fonts: CustomFontInfo[]) => void;
  reset: () => void;
}

const PERSISTED_KEYS = Object.keys(DEFAULTS) as (keyof SettingsValues)[];

function persist(values: SettingsValues): void {
  const snapshot: Record<string, unknown> = {};

  PERSISTED_KEYS.forEach((key) => {
    snapshot[key] = values[key];
  });

  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    // Не страшно: настройки просто не переживут перезапуск.
  }
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  ...loadSettings(),
  customFonts: [],

  set: (key, value) => {
    set({ [key]: value } as unknown as Partial<SettingsState>);
    const state = get();
    persist({
      animations: state.animations,
      density: state.density,
      style: state.style,
      sidebarCollapsed: state.sidebarCollapsed,
      lyricsFont: state.lyricsFont,
      lyricsFontSize: state.lyricsFontSize,
      karaokeFontSize: state.karaokeFontSize,
      karaokeEnabled: state.karaokeEnabled,
      karaokeMode: state.karaokeMode,
      karaokeOffsetMs: state.karaokeOffsetMs,
      exactSync: state.exactSync,
      lyricsPrefetch: state.lyricsPrefetch,
      volume: state.volume,
      shuffleOnStart: state.shuffleOnStart,
      repeatOnStart: state.repeatOnStart,
      resumeOnStart: state.resumeOnStart,
      excludeDrmTracks: state.excludeDrmTracks,
      autoDownloadLikes: state.autoDownloadLikes,
      duckVolumeEnabled: state.duckVolumeEnabled,
      duckVolumeLevel: state.duckVolumeLevel,
      fadeEnabled: state.fadeEnabled,
      fadeInMs: state.fadeInMs,
      fadeOutMs: state.fadeOutMs,
      normalizeVolume: state.normalizeVolume,
      visualizerEnabled: state.visualizerEnabled,
      visualizerStyle: state.visualizerStyle,
      visualizerHeight: state.visualizerHeight,
      discordEnabled: state.discordEnabled,
      discordClientId: state.discordClientId,
      discordLargeImage: state.discordLargeImage,
      agentApiEnabled: state.agentApiEnabled,
      agentApiPort: state.agentApiPort,
      actionLog: state.actionLog,
      closeToTray: state.closeToTray,
    });
  },

  setCustomFonts: (customFonts) => set({ customFonts }),

  reset: () => {
    set({ ...DEFAULTS });
    persist(DEFAULTS);
  },
}));
