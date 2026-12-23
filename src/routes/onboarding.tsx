import { createFileRoute } from "@tanstack/react-router";
import { useAccountSession } from "@/components/bookslot/account-session";
import { Navigate } from "@tanstack/react-router";
import { ServerWorkspaceOnboarding } from "@/components/bookslot/server-workspace-onboarding";
import { pageHead } from "@/lib/bookslot";

export const Route = createFileRoute("/onboarding")({
  validateSearch: (search: Record<string, unknown>) =>
    search["persistent"] === "1" || search["persistent"] === "true" ? { persistent: true } : {},
  head: () => pageHead("Set up your business", "Seven short steps to a working booking page."),
  component: OnboardingRoute,
});

function OnboardingRoute() {
  const account = useAccountSession();
  if (account.loading)
    return (
      <main role="status" className="onboarding-main">
        Checking your account…
      </main>
    );
  if (!account.session)
    return <Navigate to="/settings" search={{ section: "account", signup: "register" }} replace />;
  return <ServerWorkspaceOnboarding />;
}
