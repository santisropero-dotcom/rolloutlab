/** Liveness probe for the container healthcheck; touches no flags or API. */
export const dynamic = "force-dynamic";

export function GET(): Response {
  return Response.json({ status: "ok", service: "web" }, { headers: { "cache-control": "no-store" } });
}
