import { getCurrentUser } from "@/lib/auth/auth";
import { AttorneyPreview } from "@/components/previews/AttorneyPreview";

export default async function AttorneyPage() {
  const user = await getCurrentUser();
  return <AttorneyPreview isSignedIn={Boolean(user)} />;
}
