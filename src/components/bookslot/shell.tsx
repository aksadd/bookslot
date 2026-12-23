import { Link, useRouterState } from "@tanstack/react-router";
import { useEffect, useState, type ReactNode } from "react";
import {
  ArrowRight,
  ArrowUpRight,
  Bell,
  CalendarDays,
  ChevronDown,
  Clock3,
  FlaskConical,
  Layers2,
  LayoutGrid,
  ListChecks,
  Menu,
  Moon,
  Plus,
  Check,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  Sparkles,
  Sun,
  UsersRound,
  Video,
  X,
  BellRing,
  type LucideIcon,
} from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  customerDirectory,
  formatDate,
  formatTime,
  initialsOf,
  recoveryStats,
  relativeTime,
} from "@/lib/bookslot";
import { AppointmentDrawer } from "./appointment-drawer";
import { NewAppointmentDialog } from "./appointment-form";
import { Glide, useChanged } from "./motion";
import { useDemo } from "./provider";
import { Avatar, Brand, Confirm, LoadingScreen } from "./ui";
import { SignOutButton, useAccountSession } from "./account-session";

type NavItem = {
  name: string;
  path:
    | "/"
    | "/calendar"
    | "/appointments"
    | "/waitlist"
    | "/customers"
    | "/services"
    | "/availability"
    | "/reconfirmation"
    | "/simulator"
    | "/trust"
    | "/studio"
    | "/settings";
  icon: LucideIcon;
};

const workspaceNav: NavItem[] = [
  { name: "Overview", path: "/", icon: LayoutGrid },
  { name: "Calendar", path: "/calendar", icon: CalendarDays },
  { name: "Appointments", path: "/appointments", icon: ListChecks },
  { name: "Slot Rescue", path: "/waitlist", icon: RefreshCw },
  { name: "Customers", path: "/customers", icon: UsersRound },
];
const setupNav: NavItem[] = [
  { name: "Services", path: "/services", icon: Layers2 },
  { name: "Availability", path: "/availability", icon: Clock3 },
  { name: "Reconfirmation", path: "/reconfirmation", icon: BellRing },
  { name: "Policy Simulator", path: "/simulator", icon: FlaskConical },
  { name: "Trust & Safety", path: "/trust", icon: ShieldCheck },
  { name: "Booking Studio", path: "/studio", icon: Sparkles },
  { name: "Settings", path: "/settings", icon: Settings2 },
];
const allNav = [...workspaceNav, ...setupNav];
const publicPaths = [
  "/book",
  "/manage",
  "/welcome",
  "/onboarding",
  "/meeting",
  "/platform-admin",
  "/waitlist/offer",
  "/waitlist/verify",
];

export function Shell({ children }: { children: ReactNode }) {
  const accountPage = useRouterState({
    select: (s) =>
      s.location.pathname === "/settings" &&
      (s.location.search as Record<string, unknown>)["section"] === "account",
  });
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const workspaceRequested = useRouterState({
    select: (s) => Boolean((s.location.search as Record<string, unknown>)["workspace"]),
  });
  const demo = useDemo();
  const account = useAccountSession();
  const {
    hydrated,
    dark,
    toggleTheme,
    business,
    owner,
    events,
    now,
    select,
    resetDemo,
    onboarded,
    savedAt,
    persistentWorkspace,
  } = demo;
  const [creating, setCreating] = useState(false);
  const justSaved = useChanged(savedAt, 2200);
  const [menu, setMenu] = useState(false);
  const [search, setSearch] = useState(false);
  const [shortcut, setShortcut] = useState("Ctrl K");
  const stats = recoveryStats(demo);

  useEffect(() => setMenu(false), [pathname]);
  useEffect(() => {
    setShortcut(/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ K" : "Ctrl K");
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenu(false);
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearch(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (accountPage || (pathname === "/" && !workspaceRequested) || publicPaths.includes(pathname))
    return <>{children}</>;
  if (!hydrated) return <LoadingScreen />;

  const link = ({ name, path, icon: Icon }: NavItem) => (
    <Link
      key={path}
      onClick={() => setMenu(false)}
      to={path}
      className={`nav-item ${pathname === path ? "selected" : ""}`}
      aria-label={name}
      aria-current={pathname === path ? "page" : undefined}
      title={name}
    >
      <Icon size={19} aria-hidden="true" />
      <span>{name}</span>
      {path === "/waitlist" && stats.open > 0 && (
        <span className="nav-count" aria-label={`${stats.open} slots to recover`}>
          {stats.open}
        </span>
      )}
    </Link>
  );

  return (
    <div className="app-shell talmo-workspace" data-testid="workspace-ready">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      {menu && (
        <button className="sidebar-scrim" aria-label="Close menu" onClick={() => setMenu(false)} />
      )}
      <aside
        className={`sidebar talmo-menu ${menu ? "mobile-open" : ""}`}
        aria-label="Workspace navigation"
        inert={!menu}
      >
        <div className="sidebar-brand">
          <Link to="/" aria-label="Bookslot overview">
            <Brand />
          </Link>

          <button
            className="icon-button mobile-close"
            aria-label="Close menu"
            onClick={() => setMenu(false)}
          >
            <X size={20} />
          </button>
        </div>
        <Popover>
          <PopoverTrigger asChild>
            <button className="workspace-switch">
              <span className="studio-logo" aria-hidden="true">
                {initialsOf(business).slice(0, 1).toLowerCase()}
                <span>✳</span>
              </span>
              <span className="workspace-copy">
                <strong>{business}</strong>
                <small>
                  {persistentWorkspace?.published ? "Published" : "Unpublished"}{" "}
                  <span className="tiny-dot" />
                </small>
              </span>
              <ChevronDown size={15} aria-hidden="true" />
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" className="menu-popover">
            <span className="eyebrow">WORKSPACE</span>
            <Link to="/onboarding">
              Set up your own business <ArrowRight size={15} />
            </Link>
            <Link to="/settings">Workspace settings</Link>
            <a href="/">Bookslot home</a>
          </PopoverContent>
        </Popover>
        <Glide className="sidebar-scroll" selector=".nav-item.selected">
          <span className="nav-label">WORKSPACE</span>
          <nav aria-label="Workspace">{workspaceNav.map(link)}</nav>
          <span className="nav-label">SET UP</span>
          <nav aria-label="Set up">{setupNav.map(link)}</nav>
          <nav className="sidebar-secondary" aria-label="Explore Bookslot">
            <Link
              className="nav-item"
              to="/book"
              search={persistentWorkspace ? { business: persistentWorkspace.id } : {}}
              aria-label="Public booking page"
              title="Public booking page"
            >
              <ArrowUpRight size={18} aria-hidden="true" />
              <span>Public booking page</span>
            </Link>
            <Link
              className="nav-item"
              to="/welcome"
              aria-label="About Bookslot"
              title="About Bookslot"
            >
              <Sparkles size={18} aria-hidden="true" />
              <span>About Bookslot</span>
            </Link>
          </nav>
        </Glide>
      </aside>

      <div className="main-area">
        <header className="topbar">
          <div className="talmo-brand-group">
            <Link to="/" aria-label="Bookslot overview">
              <Brand />
            </Link>
            <span className="talmo-business" title={business}>
              {business}
            </span>
          </div>
          <Glide
            as="nav"
            className="talmo-nav"
            selector=".selected"
            aria-label="Primary workspace navigation"
          >
            {[
              ...workspaceNav,
              ...setupNav.filter((n) => n.path === "/services" || n.path === "/settings"),
            ].map(({ name, path, icon: Icon }) => (
              <Link
                key={path}
                to={path}
                className={pathname === path ? "selected" : ""}
                aria-current={pathname === path ? "page" : undefined}
                aria-label={name}
                title={name}
              >
                <Icon size={20} aria-hidden="true" />
              </Link>
            ))}
            <button
              className="talmo-more"
              aria-label="All workspace tools"
              aria-expanded={menu}
              onClick={() => setMenu(true)}
              title="All workspace tools"
            >
              <Menu size={20} />
            </button>
          </Glide>
          <span className="talmo-current">
            {allNav.find((n) => n.path === pathname)?.name ?? "Workspace"}
          </span>
          <div className="topbar-right">
            {!["/", "/calendar", "/appointments"].includes(pathname) && (
              <button
                className="icon-button"
                aria-label="Quick create appointment"
                onClick={() => setCreating(true)}
              >
                <Plus size={19} />
              </button>
            )}
            <button
              className="search-trigger"
              aria-label="Search workspace"
              onClick={() => setSearch(true)}
            >
              <Search size={17} aria-hidden="true" />
              <span>Search…</span>
              <kbd>{shortcut}</kbd>
            </button>
            <button
              className="icon-button talmo-theme"
              aria-label={dark ? "Switch to light theme" : "Switch to dark theme"}
              onClick={toggleTheme}
            >
              {dark ? <Sun size={19} /> : <Moon size={19} />}
            </button>
            <Popover>
              <PopoverTrigger asChild>
                <button className="icon-button notification-trigger" aria-label="Booking pulse">
                  <Bell size={19} />
                  {events.length > 0 && now - (events[0]?.at ?? 0) < 600000 && <span />}
                </button>
              </PopoverTrigger>
              <PopoverContent align="end" className="menu-popover notifications">
                <strong>Booking pulse</strong>
                <p className="muted">Recent activity across your workspace.</p>
                {events.slice(0, 6).map((event) => (
                  <div className="notification" key={event.id}>
                    <span className="pulse-dot" />
                    <span>
                      {event.text}
                      <small>{relativeTime(event.at, now)}</small>
                    </span>
                  </div>
                ))}
                {!events.length && (
                  <p className="muted">
                    Nothing yet. Activity appears here as you use the workspace.
                  </p>
                )}
              </PopoverContent>
            </Popover>
            <span className="topbar-divider" />
            <Popover>
              <PopoverTrigger asChild>
                <button className="profile-button" aria-label="Account menu">
                  <Avatar name={initialsOf(owner)} color="peach" small />
                  <ChevronDown size={13} aria-hidden="true" />
                </button>
              </PopoverTrigger>
              <PopoverContent align="end" className="menu-popover">
                <strong>{business}</strong>
                <small>{persistentWorkspace?.role}</small>
                <a href="/settings?section=account">My account</a>
                {account.session ? (
                  <SignOutButton disabled={account.loading} />
                ) : (
                  <Link to="/settings" search={{ section: "account" }}>
                    Sign in
                  </Link>
                )}
              </PopoverContent>
            </Popover>
          </div>
        </header>
        <main className="page-content" id="main">
          <div className="route-view" key={pathname}>
            {children}
          </div>
        </main>
        <footer className="workspace-bottom">
          <span>{business}</span>
          <button className="text-button" onClick={persistentWorkspace?.refresh}>
            Refresh workspace
          </button>
        </footer>
      </div>

      <nav className="mobile-bottom" aria-label="Primary">
        {workspaceNav.slice(0, 4).map(({ name, path, icon: Icon }) => (
          <Link
            key={path}
            to={path}
            className={pathname === path ? "selected" : ""}
            aria-current={pathname === path ? "page" : undefined}
          >
            <Icon size={20} aria-hidden="true" />
            <span>{name}</span>
          </Link>
        ))}
        <button onClick={() => setMenu(true)}>
          <Menu size={20} aria-hidden="true" />
          <span>More</span>
        </button>
      </nav>

      <SearchDialog
        open={search}
        onOpenChange={setSearch}
        onPick={(id) => {
          select(id);
          setSearch(false);
        }}
      />
      <NewAppointmentDialog open={creating} onOpenChange={setCreating} />
      <AppointmentDrawer />
    </div>
  );
}

function SearchDialog({
  open,
  onOpenChange,
  onPick,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (id: number) => void;
}) {
  const demo = useDemo();
  const [query, setQuery] = useState("");
  useEffect(() => {
    if (open) setQuery("");
  }, [open]);
  const q = query.trim().toLowerCase();
  const appointments = q
    ? demo.appointments
        .filter((a) =>
          `${a.name} ${a.email} ${a.service} ${a.staff} #${a.id}`.toLowerCase().includes(q),
        )
        .sort((a, b) => b.date.localeCompare(a.date))
        .slice(0, 6)
    : [];
  const customers = q
    ? customerDirectory(demo)
        .filter((c) => `${c.name} ${c.email}`.toLowerCase().includes(q))
        .slice(0, 4)
    : [];
  const pages = allNav.filter((n) => !q || n.name.toLowerCase().includes(q)).slice(0, q ? 4 : 12);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogTitle>Search your workspace</DialogTitle>
        <DialogDescription>Find appointments, customers and pages.</DialogDescription>
        <label className="field">
          <span className="sr-only">Search</span>
          <input
            autoFocus
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Try a customer name or a service"
          />
        </label>
        <div className="search-results">
          {appointments.map((a, i) => (
            <button
              key={a.id}
              style={{ animationDelay: `${i * 24}ms` }}
              onClick={() => onPick(a.id)}
            >
              <Avatar name={a.initials} color={a.color} small />
              <span>
                <strong>{a.name}</strong>
                <small>
                  {a.service} · {formatDate(a.date, "short")} at {formatTime(a.time)} · {a.status}
                </small>
              </span>
              <ArrowRight size={16} aria-hidden="true" />
            </button>
          ))}
          {customers.map((c) => (
            <Link
              key={c.email}
              to="/customers"
              search={{ customer: c.email }}
              onClick={() => onOpenChange(false)}
            >
              <Avatar name={c.initials} color={c.color} small />
              <span>
                <strong>{c.name}</strong>
                <small>Customer profile · {c.email}</small>
              </span>
              <ArrowRight size={16} aria-hidden="true" />
            </Link>
          ))}
          {pages.map(({ name, path, icon: Icon }) => (
            <Link key={path} to={path} onClick={() => onOpenChange(false)}>
              <Icon size={18} aria-hidden="true" />
              <span>
                <strong>{name}</strong>
              </span>
              <ArrowRight size={16} aria-hidden="true" />
            </Link>
          ))}
          {q && !appointments.length && !customers.length && !pages.length && (
            <p className="muted">Nothing matches “{query}”.</p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
