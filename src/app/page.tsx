import { ensureEnvAdminBootstrapped, getCurrentUser } from "@/lib/auth/auth";
import { MarketingLanding } from "@/components/marketing/MarketingLanding";

export default async function HomePage() {
  ensureEnvAdminBootstrapped();
  const user = await getCurrentUser();
  return (
    <MarketingLanding
      isSignedIn={Boolean(user)}
      userName={user?.fullName}
    />
  );
}
