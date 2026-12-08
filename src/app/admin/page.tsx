import { getCurrentUser } from "@/lib/auth/auth";
import { AdminPreview } from "@/components/previews/AdminPreview";

export default async function AdminPage() {
  const user = await getCurrentUser();
  return <AdminPreview isSignedIn={Boolean(user)} />;
}
