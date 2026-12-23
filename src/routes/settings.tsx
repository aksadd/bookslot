import { Brand } from "@/components/bookslot/ui";
import { ServerAccount } from "@/components/bookslot/server-account";
import { useAccountSession } from "@/components/bookslot/account-session";
import { AccountPreferencesEditor } from "@/components/bookslot/account-preferences";
import { createFileRoute } from "@tanstack/react-router";
import { Settings } from "@/components/bookslot/settings";
import { pageHead } from "@/lib/bookslot";
import { workspaceReturnPath } from "@/lib/bookslot/session-return";

export const Route = createFileRoute("/settings")({
  validateSearch: (
    s: Record<string, unknown>,
  ): { section?: string; signup?: string; returnTo?: string } => {
    const returnTo = workspaceReturnPath(s["returnTo"]);
    return {
      ...(typeof s["section"] === "string" && s["section"] ? { section: s["section"] } : {}),
      ...(s["signup"] === "register" ? { signup: "register" } : {}),
      ...(returnTo ? { returnTo } : {}),
    };
  },
  head: () =>
    pageHead(
      "Settings",
      "Business profile, team, policies, notifications and demonstration integrations.",
    ),
  component: Page,
});

function Page() {
  const { section, signup } = Route.useSearch();
  const navigate = Route.useNavigate();
  const account = useAccountSession();
  if (section === "account")
    return (
      <div className="onboarding theme-light">
        <header className="public-header" style={{ justifyContent: "space-between" }}>
          <a href="/welcome">
            <Brand />
          </a>
          <a href={account.session ? account.workspaceHref : "/welcome"}>
            {account.session ? "Workspace" : "Back to home"}
          </a>
        </header>
        <main className="onboarding-main">
          <section className="panel onboarding-card">
            <ServerAccount key={signup ?? "signin"} initialRegister={signup === "register"} />
            {account.session && <AccountPreferencesEditor />}
          </section>
        </main>
      </div>
    );
  return (
    <Settings
      section={section}
      onSection={(next) => navigate({ to: ".", search: { section: next } })}
    />
  );
}
