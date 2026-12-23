import {
  createContext,
  useContext,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";

type SurfaceTheme = { className: string; style?: CSSProperties };
const ThemeContext = createContext<SurfaceTheme>({ className: "" });

/** React context crosses portals, while inherited CSS variables do not. */
export function ThemeBoundary({
  className,
  style,
  children,
}: SurfaceTheme & { children: ReactNode }) {
  return (
    <ThemeContext.Provider value={{ className, ...(style ? { style } : {}) }}>
      {children}
    </ThemeContext.Provider>
  );
}

export const useSurfaceTheme = () => useContext(ThemeContext);

export function useDeviceDark() {
  return useSyncExternalStore(
    (notify) => {
      const media = matchMedia("(prefers-color-scheme: dark)");
      media.addEventListener("change", notify);
      return () => media.removeEventListener("change", notify);
    },
    () => matchMedia("(prefers-color-scheme: dark)").matches,
    () => false,
  );
}
