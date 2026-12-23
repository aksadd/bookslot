import { Navigate } from "@tanstack/react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Outlet,
  Link,
  createRootRouteWithContext,
  useRouter,
  useRouterState,
  retainSearchParams,
  HeadContent,
  Scripts,
  type ErrorComponentProps,
} from "@tanstack/react-router";
import { useEffect, type ReactNode } from "react";

import appCss from "../styles.css?url";
import experienceCss from "../experience.css?url";
import { DemoProvider } from "@/components/bookslot/provider";
import { Shell } from "@/components/bookslot/shell";
import { Toasts } from "@/components/bookslot/ui";
import { reportLovableError } from "../lib/lovable-error-reporting";
import { themeBootstrap } from "@/lib/theme";
import { PersistentWorkspaceProvider } from "@/components/bookslot/persistent-workspace-provider";
import { AccountSessionProvider } from "@/components/bookslot/account-session";

function NotFoundComponent() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <h1 className="text-7xl font-bold text-foreground">404</h1>
        <h2 className="mt-4 text-xl font-semibold text-foreground">Page not found</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          The page you're looking for doesn't exist or has been moved.
        </p>
        <div className="mt-6">
          <Link
            to="/"
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            Go home
          </Link>
        </div>
      </div>
    </div>
  );
}

function ErrorComponent({ error, reset }: ErrorComponentProps) {
  console.error(error);
  const router = useRouter();
  useEffect(() => {
    reportLovableError(error, { boundary: "tanstack_root_error_component" });
  }, [error]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <h1 className="text-xl font-semibold tracking-tight text-foreground">
          This page didn't load
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Something went wrong on our end. You can try refreshing or head back home.
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          <button
            onClick={() => {
              router.invalidate();
              reset();
            }}
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            Try again
          </button>
          <a
            href="/"
            className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-accent"
          >
            Go home
          </a>
        </div>
      </div>
    </div>
  );
}

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  validateSearch: (search: Record<string, unknown>): { workspace?: string } =>
    typeof search["workspace"] === "string" ? { workspace: search["workspace"] } : {},
  search: { middlewares: [retainSearchParams(["workspace"])] },
  head: () => ({
    // Replace these placeholders with the app's name and description when first building the app.
    // Each content route, / included, must still set its own head(). Never add og:image or
    // twitter:image here: every page without its own would inherit the root's preview image.
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "Bookslot — Make every slot count." },
      {
        name: "description",
        content: "Thoughtful scheduling, meaningful appointments, and a little less empty time.",
      },
      { name: "author", content: "Bookslot" },
      { property: "og:title", content: "Bookslot — Make every slot count." },
      {
        property: "og:description",
        content: "Thoughtful scheduling, meaningful appointments, and a little less empty time.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
    links: [
      {
        rel: "stylesheet",
        href: appCss,
      },
      { rel: "stylesheet", href: experienceCss },
      {
        rel: "preload",
        href: "/fonts/urbanist-latin.woff2",
        as: "font",
        type: "font/woff2",
        crossOrigin: "anonymous",
      },
      { rel: "icon", href: "/favicon.svg", type: "image/svg+xml" },
    ],
  }),
  shellComponent: RootShell,
  component: RootComponent,
  notFoundComponent: NotFoundComponent,
  errorComponent: ErrorComponent,
});

function RootShell({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* Apply the saved theme before the first paint so a dark workspace never flashes light. */}
        <script dangerouslySetInnerHTML={{ __html: themeBootstrap }} />
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}

function RootComponent() {
  const { queryClient } = Route.useRouteContext();

  return (
    <QueryClientProvider client={queryClient}>
      {/* Required: nested routes render here. Removing <Outlet /> breaks all child routes. */}
      <DemoProvider>
        <AccountSessionProvider>
          <WorkspaceScope>
            <Shell>
              <Outlet />
            </Shell>
            <Toasts />
          </WorkspaceScope>
        </AccountSessionProvider>
      </DemoProvider>
    </QueryClientProvider>
  );
}

function WorkspaceScope({ children }: { children: ReactNode }) {
  const location = useRouterState({ select: (state) => state.location });
  const search = location.search as Record<string, unknown>;
  const id = search["workspace"];
  const path = location.pathname.replace(/\/+$/, "") || "/";
  const publicPage = ["/book", "/manage", "/onboarding", "/welcome", "/meeting"].includes(path);
  const account = path === "/settings" && search["section"] === "account";
  const workspace =
    typeof id === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
      ? id
      : undefined;
  if (
    path === "/meeting" ||
    (["/book", "/manage"].includes(path) &&
      !(typeof search["business"] === "string" && search["business"].trim()))
  ) {
    if (path === "/book" && workspace)
      return <Navigate to="/book" search={{ business: workspace }} replace />;
    return (
      <main className="onboarding-main">
        <section className="panel onboarding-card">
          <h1>{path === "/meeting" ? "Video calls are unavailable" : "Open your personal link"}</h1>
          <p>
            {path === "/meeting"
              ? "Contact your host for meeting details."
              : "Use the full link from the business to open its booking page or manage a visit."}
          </p>
          <a className="button primary" href="/">
            Bookslot home
          </a>
        </section>
      </main>
    );
  }
  if (path === "/platform-admin" || path === "/waitlist/offer" || path === "/waitlist/verify")
    return children;
  if (!workspace && !publicPage && !account && path !== "/")
    return <Navigate to="/settings" search={{ section: "account" }} replace />;
  const date = search["date"];
  const month =
    typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date.slice(0, 7) : undefined;
  return workspace && !publicPage && !account ? (
    <PersistentWorkspaceProvider key={workspace} id={workspace} {...(month ? { month } : {})}>
      {children}
    </PersistentWorkspaceProvider>
  ) : (
    children
  );
}
