import { redirect } from "next/navigation";
import { DEFAULT_RELEASE_TARGET, releasePath } from "../../lib/release-api";

export default function ReleasesIndex() {
  redirect(releasePath(DEFAULT_RELEASE_TARGET));
}
