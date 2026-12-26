import {
  House,
  MagnifyingGlass,
  MusicNotes,
  Heart,
  CloudArrowUp,
  CaretRight,
  SidebarSimple,
  Gear,
  SignOut,
  Waveform,
  DownloadSimple,
} from "../../lib/icons";
import { useAppStore } from "../../stores/appStore";
import SoundWaveLogo from "../common/SoundWaveLogo";
import "./Sidebar.css";

export default function Sidebar() {
  const {
    view,
    setView,
    openPlaylist,
    sidebarCollapsed,
    toggleSidebar,
    playlists,
    isLoggedIn,
    currentUser,
    openSettings,
  } = useAppStore();

  const navItems = [
    { id: "home" as const, label: "Главная", icon: House },
    { id: "wave" as const, label: "Моя волна", icon: Waveform },
    { id: "search" as const, label: "Поиск", icon: MagnifyingGlass },
    { id: "library" as const, label: "Медиатека", icon: MusicNotes },
    { id: "likes" as const, label: "Мне нравится", icon: Heart },
    { id: "uploads" as const, label: "Мои загрузки", icon: CloudArrowUp },
    { id: "downloads" as const, label: "Скачанные", icon: DownloadSimple },
  ];

  return (
    <aside className={`sidebar ${sidebarCollapsed ? "collapsed" : ""}`}>
      <div className="sidebar-header">
        <div className="logo" onClick={() => setView("home")} title="На главную">
          <div className="logo-mark">
            <SoundWaveLogo size={32} />
          </div>
          <span className="logo-text">SoundWave</span>
        </div>
        <button
          className="sidebar-toggle"
          onClick={toggleSidebar}
          title={sidebarCollapsed ? "Развернуть панель" : "Свернуть панель"}
          aria-label={sidebarCollapsed ? "Развернуть панель" : "Свернуть панель"}
        >
          {sidebarCollapsed ? (
            <CaretRight size={18} weight="bold" />
          ) : (
            <SidebarSimple size={18} />
          )}
        </button>
      </div>

      <nav className="nav-list">
        {navItems.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            className={`nav-item ${view === id ? "active" : ""}`}
            onClick={() => setView(id)}
            title={label}
          >
            <span className="nav-icon">
              <Icon size={20} weight={view === id ? "fill" : "regular"} />
            </span>
            <span className="nav-label">{label}</span>
          </button>
        ))}
      </nav>

      <div className="sidebar-divider" />

      <div className="sidebar-section-title">Плейлисты</div>
      <div className="playlist-list">
        {playlists.length === 0 && (
          <div
            className="sidebar-empty"
            style={{ padding: "8px 16px", fontSize: 12, color: "var(--text-disabled)" }}
          >
            Пока пусто
          </div>
        )}
        {playlists.map((pl) => (
          <button
            key={pl.id}
            className="playlist-item"
            onClick={() => openPlaylist(pl.id)}
            title={pl.title}
          >
            <div className="playlist-cover">
              {pl.artwork_url ? (
                <img src={pl.artwork_url} alt="" />
              ) : (
                <MusicNotes size={16} />
              )}
            </div>
            <span className="playlist-name">{pl.title}</span>
          </button>
        ))}
      </div>

      <div className="sidebar-divider" />

      <div className="nav-list">
        <button
          className="nav-item"
          onClick={() => {
            // В свёрнутой панели сначала раскрываем её, чтобы настройки
            // открывались не поверх узкой полоски.
            if (sidebarCollapsed) toggleSidebar();
            openSettings();
          }}
          title="Настройки"
        >
          <span className="nav-icon">
            <Gear size={20} />
          </span>
          <span className="nav-label">Настройки</span>
        </button>

        {isLoggedIn && (
          <button
            className="nav-item"
            onClick={() => {
              window.electronAPI?.logout();
            }}
            title="Выйти"
          >
            <span className="nav-icon">
              <SignOut size={20} />
            </span>
            <span className="nav-label">Выйти {currentUser ? `(${currentUser.username})` : ""}</span>
          </button>
        )}
      </div>
    </aside>
  );
}
