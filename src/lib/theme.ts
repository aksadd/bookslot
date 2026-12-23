export type ThemePreference = "light" | "dark" | "system";

export function themePreference(value: string | null): ThemePreference {
  return value === "light" || value === "dark" ? value : "system";
}

export function resolveDark(preference: ThemePreference, systemDark: boolean): boolean {
  return preference === "dark" || (preference === "system" && systemDark);
}

// Runs before styles paint. A same-site preference cookie wins over local cache so account
// switching never paints the previous account's selected theme. Storage failures stay harmless.
export const themeBootstrap = `var p=null;try{var m=document.cookie.match(/(?:^|;\\s*)bookslot-theme=(system|light|dark)(?:;|$)/);if(m)p=m[1]}catch(e){}if(p===null)try{p=localStorage.getItem('bookslot-theme')}catch(e){}document.documentElement.classList.toggle('dark',p==='dark'||(p!=='light'&&matchMedia('(prefers-color-scheme: dark)').matches))`;
